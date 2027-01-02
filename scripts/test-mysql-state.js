// CI creates a brand-new socket-only server under a private temp directory.
// Never load .env or use a configured service host, user or database.
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { readFileSync, statSync } = require('node:fs')
const path = require('node:path')
const knex = require('knex')
const mysql = require('mysql2/promise')

async function run () {
  const { GITHUB_ACTIONS, RUNNER_TEMP, UHRP_MYSQL_FIXTURE: dir } = process.env
  assert.equal(GITHUB_ACTIONS, 'true', 'requires an isolated Actions runner')
  assert.equal(path.dirname(dir), RUNNER_TEMP)
  assert.match(path.basename(dir), /^uhrp-mysql\.[A-Za-z0-9]{8}$/)
  assert.equal(statSync(dir).mode & 0o077, 0)
  const socketPath = path.join(dir, 'mysql.sock')
  assert.ok(statSync(socketPath).isSocket())

  const { protocolStores, verifyProtocolSchema } = require('../out/utils/protocolState')
  const sql = readFileSync(path.join(__dirname, '../migrations/001-protocol-state.sql'), 'utf8')
  const setup = await mysql.createConnection({ socketPath, user: 'root', multipleStatements: true })
  const connection = {
    socketPath,
    database: 'uhrp_fixture',
    user: 'uhrp_test',
    password: randomBytes(32).toString('hex')
  }
  const pools = [1, 2].map(() => knex({ client: 'mysql2', connection, pool: { min: 0, max: 2 } }))
  const [a, b] = pools
  try {
    await setup.query('CREATE DATABASE uhrp_fixture; USE uhrp_fixture;')
    await setup.query(sql)
    await setup.query("CREATE USER 'uhrp_test'@'localhost' IDENTIFIED BY ?", [connection.password])
    await setup.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON uhrp_fixture.auth_sessions TO 'uhrp_test'@'localhost';
      GRANT SELECT, INSERT, DELETE ON uhrp_fixture.auth_message_nonces TO 'uhrp_test'@'localhost';
      GRANT SELECT, INSERT, DELETE ON uhrp_fixture.storage_price_quotes TO 'uhrp_test'@'localhost';
      GRANT SELECT, INSERT ON uhrp_fixture.payment_replays TO 'uhrp_test'@'localhost';
    `)
    await Promise.all(pools.map(verifyProtocolSchema))
    const [left, right] = pools.map(protocolStores)
    const s1 = left.sessionManager
    const s2 = right.sessionManager
    const session = {
      sessionNonce: 'A'.repeat(64),
      peerNonce: 'B'.repeat(64),
      peerIdentityKey: '02' + 'ac'.repeat(32),
      isAuthenticated: false,
      lastUpdate: Date.now()
    }
    const { sessionNonce, peerIdentityKey } = session
    const message = 'X'.repeat(64)
    assert.equal(await s1.claimInitialRequestNonce(peerIdentityKey, message), true)
    assert.equal(await s2.claimInitialRequestNonce(peerIdentityKey, message), false)
    await s1.addSession(session)
    assert.equal((await s2.getSession(sessionNonce)).peerIdentityKey, peerIdentityKey)
    await s2.updateSession({ ...session, isAuthenticated: true, lastUpdate: session.lastUpdate + 1 })
    await s1.updateSession(session)
    assert.equal((await s1.getSession(peerIdentityKey)).isAuthenticated, true)
    assert.deepEqual((await Promise.all([s1, s2].map(s => s.claimMessageNonce(sessionNonce, message)))).sort(), [false, true])
    assert.equal(await s1.claimMessageNonce(sessionNonce, message.toLowerCase()), true)

    const txid = 'bd'.repeat(32)
    const claimed = await Promise.all([left, right].map(p => p.replayStore.claim(txid)))
    assert.deepEqual(claimed.sort(), [false, true])
    // Reapplying the migration must preserve all three kinds of durable state.
    const key = '54'.repeat(32)
    await left.priceQuotes.issue(key, 17)
    await setup.query(sql)
    await verifyProtocolSchema(b)
    const prices = await Promise.all([left, right].map(p => p.priceQuotes.redeem(key)))
    assert.deepEqual(prices.sort(), [17, undefined])
    await right.priceQuotes.issue(key, 22)
    await setup.query('UPDATE storage_price_quotes SET expiresAt = 0 WHERE quoteKey = ?', [key])
    assert.equal(await left.priceQuotes.redeem(key), undefined)
    assert.equal(await s2.claimMessageNonce(sessionNonce, message), false)
    await s2.removeSession(await s1.getSession(sessionNonce))
    assert.equal(await s1.hasSession(sessionNonce), false)
    await s1.pruneExpiredSessions()
    assert.equal(await right.replayStore.claim(txid), false)
    assert.equal((await b('payment_replays').where({ transactionId: txid }).first()).expiresAt, null)

    await require('./test-sdk4-client')(left, right)
    assert.equal((await b('payment_replays').whereNot({ transactionId: txid })).length, 2)
    assert.ok(await a('auth_sessions').where({ isAuthenticated: true }).first())
    await setup.query('ALTER TABLE auth_message_nonces MODIFY messageNonce VARCHAR(64) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL')
    await assert.rejects(verifyProtocolSchema(a), /Invalid protocol primary key/)
    console.log('MySQL migration, replica continuity and durable payment claims passed')
  } finally {
    await Promise.all([...pools.map(p => p.destroy()), setup.end()])
  }
}

run().catch(error => {
  console.error(error.sql ? error.code : error)
  process.exitCode = 1
})
