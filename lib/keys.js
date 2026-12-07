// The collector's keys: the app token and the collector's secret key, saved
// in one file in the storage directory.
const fs = require('bare-fs')
const path = require('bare-path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Token = require('pear-metrics/lib/token')

const FILE = 'collector.json'

/**
 * Makes new keys for one app.
 *
 * @param {Buffer[]} blindPeers - Keys of the blind peers installs send to.
 * @param {boolean} [sealed] - False makes a public token: installs write
 *   plain entries.
 * @returns {{ token: string, collectorSecretKey: Buffer }}
 */
exports.create = function create(blindPeers, sealed = true) {
  if (blindPeers.length === 0) throw new Error('at least one blind peer is required')

  const collector = crypto.encryptionKeyPair()
  const token = Token.encode({
    // The collector opens the referrer as a core, so it must be a public key
    referrer: crypto.keyPair().publicKey,
    appSecret: crypto.randomBytes(32),
    collectorPublicKey: sealed ? collector.publicKey : null,
    blindPeers
  })

  return { token, collectorSecretKey: collector.secretKey }
}

/**
 * Saves the keys. Only the owner can read the file. Throws if the directory
 * already has keys, so keys are never lost.
 */
exports.save = function save(dir, { token, collectorSecretKey }) {
  const file = path.join(dir, FILE)
  const data = JSON.stringify({
    token,
    collectorSecretKey: b4a.toString(collectorSecretKey, 'hex')
  })

  if (fs.existsSync(file)) throw new Error(`${dir} already has keys`)

  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, data + '\n', { mode: 0o600 })
}

/**
 * Loads the keys saved with `save`.
 */
exports.load = function load(dir) {
  const file = path.join(dir, FILE)

  if (!fs.existsSync(file)) throw new Error(`no keys in ${dir}: run with --init first`)

  const { token, collectorSecretKey } = JSON.parse(fs.readFileSync(file, 'utf8'))
  return { token, collectorSecretKey: b4a.from(collectorSecretKey, 'hex') }
}
