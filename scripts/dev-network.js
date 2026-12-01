// Starts a blind peer for trying the collector, on a local test network or,
// with --public, on the public DHT (needed for apps that send over the public
// DHT, such as snake). Stop it with Ctrl+C.
const createTestnet = require('hyperdht/testnet')
const BlindPeer = require('blind-peer')
const IdEnc = require('hypercore-id-encoding')
const goodbye = require('graceful-goodbye')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')

main()

async function main() {
  const testnet = Bare.argv.includes('--public')
    ? null
    : await createTestnet(3, { host: '127.0.0.1' })
  const bootstrap =
    testnet && testnet.bootstrap.map(({ host, port }) => `${host}:${port}`).join(',')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pear-metrics-blind-peer-'))
  const blindPeer = new BlindPeer(dir, { bootstrap: testnet && testnet.bootstrap })
  await blindPeer.listen()

  goodbye(async () => {
    await blindPeer.close()
    if (testnet) await testnet.destroy()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const blindPeerKey = IdEnc.encode(blindPeer.publicKey)
  const network = testnet ? ` --bootstrap ${bootstrap}` : ''

  console.log(`Network:    ${testnet ? bootstrap : 'public DHT'}`)
  console.log(`Blind peer: ${blindPeerKey}`)
  console.log('\nIn a second terminal, create the keys, then start the collector:\n')
  console.log(`  npm start -- --storage /tmp/collector --init --blind-peer ${blindPeerKey}`)
  console.log(`  npm start -- --storage /tmp/collector${network}`)
  console.log('\nIn a third terminal, start an install with the app token from --init:\n')
  console.log(`  npm run dev:install -- <app token>${testnet ? ' ' + bootstrap : ''}`)
  if (testnet) return

  console.log('\nOr put the app token in metrics.token in the package.json of snake, then:\n')
  console.log('  npm install --install-links && npm start')
}
