// Finds the installs of one app at the blind peers, checks that they joined
// with the app secret, and reads their samples. pear-dashboard reuses it.
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const BlindPeering = require('blind-peering')
const Wakeup = require('protomux-wakeup')
const ReadyResource = require('ready-resource')
const safetyCatch = require('safety-catch')
const entry = require('pear-metrics/lib/entry')
const Token = require('pear-metrics/lib/token')

module.exports = class Collector extends ReadyResource {
  /**
   * @param {Corestore} store - Where the install logs are stored.
   * @param {object} opts
   * @param {HyperDHT} opts.dht - Used to reach the blind peers.
   * @param {string} opts.token - The app token.
   * @param {Buffer} opts.collectorSecretKey - The secret half of the
   *   collector key pair. Its public half is in the token.
   */
  constructor(store, { dht, token, collectorSecretKey }) {
    super()

    const { referrer, appSecret, collectorPublicKey, blindPeers } = Token.decode(token)

    this.store = store
    this.dht = dht
    this.referrer = referrer
    this.appPublicKey = crypto.keyPair(appSecret).publicKey
    this.collectorKeyPair = { publicKey: collectorPublicKey, secretKey: collectorSecretKey }
    this.blindPeers = blindPeers

    // One entry per log seen, accepted or not, so no log is read twice
    this.logs = new Map()

    this._wakeup = new Wakeup()
    this._session = null
    this._blind = null
  }

  async _open() {
    this._blind = new BlindPeering(this.dht, this.store, {
      wakeup: this._wakeup,
      blindPeers: this.blindPeers.map((key) => ({ key }))
    })

    // The blind peer announces the logs filed under the referrer: up to 32 on
    // connect, then each log that gets a new entry
    this._session = this._wakeup.session(this.referrer, {
      onannounce: (logs) => {
        for (const { key } of logs) this._watch(key)
      }
    })

    const referrer = this.store.get({ key: this.referrer })
    this.logs.set(b4a.toString(this.referrer, 'hex'), referrer)
    await this._blind.addCore(referrer, { target: this.referrer, referrer: this.referrer })
  }

  async _close() {
    this._session.destroy()
    await this._blind.close()
    for (const core of this.logs.values()) await core.close()
  }

  _watch(key) {
    const id = b4a.toString(key, 'hex')
    if (this.closing !== null || this.logs.has(id)) return

    const core = this.store.get({ key })
    this.logs.set(id, core)
    this._follow(core).catch(safetyCatch) // fails when the collector closes
  }

  async _follow(core) {
    await core.ready()
    this._blind.addCoreBackground(core, { target: this.referrer, referrer: this.referrer })

    // Only the first entry is downloaded until the proof checks out
    const join = entry.unseal(await core.get(0), core.key, this.collectorKeyPair)
    const member =
      join !== null &&
      join.type === 'join' &&
      entry.verifyProof(join.proof, this.appPublicKey, this.referrer, core.key)

    if (!member) {
      this.emit('reject', core.key)
      return
    }

    this.emit('accept', core.key)

    for (let i = 1; this.closing === null; i++) {
      const value = entry.unseal(await core.get(i), core.key, this.collectorKeyPair)
      if (value !== null && value.type === 'sample') this.emit('sample', core.key, value)
    }
  }
}
