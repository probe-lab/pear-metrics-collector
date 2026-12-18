// Starts a blind peer for trying the collector, on a local test network or,
// with --public, on the public DHT (needed for apps that send over the public
// DHT, such as snake). With --no-blind-peer it starts the local test network
// only. Stop it with Ctrl+C.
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
  const blindPeer = Bare.argv.includes('--no-blind-peer')
    ? null
    : new BlindPeer(dir, { bootstrap: testnet && testnet.bootstrap })
  if (blindPeer) await blindPeer.listen()

  goodbye(async () => {
    if (blindPeer) await blindPeer.close()
    if (testnet) await testnet.destroy()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const blindPeerKey = blindPeer && IdEnc.encode(blindPeer.publicKey)
  const init = blindPeer ? ` --blind-peer ${blindPeerKey}` : ''
  const network = testnet ? ` --bootstrap ${bootstrap}` : ''
  // Without --config, init writes the token to the pear.json of this repository
  const config = testnet ? '/tmp/collector/pear.json' : '../snake/pear.json'

  console.log(`Network:    ${testnet ? bootstrap : 'public DHT'}`)
  if (blindPeer) console.log(`Blind peer: ${blindPeerKey}`)
  console.log('\nIn a second terminal, create the keys, then start the collector:\n')
  console.log(`  npm start -- init --storage /tmp/collector --config ${config}${init}`)
  console.log(`  npm start -- collect --storage /tmp/collector${network}`)
  console.log('\nIn a third terminal, start an install with the metrics token from init:\n')
  console.log(
    `  npm run dev:install -- <metrics token>${testnet ? ' ' + bootstrap : ''}${blindPeer ? '' : ' --direct'}`
  )
  if (testnet) return

  console.log('\nOr start snake, which reads the metrics token from its pear.json:\n')
  console.log('  npm install --install-links && npm start')
}
