// A fake app install: writes a log the way pear-metrics does and sends it to
// the blind peer from the app token. One sample every 5 seconds.
// Usage: bare scripts/dev-install.js <app token> [bootstrap]
// Without bootstrap nodes it uses the public DHT.
const crypto = require('hypercore-crypto')
const BlindPeering = require('blind-peering')
const Corestore = require('corestore')
const DHT = require('hyperdht')
const IdEnc = require('hypercore-id-encoding')
const goodbye = require('graceful-goodbye')
const { platform } = require('which-runtime')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const entry = require('pear-metrics/lib/entry')
const Token = require('pear-metrics/lib/token')

const INTERVAL = 5000

main()

async function main() {
  const [token, bootstrap] = Bare.argv.slice(2)
  if (!token) {
    console.error('Usage: bare scripts/dev-install.js <app token> [bootstrap]')
    Bare.exit(1)
  }

  const { referrer, appSecret, collectorPublicKey, blindPeers } = Token.decode(token)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pear-metrics-install-'))
  const store = new Corestore(dir)
  const log = store.get({ name: 'metrics' })
  await log.ready()

  const dht = new DHT({ bootstrap: bootstrap && bootstrap.split(',') })
  const blind = new BlindPeering(dht, store, { blindPeers: blindPeers.map((key) => ({ key })) })

  const append = (value) => log.append(entry.seal(value, log.key, collectorPublicKey))
  const proof = entry.createProof(crypto.keyPair(appSecret), referrer, log.key)
  await append({ type: 'join', proof })
  await blind.addCore(log, { target: referrer, referrer })

  console.log(`Install log: ${IdEnc.encode(log.key)}`)

  const start = Date.now()
  let firewalled = true
  let responses = 0
  const timer = setInterval(async () => {
    firewalled = !firewalled
    responses += 10
    const natType = firewalled ? 'consistent' : 'open'
    await append({
      type: 'sample',
      time: Date.now(),
      start,
      version: '1.0.0',
      platform,
      process: 'worker',
      dht: { app: { firewalled, natType, requests: { responses, timeouts: 0 } } },
      loopLag: { p50: Math.random(), p99: 10 + Math.random() * 10 }
    })
    console.log(`sent app.firewalled=${firewalled}`)
  }, INTERVAL)

  goodbye(async () => {
    clearInterval(timer)
    await blind.close()
    await dht.destroy()
    await store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
}
