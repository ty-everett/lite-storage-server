const assert = require('node:assert/strict')
const { Readable } = require('node:stream')
const { CdnCatalog, mysqlIndex, garageObjects, checkBytes, importVerified } = require('../out/utils/cdnCatalog')
const id = 'A'.repeat(22)
function fixture () {
  const map = new Map()
  const data = new Map()
  const index = {
    async find (key) { return map.get(key) },
    async insert (row) {
      if (map.has(row.objectID)) throw new Error('duplicate')
      map.set(row.objectID, { ...row })
    }
  }
  const objects = {
    async put (row, buffer) {
      assert.equal(data.has(row.attempt), false)
      data.set(row.attempt, Buffer.from(buffer))
    },
    async open (row, range) {
      const buf = data.get(row.attempt)
      return Readable.from(range ? buf.subarray(range.first, range.last + 1) : buf)
    }
  }
  return { index, objects, catalog: new CdnCatalog(index, objects), map, data }
}

async function collect (stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

async function main () {
  const f = fixture()
  const buffers = ['first text', 'other bytes', 'another competitor'].map(s => Buffer.from(s))
  assert.equal(await f.catalog.open(id), undefined)
  const results = await Promise.allSettled(buffers.map(b => f.catalog.create(id, b, 123)))
  const winner = results.findIndex(x => x.status === 'fulfilled')
  assert.ok(winner >= 0)
  assert.equal(results.filter(x => x.status === 'rejected' && x.reason.code === 'EEXIST').length, 2)
  assert.equal(f.data.size, 3)
  const read = await f.catalog.open(id)
  assert.equal(read.entry.modifiedMs, 123)
  assert.deepEqual(await collect(read.body), buffers[winner])
  const slice = await f.catalog.open(id, { first: 1, last: 4 })
  assert.deepEqual(await collect(slice.body), buffers[winner].subarray(1, 5))
  for (const range of [{ first: -1, last: 4 }, { first: 2, last: 1 }, { first: 1, last: read.entry.bytes }]) {
    await assert.rejects(f.catalog.open(id, range), RangeError)
  }
  await assert.rejects(f.catalog.create(id, buffers[0]), { code: 'EEXIST' })
  await assert.rejects(f.catalog.create('../' + id, buffers[0]), /Invalid object/)
  await assert.rejects(f.catalog.create(id.toLowerCase(), Buffer.alloc(0)), /Invalid object/)
  assert.equal(f.data.size, 3)
  await f.catalog.create(id.toLowerCase(), buffers[1])
  assert.equal(f.map.size, 2)

  const ambiguous = fixture()
  const save = ambiguous.index.insert
  ambiguous.index.insert = async row => { await save(row); throw new Error('lost ack') }
  const recovered = await ambiguous.catalog.create(id, buffers[0])
  assert.deepEqual(recovered, ambiguous.map.get(id))
  const absent = fixture()
  absent.index.insert = async () => { throw new Error('connection lost') }
  await assert.rejects(absent.catalog.create(id, buffers[0]), /connection lost/)
  assert.equal(absent.data.size, 1)
  assert.equal(await absent.catalog.find(id), undefined)
  const broken = fixture()
  broken.objects.open = async () => Readable.from(Buffer.from('changed'))
  await assert.rejects(broken.catalog.create(id, buffers[0]), /integrity/)
  assert.equal(broken.map.size, 0)
  broken.objects.put = async () => { throw new Error('incomplete') }
  await assert.rejects(broken.catalog.create(id, buffers[0]), /incomplete/)
  assert.equal(broken.map.size, 0)
  await assert.rejects(checkBytes(Readable.from(Buffer.alloc(recovered.bytes + 1)), recovered), /size/)

  const imported = fixture()
  await importVerified(imported.catalog, recovered, buffers[0])
  await importVerified(imported.catalog, recovered, buffers[0])
  assert.equal(imported.data.size, 1)
  await assert.rejects(importVerified(imported.catalog, recovered, buffers[1]), /Source differs/)
  await assert.rejects(importVerified(imported.catalog, { ...recovered, modifiedMs: 1 }, buffers[0]), /differs from published/)
  imported.data.set(imported.map.get(id).attempt, Buffer.alloc(recovered.bytes))
  await assert.rejects(importVerified(imported.catalog, recovered, buffers[0]), /integrity/)

  const db = mysqlIndex({
    async getConnection () {
      return {
        async query (s) { assert.match(s, /wsrep_sync_wait=1/) },
        async execute (s, params) {
          assert.match(s, /WHERE object_id = \?/)
          assert.deepEqual(params, [id])
          return [[{ object_id: id, attempt: recovered.attempt, sha256: recovered.sha256,
            byte_count: String(recovered.bytes), modified_ms: String(recovered.modifiedMs) }]]
        },
        release () {}
      }
    },
    async execute (s, params) {
      assert.match(s, /^INSERT INTO cdn_objects/)
      assert.doesNotMatch(s, /UPDATE/)
      assert.deepEqual(params, [id, recovered.attempt, recovered.sha256, recovered.bytes, recovered.modifiedMs])
    }
  })
  await db.insert(recovered)
  assert.deepEqual(await db.find(id), recovered)
  let wrong = false
  const blobs = garageObjects({
    async send ({ input }) {
      assert.equal(input.Key, 'bytes/v1/' + recovered.attempt)
      assert.equal(input.Bucket, 'synthetic')
      if (input.Body) {
        assert.deepEqual(input.Body, buffers[0])
        return {}
      }
      assert.equal(input.Range, 'bytes=0-1')
      return { Body: Readable.from(buffers[0].subarray(0, 2)), Metadata: { sha256: recovered.sha256 },
        ContentRange: 'bytes 0-1/' + recovered.bytes, ContentLength: 2, $metadata: { httpStatusCode: wrong ? 200 : 206 } }
    }
  }, 'synthetic')
  await blobs.put(recovered, buffers[0])
  const range = { first: 0, last: 1 }
  assert.deepEqual(await collect(await blobs.open(recovered, range)), buffers[0].subarray(0, 2))
  wrong = true
  await assert.rejects(blobs.open(recovered, range), /Invalid object response/)
  console.log('catalog creation, races, ambiguous commit, corruption and range tests passed')
}

main().catch(err => { console.error(err); process.exitCode = 1 })
