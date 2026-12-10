// Finds the installs of one app, on its DHT topic, at the blind peers and at
// the other collectors of the app, checks that each log starts with a join
// entry, and reads their samples. Readers get the totals from it while it is
// online. pear-dashboard reuses it.
//
// The parts: lib/network.js finds the logs, lib/logs.js and lib/log.js read
// them into the local database (lib/local.js), and lib/count.js counts the
// totals for the shared database (lib/shared.js).
const IdEnc = require('hypercore-id-encoding')
const ReadyResource = require('ready-resource')
const safetyCatch = require('safety-catch')
const Token = require('pear-metrics/lib/token')
const Count = require('./count')
const Local = require('./local')
const Logs = require('./logs')
const Network = require('./network')
const ReadToken = require('./read-token')
const rows = require('./rows')
const Shared = require('./shared')

module.exports = class Collector extends ReadyResource {
  /**
   * Emits `accept` and `reject` with the key of a log, `sample` with the key
   * and the sample, and `skip` with the key and the reason, for a sample that
   * does not count. Emits `update` when the totals changed, and `connect` and
   * `disconnect` when `connected` changes.
   *
   * @param {Corestore} store - Where the install logs are stored. Not a store
   *   that the caller replicates with other peers: they get the discovery key
   *   of each open core.
   * @param {object} opts
   * @param {Hyperswarm} opts.swarm - Used to announce on the topic of the app
   *   and of the shared database, and to reach the other collectors and the
   *   blind peers. Stays open on close.
   * @param {string} opts.token - The metrics token.
   * @param {Buffer} opts.collectorSecretKey - The secret half of the
   *   collector key pair. Its public half is in a sealed token.
   * @param {string} opts.readToken - The read token of the shared database,
   *   from `Collector.readToken` of the first collector.
   * @param {number} [opts.interval] - Time between counting the totals, in ms.
   * @param {number} [opts.maxOutage] - After more time than this without a
   *   count step, in ms, the collector does not read the entries that it
   *   missed. With 0, it reads them after a time up to the retention.
   * @param {number} [opts.retention] - Time to keep an entry of an install
   *   log, in ms.
   * @param {number} [opts.recheck] - Time between two checks if the entry
   *   that the collector waits for in a log is gone at each connected peer,
   *   in ms (see gone in lib/log.js).
   */
  constructor(
    store,
    {
      swarm,
      token,
      collectorSecretKey,
      readToken,
      interval = 60_000,
      maxOutage = 60 * 60_000,
      retention = 7 * 24 * 60 * 60_000,
      recheck = 60_000
    }
  ) {
    super()

    const { referrer, collectorPublicKey, blindPeers } = Token.decode(token)
    const { key, encryptionKey } = ReadToken.decode(readToken)

    this.store = store
    this.swarm = swarm
    this.referrer = referrer
    // Null with a public token: the entries are plain
    this.collectorKeyPair =
      collectorPublicKey === null
        ? null
        : { publicKey: collectorPublicKey, secretKey: collectorSecretKey }
    this.blindPeers = blindPeers
    this.interval = interval
    this.maxOutage = maxOutage
    this.retention = retention
    this.recheck = recheck

    // What each part gets from the collector: if it closes, and its events
    const host = {
      isClosing: () => this.closing !== null,
      emit: (event, ...args) => this.emit(event, ...args)
    }

    // Private: what the collector knows about each install (see lib/local.js)
    this._local = new Local(store.namespace('installs'))
    this.installs = this._local.bee

    // Shared: what dashboards read, one database for all collectors of the
    // app. Only the totals, because a reader gets every row in it. The rows:
    //   agg/<group>/<length>/<period>   the total and its sample count (see lib/shared.js)
    // The collector builds each row from the logs, so the count step never
    // waits for a peer.
    this.shared = openShared(store, { key, encryptionKey, fastForward: false })

    this._logs = new Logs(store, this._local, {
      ...host,
      collectorKeyPair: this.collectorKeyPair,
      maxOutage,
      retention,
      recheck,
      onopen: (core) => this._network.keep(core),
      onaccept: (core, from) => this._network.name(core, from)
    })
    // One entry per log seen, accepted or not
    this.logs = this._logs.cores

    this._network = new Network(swarm, store, this.shared, this._logs, {
      ...host,
      referrer,
      blindPeers,
      collectorKeyPair: this.collectorKeyPair,
      collectorSecretKey
    })

    this._count = new Count(this._local, this.shared, host)

    this._timer = null
    this._summarizing = null
    this._onupdate = () => this.emit('update')
  }

  /**
   * Makes the shared database in the store of the first collector, and
   * returns its read token: what a dashboard needs to read the totals, and
   * what each collector of the app needs to open the database. It is the
   * same each time. Works without a running collector.
   *
   * @param {Corestore} store - The store that the first collector gets.
   * @param {string} token - The metrics token.
   * @returns {Promise<string>}
   */
  static async readToken(store, token) {
    const { blindPeers } = Token.decode(token)
    const shared = openShared(store)
    await shared.ready()

    try {
      return ReadToken.encode({
        key: shared.key,
        encryptionKey: shared.encryptionKey,
        blindPeers
      })
    } finally {
      await shared.close()
    }
  }

  /** The totals, as a Hyperbee. Read-only: the collector writes them. */
  get bee() {
    return this.shared.bee
  }

  /**
   * True while an install, a blind peer or another collector of the app is
   * connected.
   */
  get connected() {
    return this._network.connected
  }

  /**
   * True when the collector can write totals to the shared database. A new
   * collector cannot, until a collector that can write adds it.
   */
  get writable() {
    return this.shared.writable
  }

  async _open() {
    await this._local.ready()
    await this.shared.ready()
    this.shared.bee.on('update', this._onupdate)

    this._network.backup()

    // Before anyone announces anything, so saved logs are not checked and
    // read again from the start
    await this._logs.resume()

    this._network.announce()

    this._timer = setInterval(() => this.summarize().catch(safetyCatch), this.interval)
  }

  async _close() {
    clearInterval(this._timer)
    if (this.shared.autobee !== null) this.shared.bee.off('update', this._onupdate)
    await this._network.close()
    await this._logs.close()
    await this._network.closeViews()
    if (this._summarizing !== null) await this._summarizing.catch(safetyCatch)
    await this._local.flushed()
    await this.shared.close()
    await this._local.close()
  }

  /**
   * What the collector saved about one install, or null if it never accepted
   * it. Read from the rows `inst/<log key>/info` and `inst/<log key>/latest`.
   *
   * @param {Buffer|string} key - The install's log key, or its id as in the
   *   rows `inst/<log key>/`.
   * @returns {Promise<{ accepted: number, latest: { index: number, value: object } | null } | null>}
   * @throws If the key is not a valid key.
   */
  async install(key) {
    const id = IdEnc.normalize(key)
    const info = await this._local.get(rows.info(id))
    if (info === null) return null

    return { accepted: info.accepted, latest: await this._local.get(rows.latest(id)) }
  }

  /**
   * The samples of one install in a time range, read from its log, oldest
   * first. The totals keep no sample for longer than a day, the log keeps
   * its entries for the retention.
   *
   * The collector has the entries that it read since it saw the log for the
   * first time. With `wait`, it asks the connected peers for the entries
   * that it does not have: an older entry can still be at the install, at a
   * blind peer or at another collector.
   *
   * @param {Buffer|string} key - The install's log key, or its id as in the
   *   rows `inst/<log key>/`.
   * @param {object} [opts]
   * @param {number} [opts.from] - The oldest time of a sample, in ms.
   * @param {number} [opts.to] - The newest time of a sample, in ms.
   * @param {number} [opts.wait] - Time to wait for entries from the peers,
   *   in ms, for all entries together. With 0, the default, it reads only
   *   the entries that are stored here.
   * @returns {Promise<Array<{ index: number, value: object }> | null>} Per
   *   sample, its entry in the log and the sample as the install wrote it.
   *   Null if the collector did not accept the install.
   * @throws If the key is not a valid key.
   */
  samples(key, opts) {
    return this._logs.samples(key, opts)
  }

  /**
   * Removes rows, from the saved installs and from the totals. This does not
   * block an install: it is saved again with its next sample. A total is
   * written again when its period gets a new sample. For the terminal: the
   * count step deletes its old sample rows itself (see lib/count.js).
   *
   * @param {string[]} keys
   */
  async remove(keys) {
    await this._local.write((batch) => {
      for (const key of keys) batch.del(key)
    })

    const shared = keys.filter((key) => rows.isTotal(key))
    if (shared.length > 0) await this.shared.write({ del: shared })
  }

  /**
   * A total that waits for the count step, counted from its sample rows as
   * the count step does it. The terminal shows it while the period runs.
   *
   * @param {string} key - `agg/<group>/<length>/<period>`
   * @returns {Promise<object | null>} Null if no total waits under this key.
   */
  total(key) {
    return this._count.total(key)
  }

  /**
   * Each total that waits for the count step, counted as total() does it.
   * A collector that is not a writer yet keeps its totals until a writer adds
   * it, so a dashboard can show them before then. They have only the samples
   * of this collector, and a total of a period that runs is not complete.
   *
   * @param {object} [opts]
   * @param {string[]} [opts.running] - The lengths, such as 5m, whose
   *   periods that run are in the list. By default all. The total of the day
   *   that runs reads all sample rows of the day, and changes with each
   *   sample.
   * @returns {Promise<{ key: string, value: object }[]>} `key` is
   *   `agg/<group>/<length>/<period>`, as in the shared database, and `value`
   *   is the total.
   */
  pending(opts) {
    return this._count.pending(opts)
  }

  /**
   * Counts the totals that got samples since the last time and whose period
   * is over: one time at the end of the period, and one more time at the
   * end of its grace time for the samples that came late. Deletes the sample
   * rows that are no longer needed.
   * Runs on a timer.
   *
   * @param {number} [now]
   */
  summarize(now = Date.now()) {
    // One at a time: the timer does not wait for the last run
    if (this._summarizing === null) {
      this._summarizing = this._summarize(now).finally(() => {
        this._summarizing = null
      })
    }
    return this._summarizing
  }

  async _summarize(now) {
    // At the next start, this says for how long the collector was away
    await this._local.write((batch) => batch.put(rows.COUNTED, now))

    // Not a writer of the shared database yet: it asks again. The marks and
    // the sample rows stay, so the totals are counted when it is one.
    if (!this.shared.writable) {
      this._network.ask()
      return
    }

    await this._count.run(now)
    await this._logs.drop(now)
  }
}

function openShared(store, keys) {
  return new Shared(store.namespace('shared'), keys)
}
