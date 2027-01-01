import { Request, Response, NextFunction } from 'express'
import path from 'path'
import fs from 'fs'
import { getWallet } from './walletSingleton'
import { Utils } from '@bsv/sdk'

interface MimeEntry {
  mimeType: string
  expiryTime: number
  cachedAt: number
  fileIdentity: string
}
const mimeTypeCache = new Map<string, MimeEntry>()
const CACHE_TTL = 5 * 60 * 1000
const MIME_LOOKUP_BUDGET_MS = 200
const MAX_PENDING_MIME_LOOKUPS = 32
const pendingMimeLookups = new Map<string, Promise<string | null>>()
const cdnRoot = path.resolve(__dirname, '../../public/cdn')

function objectPath(objectIdentifier: string): string | undefined {
  const filePath = path.resolve(cdnRoot, objectIdentifier)
  if (path.dirname(filePath) !== cdnRoot || objectIdentifier !== path.basename(objectIdentifier) || objectIdentifier.includes('\\')) return
  return filePath
}

function fileIdentity(objectIdentifier: string, expectedSize?: number): string | undefined {
  const filePath = objectPath(objectIdentifier)
  if (!filePath) return
  try {
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink() || (expectedSize !== undefined && expectedSize !== stat.size)) return
    return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
  } catch { return }
}

// Only the existing advertisement supplies a non-guessable MIME type (JS/CSS,
// fonts, etc.). Bind it to this exact local file and its unexpired advertisement.
export function rememberAdvertisementMime(objectIdentifier: string, mimeType: string, expiryTime: number, size?: number): void {
  if (!mimeType || /[\r\n]/.test(mimeType) || !Number.isFinite(expiryTime) || expiryTime <= Date.now() / 1000) return
  const identity = fileIdentity(objectIdentifier, size)
  if (!identity) return
  const previous = mimeTypeCache.get(objectIdentifier)
  if (previous && previous.fileIdentity === identity && previous.expiryTime > expiryTime) return
  mimeTypeCache.set(objectIdentifier, { mimeType, expiryTime, cachedAt: Date.now(), fileIdentity: identity })
}

function cachedEntry(objectIdentifier: string): MimeEntry | undefined {
  const entry = mimeTypeCache.get(objectIdentifier)
  if (!entry) return
  if (entry.expiryTime <= Date.now() / 1000 || entry.fileIdentity !== fileIdentity(objectIdentifier)) {
    mimeTypeCache.delete(objectIdentifier)
    return
  }
  return entry
}

function readAdvertisement(tags: string[] | undefined): { mimeType: string, expiryTime: number, size?: number } | undefined {
  const mimeType = tags?.find(t => t.startsWith('content_type_'))?.substring('content_type_'.length)
  const expiry = tags?.find(t => t.startsWith('expiry_time_'))?.substring('expiry_time_'.length)
  const sizeTag = tags?.find(t => t.startsWith('size_'))?.substring('size_'.length)
  const expiryTime = Number(expiry)
  const size = sizeTag === undefined ? undefined : Number(sizeTag)
  if (!mimeType || /[\r\n]/.test(mimeType) || !Number.isFinite(expiryTime) || expiryTime <= Date.now() / 1000 ||
      (size !== undefined && (!Number.isSafeInteger(size) || size < 0))) return
  return { mimeType, expiryTime, size }
}

