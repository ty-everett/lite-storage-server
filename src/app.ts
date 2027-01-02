import express, { ErrorRequestHandler } from 'express'
import bodyParser from 'body-parser'
import { createHash } from 'node:crypto'
import type { WalletInterface } from '@bsv/sdk'
import { createAuthMiddleware, guardAuthenticatedResponse, type AuthMiddlewareOptions } from '@bsv/auth-express-middleware'
import { createPaymentMiddleware, type PaymentRequest, type PaymentReplayStore } from '@bsv/payment-express-middleware'
import routes from './routes'
import getPriceForFile, { validSize, validMinutes } from './utils/getPriceForFile'
import { getMetadata } from './utils/getMetadata'
import { cdnMimeTypeMiddleware } from './utils/mimeTypeMiddleware'
import { isAuthMiddlewarePath, isPaymentMiddlewarePath } from './utils/requestBoundary'
import { type PriceQuotes } from './utils/protocolState'
import path from 'path'
import fs from 'fs'

interface ProtocolState {
  sessionManager?: AuthMiddlewareOptions['sessionManager']
  replayStore?: PaymentReplayStore
  priceQuotes: PriceQuotes
}

// StorageUploader echoes the unique BRC-105 derivation prefix in both payment
// transports. Keep only its digest bound to the authenticated customer and
// request. The payment middleware still verifies the proof and amount itself.
function challengeKey (prefix: unknown, terms: unknown[]): string {
  if (typeof prefix !== 'string' || !prefix) throw new Error('Missing payment challenge')
  return createHash('sha256').update(JSON.stringify([prefix, ...terms])).digest('hex')
}

async function readPayment (req: PaymentRequest): Promise<string | undefined> {
  const media = req.headers['content-type']
  if (!media || !/^multipart\/form-data\s*(?:;|$)/i.test(media)) return req.get('x-bsv-payment')
  // Middleware restores the inner body before pricing, so keep the envelope
  // separate. Auth has already verified and bounded these exact bytes.
  const entries = await new Response(Buffer.from(req.rawBody!), { headers: { 'content-type': media } }).formData()
  const payments = entries.getAll('x-bsv-payment')
  if (payments.length !== 1) throw new Error('Expected one payment')
  return typeof payments[0] === 'string' ? payments[0] : payments[0].text()
}

async function calculateRequestPrice (req: PaymentRequest, quotes: PriceQuotes): Promise<number> {
  // Multipart payloads have been authenticated and decoded before pricing.
  // Neither paid handler accepts a zero receipt.
  const { fileSize, retentionPeriod, uhrpUrl, additionalMinutes, limit, offset } = req.body ?? {}
  if (req.method !== 'POST') return 0
  const res = req.res!
  const identity = req.auth?.identityKey
  if (typeof identity !== 'string') throw new Error('Missing uploader identity')
  const terms: unknown[] = [identity, req.path]
  let size, minutes
  if (req.path === '/upload' && validSize(fileSize) && validMinutes(retentionPeriod)) {
    size = fileSize
    minutes = retentionPeriod
  } else if (req.path === '/renew' && typeof uhrpUrl === 'string' && uhrpUrl && validMinutes(additionalMinutes, 1)) {
    const metadata = await getMetadata(uhrpUrl, identity, limit, offset, true)
    res.locals.renewal = metadata
    terms.push(uhrpUrl, metadata.out.outpoint)
    size = Number(metadata.size)
    minutes = additionalMinutes
  } else {
    return 0
  }
  terms.push(size, minutes)
  const payment = res.locals.envelope
  if (payment !== undefined) {
    const key = challengeKey(JSON.parse(payment).derivationPrefix, terms)
    const amount = await quotes.redeem(key)
    if (amount === undefined) {
      res.locals.staleQuote = true
      return 0
    }
    return amount
  }

  const amount = await getPriceForFile({ fileSize: size, retentionPeriod: minutes })
  guardAuthenticatedResponse(res, async (reply, enqueue, signal) => {
    if (reply.statusCode === 402) {
      try {
        if (signal.aborted) return
        const key = challengeKey(reply.headers['x-bsv-payment-derivation-prefix'], terms)
        await quotes.issue(key, amount)
      } catch {
        return {
          statusCode: 503,
          headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-expose-headers': '*' },
          body: Buffer.from(JSON.stringify({ status: 'error', code: 'ERR_PRICE_UNAVAILABLE' }))
        }
      }
    }
    if (!signal.aborted) enqueue()
  })
  return amount
}

export function createApp (wallet: WalletInterface, state: ProtocolState, isDraining = () => false) {
  const app = express()
  // Match the exact paths used by the auth and payment middleware.
  app.enable('strict routing')
  app.enable('case sensitive routing')
  const cdnRoot = path.resolve('public/cdn')
  app.get('/healthz', (_req, res) => {
    const ready = !isDraining() && fs.existsSync(cdnRoot)
    res.status(ready ? 200 : 503).json({ ready })
  })
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*')
    res.header('Access-Control-Allow-Headers', '*')
    res.header('Access-Control-Allow-Methods', '*')
    res.header('Access-Control-Expose-Headers', '*')
    res.header('Access-Control-Allow-Private-Network', 'true')
    if (req.method === 'OPTIONS') res.sendStatus(200)
    else next()
  })
  app.use(cdnMimeTypeMiddleware)
  app.use(express.static(path.join(__dirname, '../public')))

  // Only signed PUTs and bounded, stateless price estimates are public.
  app.put('/put', bodyParser.raw({ type: '*/*', limit: '2gb' }), routes.preAuth.put.handle)
  app.post('/quote', bodyParser.json({ limit: '4kb', inflate: false }), routes.preAuth.quote.handle)

  const auth = createAuthMiddleware({ wallet, captureRawBody: true, sessionManager: state.sessionManager })
  const payment = createPaymentMiddleware({
    wallet,
    replayStore: state.replayStore,
    enableMultipart: true,
    calculateRequestPrice: req => calculateRequestPrice(req, state.priceQuotes)
  })
  const paths = new Set(routes.postAuth.map(route => route.path))
  app.use((req, res, next) => {
    if (!isAuthMiddlewarePath(req.path, paths)) return next()
    void auth(req, res, next)
  })
  app.use((req, res, next) => {
    if (!isPaymentMiddlewarePath(req.path, paths)) return next()
    readPayment(req).then(envelope => {
      res.locals.envelope = envelope
      return payment(req, res, err => {
        if (err) return next(err)
        if (res.locals.staleQuote) {
          return res.status(409).json({
            status: 'error', code: 'ERR_PRICE_UNKNOWN',
            description: 'Payment quote expired, already used or mismatched. Check the original payment before retrying.'
          })
        }
        next()
      })
    }).catch(() => res.status(400).json({ status: 'error', code: 'ERR_INVALID_PAYMENT' }))
  })
  for (const route of routes.postAuth) {
    app[route.type as 'get' | 'post'](route.path, route.handle)
  }
  app.use((_req, res) => {
    res.status(404).json({ status: 'error', code: 'ERR_ROUTE_NOT_FOUND', description: 'Route not found.' })
  })
  const reportError: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err)
    const status = [400, 413, 415].includes(err.status) ? err.status : 500
    res.status(status).json({ status: 'error', code: status === 500 ? 'ERR_INTERNAL' : 'ERR_INVALID_REQUEST' })
  }
  app.use(reportError)
  return app
}
