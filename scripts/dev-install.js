// A fake app install: writes a log the way pear-metrics does and sends it to
// the blind peer from the app token. With --direct it also connects to the
// collectors on the DHT topic of the app. One sample every 5 seconds.
// Usage: bare scripts/dev-install.js <app token> [bootstrap] [--direct]
// Without bootstrap nodes it uses the public DHT.
const crypto = require('hypercore-crypto')
const BlindPeering = require('blind-peering')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const IdEnc = require('hypercore-id-encoding')
const Wakeup = require('protomux-wakeup')
const goodbye = require('graceful-goodbye')
const { platform } = require('which-runtime')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const entry = require('pear-metrics/lib/entry')
const Token = require('pear-metrics/lib/token')
const { topic } = require('pear-metrics/lib/format')

const INTERVAL = 5000

main()

async function main() {
  const [token, bootstrap] = Bare.argv.slice(2).filter((arg) => arg !== '--direct')
  if (!token) {
    console.error('Usage: bare scripts/dev-install.js <app token> [bootstrap] [--direct]')
    Bare.exit(1)
  }

  const { referrer, appSecret, collectorPublicKey, blindPeers } = Token.decode(token)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pear-metrics-install-'))
  const store = new Corestore(dir)
  const log = store.get({ name: 'metrics' })
  await log.ready()

  const swarm = new Hyperswarm({ bootstrap: bootstrap && bootstrap.split(',') })
  const blind = new BlindPeering(swarm.dht, store, {
    blindPeers: blindPeers.map((key) => ({ key }))
  })

  const append = (value) => log.append(entry.seal(value, log.key, collectorPublicKey))
  const proof = entry.createProof(crypto.keyPair(appSecret), referrer, log.key)
  await append({ type: 'join', proof })
  blind.addCoreBackground(log, { target: referrer, referrer }) // as pear-metrics does it

  console.log(`Install log: ${IdEnc.encode(log.key)}`)

  let collectors = null
  if (Bare.argv.includes('--direct')) {
    // The notice goes to a peer only after it showed that it has the referrer
    const wakeup = new Wakeup()
    wakeup.session(referrer, {
      onpeeractive: (peer, session) =>
        session.announce(peer, [{ key: log.key, length: log.length }])
    })
    swarm.on('connection', (connection) => {
      store.replicate(connection)
      wakeup.addStream(connection)
      console.log('connected to a collector')
    })
    collectors = swarm.join(topic(referrer), { server: false, client: true })
  }

  const start = Date.now()
  let firewalled = true
  let responses = 0
  const timer = setInterval(async () => {
    // A collector that starts again has a new key
    if (collectors !== null && swarm.connections.size === 0) collectors.refresh()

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
    await swarm.destroy()
    await store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
}
