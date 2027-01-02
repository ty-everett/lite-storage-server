# UHRP Storage Lite

UHRP Storage Lite is a minimal storage host for the
[Universal Hash Resolution Protocol (UHRP)](https://brc.dev/26). It
provides a small Express.js server that advertises hosted files on the BSV
blockchain and serves them from a local `public/cdn` directory. Pricing and
authentication are handled with the BSV SDK and payment middleware.

## How it works

- Requests are routed through Express with CORS enabled and static
  files served from the `public` directory
- Auth and payment middleware calculate the price for uploads and renewals and
  attach UHRP advertisements to the blockchain
- The `/upload` route returns a pre-signed `put` URL for file uploads and quotes
  the cost based on file size and retention period
- Pricing is determined by `getPriceForFile`, which converts retention time and
  file size into satoshis using a USD per‑GB/month rate and current BSV exchange
  rate

## Environment variables

Create a `.env` file (see `.env.example`) with the following values:

| Variable | Purpose |
| --- | --- |
| `HTTP_PORT` | Port for the HTTP server (default `8080`) |
| `HOSTING_DOMAIN` | Public domain name of the server (e.g. `storage.example.com`) |
| `SERVER_PRIVATE_KEY` | Hex-encoded private key identifying the host |
| `WALLET_STORAGE_URL` | URL for wallet storage service |
| `BSV_NETWORK` | `mainnet` or `testnet` |
| `PRICE_PER_GB_MO` | USD price per GB-month used for quoting storage |
| `MIN_HOSTING_MINUTES` | Minimum retention period for uploaded files |
| `NODE_ENV` | Set to `production` on deployed hosts |
| `UHRP_DB_HOST`, `UHRP_DB_PORT`, `UHRP_DB_NAME` | Shared MySQL endpoint, port and dedicated protocol database |
| `UHRP_DB_USER`, `UHRP_DB_PASSWORD`, `UHRP_DB_CA` | Restricted runtime user, password and raw PEM CA for verified TLS |

### Before serving traffic

Apply [001-protocol-state.sql](migrations/001-protocol-state.sql) to a dedicated
MySQL database before starting the service. Use a separate migration user.
Grant the runtime user SELECT and INSERT on all four tables, DELETE on
`auth_sessions`, `auth_message_nonces` and `storage_price_quotes`, and UPDATE
only on `auth_sessions`. The app checks the schema before listening. It never
creates tables or moves wallet data. All replicas need the same database,
wallet identity, storage provider, pricing configuration and CDN contents.
Only a single-process local development server can omit all six database
settings. Partial configuration fails startup.

Keep the old pool available during a cutover. Drain its in-flight payments and
sessions before switching authenticated traffic. A process-local server and a
shared-state server cannot honor each other's pending challenges. Keep the
new protocol database intact during rollback, including all payment claims.
Verify existing CDN reads, a new authenticated session and synthetic
upload/renewal on the target pool before routing customers to it.

### SDK upload and renewal

`POST /quote` accepts up to 4 KiB of uncompressed JSON, e.g.
`{"fileSize":1024,"retentionPeriod":1440}`. This is a public estimate, with no
account lookup or write. File size must be a positive integer up to 2 GiB and
retention must be a positive integer from the configured minimum through
69,000,000 minutes. A 30-second rate cache coalesces provider calls. If the
provider fails, the existing fallback is 30 USD per BSV.

`/upload` and `/renew` require authenticated requests. The signed 402 response
sets the price for ten minutes, even when the paid request reaches another
replica. Each challenge is single-use and tied to the uploader, operation,
size, minutes and, for renewal, the original advertisement output. Both header
and multipart payments are supported. If a payment has already been sent and
the response is lost or reports an expired or mismatched quote, reconcile the
original transaction and check the upload list before making another payment.
A signed PUT link keeps its existing format. `/find` and `/list` require the
uploader's authenticated identity.

## Getting started on Debian

The following steps describe deploying the server on a Debian box (for example
on a DigitalOcean droplet) for production use.

1. **Create a Debian droplet** – Provision a Debian 12 instance with at least
   1 GB RAM and a public IP address. SSH into the machine:

   ```bash
   ssh root@your.server.ip
   ```

2. **Install Node.js, Git and PM2**:

   ```bash
   apt update && apt install -y curl git
   curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
   apt install -y nodejs
   npm install -g pm2
   ```

3. **Clone and build the project**:

   ```bash
   git clone https://github.com/ty-everett/lite-storage-server.git
   cd lite-storage-server
   cp .env.example .env    # then edit .env with your settings
   npm ci --ignore-scripts
   npm run test:security
   ```

4. **Run the server with PM2**:

   ```bash
   NODE_ENV=production pm2 start out/index.js --name uhrp-lite
   pm2 save
   pm2 startup   # follow the printed instructions
   ```

5. **Configure nginx and HTTPS**:

   ```bash
   apt install -y nginx certbot python3-certbot-nginx
   ```

   Create `/etc/nginx/sites-available/uhrp-lite`:

   ```nginx
   server {
       listen 80;
       server_name example.com;

       location / {
           proxy_pass http://localhost:8080;
           proxy_set_header Host $host;
           proxy_set_header X-Real-IP $remote_addr;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
       }
   }
   ```

   Enable the site and obtain a certificate:

   ```bash
   ln -s /etc/nginx/sites-available/uhrp-lite /etc/nginx/sites-enabled/
   nginx -t && systemctl reload nginx
   certbot --nginx -d example.com
   ```

The server will now restart on boot and proxy through nginx with HTTPS. Files
placed in `public/cdn` will be accessible at
`https://example.com/cdn/<objectId>` and advertised via UHRP.

## Development

### Reading stored CDN objects during a metadata outage

Public `/cdn/<objectId>` reads do not require authentication or a payment.
Before listening, the server primes its existing in-memory MIME cache from the
wallet's unspent UHRP advertisements. Inventory uses 500-output pages, at most
100 pages and a 30-second total deadline; repeated pages or exceeding either
bound fail startup explicitly, rather than serving a truncated catalog. Only
unexpired metadata for a matching local regular file is cached. Successful
uploads and renewals update the same cache, and renewal preserves the original
MIME, name and size tags.

A cached type is refreshed after five minutes. Each read waits at most 200 ms
for that refresh, then retains an unexpired type bound to the unchanged local
file. This preserves extensionless JavaScript, CSS and other non-sniffable
formats during a slow metadata provider. Once an advertisement expires, the
file changes, or no valid metadata exists, the existing 512-byte content-sniffing
fallback applies. An ambiguous format may then be served as `text/plain` or
`application/octet-stream`; the fallback is not cached as an advertisement.
Stored bytes, HEAD and Range behavior are unchanged.

Readers of the same object share one lookup. At most 32 underlying metadata
lookups may remain pending; after that, other reads use valid cached metadata
or local fallback immediately. An RPC that has not settled retains its slot
because the wallet API has no cancellation contract. This bounds pending work
without pretending a timeout cancelled the provider operation.

`npm run test:security` includes a real loopback HTTP test with stored fixture
bytes and deliberately stalled wallet initialization/lookup. It also checks
concurrency bounds, late metadata, HEAD, Range, missing files and path
confinement. It verifies a frozen SDK 2.6 signed fixture and exercises SDK 4
across two replicas, including an exchange-rate change between challenge and
payment. CI repeats the SDK 4 test on a disposable MySQL server with separate
connection pools and production-equivalent privileges. All payment and
storage activity uses synthetic fixtures.

Install dependencies and start the server in watch mode:

```bash
npm ci --ignore-scripts
npm run dev
```

## License

See [LICENSE.txt](LICENSE.txt) for licensing information.


### Planned CDN volume migration

`CDN_MIRROR_DIR` optionally makes an upload complete an exclusive, flushed write
on two storage roots before creating its advertisement. With the variable unset,
there is one exclusive primary write at the existing `public/cdn` path. A failed
write removes only files created by that request, guarded by their filesystem
identity; existing objects are never overwritten or removed.

Keep **one physical first-write volume** across a migration from A to B:

1. Mount A at `public/cdn`, mount B at `CDN_MIRROR_DIR`, and use
   `CDN_WRITE_ORDER=mirror-first` (the default when mirroring). Wait until every
   serving process uses the mirrored writer.
2. Backfill A into B without replacing existing B objects. Independently verify
   the complete file set and content hashes while mirrored writes continue.
3. Promote B at `public/cdn`, retain A as `CDN_MIRROR_DIR`, and set
   `CDN_WRITE_ORDER=primary-first`. Old and new processes both create exclusively
   on physical B first, so a duplicate request cannot succeed in both versions.
4. After all old processes and accepted requests finish and both copies pass
   validation, remove the mirror mount/variable. Retain the previous volume for
   the documented rollback period.

Do not flip the physical first writer during a rolling promotion, claim a
second path on the same filesystem as independent storage, or move a volume
before its remaining readers/writers have drained. An absent, unwritable or
conflicting mirror fails the upload; it is never silently ignored. This feature
does not itself provision, copy, switch, or retire any volume.
