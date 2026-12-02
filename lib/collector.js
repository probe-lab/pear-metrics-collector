// Finds the installs of one app at the blind peers, checks that they joined
// with the app secret, and reads their samples. pear-dashboard reuses it.
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const BlindPeering = require('blind-peering')
const Hyperbee = require('hyperbee2')
const IdEnc = require('hypercore-id-encoding')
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

    // Private: what the collector knows about each install. Never shared,
    // because it holds per-install data. See install() for the rows.
    this.installs = new Hyperbee(store.namespace('installs'))
    this._writing = Promise.resolve()

    this._wakeup = new Wakeup()
    this._session = null
    this._blind = null
  }

  async _open() {
    await this.installs.ready()

    this._blind = new BlindPeering(this.dht, this.store, {
      wakeup: this._wakeup,
      blindPeers: this.blindPeers.map((key) => ({ key }))
    })

    // Before the blind peer announces anything, so saved logs are not checked
    // and read again from the start
    await this._resume()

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
    await this._writing
    await this.installs.close()
  }

  /**
   * What the collector saved about one install, or null if it never accepted
   * it. Read from the rows `inst/<log key>/info` and `inst/<log key>/latest`.
   *
   * @param {Buffer} key - The install's log key.
   * @returns {Promise<{ accepted: number, latest: { index: number, value: object } | null } | null>}
   */
  async install(key) {
    const id = IdEnc.encode(key)
    const info = await this._get(`inst/${id}/info`)
    if (info === null) return null

    return { accepted: info.accepted, latest: await this._get(`inst/${id}/latest`) }
  }

  /**
   * Removes rows from the saved installs. This does not block an install: it
   * is saved again with its next sample.
   *
   * @param {string[]} keys
   */
  async remove(keys) {
    await this._write((batch) => {
      for (const key of keys) batch.tryDelete(b4a.from(key))
    })
  }

  async _get(key) {
    const node = await this.installs.get(b4a.from(key))
    return node === null ? null : JSON.parse(b4a.toString(node.value))
  }

  // Writes run one after another, so close() can wait for the last one
  _write(fill) {
    const write = this._writing.then(async () => {
      const batch = this.installs.write()
      await fill(batch)
      await batch.flush()
    })
    this._writing = write.catch(safetyCatch)
    return write
  }

  // Opens the installs accepted before a restart, each from the entry after
  // its latest sample. The blind peer lists only 32 logs on connect, so it
  // cannot be relied on to name them all.
  async _resume() {
    const next = new Map()
    const rows = this.installs.createReadStream({ gte: b4a.from('inst/'), lt: b4a.from('inst0') })

    // Per install, the info row comes before the latest row
    for await (const { key, value } of rows) {
      const [, id, row] = b4a.toString(key).split('/')
      if (row === 'info') next.set(id, 1)
      if (row === 'latest') next.set(id, JSON.parse(b4a.toString(value)).index + 1)
    }

    for (const [id, start] of next) this._watch(IdEnc.decode(id), start)
  }

  // start: the first entry to read, or 0 for a log that is not accepted yet
  _watch(key, start = 0) {
    const id = b4a.toString(key, 'hex')
    if (this.closing !== null || this.logs.has(id)) return

    const core = this.store.get({ key })
    this.logs.set(id, core)
    this._follow(core, start).catch(safetyCatch) // fails when the collector closes
  }

  async _follow(core, start) {
    await core.ready()
    this._blind.addCoreBackground(core, { target: this.referrer, referrer: this.referrer })

    if (start === 0) {
      if (!(await this._accept(core))) return
      start = 1
    }

    const id = IdEnc.encode(core.key)
    for (let i = start; this.closing === null; i++) {
      const value = entry.unseal(await core.get(i), core.key, this.collectorKeyPair)
      if (value === null || value.type !== 'sample' || this.closing !== null) continue

      await this._write(async (batch) => {
        // Only missing when someone removed it
        if ((await this._get(`inst/${id}/info`)) === null) putInfo(batch, id)
        put(batch, `inst/${id}/latest`, { index: i, value })
      })
      this.emit('sample', core.key, value)
    }
  }

  // Checks the proof in the first entry, and saves the install if it is good
  async _accept(core) {
    // Only the first entry is downloaded until the proof checks out
    const join = entry.unseal(await core.get(0), core.key, this.collectorKeyPair)
    const member =
      join !== null &&
      join.type === 'join' &&
      entry.verifyProof(join.proof, this.appPublicKey, this.referrer, core.key)

    if (!member) {
      this.emit('reject', core.key)
      return false
    }

    await this._write((batch) => putInfo(batch, IdEnc.encode(core.key)))
    this.emit('accept', core.key)
    return true
  }
}

function putInfo(batch, id) {
  put(batch, `inst/${id}/info`, { accepted: Date.now() })
}

function put(batch, key, value) {
  batch.tryPut(b4a.from(key), b4a.from(JSON.stringify(value)))
}
