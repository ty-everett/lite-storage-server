import 'dotenv/config'
import { createApp } from './app'
import { getWallet } from './utils/walletSingleton'
import { primeAdvertisementMimeCache } from './utils/mimeTypeMiddleware'
import { gracefulHttpShutdown } from './utils/gracefulHttpShutdown'
import { openProtocolState } from './utils/protocolState'

async function start () {
  const port = process.env.HTTP_PORT || 8080
  const state = await openProtocolState()
  const wallet = await getWallet()
  // Existing extensionless objects must survive a slow per-request metadata provider.
  console.log('CDN advertisement inventory ready', await primeAdvertisementMimeCache(wallet))
  let draining = false
  const app = createApp(wallet, state, () => draining)
  const server = app.listen(port, () => console.log('UHRP Storage Server listening on port', port))

  process.on('SIGUSR2', () => { draining = true })
  process.once('SIGTERM', () => {
    draining = true
    gracefulHttpShutdown(server).then(state.close).then(() => process.exit(0)).catch(() => {
      console.error('HTTP shutdown failed')
      process.exit(1)
    })
  })
}

start().catch(() => {
  console.error('Storage startup failed. Check protocol database configuration, migration and wallet availability.')
  process.exit(1)
})
