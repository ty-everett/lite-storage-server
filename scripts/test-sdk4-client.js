'use strict'

// Real SDK and HTTP middleware across alternating replicas. Only the wallet's
// transaction service, external exchange rate, CDN and advertisement are fakes.
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:http')
const path = require('node:path')
const axios = require('axios')
const {
  AuthFetch, LockingScript, P2PKH, PrivateKey, ProtoWallet, PushDrop, SessionManager, SHIPBroadcaster, Spend,
  StorageUploader, StorageUtils, Transaction, UnlockingScript, Utils, decodeAndVerifyUHRPAdvertisement
} = require('@bsv/sdk')
const { InMemoryPaymentReplayStore } = require('@bsv/payment-express-middleware')

const origin = 'https://fixture.invalid'
const file = { data: Buffer.alloc(2500, Buffer.from([0, 255, 13, 10, 65, 0, 128])), type: 'application/octet-stream' }
const uhrpUrl = StorageUtils.getURLForFile(file.data)
const retentionPeriod = 43200
const quote = { fileSize: file.data.length, retentionPeriod }

function legacyTags (ad) {
  return [
    `uhrp_url_${Buffer.from(StorageUtils.getURLForHash(ad.hash)).toString('hex')}`,
    `object_identifier_${Buffer.from(ad.objectIdentifier).toString('hex')}`,
    `uploader_identity_key_${ad.uploaderIdentityKey}`,
    `expiry_time_${ad.expiryTime}`,
    'name_file',
    `content_type_${ad.contentType}`,
    `size_${ad.contentLength}`
  ]
}

// Emulate a one-output UHRP basket. The service signs the replacement using
// the real SDK. Verify both the spend and the replacement before indexing it.
function advertisementBasket (host, identity) {
  let current, tags, next, nextTags, original
  const outpoint = () => current.id('hex') + '.0'
  return {
    async seed (ad) {
      const { publicKey } = await host.getPublicKey({ identityKey: true })
      const lock = await new PushDrop(host).lock([
        Utils.toArray(publicKey, 'hex'), ad.hash, Utils.toArray(ad.url, 'utf8'),
        new Utils.Writer().writeVarIntNum(ad.expiryTime).toArray(),
        new Utils.Writer().writeVarIntNum(ad.contentLength).toArray()
      ], [2, 'uhrp advertisement'], '1', 'anyone', true)
      original = await decodeAndVerifyUHRPAdvertisement(lock)
      current = new Transaction(1, [], [{ satoshis: 1, lockingScript: lock }])
      tags = legacyTags(ad)
    },
    async listOutputs ({ basket, tags: requested, tagQueryMode, includeTags, include }) {
      assert.equal(basket, 'uhrp advertisements')
      assert.equal(includeTags, true)
      assert.equal(tagQueryMode, 'all')
      assert.ok(requested.includes(`uploader_identity_key_${identity}`))
      const outputs = current && requested.every(tag => tags.includes(tag)) ? [{ tags, outpoint: outpoint() }] : []
      const BEEF = include === 'entire transactions' ? current.toBEEF() : undefined
      return { outputs, totalOutputs: outputs.length, BEEF }
    },
    async createAction ({ inputs, inputBEEF, outputs }) {
      assert.equal(inputs[0].outpoint, outpoint())
      const sourceTransaction = Transaction.fromBEEF(inputBEEF, current.id('hex'))
      next = new Transaction()
      next.addInput({ sourceTransaction, sourceOutputIndex: 0, unlockingScript: new UnlockingScript() })
      next.addOutput({ satoshis: outputs[0].satoshis, lockingScript: LockingScript.fromHex(outputs[0].lockingScript) })
      nextTags = outputs[0].tags
      return { signableTransaction: { reference: 'cmVuZXc=', tx: next.toAtomicBEEF() } }
    },
    async signAction ({ reference, spends }) {
      assert.equal(reference, 'cmVuZXc=')
      const signed = Transaction.fromAtomicBEEF(next.toAtomicBEEF())
      signed.inputs[0].unlockingScript = UnlockingScript.fromHex(spends[0].unlockingScript)
      return { txid: signed.id('hex'), tx: signed.toAtomicBEEF() }
    },
    async broadcast (tx) {
      const [input] = tx.inputs
      assert.equal(input.sourceTXID, current.id('hex'))
      assert.ok(new Spend({
        sourceTXID: input.sourceTXID,
        sourceOutputIndex: input.sourceOutputIndex,
        lockingScript: current.outputs[0].lockingScript,
        sourceSatoshis: current.outputs[0].satoshis,
        transactionVersion: tx.version,
        otherInputs: [],
        unlockingScript: input.unlockingScript,
        inputSequence: input.sequence,
        inputIndex: 0,
        outputs: tx.outputs,
        lockTime: tx.lockTime
      }).validate())
      const token = await decodeAndVerifyUHRPAdvertisement(tx.outputs[0].lockingScript)
      assert.equal(token.hostIdentityKey, original.hostIdentityKey)
      assert.equal(token.hostedFileLocation, original.hostedFileLocation)
      assert.equal(token.fileSize, file.data.length)
      assert.deepEqual(token.hash, StorageUtils.getHashFromURL(uhrpUrl))
      assert.ok(nextTags.includes('expiry_time_' + token.expiryTime))
      current = tx
      tags = nextTags
      return { status: 'success', txid: tx.id('hex') }
    }
  }
}

