const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const http = require('node:http')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const express = require('express')

const baseline = process.argv.includes('--baseline')
const filename = require.resolve('../out/utils/mimeTypeMiddleware')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uhrp-read-availability-'))
const bytes = Buffer.alloc(488121, 65)
Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(bytes)
const digest = b => createHash('sha256').update(b).digest('hex')
const object = '17WhNhMU2WQyxAABtdsGLG'
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function load (getWallet) {
  const replacements = {
    path: {
      ...path,
      resolve: (...parts) => parts[1] === '../../public/cdn' ? root : path.resolve(...parts),
      join: (...parts) => parts[1] === '../../public/cdn' ? path.join(root, ...parts.slice(2)) : path.join(...parts)
    },
    './walletSingleton': { getWallet }
  }
  const original = Module._load
  Module._load = function (name, parent, ...rest) {
    if (parent?.filename === filename && Object.hasOwn(replacements, name)) return replacements[name]
    return original.call(this, name, parent, ...rest)
  }
  try {
    if (baseline) {
      const source = execFileSync('git', ['show', '1c64ad20168abb61356a3ee0642670642bdae784:src/utils/mimeTypeMiddleware.ts'], { encoding: 'utf8' })
      const js = require('typescript').transpileModule(source, {
        compilerOptions: { module: 1, target: 4, esModuleInterop: true }
      }).outputText
      const mod = new Module(filename, module)
      mod.filename = filename
      mod.paths = module.paths
      mod._compile(js, filename)
      return mod.exports.cdnMimeTypeMiddleware
    }
    delete require.cache[filename]
    return require(filename).cdnMimeTypeMiddleware
  } finally { Module._load = original }
}

async function withServer (getWallet, task) {
  const app = express()
  app.use(load(getWallet))
  app.use((_req, res) => res.sendStatus(404))
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  try { await task(base) } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

async function read (base, suffix = object, options) {
  const start = performance.now()
  let response
  try { response = await fetch(`${base}/cdn/${suffix}`, { ...options, signal: AbortSignal.timeout(1500) }) }
  catch (error) { assert.fail(`stored CDN read must finish without the wallet: ${error.name}`) }
  const body = Buffer.from(await response.arrayBuffer())
  assert.ok(performance.now() - start < 1200, 'CDN bytes must not wait for a stalled metadata RPC')
  return { response, body }
}

async function main () {
  for (let n = 0; n < 40; n++) fs.writeFileSync(path.join(root, `fixture${n}`), bytes)
  fs.writeFileSync(path.join(root, object), bytes)
  let initializationCalls = 0
  const stuckInitialization = deferred()
  await withServer(() => { initializationCalls++; return stuckInitialization.promise }, async base => {
    const results = await Promise.all(Array.from({ length: 24 }, () => read(base)))
    for (const { response, body } of results) {
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type'), /^image\/png/)
      assert.equal(digest(body), digest(bytes))
    }
    assert.equal(initializationCalls, 1, 'concurrent reads of one object share its metadata deadline')
    await read(base)
    assert.equal(initializationCalls, 1, 'timed-out readers cannot launch replacement RPCs')
  })

  let calls = 0
  const pending = []
  await withServer(async () => ({ listOutputs: () => {
    calls++
    const wait = deferred(); pending.push(wait); return wait.promise
  } }), async base => {
    const results = await Promise.all(Array.from({ length: 40 }, (_, n) => read(base, `fixture${n}`)))
    assert.ok(results.every(({ response, body }) => response.status === 200 && digest(body) === digest(bytes)))
    assert.equal(calls, 32, 'underlying stalled metadata calls stay bounded across unique objects')
    const first = pending[0]
    first.resolve({ outputs: [] })
    await new Promise(resolve => setImmediate(resolve))
    await read(base, 'fixture39')
    assert.equal(calls, 33, 'a settled underlying lookup releases its slot')
    // A late failure is handled without an unhandled rejection or response rewrite.
    const prior = console.error
    console.error = () => {}
    try {
      pending[1].reject(new Error('synthetic late metadata failure'))
      await new Promise(resolve => setImmediate(resolve))
    } finally { console.error = prior }
  })

  const late = deferred()
  let lookups = 0
  await withServer(async () => ({ listOutputs: () => { lookups++; return late.promise } }), async base => {
    const first = await read(base)
    assert.match(first.response.headers.get('content-type'), /^image\/png/)
    late.resolve({ outputs: [{ tags: ['content_type_application/pdf', `expiry_time_${Math.floor(Date.now() / 1000) + 3600}`] }] })
    await new Promise(resolve => setImmediate(resolve))
    const next = await read(base)
    assert.match(next.response.headers.get('content-type'), /^application\/pdf/)
    assert.equal(lookups, 1, 'late positive metadata is used by the next request')
    const head = await read(base, object, { method: 'HEAD' })
    assert.equal(head.body.length, 0)
    assert.equal(Number(head.response.headers.get('content-length')), bytes.length)
    const range = await read(base, object, { headers: { Range: 'bytes=4-19' } })
    assert.equal(range.response.status, 206)
    assert.deepEqual(range.body, bytes.subarray(4, 20))
    const missing = await read(base, 'doesNotExist')
    assert.equal(missing.response.status, 404)
    assert.equal((await fetch(`${base}/not-cdn`)).status, 404)
    const traversal = await new Promise((resolve, reject) => {
      const req = http.get(`${base}/`, { path: '/cdn/../../TEST-public-boundary.txt' }, res => {
        res.resume(); res.on('end', () => resolve(res.statusCode))
      })
      req.on('error', reject)
    })
    assert.equal(traversal, 400)
  })

  let sent = 0
  const disconnected = load(async () => ({ listOutputs: async () => ({ outputs: [] }) }))
  await disconnected({ path: `/cdn/${object}`, destroyed: true }, {
    setHeader: () => { throw new Error('disconnected response must not be modified') },
    sendFile: () => { sent++ }
  }, () => { throw new Error('existing object should not fall through') })
  assert.equal(sent, 0)
  console.log('CDN stored-byte availability, coalescing, concurrency, late metadata, HEAD/Range and read-boundary checks passed')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
  .finally(() => fs.rmSync(root, { recursive: true, force: true }))
