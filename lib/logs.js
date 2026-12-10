// The install logs of one app. It opens each log one time, and lib/log.js
// reads it. It finds no log itself: the network names the new ones, and the
// local database has the ones from before a restart.
const b4a = require('b4a')
const IdEnc = require('hypercore-id-encoding')
const safetyCatch = require('safety-catch')
const json = require('./json')
const Log = require('./log')
const rows = require('./rows')

module.exports = class Logs {
  /**
   * @param {Corestore} store - Where the install logs are stored.
   * @param {Local} local - The local database.
   * @param {object} opts
   * @param {object | null} opts.collectorKeyPair - Null with a public token:
   *   the entries are plain.
   * @param {number} opts.maxOutage - See lib/collector.js for this and the
   *   two options after it.
   * @param {number} opts.retention
   * @param {number} opts.recheck
   * @param {function(): boolean} opts.isClosing - True when the collector
   *   closes.
   * @param {function(string, ...any)} opts.emit - Emits an event of the
   *   collector: `accept`, `reject`, `sample` and `skip`.
   * @param {function(Hypercore)} opts.onopen - Called with each log that is
   *   open, before it is checked.
   * @param {function(Hypercore, object | null)} opts.onaccept - Called with
   *   each accepted log, and the connection that named it, if one did.
   */
  constructor(
    store,
    local,
    { collectorKeyPair, maxOutage, retention, recheck, isClosing, emit, onopen, onaccept }
  ) {
    this.store = store
    this.local = local
    this.collectorKeyPair = collectorKeyPair
    this.maxOutage = maxOutage
    this.retention = retention
    this.recheck = recheck
    this.isClosing = isClosing
    this.emit = emit
    this.onopen = onopen
    this.onaccept = onaccept

    // One entry per log seen, accepted or not, so no log is read twice
    this.cores = new Map()
    // The accepted ones, by their core: what the other collectors get
    this.accepted = new Map()
  }

  async close() {
    for (const core of this.cores.values()) await core.close()
  }

  // Opens the installs accepted before a restart, each from the entry after
  // its latest sample. The blind peer lists only 32 logs on connect, so it
  // cannot be relied on to name them all.
  async resume() {
    // After a long time away, the entries that it missed are not read (see
    // Log.OUTAGE). A collector with no saved time is new. After more than the
    // retention, the install can have dropped them.
    const counted = await this.local.get(rows.COUNTED)
    const limit = Math.min(this.maxOutage || Infinity, this.retention)
    const away = counted === null ? this.maxOutage > 0 : Date.now() - counted > limit
    const next = new Map()

    // Per install, the info row comes before the latest row
    const installs = rows.under(rows.INSTALLS)
    for await (const { key, value } of this.local.bee.createReadStream(installs)) {
      const { id, row } = rows.parseInstall(b4a.toString(key))
      if (row === rows.INFO) next.set(id, 1)
      if (row === rows.LATEST) next.set(id, json.decode(value).index + 1)
    }

    const mode = away ? Log.OUTAGE : Log.RESUMED
    for (const [id, start] of next) this._open(IdEnc.decode(id), mode, { start })
  }

  /**
   * Takes a log that a peer named. It is checked before it is read.
   *
   * @param {Buffer} key
   * @param {object} [from] - The connection that named the log, if one did.
   */
  watch(key, from = null) {
    this._open(key, Log.NEW, { from })
  }

  // See samples() in lib/collector.js
  async samples(key, opts) {
    const core = this.cores.get(b4a.toString(IdEnc.decode(key), 'hex'))
    const log = core === undefined ? undefined : this.accepted.get(core)
    return log === undefined ? null : await log.samples(opts)
  }

  // Drops the entries of the logs that are older than the retention
  async drop(now) {
    for (const log of this.accepted.values()) {
      if (this.isClosing()) return
      await log.drop(now)
    }
  }

  _open(key, mode, opts) {
    const id = b4a.toString(key, 'hex')
    if (this.isClosing() || this.cores.has(id)) return

    const core = this.store.get({ key })
    this.cores.set(id, core)

    const log = new Log(this, core, mode, opts)
    log.follow().catch(safetyCatch) // fails when the collector closes
  }
}
