// Finds the installs of one app, on its DHT topic, at the blind peers and at
// the other collectors of the app, checks that each log starts with a join
// entry, and reads their samples. Readers get the totals from it while it is
// online. pear-dashboard reuses it.
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const BlindPeering = require('blind-peering')
const Hyperbee = require('hyperbee2')
const Hypercore = require('hypercore')
const IdEnc = require('hypercore-id-encoding')
const Wakeup = require('protomux-wakeup')
const ReadyResource = require('ready-resource')
const safetyCatch = require('safety-catch')
const entry = require('pear-metrics/lib/entry')
const retention = require('pear-metrics/lib/retention')
const Token = require('pear-metrics/lib/token')
const { topic } = require('pear-metrics/lib/format')
const ReadToken = require('./read-token')
const Shared = require('./shared')
const totals = require('./totals')
const under = require('./under')

// Database nodes kept in memory. Writes get slow when the nodes in use do not
// fit: the default of 4096 is enough for 10,000 installs, but not for 100,000.
const CACHE = 65536

// Label in the key of the wakeup session between collectors. Not the label of
// the topic: the DHT nodes see the topic.
const COLLECTORS = b4a.from('pear-metrics/collectors-session')

// Label in the key of the wakeup session between the writers of the shared
// database
const WRITERS = b4a.from('pear-metrics/writers-session')

// Logs in one notice to a collector: about 35 kB. The list of all logs goes
// in parts, because one message cannot be larger than 16 MB.
const PART = 1000

// Totals in one entry of the shared database: about 0.2 MB, and 3.3 MB if
// each total has as many names as one sample can hold. One entry cannot be
// larger than 15 MB.
const ROWS = 250

// Entries of a log that samples() asks the peers for at once
const CHUNK = 256

