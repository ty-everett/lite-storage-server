const assert = require('node:assert/strict')
const Module = require('node:module')

// Execute the compiled production paths with wallet/overlay doubles only. No
// credential, real transaction, SDK key operation, RPC or broadcaster is used.
function loadWith (name, replacements) {
  const filename = require.resolve(name)
  delete require.cache[filename]
  const original = Module._load
  Module._load = function (request, parent, ...rest) {
    if (parent?.filename === filename && Object.hasOwn(replacements, request)) return replacements[request]
    return original.call(this, request, parent, ...rest)
  }
  try { return require(filename) } finally { Module._load = original }
}

function deferred () {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function sdkFixture (broadcast, calls) {
  const transaction = { id: () => 'synthetic-txid' }
  return {
    PrivateKey: { fromHex: () => ({ toPublicKey: () => ({ toString: () => 'synthetic-public-key' }) }) },
    StorageUtils: { getURLForHash: () => 'uhrp://synthetic-hash' },
    Utils: {
      toArray: (value, encoding) => [...Buffer.from(value, encoding === 'hex' ? 'hex' : 'utf8')],
      toHex: value => Buffer.from(value).toString('hex'),
      Writer: class {
        writeVarIntNum (value) { this.value = value; return this }
        toArray () { return [this.value] }
      }
    },
    Transaction: {
      fromAtomicBEEF: () => transaction,
      fromBEEF: () => ({ outputs: [{ lockingScript: 'synthetic-previous-script' }] })
    },
    PushDrop: class {
      static decode () { return { fields: [[1], [2], [3], [4], [5]] } }
      async lock (...args) { calls.locks.push(args); return { toHex: () => 'synthetic-locking-script' } }
      unlock () { return { sign: async () => ({ toHex: () => 'synthetic-unlocking-script' }) } }
    },
    SHIPBroadcaster: class {
      async broadcast (tx) { calls.broadcasts.push(tx); return broadcast() }
    }
  }
}

const objectIdentifier = '17WhNhMU2WQyxAABtdsGLG'
const contentType = 'application/javascript'
const contentLength = 488121
const future = Math.floor(Date.now() / 1000) + 3600
const quiet = async action => {
  const log = console.log, error = console.error
  console.log = () => {}; console.error = () => {}
  try { return await action() } finally { console.log = log; console.error = error }
}

async function testCreate () {
  for (const outcome of ['success', 'failure-result', 'failure-throw']) {
    const broadcasts = deferred()
    const calls = { locks: [], broadcasts: [], actions: [], remembered: [] }
    const create = loadWith('../out/utils/createUHRPAdvertisement', {
      '@bsv/sdk': sdkFixture(() => broadcasts.promise, calls),
      './walletSingleton': { getWallet: async () => ({
        createAction: async action => { calls.actions.push(action); return { tx: [1] } }
      }) },
      './mimeTypeMiddleware': { rememberAdvertisementMime: (...args) => calls.remembered.push(args) }
    }).default
    const work = quiet(() => create({
      hash: [1, 2, 3], objectIdentifier, expiryTime: future + 0.8,
      url: `https://synthetic.invalid/cdn/${objectIdentifier}`,
      uploaderIdentityKey: 'synthetic-uploader', contentLength, contentType
    }))
    // Attach a rejection observer immediately, including for a late throw.
    const settled = work.then(value => ({ value }), error => ({ error }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.broadcasts.length, 1)
    assert.equal(calls.remembered.length, 0, 'creation cannot prime MIME before the broadcast result')
    if (outcome === 'failure-throw') broadcasts.reject(new Error('synthetic broadcast failure'))
    else broadcasts.resolve(outcome === 'success'
      ? { status: 'success', txid: 'synthetic-txid' }
      : { status: 'error', code: 'ERR_NO_HOSTS_INTERESTED', description: 'synthetic rejection' })
    const result = await settled
    assert.ok(calls.actions[0].outputs[0].tags.includes(`content_type_${contentType}`))
    if (outcome === 'success') {
      assert.equal(result.value?.txid, 'synthetic-txid')
      assert.deepEqual(calls.remembered, [[objectIdentifier, contentType, future, contentLength]])
    } else {
      assert.equal(calls.remembered.length, 0, `${outcome} cannot publish a MIME cache entry`)
      if (outcome === 'failure-throw') assert.ok(result.error, 'a thrown broadcast failure remains thrown')
      else assert.equal(result.value?.txid, 'synthetic-txid', 'cache publication does not alter existing broadcast-result semantics')
    }
  }
}

async function testRenew () {
  for (const outcome of ['success', 'failure-result', 'failure-throw']) {
    const broadcasts = deferred()
    const calls = { locks: [], broadcasts: [], actions: [], signs: [], remembered: [], reads: [], prices: [] }
    const tags = [
      'uploader_identity_key_synthetic-uploader', `content_type_${contentType}`,
      'name_original-client.js', `size_${contentLength}`, `expiry_time_${future}`,
      `object_identifier_${Buffer.from(objectIdentifier).toString('hex')}`,
      'uhrp_url_old-encoded-url'
    ]
    const handler = loadWith('../out/routes/renew', {
      '@bsv/sdk': sdkFixture(() => broadcasts.promise, calls),
      '../utils/walletSingleton': { getWallet: async () => ({
        listOutputs: async args => {
          calls.reads.push(args)
          return { outputs: [{ outpoint: 'synthetic-previous-tx.0', tags }], BEEF: [1] }
        },
        createAction: async action => {
          calls.actions.push(action)
          return { signableTransaction: { tx: [2], reference: 'synthetic-reference' } }
        },
        signAction: async action => { calls.signs.push(action); return { tx: [3], txid: 'synthetic-new-tx' } }
      }) },
      '../utils/getMetadata': { getMetadata: async () => ({
        objectIdentifier, name: 'name_original-client.js', size: `size_${contentLength}`,
        contentType: `content_type_${contentType}`, expiryTime: future
      }) },
      '../utils/getPriceForFile': { default: async args => { calls.prices.push(args); return 10 } },
      '../utils/mimeTypeMiddleware': { rememberAdvertisementMime: (...args) => calls.remembered.push(args) }
    }).default.func
    let status, body
    const res = { status (value) { status = value; return this }, json (value) { body = value; return this } }
    const work = quiet(() => handler({
      auth: { identityKey: 'synthetic-uploader' },
      body: { uhrpUrl: 'uhrp://synthetic-hash', additionalMinutes: 7 }
    }, res))
    const settled = work.then(value => ({ value }), error => ({ error }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.broadcasts.length, 1)
    assert.equal(calls.remembered.length, 0, 'renewal cannot prime MIME before the broadcast result')
    const newTags = calls.actions[0].outputs[0].tags
    for (const preserved of ['uploader_identity_key_synthetic-uploader', `content_type_${contentType}`, 'name_original-client.js', `size_${contentLength}`]) {
      assert.ok(newTags.includes(preserved), `renewal must preserve ${preserved}`)
    }
    assert.ok(newTags.includes(`expiry_time_${future + 420}`))
    assert.ok(!newTags.includes(`expiry_time_${future}`), 'the old expiry is replaced')
    if (outcome === 'failure-throw') broadcasts.reject(new Error('synthetic broadcast failure'))
    else broadcasts.resolve(outcome === 'success'
      ? { status: 'success', txid: 'synthetic-new-tx' }
      : { status: 'error', code: 'ERR_ALL_HOSTS_REJECTED', description: 'synthetic rejection' })
    const result = await settled
    assert.equal(result.error, undefined, 'the route reports its normal JSON result')
    if (outcome === 'success') {
      assert.equal(status, 200)
      assert.equal(body.status, 'success')
      assert.equal(body.prevExpiryTime, future)
      assert.equal(body.newExpiryTime, future + 420)
      assert.deepEqual(calls.remembered, [[objectIdentifier, contentType, future + 420, contentLength]],
        'write-through uses raw MIME and actual byte size, not tagged metadata strings')
    } else {
      assert.equal(calls.remembered.length, 0, `${outcome} cannot extend the MIME cache`)
      assert.equal(status, outcome === 'failure-throw' ? 500 : 200)
      assert.equal(body.status, outcome === 'failure-throw' ? 'error' : 'success')
    }
  }
}

Promise.resolve().then(testCreate).then(testRenew)
  .then(() => console.log('Advertisement creation/renewal MIME write-through waits for successful broadcast and preserves file metadata'))
  .catch(error => { console.error(error); process.exitCode = 1 })