/** Prime the existing memory cache before accepting public requests. */
export async function primeAdvertisementMimeCache(wallet: Awaited<ReturnType<typeof getWallet>>): Promise<{ pages: number, outputs: number, cachedFiles: number }> {
  const deadline = Date.now() + 30000
  const seen = new Set<string>()
  let count = 0
  let expectedTotal: number | undefined
  for (let page = 0; page < 100; page++) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const result = await Promise.race([
      wallet.listOutputs({ basket: 'uhrp advertisements', includeTags: true, limit: 500, offset: page * 500 }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('CDN advertisement inventory exceeded its startup deadline')), Math.max(1, deadline - Date.now()))
      })
    ]).finally(() => clearTimeout(timer))
    if (!Array.isArray(result.outputs) || result.outputs.length > 500) throw new Error('Invalid CDN advertisement inventory page')
    if (result.totalOutputs !== undefined) {
      if (!Number.isSafeInteger(result.totalOutputs) || result.totalOutputs < 0 ||
          (expectedTotal !== undefined && result.totalOutputs !== expectedTotal)) throw new Error('CDN advertisement inventory changed during startup')
      expectedTotal = result.totalOutputs
    }
    for (const output of result.outputs) {
      if (!output.outpoint || seen.has(output.outpoint)) throw new Error('CDN advertisement inventory repeated an outpoint')
      seen.add(output.outpoint)
      const encodedId = output.tags?.find(t => t.startsWith('object_identifier_'))?.substring('object_identifier_'.length)
      const ad = readAdvertisement(output.tags)
      if (!ad || !encodedId || !/^(?:[a-f0-9]{2})+$/i.test(encodedId)) continue
      const objectIdentifier = Buffer.from(encodedId, 'hex').toString('utf8')
      if (Buffer.from(objectIdentifier, 'utf8').toString('hex') !== encodedId.toLowerCase()) continue
      rememberAdvertisementMime(objectIdentifier, ad.mimeType, ad.expiryTime, ad.size)
    }
    count += result.outputs.length
    if (Date.now() >= deadline) throw new Error('CDN advertisement inventory exceeded its startup deadline')
    if (result.outputs.length < 500) {
      if (expectedTotal !== undefined && count !== expectedTotal) throw new Error('Incomplete CDN advertisement inventory')
      return { pages: page + 1, outputs: count, cachedFiles: mimeTypeCache.size }
    }
  }
  throw new Error('CDN advertisement inventory exceeded 50000 outputs; refusing a truncated cache')
}

async function lookupMimeTypeFromAdvertisement(objectIdentifier: string): Promise<string | null> {
  try {
    const wallet = await getWallet()
    const { outputs } = await wallet.listOutputs({
      basket: 'uhrp advertisements',
      tags: [`object_identifier_${Utils.toHex(Utils.toArray(objectIdentifier, 'utf8'))}`],
      tagQueryMode: 'all', includeTags: true, limit: 50
    })
    let selected: ReturnType<typeof readAdvertisement>
    for (const output of outputs) {
      const ad = readAdvertisement(output.tags)
      if (ad && (!selected || ad.expiryTime > selected.expiryTime)) selected = ad
    }
    // A concurrent upload/renewal can have published newer valid metadata after
    // this read began. An older empty view must not discard that entry.
    if (!selected) return cachedEntry(objectIdentifier)?.mimeType || null
    rememberAdvertisementMime(objectIdentifier, selected.mimeType, selected.expiryTime, selected.size)
    return cachedEntry(objectIdentifier)?.mimeType || null
  } catch (error) {
    console.error('Error fetching MIME type from advertisement:', error)
    return cachedEntry(objectIdentifier)?.mimeType || null
  }
}

function getMimeTypeFromAdvertisement(objectIdentifier: string): Promise<string | null> {
  const cached = cachedEntry(objectIdentifier)
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL) return Promise.resolve(cached.mimeType)
  // Keep one shared deadline result until the underlying RPC actually settles.
  // A hung provider therefore cannot grow unbounded RPCs, timers or listeners.
  const pending = pendingMimeLookups.get(objectIdentifier)
  if (pending) return pending.then(() => cachedEntry(objectIdentifier)?.mimeType || null)
  if (pendingMimeLookups.size >= MAX_PENDING_MIME_LOOKUPS) return Promise.resolve(cached?.mimeType || null)
  let finish!: (mimeType: string | null) => void
  const result = new Promise<string | null>(resolve => { finish = resolve })
  const deadline = setTimeout(() => finish(cachedEntry(objectIdentifier)?.mimeType || null), MIME_LOOKUP_BUDGET_MS)
  pendingMimeLookups.set(objectIdentifier, result)
  void lookupMimeTypeFromAdvertisement(objectIdentifier).then(finish).finally(() => {
    clearTimeout(deadline)
    pendingMimeLookups.delete(objectIdentifier)
  })
  return result
}