// Entries of a log that samples() looks at, at most, from the newest one
// back: 5 weeks with one sample each minute
const SCAN = 50_000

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
   *   in ms (see gone).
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

    // One entry per log seen, accepted or not, so no log is read twice
    this.logs = new Map()
    // The accepted ones: what the other collectors get
    this._accepted = new Set()

    // Private: what the collector knows about each install. Never shared,
    // because it holds per-install data. The rows:
    //   inst/<log key>/info and latest               see install()
    //   samples/<period>/<group>/<log key>/<entry>   see lib/totals.js
    //   dirty/<length>/<period>/<group>              has rows that are not counted
    //   counted                                      the time of the last count step
    // A group is <version>/<platform>/<process>. A length is 5m, 1h or 1d.
    // The sample rows are per 5 minutes.
    this.installs = new Hyperbee(store.namespace('installs'), { maxCacheSize: CACHE })

    // Shared: what dashboards read, one database for all collectors of the
    // app. Only the totals, because a reader gets every row in it. The rows:
    //   agg/<group>/<length>/<period>   the total and its sample count (see lib/shared.js)
    // The collector builds each row from the logs, so the count step never
    // waits for a peer.
    this.shared = openShared(store, { key, encryptionKey, fastForward: false })
    this._writing = Promise.resolve()
    this._timer = null
    this._summarizing = null

    this._peers = 0 // of the three sessions below
    this._onupdate = () => this.emit('update')

    this._wakeup = new Wakeup()
    this._onconnection = (connection) => {
      Hypercore.createProtocolStream(connection, {
        ondiscoverykey: (discoveryKey) => this._serve(connection, discoveryKey)
      })
      this._wakeup.addStream(connection)
    }
    this._session = null
    this._collectors = null
    // Only the collectors of the developer can make this key, in the two
    // scenarios
    this._writersKey = crypto.hash([WRITERS, collectorSecretKey])
    this._writers = null
    this._blind = null
    this._views = [] // of the shared database, open for the blind peers
    this._discovery = null
    this._sharedDiscovery = null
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
    return this._peers > 0
  }

  /**
   * True when the collector can write totals to the shared database. A new
   * collector cannot, until a collector that can write adds it.
   */
  get writable() {
    return this.shared.autobee !== null && this.shared.autobee.writable
  }

  async _open() {
    await this.installs.ready()
    await this.shared.ready()
    this.shared.bee.on('update', this._onupdate)

    if (this.blindPeers.length > 0) {
      this._blind = new BlindPeering(this.swarm.dht, this.store, {
        wakeup: this._wakeup,
        blindPeers: this.blindPeers.map((key) => ({ key }))
      })

      // Dashboards read the totals from the blind peers, also while the
      // collector is offline. blind-peering asks for the cores of the database
      // one time, and a new database has no view yet.
      const { autobee } = this.shared
      this._blind.addAutobaseBackground(autobee)
      for (const { key } of autobee.views()) {
        const view = this.store.get({ key })
        this._views.push(view)
        this._blind.addCoreBackground(view, { target: autobee.key })
      }
    }

    // Before anyone announces anything, so saved logs are not checked and
    // read again from the start
    await this._resume()

    // The blind peer announces the logs filed under the referrer: up to 32 on
    // connect, then each log that gets a new entry. An install that connects
    // on the topic announces its own log.
    const onannounce = (logs, peer) => {
      for (const { key } of logs) {
        this._watch(key, 0, peer.stream)

        // A connection gets only the logs that its peer names, also a log
        // that is followed already
        const core = this.logs.get(b4a.toString(key, 'hex'))
        if (core !== undefined) core.replicate(peer.stream)
      }
    }
    // Each session counts its peers, for `connected`
    const peers = { onpeeradd: () => this._peer(1), onpeerremove: () => this._peer(-1) }
    this._session = this._wakeup.session(this.referrer, { ...peers, onannounce })

    // The other collectors name the logs that they have, and get the logs of
    // this one. Each side copies the entries that it misses. A peer gets in
    // with the collector secret key, or with the metrics token if it is public.
    const secret = this.collectorKeyPair === null ? this.referrer : this.collectorKeyPair.secretKey
    this._collectors = this._wakeup.session(crypto.hash([COLLECTORS, secret]), {
      ...peers,
      onannounce,
      onpeeractive: (peer) => {
        const logs = [...this._accepted]
        for (let i = 0; i < logs.length; i += PART) this._name(peer, logs.slice(i, i + PART))
      }
    })

    // The writers of the shared database, and the collectors that want to
    // be one. A collector that is not a writer names its log to each peer,
    // and a writer adds it. The two sides replicate the logs of the shared
    // database, also a log that the database opens later.
    this._writers = this._wakeup.session(this._writersKey, {
      ...peers,
      onannounce: (logs) => this._add(logs).catch(safetyCatch),
      onpeeractive: (peer) => {
        if (!this.shared.autobee.writable) this._ask([peer])
        this._sharedLogs()
          .then((keys) => this._replicate(peer.stream, keys))
          .catch(safetyCatch)
      }
    })
    this.shared.autobee.on('writer', ({ core }) => {
      for (const peer of this._writers.peers) core.replicate(peer.stream)
    })

    if (this._blind !== null) {
      const referrer = this.store.get({ key: this.referrer })
      this.logs.set(b4a.toString(this.referrer, 'hex'), referrer)
      // Not awaited: that waits for the connection to the blind peer, and the
      // collector must open and take installs on the topic while it is offline
      this._blind.addCoreBackground(referrer, { target: this.referrer, referrer: this.referrer })
    }

    // Installs find the collector on the topic, and so do the other
    // collectors: only collectors announce there. The store is not replicated
    // with them: that sends the discovery key of each open core to each peer.
    this.swarm.on('connection', this._onconnection)
    this._discovery = this.swarm.join(topic(this.referrer), { server: true, client: true })

    // Readers find it on the discovery key of the shared database, and ask
    // for the cores of that database (see _serve)
    this._sharedDiscovery = this.swarm.join(this.shared.autobee.discoveryKey, {
      server: true,
      client: false
    })

    this._timer = setInterval(() => this.summarize().catch(safetyCatch), this.interval)
  }

  async _close() {
    clearInterval(this._timer)
    if (this.shared.autobee !== null) this.shared.bee.off('update', this._onupdate)
    this.swarm.off('connection', this._onconnection)
    // Null if it closes before it opened
    if (this._discovery !== null) await this._discovery.destroy()
    if (this._sharedDiscovery !== null) await this._sharedDiscovery.destroy()
    for (const session of [this._session, this._collectors, this._writers]) {
      if (session !== null) session.destroy()
    }
    if (this._blind !== null) await this._blind.close()
    for (const core of [...this.logs.values(), ...this._views]) await core.close()
    if (this._summarizing !== null) await this._summarizing.catch(safetyCatch)
    await this._writing
    await this.shared.close()
    await this.installs.close()
  }

  // A peer came to one of the sessions, or left it. A collector is a peer of
  // more than one session.
  _peer(change) {
    const before = this._peers
    this._peers += change
    if (this.closing !== null) return // the sessions close, the peers leave

    if (before === 0) this.emit('connect')
    if (this._peers === 0) this.emit('disconnect')
  }

  // Gives a core of the shared database to a peer that asks for it: the logs
  // of the writers and the views, which the blind peers hold too. A peer gets
  // no other core this way, and no core that it did not ask for.
  async _serve(connection, discoveryKey) {
    if (this.closing !== null) return // the connections of the swarm stay open

    const views = this.shared.autobee.views().map(({ key }) => key)
    const key = [...(await this._sharedLogs()), ...views].find((key) =>
      b4a.equals(crypto.discoveryKey(key), discoveryKey)
    )
    if (key !== undefined) await this._replicate(connection, [key])
  }

  // The keys of the logs of the shared database: of each writer, and of this
  // collector if it is not one yet
  async _sharedLogs() {
    const { autobee, bee } = this.shared
    const keys = [autobee.key, autobee.local.key]

    for await (const { key } of bee.createReadStream(under('writer/'))) {
      keys.push(b4a.from(b4a.toString(key).slice('writer/'.length), 'hex'))
    }
    return keys
  }

  async _replicate(connection, keys) {
    for (const key of keys) {
      const core = this.store.get({ key })
      await core.ready()
      core.replicate(connection)
      await core.close()
    }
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
    const info = await this._get(`inst/${id}/info`)
    if (info === null) return null

    return { accepted: info.accepted, latest: await this._get(`inst/${id}/latest`) }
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
  async samples(key, { from = 0, to = Infinity, wait = 0 } = {}) {
    const core = this.logs.get(b4a.toString(IdEnc.decode(key), 'hex'))
    if (core === undefined || !this._accepted.has(core)) return null

    // Its own session: the read of the log clears the requests of its session
    // (see _entry)
    const session = core.session()
    const deadline = Date.now() + wait
    const samples = []

    try {
      await session.ready()

      // From the newest entry back, because a log has no index by time.
      // Entry 0 is the join entry.
      const first = Math.max(1, session.length - SCAN)
      let older = false

      for (let end = session.length; end > first && !older; end -= CHUNK) {
        const start = Math.max(first, end - CHUNK)
        await fetch(session, start, end, deadline - Date.now())

        for (let i = end - 1; i >= start && !older; i--) {
          const block = await session.get(i, { wait: false })
          const value = block === null ? null : this._read(session, block)
          if (value === null || !Number.isSafeInteger(value.time)) continue

          if (value.time < from) older = true
          else if (value.time <= to) samples.push({ index: i, value })
        }
      }
    } finally {
      await session.close()
    }

    return samples.reverse()
  }

  /**
   * Removes rows, from the saved installs and from the totals. This does not
   * block an install: it is saved again with its next sample. A total is
   * written again when its period gets a new sample.
   *
   * @param {string[]} keys
   */
  async remove(keys) {
    await this._write((batch) => {
      for (const key of keys) batch.tryDelete(b4a.from(key))
    })

    const shared = keys.filter((key) => key.startsWith('agg/'))
    if (shared.length > 0) await this.shared.write({ del: shared })
  }

  /**
   * A total that waits for the count step, counted from its sample rows as
   * the count step does it. The terminal shows it while the period runs.
   *
   * @param {string} key - `agg/<group>/<length>/<period>`
   * @returns {Promise<object | null>} Null if no total waits under this key.
   */
  async total(key) {
    const [, ...group] = key.split('/')
    const period = group.pop()
    const label = group.pop()
    const mark = `dirty/${label}/${period}/${group.join('/')}`
    return (await this._get(mark)) === null ? null : this._total(mark)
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
  async pending({ running = totals.LENGTHS } = {}) {
    const now = Date.now()
    const list = []
    for (const mark of await this._keys(under('dirty/'))) {
      if (this.closing !== null) break

      const [, label, period] = mark.split('/')
      if (!running.includes(label) && period >= totals.running(label, now)) continue

      const value = await this._total(mark)
      if (value === null) continue // someone removed the rows

      list.push({ key: toKey(mark), value })
    }
    return list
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
    await this._write((batch) => put(batch, 'counted', now))

    // Not a writer of the shared database yet: it asks again. The marks and
    // the sample rows stay, so the totals are counted when it is one.
    if (!this.shared.autobee.writable) {
      this._ask(this._writers.peers)
      return
    }

    // A total is written one time, after its period is over
    const marks = []
    for (const label of totals.LENGTHS) {
      const dir = `dirty/${label}/`
      const over = { ...under(dir), lt: b4a.from(dir + totals.running(label, now)) }
      marks.push(...(await this._keys(over)))
    }
    if (marks.length > 0) await this._write((batch) => this._count(batch, marks, now))

    const old = { ...under('samples/'), lt: b4a.from('samples/' + totals.oldest(now)) }
    const keys = await this._keys(old)
    if (keys.length > 0 && this.closing === null) await this.remove(keys)

    await this._drop(now)
  }

  // Drops the entries of the logs that are older than the retention. Only
  // entries that were read, and not the newest of them: a collector that gets
  // the log from this one reads it.
  async _drop(now) {
    for (const core of this._accepted) {
      if (this.closing !== null) return
      const latest = await this._get(`inst/${IdEnc.encode(core.key)}/latest`)
      if (latest !== null) await retention.drop(core, latest.index, this.retention, now)
    }
  }

  // Runs in the write queue, so no row changes in the meantime
  async _count(batch, marks, now) {
    const put = []
    const counted = []

    for (const mark of marks) {
      if (this.closing !== null) return // the marks stay

      // A total is counted when its period is over, and one more time when
      // its grace time is over, with the samples that came late. Until then
      // the mark of a late sample stays.
      const [, label, period] = mark.split('/')
      const key = toKey(mark)
      const row = await this.shared.bee.get(b4a.from(key))
      if (row !== null && !totals.final(`${label}/${period}`, now)) continue
      counted.push(mark)

      const total = await this._total(mark)
      if (total === null) continue // someone removed the rows

      const count = row === null ? 0 : JSON.parse(b4a.toString(row.value)).count

      // Only if it counts more samples than the row in the database
      if (total.samples > count) put.push([key, { count: total.samples, value: total }])
    }

    // All totals in one entry, or in parts if there are many. Before the
    // marks are deleted: after a crash in between, the totals are counted
    // again, with the same result, and not written again.
    for (let i = 0; i < put.length; i += ROWS) {
      await this.shared.write({ put: Object.fromEntries(put.slice(i, i + ROWS)) })
    }
    for (const mark of counted) batch.tryDelete(b4a.from(mark))
  }

  // The total of a mark dirty/<length>/<period>/<group>: of the sample rows
  // in the 5 minutes of the period. Null without rows.
  async _total(mark) {
    const [, label, period, ...group] = mark.split('/')
    const installs = new Map()

    for (const row of totals.rows(`${label}/${period}`)) {
      const dir = `samples/${row}/${group.join('/')}/`
      for await (const { key, value } of this.installs.createReadStream(under(dir))) {
        const [id, entry] = b4a.toString(key).slice(dir.length).split('/')
        if (!installs.has(id)) installs.set(id, [])
        installs.get(id).push({ entry, row: JSON.parse(b4a.toString(value)) })
      }
    }
    if (installs.size === 0) return null

    // In the order of the log. The time of a later sample can be in earlier
    // 5 minutes, such as after the clock of the install changed.
    // The entry is padded, so the text sorts as the number.
    const ordered = [...installs.values()].map((rows) =>
      rows.sort((a, b) => (a.entry < b.entry ? -1 : 1)).map(({ row }) => row)
    )
    return totals.count(ordered)
  }

  async _keys(range) {
    const keys = []
    for await (const { key } of this.installs.createReadStream(range)) keys.push(b4a.toString(key))
    return keys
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
    // After a long time away, the entries that it missed are not read (see
    // _follow). A collector with no saved time is new. After more than the
    // retention, the install can have dropped them.
    const counted = await this._get('counted')
    const limit = Math.min(this.maxOutage || Infinity, this.retention)
    const away = counted === null ? this.maxOutage > 0 : Date.now() - counted > limit
    const next = new Map()

    // Per install, the info row comes before the latest row
    for await (const { key, value } of this.installs.createReadStream(under('inst/'))) {
      const [, id, row] = b4a.toString(key).split('/')
      if (row === 'info') next.set(id, 1)
      if (row === 'latest') next.set(id, JSON.parse(b4a.toString(value)).index + 1)
    }

    for (const [id, start] of next) this._watch(IdEnc.decode(id), start, null, away)
  }

  // Names logs to a collector. The logs are replicated on its connection, and
  // it does the same, so each side gets the entries that it misses.
  _name(peer, logs) {
    this._collectors.announce(
      peer,
      logs.map(({ key, length }) => ({ key, length }))
    )
    for (const core of logs) core.replicate(peer.stream)
  }

  // Asks writers of the shared database to add the log of this collector
  _ask(peers) {
    const { key, length } = this.shared.autobee.local
    for (const peer of peers) this._writers.announce(peer, [{ key, length }])
  }

  // Adds the logs that collectors of the developer named, as writers of the
  // shared database
  async _add(logs) {
    if (!this.shared.autobee.writable) return
    await this.shared.write({ add: logs.map(({ key }) => key) })
  }

  // start: the first entry to read, or 0 for a log that is not accepted yet.
  // from: the connection that named the log, if one did.
  // away: a saved log after a long time away.
  _watch(key, start = 0, from = null, away = false) {
    const id = b4a.toString(key, 'hex')
    if (this.closing !== null || this.logs.has(id)) return

    const core = this.store.get({ key })
    this.logs.set(id, core)
    this._follow(core, start, from, away).catch(safetyCatch) // fails when the collector closes
  }

  async _follow(core, start, from, away) {
    await core.ready()
    if (this._blind !== null) {
      this._blind.addCoreBackground(core, { target: this.referrer, referrer: this.referrer })
    }

    const fresh = start === 0
    if (fresh) {
      if (!(await this._accept(core))) return
      start = 1
    }

    // The collectors that are connected get a notice, but not the one that
    // named the log. The others get it in the list when they connect.
    this._accepted.add(core)
    for (const peer of this._collectors.peers) {
      if (peer.stream !== from) this._name(peer, [core])
    }

    const id = IdEnc.encode(core.key)

    // After a long time away, a saved log is as long as it was. The first
    // peer that has the log says how long it is now.
    if (away) {
      if (core.peers.length === 0) await new Promise((resolve) => core.once('peer-add', resolve))
      await core.update({ wait: true })
    }

    // A log with samples that the collector did not read: from before it saw
    // the log, or from the time it was away. They are not read: the newest
    // one is the start value of the counters, saved and not counted. The
    // length of a new log came with its first entry. A length is signed.
    let first = -1
    if ((fresh || away) && core.length > start) first = start = core.length - 1

    let previous = await this._lastCounted(id)

    for (let i = start; this.closing === null; i++) {
      const block = await this._entry(core, i)

      // No connected peer has the entry any more: the install or a blind peer
      // dropped it. The newest entry is the start value, as for a new log. If
      // no newer entry is known, the collector waits at this one: a peer can
      // bring it back, or a newer one. A blind peer that cleared the entries
      // cannot prove a newer length to a log that is older than its clear.
      if (block === null) {
        await core.update({ wait: true })
        const newest = core.length - 1
        if (newest > i) {
          first = i = newest
          previous = null
        }
        i--
        continue
      }

      const value = this._read(core, block)
      if (value === null || this.closing !== null) continue

      if (i === first) {
        await this._write((batch) => put(batch, `inst/${id}/latest`, { index: i, value }))
        previous = totals.read(value).sample
        continue
      }

      const { sample, changes, periods, reason } = compare(value, previous)

      await this._write(async (batch) => {
        // Only missing when someone removed it
        if ((await this._get(`inst/${id}/info`)) === null) putInfo(batch, id)
        put(batch, `inst/${id}/latest`, { index: i, value })

        if (reason !== null) return
        const { time, group } = sample
        const entry = String(i).padStart(10, '0')
        put(batch, `samples/${totals.row(time)}/${group}/${id}/${entry}`, changes)
        for (const period of periods) put(batch, `dirty/${period}/${group}`, true)
      })

      if (sample !== null) previous = sample
      this.emit('sample', core.key, value)
      if (reason !== null) this.emit('skip', core.key, reason)
    }
  }

  // The saved sample of an install, if the next one can be compared with it
  async _lastCounted(id) {
    const latest = await this._get(`inst/${id}/latest`)
    return latest === null ? null : totals.read(latest.value).sample
  }

  // The sample in an entry, or null if it is not one
  _read(core, block) {
    const value = entry.unseal(block, core.key, this.collectorKeyPair)
    return value !== null && value.type === 'sample' ? value : null
  }

  // Entry i of a log, or null when no connected peer has it any more. It
  // waits while no peer is connected, and while a peer has the entry or did
  // not say yet that it does not have it. One request stays open, so a slow
  // peer can answer it.
  async _entry(core, i) {
    let skip = false
    const check = setInterval(() => {
      if (!gone(core, i)) return
      skip = true
      core.clearRequests(core.activeRequests) // only this one on the session
    }, this.recheck)

    try {
      return await core.get(i)
    } catch (err) {
      if (!skip) throw err
      return null
    } finally {
      clearInterval(check)
    }
  }

  // Checks that the first entry is a join entry, and saves the install if it is
  async _accept(core) {
    // Only the first entry is downloaded until it checks out
    const block = await this._entry(core, 0)

    // Gone, such as at a blind peer that cleared the log. The log is not
    // rejected: the collector forgets it, and checks it again when a peer
    // names it again.
    if (block === null) {
      this.logs.delete(b4a.toString(core.key, 'hex'))
      await core.close()
      return false
    }

    const join = entry.unseal(block, core.key, this.collectorKeyPair)
    const member = join !== null && join.type === 'join'

    if (!member) {
      this.emit('reject', core.key)
      return false
    }

    await this._write((batch) => putInfo(batch, IdEnc.encode(core.key)))
    this.emit('accept', core.key)
    return true
  }
}

function openShared(store, keys) {
  return new Shared(store.namespace('shared'), keys)
}

// Asks the connected peers for the entries of a range that are not stored
// here, and waits for them for up to `ms`. An entry that no peer has does not
// come: the wait ends then, and the entries that came stay.
async function fetch(core, start, end, ms) {
  if (ms <= 0 || core.peers.length === 0) return
  if (await core.has(start, end)) return

  const range = core.download({ start, end })
  let timer = null
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms)
  })

  await Promise.race([range.done().catch(safetyCatch), timeout])
  clearTimeout(timer)
  range.destroy()
}

