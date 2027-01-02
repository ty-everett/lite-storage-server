import knex, { Knex } from 'knex'
import { KnexPaymentReplayStore, KnexSessionManager } from '@bsv/wallet-toolbox'

const tables = {
  auth_sessions: {
    columns: ['sessionNonce', 'peerNonce', 'peerIdentityKey', 'isAuthenticated', 'lastUpdate', 'certificatesRequired', 'certificatesValidated', 'expiresAt'],
    key: ['sessionNonce']
  },
  auth_message_nonces: {
    columns: ['sessionNonce', 'messageNonce', 'expiresAt'],
    key: ['sessionNonce', 'messageNonce']
  },
  storage_price_quotes: {
    columns: ['quoteKey', 'satoshis', 'expiresAt'],
    key: ['quoteKey']
  },
  payment_replays: {
    columns: ['transactionId', 'createdAt', 'expiresAt'],
    key: ['transactionId']
  }
}

// Migrations are separate from the service. Read-only startup checks protect
// against missing tables, partial installs or case-insensitive nonce keys.
export async function verifyProtocolSchema (db: Knex): Promise<void> {
  for (const [table, { columns, key }] of Object.entries(tables)) {
    await db(table).select(columns).limit(0)
    const primary = await db('information_schema.COLUMNS')
      .select('COLUMN_NAME', 'COLLATION_NAME')
      .where({ TABLE_SCHEMA: db.raw('DATABASE()'), TABLE_NAME: table, COLUMN_KEY: 'PRI' })
      .orderBy('ORDINAL_POSITION')
    if (primary.length !== key.length || primary.some((c, i) =>
      c.COLUMN_NAME !== key[i] || c.COLLATION_NAME !== 'ascii_bin')) {
      throw new Error('Invalid protocol primary key')
    }
  }
}

const quoteTTL = 10 * 60 * 1000

export interface PriceQuotes {
  issue: (quoteKey: string, satoshis: number) => Promise<void>
  redeem: (quoteKey: string) => Promise<number | undefined>
}

// A single local process can test both transports without a database.
export function localPriceQuotes (): PriceQuotes {
  const quotes = new Map<string, { satoshis: number, expiresAt: number }>()
  return {
    async issue (key, satoshis) {
      const now = Date.now()
      for (const [k, quote] of quotes) {
        if (quote.expiresAt > now) break
        quotes.delete(k)
      }
      if (quotes.size >= 10000 || quotes.has(key)) throw new Error('Quote unavailable')
      quotes.set(key, { satoshis, expiresAt: now + quoteTTL })
    },
    async redeem (key) {
      const quote = quotes.get(key)
      quotes.delete(key)
      if (quote && quote.expiresAt > Date.now()) return quote.satoshis
    }
  }
}

export function protocolStores (db: Knex) {
  const priceQuotes: PriceQuotes = {
    async issue (quoteKey, satoshis) {
      await db('storage_price_quotes').insert({ quoteKey, satoshis, expiresAt: Date.now() + quoteTTL })
    },
    async redeem (quoteKey) {
      const row = db('storage_price_quotes').where({ quoteKey })
      const quote = await row.clone().first('satoshis')
      // Concurrent replicas can read the same offer, but only one can claim it.
      if (quote && await row.where('expiresAt', '>', Date.now()).delete() === 1) {
        return Number(quote.satoshis)
      }
    }
  }
  return {
    priceQuotes,
    sessionManager: new KnexSessionManager(db),
    // Keep each payment claim even when the corresponding auth session expires.
    replayStore: new KnexPaymentReplayStore(db, -1)
  }
}

export async function openProtocolState () {
  const env = process.env
  const fields = ['HOST', 'PORT', 'USER', 'PASSWORD', 'NAME', 'CA'].map(suffix => 'UHRP_DB_' + suffix)
  if (env.NODE_ENV !== 'production' && fields.every(name => env[name] === undefined)) {
    return { priceQuotes: localPriceQuotes(), close: async () => {} }
  }
  const port = Number(env.UHRP_DB_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || fields.some(name => !env[name]?.trim())) {
    throw new Error('Incomplete shared protocol database configuration')
  }
  const ssl = { ca: env.UHRP_DB_CA, rejectUnauthorized: true, verifyIdentity: true }
  const db = knex({
    client: 'mysql2',
    connection: {
      host: env.UHRP_DB_HOST,
      port,
      user: env.UHRP_DB_USER,
      password: env.UHRP_DB_PASSWORD,
      database: env.UHRP_DB_NAME,
      ssl,
      connectTimeout: 5000
    },
    pool: { min: 0, max: 6 },
    acquireConnectionTimeout: 10000,
    compileSqlOnError: false
  })
  try {
    await verifyProtocolSchema(db)
    const stores = protocolStores(db)
    let pruning = false
    const timer = setInterval(async () => {
      if (pruning) return
      pruning = true
      try {
        await stores.sessionManager.pruneExpiredSessions()
        await db('storage_price_quotes').where('expiresAt', '<=', Date.now()).delete()
      } catch {
        console.error('Could not prune expired authentication sessions and prices')
      } finally {
        pruning = false
      }
    }, 15 * 60 * 1000)
    timer.unref()
    return {
      db,
      ...stores,
      close: async () => {
        clearInterval(timer)
        await db.destroy()
      }
    }
  } catch {
    await db.destroy()
    throw new Error('Shared protocol database unavailable or missing migration')
  }
}