/**
 * Detect MIME type from file content using magic bytes (simple detection)
 */
function detectMimeTypeFromContent(filePath: string): string {
  try {
    // Detection uses only this prefix, regardless of the size of the CDN object.
    const prefix = Buffer.alloc(512)
    const fd = fs.openSync(filePath, 'r')
    let bytesRead = 0
    try {
      while (bytesRead < prefix.length) {
        const count = fs.readSync(fd, prefix, bytesRead, prefix.length - bytesRead, null)
        if (count === 0) break
        bytesRead += count
      }
    } finally {
      fs.closeSync(fd)
    }
    const buffer = prefix.subarray(0, bytesRead)
    const firstBytes = buffer.slice(0, 16)

    // Check for common file signatures (magic bytes)
    if (firstBytes[0] === 0xFF && firstBytes[1] === 0xD8 && firstBytes[2] === 0xFF) {
      return 'image/jpeg'
    }
    if (firstBytes[0] === 0x89 && firstBytes[1] === 0x50 && firstBytes[2] === 0x4E && firstBytes[3] === 0x47) {
      return 'image/png'
    }
    if (firstBytes[0] === 0x47 && firstBytes[1] === 0x49 && firstBytes[2] === 0x46) {
      return 'image/gif'
    }
    if (firstBytes[0] === 0x25 && firstBytes[1] === 0x50 && firstBytes[2] === 0x44 && firstBytes[3] === 0x46) {
      return 'application/pdf'
    }
    if (firstBytes[0] === 0x50 && firstBytes[1] === 0x4B) {
      return 'application/zip'
    }
    
    // Check if it's text-based content
    const textSample = buffer.slice(0, 512).toString('utf8', 0, Math.min(512, buffer.length))
    if (/^[\x20-\x7E\s]*$/.test(textSample)) {
      if (textSample.trim().startsWith('<!DOCTYPE html') || textSample.trim().startsWith('<html')) {
        return 'text/html'
      }
      if (textSample.trim().startsWith('{') || textSample.trim().startsWith('[')) {
        try {
          JSON.parse(textSample.trim())
          return 'application/json'
        } catch (e) {
          // Not valid JSON
        }
      }
      return 'text/plain'
    }

    return 'application/octet-stream'
  } catch (error) {
    return 'application/octet-stream'
  }
}

/**
 * Middleware to set correct MIME type for CDN files
 */
export const cdnMimeTypeMiddleware = async (req: Request, res: Response, next: NextFunction) => {
  // Only handle requests to /cdn/ path
  if (!req.path.startsWith('/cdn/')) {
    return next()
  }

  const objectIdentifier = req.path.substring('/cdn/'.length)
  
  // Skip if no object identifier
  if (!objectIdentifier) {
    return next()
  }

  const filePath = objectPath(objectIdentifier)
  if (!filePath) {
    res.status(400).end('Invalid CDN object path')
    return
  }
  
  // Check if file exists
  if (!fs.existsSync(filePath)) {
    return next()
  }
  if (!fileIdentity(objectIdentifier)) {
    res.status(400).end('Invalid CDN object file')
    return
  }

  try {
    // Try to get MIME type from UHRP advertisement
    let mimeType = await getMimeTypeFromAdvertisement(objectIdentifier)
    
    // If not found in advertisement, try to detect from content
    if (!mimeType || mimeType === 'application/octet-stream') {
      mimeType = detectMimeTypeFromContent(filePath)
    }

    if (req.destroyed || res.destroyed || res.writableEnded) return
    
    // Set the content type header
    res.setHeader('Content-Type', mimeType || 'application/octet-stream')
    
    // Send the file
    res.sendFile(filePath)
  } catch (error) {
    console.error('Error in CDN MIME type middleware:', error)
    next()
  }
}

export default cdnMimeTypeMiddleware
