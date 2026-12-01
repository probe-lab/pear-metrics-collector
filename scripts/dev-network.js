// Starts a local test network and a blind peer, for trying the collector
// without the public network. Stop it with Ctrl+C.
const createTestnet = require('hyperdht/testnet')
const BlindPeer = require('blind-peer')
const IdEnc = require('hypercore-id-encoding')
const goodbye = require('graceful-goodbye')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')

main()

async function main() {
  const testnet = await createTestnet(3, { host: '127.0.0.1' })
  const bootstrap = testnet.bootstrap.map(({ host, port }) => `${host}:${port}`).join(',')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pear-metrics-blind-peer-'))
  const blindPeer = new BlindPeer(dir, { bootstrap: testnet.bootstrap })
  await blindPeer.listen()

  goodbye(async () => {
    await blindPeer.close()
    await testnet.destroy()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const blindPeerKey = IdEnc.encode(blindPeer.publicKey)

  console.log(`Test network: ${bootstrap}`)
  console.log(`Blind peer:   ${blindPeerKey}`)
  console.log('\nIn a second terminal, create the keys, then start the collector:\n')
  console.log(`  npm start -- --storage /tmp/collector --init --blind-peer ${blindPeerKey}`)
  console.log(`  npm start -- --storage /tmp/collector --bootstrap ${bootstrap}`)
  console.log('\nIn a third terminal, start an install with the app token from --init:\n')
  console.log(`  npm run dev:install -- <app token> ${bootstrap}`)
}