async function testClient (state, otherState = state) {
  const key = PrivateKey.fromRandom()
  const customer = new ProtoWallet(PrivateKey.fromRandom())
  const { publicKey: identity } = await customer.getPublicKey({ identityKey: true })
  const writes = []
  const ads = []
  const prepared = []
  const submitted = []
  const receipts = []

  // A synthetic, non-spendable ancestor lets the SDK serialize a real atomic BEEF.
  const ancestor = new Transaction(1, [], [1, 2].map(() => ({
    satoshis: 100, lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toPublicKey().toAddress())
  })))
  customer.abortAction = async () => assert.fail('unexpected payment cancellation')
  customer.createAction = async ({ options, outputs }) => {
    if (options.sendWith) {
      assert.deepEqual(options.sendWith, prepared.slice(-1))
      const [txid] = options.sendWith
      submitted.push(txid)
      return { sendWithResults: [{ txid, status: 'unproven' }] }
    }
    assert.equal(options.noSend, true)
    assert.equal(outputs.length, 1)
    assert.equal(outputs[0].satoshis, 10)
    const payment = new Transaction()
    payment.addInput({ sourceTransaction: ancestor, sourceOutputIndex: prepared.length, unlockingScript: new UnlockingScript() })
    payment.addOutput({ satoshis: outputs[0].satoshis, lockingScript: LockingScript.fromHex(outputs[0].lockingScript) })
    // Force the renewal past the payment-header budget and onto multipart.
    if (prepared.length === 1) {
      payment.addOutput({ satoshis: 0, lockingScript: LockingScript.fromHex('006a4d0050' + '00'.repeat(20480)) })
    }
    const txid = payment.id('hex')
    prepared.push(txid)
    return { txid, tx: payment.toAtomicBEEF() }
  }

  const hosts = [new ProtoWallet(key), new ProtoWallet(key)]
  const basket = advertisementBasket(hosts[0], identity)
  for (const wallet of hosts) {
    wallet.internalizeAction = async ({ tx, outputs }) => {
      const payment = Transaction.fromAtomicBEEF(tx)
      assert.equal(payment.outputs[0].satoshis, 10)
      assert.equal(outputs[0].outputIndex, 0)
      assert.equal(outputs[0].protocol, 'wallet payment')
      assert.equal(outputs[0].paymentRemittance.senderIdentityKey, identity)
      receipts.push(payment.id('hex'))
      return { accepted: true, isMerge: false }
    }
    wallet.listOutputs = basket.listOutputs
    wallet.createAction = basket.createAction
    wallet.signAction = basket.signAction
  }

  const env = { HOSTING_DOMAIN: 'fixture.invalid', MIN_HOSTING_MINUTES: '1', PRICE_PER_GB_MO: '1' }
  const oldEnv = Object.keys(env).map(key => [key, process.env[key]])
  const get = axios.get
  const broadcast = SHIPBroadcaster.prototype.broadcast
  const rateRequests = []
  const cached = new Set(Object.keys(require.cache))
  const calls = []
  const now = Date.now
  let advance = 0
  let server
  try {
    Object.assign(process.env, env)
    Date.now = () => now() + advance
    SHIPBroadcaster.prototype.broadcast = basket.broadcast
    axios.get = async url => {
      rateRequests.push(url)
      return { data: { rate: advance ? 20 : 25 } }
    }
    for (const [name, implementation] of Object.entries({
      walletSingleton: { getWallet: async () => hosts[0] },
      cdnStorage: { storeCdnObject: async (root, key, body) => writes.push({ key, body }) },
      createUHRPAdvertisement: async ad => {
        await basket.seed(ad)
        ads.push(ad)
      }
    })) {
      const id = require.resolve(`../out/utils/${name}`)
      assert.ok(!cached.has(id), `load fixture before ${name}`)
      require.cache[id] = { exports: implementation, loaded: true }
    }
    const { createApp } = require('../out/app')
    const replicas = [createApp(hosts[0], state), createApp(hosts[1], otherState)]
    server = createServer((req, res) => {
      const replica = calls.length % 2
      const call = { replica, path: req.url.split('?')[0], type: req.headers['content-type']?.split(';')[0] }
      calls.push(call)
      res.once('finish', () => {
        call.status = res.statusCode
        // Let the exchange-rate cache expire between the 10-sat challenge and
        // the paid retry. Repricing after the wallet sent would now demand 12.
        if (call.path === '/upload' && call.status === 402) advance += 31000
        call.paid = res.getHeader('x-bsv-payment-satoshis-paid')
      })
      replicas[replica](req, res)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const fetchClient = (uri, options) => {
      const url = new URL(uri)
      assert.equal(url.origin, origin)
      return fetch(`http://127.0.0.1:${server.address().port}${url.pathname}${url.search}`, {
        ...options, redirect: 'error'
      })
    }

    for (const [route, status, body] of [
      ...[-1, 0, 1.5, '7', 2 ** 31 + 1].map(fileSize => ['/quote', 400, { ...quote, fileSize }]),
      ...[0, 2.5, '120', 69000001].map(retentionPeriod => ['/quote', 400, { ...quote, retentionPeriod }]),
      ['/quote', 413, { ...quote, padding: 'x'.repeat(4096) }],
      ['/upload', 401, quote],
      ['/renew', 401, { uhrpUrl, additionalMinutes: 120 }],
      ['/list', 401],
      [`/find?uhrpUrl=${encodeURIComponent(uhrpUrl)}`, 401]
    ]) {
      const response = await fetchClient(origin + route, body && {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      })
      assert.equal(response.status, status, route)
      await response.arrayBuffer()
    }
    const unauthorized = await fetchClient(origin + '/put', {
      method: 'PUT', headers: { 'Content-Type': file.type }, body: file.data
    })
    assert.equal(unauthorized.status, 400)
    await unauthorized.arrayBuffer()
    assert.equal(rateRequests.length, 0)
    const sdk = new StorageUploader({
      storageURL: origin, wallet: customer, fetchClient, requestTimeoutMs: 5000, responseTimeoutMs: 5000
    })
    // A 1 GB-month estimate exercises real pricing above the 10-satoshi floor
    // without creating a large buffer. Simultaneous estimates share one lookup.
    const estimates = await Promise.all([1, 2].map(() =>
      sdk.estimateCost({ fileSize: 1000000000, retentionPeriod: 43200 })
    ))
    assert.deepEqual(estimates.map(q => q.totalForResilience), [4000000, 4000000])
    assert.deepEqual(await sdk.estimateCost(quote), {
      quotes: [{ host: origin, amount: 10 }],
      resilienceLevel: 1,
      totalForResilience: 10,
      meetsResilienceThreshold: true
    })
    assert.deepEqual(rateRequests, ['https://api.whatsonchain.com/v1/bsv/main/exchangerate'])
    assert.equal(writes.length + ads.length + receipts.length + prepared.length, 0)
    calls.length = 0
    assert.deepEqual(await sdk.publishFile({ file, retentionPeriod }), {
      published: true, uhrpURL: uhrpUrl, hostedBy: [origin]
    })
    const uploads = calls.filter(call => call.path === '/upload')
    assert.deepEqual(uploads.map(call => call.status), [402, 200])
    assert.notEqual(uploads[0].replica, uploads[1].replica)
    assert.equal(uploads[1].paid, '10')
    assert.equal(rateRequests.length, 1, 'the paid retry must use its saved price')
    assert.equal(ads.length, 1)
    // New challenges may use the new price. Keep renewal below the price floor.
    advance = 0
    const [ad] = ads
    assert.deepEqual(writes, [{ key: ad.objectIdentifier, body: file.data }])
    assert.equal(ad.url, `${origin}/cdn/${ad.objectIdentifier}`)
    assert.equal(ad.uploaderIdentityKey, identity)
    assert.deepEqual(ad.hash, StorageUtils.getHashFromURL(uhrpUrl))
    assert.ok(ad.expiryTime > Date.now() / 1000)
    assert.deepEqual(await sdk.findFile(uhrpUrl), {
      name: 'file', size: String(file.data.length), mimeType: file.type, expiryTime: ad.expiryTime
    })
    assert.deepEqual(await sdk.listUploads(), [{ uhrpUrl, expiryTime: ad.expiryTime }])
    assert.equal(prepared.length, 1)
    assert.deepEqual(submitted, prepared)
    assert.deepEqual(receipts, prepared)
    const newExpiryTime = ad.expiryTime + 60 * 120
    assert.deepEqual(await sdk.renewFile(uhrpUrl, 120), {
      status: 'success', prevExpiryTime: ad.expiryTime, newExpiryTime, amount: 10
    })
    const renewals = calls.filter(call => call.path === '/renew')
    assert.deepEqual(renewals.map(call => call.status), [402, 200])
    assert.notEqual(renewals[0].replica, renewals[1].replica)
    assert.equal(renewals[1].type, 'multipart/form-data')
    assert.equal(renewals[1].paid, '10')
    assert.deepEqual(await sdk.findFile(uhrpUrl), {
      name: 'file', size: String(file.data.length), mimeType: file.type, expiryTime: newExpiryTime
    })
    assert.deepEqual(await sdk.listUploads(), [{ uhrpUrl, expiryTime: newExpiryTime }])
    assert.equal(writes.length, 1)
    assert.equal(prepared.length, 2)
    assert.deepEqual(submitted, prepared)
    assert.deepEqual(receipts, prepared)
    assert.equal(calls.filter(call => call.path === '/.well-known/auth').length, 1)

    const client = new AuthFetch(customer, undefined, undefined, undefined, undefined, fetchClient)
    const request = async (data, prefix) => {
      const headers = { 'Content-Type': 'application/json' }
      if (prefix) headers['x-bsv-payment'] = JSON.stringify({ derivationPrefix: prefix })
      return client.fetch(origin + '/upload', {
        method: 'POST', headers, body: JSON.stringify(data), allowPayments: false, requireMutualAuth: true
      })
    }
    const challenge = await request(quote)
    assert.equal(challenge.status, 402)
    const prefix = challenge.headers.get('x-bsv-payment-derivation-prefix')
    assert.ok(prefix)
    assert.equal((await request({ ...quote, fileSize: quote.fileSize + 1 }, prefix)).status, 409)
    advance = 11 * 60 * 1000
    assert.equal((await request(quote, prefix)).status, 409)
    assert.equal(writes.length, 1)
    assert.equal(prepared.length, 2)
    assert.deepEqual(receipts, prepared)
  } catch (error) {
    console.error('Loopback requests', calls)
    throw error
  } finally {
    if (server?.listening) {
      server.close()
      server.closeAllConnections()
      await once(server, 'close')
    }
    Date.now = now
    axios.get = get
    SHIPBroadcaster.prototype.broadcast = broadcast
    for (const [name, value] of oldEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    const out = path.resolve(__dirname, '../out') + path.sep
    for (const id of Object.keys(require.cache)) {
      if (id.startsWith(out) && !cached.has(id)) delete require.cache[id]
    }
  }
}

module.exports = testClient
if (require.main === module) {
  testClient({ priceQuotes: require('../out/utils/protocolState').localPriceQuotes(), sessionManager: new SessionManager(), replayStore: new InMemoryPaymentReplayStore() })
    .then(() => console.log('SDK 4 loopback quote, paid upload, multipart renewal, find and list passed across replicas'))
    .catch(error => { console.error(error); process.exitCode = 1 })
}
