const assert = require('assert')
const path = require('path')
const { newObjectID, uploadHmacIsValid, validateUploadTarget } = require('../out/utils/uploadBoundary')
const { isAuthMiddlewarePath, isPaymentMiddlewarePath } = require('../out/utils/requestBoundary')

const root = '/srv/uhrp/public/cdn'
const objectID = '123456789ABCDEFGHJKLMN'
const hmac = 'a'.repeat(64)

const ids = [Buffer.from([0, 0, 1, ...Array(13).fill(255)]), Buffer.alloc(16, 23)]
const regenerated = newObjectID(() => ids.shift())
assert.strictEqual(ids.length, 0)
assert.strictEqual(validateUploadTarget(root, regenerated, '4', 4, hmac).objectID, regenerated)

const valid = validateUploadTarget(root, objectID, '4', 4, hmac)
assert.strictEqual(valid.destination, path.join(root, objectID))
assert.strictEqual(valid.fileSize, 4)

for (const invalid of ['../package.json', '../../out/index.js', '/etc/passwd', 'not base58']) {
  assert.throws(() => validateUploadTarget(root, invalid, '4', 4, hmac), /Invalid object ID/)
}
assert.throws(() => validateUploadTarget(root, objectID, '5', 4, hmac), /Size mismatch/)
assert.throws(() => validateUploadTarget(root, objectID, '4', 4, '00'), /Invalid upload authorization/)

const postAuthPaths = new Set(require('../out/routes').default.postAuth.map(route => route.path))
assert.deepEqual(postAuthPaths, new Set(['/upload', '/list', '/renew', '/find']))
assert.strictEqual(isAuthMiddlewarePath('/quote', postAuthPaths), false)
assert.strictEqual(isPaymentMiddlewarePath('/quote', postAuthPaths), false)
assert.strictEqual(isAuthMiddlewarePath('/.well-known/auth', postAuthPaths), true)
assert.strictEqual(isPaymentMiddlewarePath('/.well-known/auth', postAuthPaths), false)
assert.strictEqual(isAuthMiddlewarePath('/upload', postAuthPaths), true)
assert.strictEqual(isPaymentMiddlewarePath('/upload', postAuthPaths), true)
assert.strictEqual(isAuthMiddlewarePath('/', postAuthPaths), false)
assert.strictEqual(isPaymentMiddlewarePath('/not-a-route', postAuthPaths), false)

async function testHmacBoundary () {
  assert.strictEqual(await uploadHmacIsValid(async () => ({ valid: true })), true)
  assert.strictEqual(await uploadHmacIsValid(async () => ({ valid: false })), false)
  assert.strictEqual(await uploadHmacIsValid(async () => { throw new Error('ERR_INVALID_HMAC') }), false)
}

testHmacBoundary()
  .then(() => console.log('upload boundary tests passed'))
  .catch(error => { console.error(error); process.exit(1) })
