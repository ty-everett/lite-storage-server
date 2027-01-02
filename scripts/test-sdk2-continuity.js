const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const {
  CachedKeyDeriver, LockingScript, PrivateKey, ProtoWallet, StorageUtils,
  decodeAndVerifyUHRPAdvertisement
} = require('@bsv/sdk')

// Frozen with @bsv/sdk 2.6.0 and a synthetic key. Never regenerate the
// expected bytes with the SDK under test or require an old runtime in CI.
const bytes = Buffer.from([1, 2, 3])
const host = '031b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f'
const id = '17WhNhMU2WQyxAABtdsGLG'
const url = 'XUSvMHCJ7fF4QiSoaSuoJ7P4yKa7Tr2y56oFb1XVRsMooB6K4dB2'
const expiry = 1900000000
const upload = `fileSize=3&objectID=${id}&expiry=2030-03-17T17:46:40.000Z&uploader=${host}`
const hmac = '0d3170a10f20b250b9d3224f47d02515d9f29d5bad3a92f047e92458949ce3be'
const advertisement = [
  '2102664b8c44754a5c6e9ae9fc5d1f0ecec265e5895fd84e939c49f03fb7e58ec041ac',
  '21031b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f',
  '20039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81',
  '3268747470733a2f2f666978747572652e696e76616c69642f63646e2f313757684e684d553257517978414142746473474c47',
  '05fe00b33f7153',
  '473045022100b3c39522e905a6802a1354f20f432f81fe468d2acf1d873a8bd81d0ea8ffa428',
  '022045601d496db104f8430fc60dfb8e71810203f02ce93b08bc58a4dc71895f51e16d6d6d'
].join('')

async function testContinuity () {
  const hash = [...createHash('sha256').update(bytes).digest()]
  assert.equal(StorageUtils.getURLForFile(bytes), url)
  assert.deepEqual(StorageUtils.getHashFromURL(url), hash)
  const token = await decodeAndVerifyUHRPAdvertisement(LockingScript.fromHex(advertisement))
  assert.equal(token.hostIdentityKey, host)
  assert.deepEqual(token.hash, hash)
  assert.equal(token.hostedFileLocation, `https://fixture.invalid/cdn/${id}`)
  assert.equal(token.expiryTime, expiry)
  assert.equal(token.fileSize, bytes.length)

  // An upload authorized before a rolling update can arrive at the new host.
  // Exercise the real compiled PUT verifier and SDK, with no filesystem writes,
  // storage RPC, or advertisement broadcast.
  const wallet = new ProtoWallet(new CachedKeyDeriver(PrivateKey.fromHex('01'.repeat(32))))
  const writes = []
  const published = []
  process.env.HOSTING_DOMAIN = 'fixture.invalid'
  for (const [name, implementation] of Object.entries({
    walletSingleton: { getWallet: async () => wallet },
    cdnStorage: { storeCdnObject: async (root, key, body) => writes.push({ key, body }) },
    createUHRPAdvertisement: async params => published.push(params)
  })) {
    const path = require.resolve(`../out/utils/${name}`)
    require.cache[path] = { exports: implementation, loaded: true }
  }
  const put = require('../out/routes/put').default.func
  const getUploadURL = require('../out/utils/getUploadURL').default
  const legacyURL = `https://fixture.invalid/put?${upload}&hmac=${hmac}`
  const generated = await getUploadURL({
    size: bytes.length,
    objectIdentifier: id,
    uploaderIdentityKey: host,
    expiryTime: expiry - 300 // the service adds five minutes to the expiry
  })
  assert.equal(generated.uploadURL, legacyURL)
  const query = Object.fromEntries(new URL(legacyURL).searchParams)
  async function request (query) {
    const response = {
      status (status) { this.statusCode = status; return this },
      json (body) { this.body = body }
    }
    await put({ query, body: bytes, headers: { 'content-type': 'image/png' } }, response)
    return response
  }
  assert.equal((await request({ ...query, expiry: '2030-03-17T17:46:41.000Z' })).statusCode, 403)
  assert.equal(writes.length, 0)
  assert.equal(published.length, 0)
  const result = await request(query)
  assert.equal(result.statusCode, 200)
  assert.equal(result.body.status, 'success')
  assert.deepEqual(writes, [{ key: id, body: bytes }])
  assert.deepEqual(published, [{
    hash,
    objectIdentifier: id,
    url: token.hostedFileLocation,
    uploaderIdentityKey: host,
    expiryTime: expiry,
    contentLength: bytes.length,
    contentType: 'image/png'
  }])
}

testContinuity()
  .then(() => console.log('SDK 2.6 content address, signed advertisement and in-flight PUT authorization retained'))
  .catch(error => { console.error(error); process.exitCode = 1 })