// True if entry i is in the log and each connected peer said that it does not
// have it: with its length, or with its bitfield. A peer sends that bitfield
// when the collector asks for the entry, and a drop message when it clears
// entries. False with no connected peer: an install that is offline can still
// have the entry. blind-peer checks if a peer has a block in the same way.
function gone(core, i) {
  if (core.peers.length === 0) return false

  let written = i < core.length
  for (const peer of core.peers) {
    if (!peer.remoteSynced) return false // its length is not known yet
    if (i >= peer.remoteLength) continue

    written = true
    const { remoteBitfield } = peer
    if (i < peer.remoteContiguousLength || remoteBitfield.get(i)) return false
    if (remoteBitfield.getBitfield(i) === null) return false // no answer yet
  }
  return written
}

// What a sample adds to the one before it, or the reason why it does not count
function compare(value, previous) {
  const { sample, reason } = totals.read(value)
  if (sample === null) return { sample, reason }

  const changes = totals.change(sample, previous)
  if (changes === null) return { sample, reason: 'a counter dropped' }

  // Only in the totals whose grace time is not over
  const periods = totals.periods(sample.time, Date.now())
  if (periods.length === 0) return { sample, reason: 'too old or too far ahead' }

  return { sample, changes, periods, reason: null }
}

// The key of the total of a mark: dirty/<length>/<period>/<group> is
// agg/<group>/<length>/<period>
function toKey(mark) {
  const [, label, period, ...group] = mark.split('/')
  return `agg/${group.join('/')}/${label}/${period}`
}

function putInfo(batch, id) {
  put(batch, `inst/${id}/info`, { accepted: Date.now() })
}

function put(batch, key, value) {
  batch.tryPut(b4a.from(key), b4a.from(JSON.stringify(value)))
}
