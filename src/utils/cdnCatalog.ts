import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'

export interface ObjectEntry {
  objectID: string
  attempt: string
  sha256: string
  bytes: number
  modifiedMs: number
}

export interface Index {
  find: (objectID: string) => Promise<ObjectEntry | undefined>
  insert: (entry: ObjectEntry) => Promise<void>
}

export interface Objects {
  put: (entry: ObjectEntry, bytes: Buffer) => Promise<void>
  open: (entry: ObjectEntry, range?: ByteRange) => Promise<Readable>
}

export interface ByteRange { first: number, last: number }

const validateID = (id: string): void => {
  if (!/^[1-9A-HJ-NP-Za-km-z]{21,22}$/.test(id)) throw new Error('Invalid object ID')
}

function validate (id: string, entry: ObjectEntry): void {
  if (entry.objectID !== id || !/^[0-9a-f]{64}$/.test(entry.attempt) ||
      !/^[0-9a-f]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 1 || entry.bytes > 2 ** 31 ||
      !Number.isSafeInteger(entry.modifiedMs) || entry.modifiedMs < 0) {
    throw new Error('Invalid object catalog entry')
  }
}

function duplicate (): Error {
  return Object.assign(new Error('File exists'), { code: 'EEXIST' })
}

export async function checkBytes (source: Readable, entry: ObjectEntry): Promise<void> {
  const digest = createHash('sha256')
  let size = 0
  for await (const chunk of source) {
    digest.update(chunk)
    size += chunk.length
    if (size > entry.bytes) throw new Error('Unexpected object size')
  }
  if (size !== entry.bytes || digest.digest('hex') !== entry.sha256) {
    throw new Error('Object integrity check failed')
  }
}

/**
 * The advertisement and authorization stay with the caller. The catalog
 * insert is the only publication point. Each attempt writes a private,
 * unguessable key and never touches a competing writer's bytes.
 */
export class CdnCatalog {
  constructor (private index: Index, private objects: Objects) {}

  async find (id: string): Promise<ObjectEntry | undefined> {
    validateID(id)
    const result = await this.index.find(id)
    if (result) validate(id, result)
    return result
  }

  async create (id: string, bytes: Buffer, modifiedMs = Date.now()): Promise<ObjectEntry> {
    if (await this.find(id)) throw duplicate()
    const entry = {
      objectID: id,
      attempt: randomBytes(32).toString('hex'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      modifiedMs
    }
    validate(id, entry)
    await this.objects.put(entry, bytes)
    await checkBytes(await this.objects.open(entry), entry)
    try {
      await this.index.insert(entry)
    } catch (err) {
      // An interrupted commit can have succeeded. Only this exact claim
      // can recover success. Do not retry or delete on an ambiguous result.
      const stored = await this.find(id)
      if (stored == null) throw err
      if (stored.attempt !== entry.attempt) throw duplicate()
      if (stored.sha256 !== entry.sha256 || stored.bytes !== entry.bytes ||
          stored.modifiedMs !== entry.modifiedMs) throw new Error('Conflicting committed claim')
    }
    return entry
  }

  async open (id: string, range?: ByteRange): Promise<{ entry: ObjectEntry, body: Readable } | undefined> {
    const entry = await this.find(id)
    if (!entry) return undefined
    if (range && (!Number.isSafeInteger(range.first) || !Number.isSafeInteger(range.last) ||
                  range.first < 0 || range.first > range.last || range.last >= entry.bytes)) {
      throw new RangeError('Unsatisfiable object range')
    }
    return { entry, body: await this.objects.open(entry, range) }
  }
}

/** Use an application-only pool on the writer service with autocommit enabled. */
export function mysqlIndex (pool: Pool): Index {
  return {
    async find (id) {
      validateID(id)
      const conn = await pool.getConnection()
      try {
        await conn.query('SET SESSION wsrep_sync_wait=1')
        const [rows] = await conn.execute<RowDataPacket[]>(
          'SELECT object_id, attempt, sha256, byte_count, modified_ms FROM cdn_objects WHERE object_id = ?', [id])
        if (!rows.length) return undefined
        const r = rows[0]
        const record = { objectID: r.object_id, attempt: r.attempt, sha256: r.sha256,
          bytes: Number(r.byte_count), modifiedMs: Number(r.modified_ms) }
        validate(id, record)
        return record
      } finally {
        conn.release()
      }
    },
    async insert (entry) {
      validateID(entry.objectID)
      validate(entry.objectID, entry)
      await pool.execute(
        'INSERT INTO cdn_objects (object_id, attempt, sha256, byte_count, modified_ms) VALUES (?,?,?,?,?)',
        [entry.objectID, entry.attempt, entry.sha256, entry.bytes, entry.modifiedMs])
    }
  }
}

/** Use a private path-style client scoped to a single application bucket. */
export function garageObjects (client: S3Client, bucket: string): Objects {
  const target = (entry: ObjectEntry) => ({ Bucket: bucket, Key: 'bytes/v1/' + entry.attempt })
  return {
    async put (entry, bytes) {
      await client.send(new PutObjectCommand({
        ...target(entry), Body: bytes, ContentLength: entry.bytes,
        ContentType: 'application/octet-stream', Metadata: { sha256: entry.sha256 }
      }))
    },
    async open (entry, range) {
      const result = await client.send(new GetObjectCommand({
        ...target(entry), Range: range && 'bytes=' + range.first + '-' + range.last
      }))
      const count = range ? range.last - range.first + 1 : entry.bytes
      const expectedRange = range && 'bytes ' + range.first + '-' + range.last + '/' + entry.bytes
      if (!(result.Body instanceof Readable)) throw new Error('Missing object stream')
      if (result.ContentLength !== count || result.Metadata?.sha256 !== entry.sha256 ||
          result.ContentRange !== expectedRange || result.$metadata.httpStatusCode !== (range ? 206 : 200)) {
        result.Body.destroy()
        throw new Error('Invalid object response')
      }
      return result.Body
    }
  }
}

/**
 * Backfill one previously verified immutable file. Always compare a prior
 * publication against the manifest and re-read its private bytes. An
 * interrupted run can resume without publishing an advertisement.
 */
export async function importVerified (catalog: CdnCatalog, item: {
  objectID: string
  sha256: string
  modifiedMs: number
  bytes: number
}, buffer: Buffer): Promise<void> {
  validateID(item.objectID)
  if (item.bytes !== buffer.length || createHash('sha256').update(buffer).digest('hex') !== item.sha256) {
    throw new Error('Source differs from verified manifest')
  }
  try {
    await catalog.create(item.objectID, buffer, item.modifiedMs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  const saved = await catalog.open(item.objectID)
  if (!saved) throw new Error('Missing catalog entry after import')
  if (saved.entry.sha256 !== item.sha256 || saved.entry.bytes !== item.bytes ||
      saved.entry.modifiedMs !== item.modifiedMs) {
    saved.body.destroy()
    throw new Error('Legacy object differs from published entry')
  }
  await checkBytes(saved.body, saved.entry)
}
