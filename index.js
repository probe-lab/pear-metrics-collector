// The metrics database of one app, as the developer of the app opens it: to
// read the totals only, or as one of the collectors of the app. The terminal
// app and pear-dashboard use it.
const ReadyResource = require('ready-resource')
const Reader = require('./lib/reader')
const Writer = require('./lib/collector')

const EVENTS = ['update', 'connect', 'disconnect', 'accept', 'reject', 'sample', 'skip']

module.exports = class Collector extends ReadyResource {
  /**
   * Emits `update` when the totals changed, and `connect` and `disconnect`
   * when `connected` changes. When it collects, it also emits `accept` and
   * `reject` with the key of a log, `sample` with the key and the sample, and
   * `skip` with the key and the reason.
   *
   * @param {Corestore} store - Where the copy of the totals is stored, and
   *   the install logs when it collects. Not a store that the caller
   *   replicates with other peers. Stays open on close.
   * @param {object} opts
   * @param {Hyperswarm} opts.swarm - Used to reach the blind peers and the
   *   collectors of the app. When it collects, it also announces this
   *   collector there. Read-only, it joins and announces nothing. Stays open
   *   on close.
   * @param {string} opts.readToken - The read token of the app.
   * @param {boolean} [opts.readOnly] - True reads the totals that the
   *   collectors of the app write, and needs only the read token. False, the
   *   default, makes this one more collector of the app: it reads the logs
   *   of the installs and writes totals.
   * @param {string} [opts.token] - The metrics token. Not with `readOnly`.
   * @param {Buffer} [opts.collectorSecretKey] - The collector secret key.
   *   Not with `readOnly`.
   * @param {number} [opts.interval] - See lib/collector.js for this and the
   *   options after it. Not with `readOnly`.
   * @param {number} [opts.maxOutage]
   * @param {number} [opts.retention]
   * @param {number} [opts.recheck]
   * @param {number[]} [opts.backoff] - With `readOnly`: the time before each
   *   next try to connect to a blind peer or to find a collector, in ms.
   * @throws If a token is not valid.
   */
  constructor(store, { readOnly = false, swarm, readToken, backoff, ...opts }) {
    super()

    this.readOnly = readOnly
    // The two modes share the database of the totals and no code. Each part
    // has the members that this class gives for the two modes.
    this._part = readOnly
      ? new Reader(store, { dht: swarm.dht, token: readToken, backoff })
      : new Writer(store, { swarm, readToken, ...opts })

    for (const event of EVENTS) {
      this._part.on(event, (...args) => this.emit(event, ...args))
    }
  }

  /**
   * Makes the shared database of a new app in the store of its first
   * collector, and returns the read token. See lib/collector.js.
   *
   * @param {Corestore} store
   * @param {string} token - The metrics token.
   * @returns {Promise<string>}
   */
  static readToken(store, token) {
    return Writer.readToken(store, token)
  }

  /** The totals, as a Hyperbee. Read-only. After ready(). */
  get bee() {
    return this._part.bee
  }

  /**
   * True while a peer that has data of the app is connected. Read-only, that
   * is a blind peer or a collector. A collector also counts its installs.
   */
  get connected() {
    return this._part.connected
  }

  /**
   * True when this collector can write totals to the shared database. Always
   * false with `readOnly`.
   */
  get writable() {
    return !this.readOnly && this._part.writable
  }

  /**
   * The rows that a collector keeps about each install, read-only, with
   * `get`, `peek` and `createReadStream` as a Hyperbee has them. They stay on
   * this machine. Null with `readOnly`.
   */
  get installs() {
    return this.readOnly ? null : this._part.installs
  }

  _open() {
    return this._part.ready()
  }

  _close() {
    return this._part.close()
  }

  /**
   * What the collector saved about one install. Not with `readOnly`: the
   * promise rejects then. See lib/collector.js for this and the methods
   * after it.
   */
  install(key) {
    return this.readOnly ? refuse() : this._part.install(key)
  }

  /** The samples of one install in a time range. Not with `readOnly`. */
  samples(key, opts) {
    return this.readOnly ? refuse() : this._part.samples(key, opts)
  }

  /** Removes rows. Not with `readOnly`. */
  remove(keys) {
    return this.readOnly ? refuse() : this._part.remove(keys)
  }

  /** A total that waits for the count step. Not with `readOnly`. */
  total(key) {
    return this.readOnly ? refuse() : this._part.total(key)
  }

  /** Each total that waits for the count step. Not with `readOnly`. */
  pending(opts) {
    return this.readOnly ? refuse() : this._part.pending(opts)
  }

  /** Counts the totals now. Not with `readOnly`. */
  summarize(now) {
    return this.readOnly ? refuse() : this._part.summarize(now)
  }
}

function refuse() {
  return Promise.reject(new Error('a read-only collector does not collect'))
}
