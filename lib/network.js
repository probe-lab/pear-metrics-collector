// The network of a collector: it announces on the topic of the app and of
// the shared database, and talks to the installs, the blind peers and the
// other collectors of the app.
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const BlindPeering = require('blind-peering')
const Hypercore = require('hypercore')
const Wakeup = require('protomux-wakeup')
const safetyCatch = require('safety-catch')
const { topic } = require('pear-metrics/lib/format')

// Label in the key of the wakeup session between collectors. Not the label of
// the topic: the DHT nodes see the topic.
const COLLECTORS = b4a.from('pear-metrics/collectors-session')

// Label in the key of the wakeup session between the writers of the shared
// database
const WRITERS = b4a.from('pear-metrics/writers-session')

// Logs in one notice to a collector: about 35 kB. The list of all logs goes
// in parts, because one message cannot be larger than 16 MB.
const PART = 1000

module.exports = class Network {
  /**
   * @param {Hyperswarm} swarm - Stays open on close.
   * @param {Corestore} store - The store of the collector. It is not
   *   replicated with a peer: that sends the discovery key of each open core.
   * @param {Shared} shared - The shared database.
   * @param {Logs} logs - The install logs. It gets the logs that peers name.
   * @param {object} opts
   * @param {Buffer} opts.referrer - From the metrics token.
   * @param {Buffer[]} opts.blindPeers - From the metrics token.
   * @param {object | null} opts.collectorKeyPair - Null with a public token.
   * @param {Buffer} opts.collectorSecretKey
   * @param {function(): boolean} opts.isClosing - True when the collector
   *   closes.
   * @param {function(string, ...any)} opts.emit - Emits an event of the
   *   collector: `connect` and `disconnect`.
   */
  constructor(
    swarm,
    store,
    shared,
    logs,
    { referrer, blindPeers, collectorKeyPair, collectorSecretKey, isClosing, emit }
  ) {
    this.swarm = swarm
    this.store = store
    this.shared = shared
    this.logs = logs
    this.referrer = referrer
    this.blindPeers = blindPeers
    this.collectorKeyPair = collectorKeyPair
    this.isClosing = isClosing
    this.emit = emit

    this._peers = 0 // of the three sessions below

    this.wakeup = new Wakeup()
    this._onconnection = (connection) => {
      Hypercore.createProtocolStream(connection, {
        ondiscoverykey: (discoveryKey) => this._serve(connection, discoveryKey)
      })
      this.wakeup.addStream(connection)
    }
    this._session = null
    this._collectors = null
    // Only the collectors of the developer can make this key, in the two
    // scenarios
    this._writersKey = crypto.hash([WRITERS, collectorSecretKey])
    this.writers = null
    this._blind = null
    this._views = [] // of the shared database, open for the blind peers
    this._discovery = null
    this._sharedDiscovery = null
  }

  /**
   * True while an install, a blind peer or another collector of the app is
   * connected.
   */
  get connected() {
    return this._peers > 0
  }

  /**
   * Puts the shared database on the blind peers. Dashboards read the totals
   * from there, also while the collector is offline. After the shared
   * database is ready.
   */
  backup() {
    if (this.blindPeers.length === 0) return

    this._blind = new BlindPeering(this.swarm.dht, this.store, {
      wakeup: this.wakeup,
      blindPeers: this.blindPeers.map((key) => ({ key }))
    })

    // blind-peering asks for the cores of the database one time, and a new
    // database has no view yet
    this._blind.addAutobaseBackground(this.shared.autobee)
    for (const key of this.shared.views()) {
      const view = this.store.get({ key })
      this._views.push(view)
      this._blind.addCoreBackground(view, { target: this.shared.key })
    }
  }

  /**
   * Opens the sessions and announces on the two topics. After the saved logs
   * are open, so they are not checked and read again from the start.
   */
  announce() {
    // The blind peer announces the logs filed under the referrer: up to 32 on
    // connect, then each log that gets a new entry. An install that connects
    // on the topic announces its own log.
    const onannounce = (logs, peer) => {
      for (const { key } of logs) {
        this.logs.watch(key, peer.stream)

        // A connection gets only the logs that its peer names, also a log
        // that is followed already
        const core = this.logs.cores.get(b4a.toString(key, 'hex'))
        if (core !== undefined) core.replicate(peer.stream)
      }
    }
    // Each session counts its peers, for `connected`
    const peers = { onpeeradd: () => this._peer(1), onpeerremove: () => this._peer(-1) }
    this._session = this.wakeup.session(this.referrer, { ...peers, onannounce })

    // The other collectors name the logs that they have, and get the logs of
    // this one. Each side copies the entries that it misses. A peer gets in
    // with the collector secret key, or with the metrics token if it is public.
    const secret = this.collectorKeyPair === null ? this.referrer : this.collectorKeyPair.secretKey
    this._collectors = this.wakeup.session(crypto.hash([COLLECTORS, secret]), {
      ...peers,
      onannounce,
      onpeeractive: (peer) => {
        const logs = [...this.logs.accepted.keys()]
        for (let i = 0; i < logs.length; i += PART) this._name(peer, logs.slice(i, i + PART))
      }
    })

    // The writers of the shared database, and the collectors that want to
    // be one. A collector that is not a writer names its log to each peer,
    // and a writer adds it. The two sides replicate the logs of the shared
    // database, also a log that the database opens later.
    this.writers = this.wakeup.session(this._writersKey, {
      ...peers,
      onannounce: (logs) => this._add(logs).catch(safetyCatch),
      onpeeractive: (peer) => {
        if (!this.shared.writable) this._ask([peer])
        this.shared
          .logs()
          .then((keys) => this._replicate(peer.stream, keys))
          .catch(safetyCatch)
      }
    })
    this.shared.autobee.on('writer', ({ core }) => {
      for (const peer of this.writers.peers) core.replicate(peer.stream)
    })

    if (this._blind !== null) {
      const referrer = this.store.get({ key: this.referrer })
      this.logs.cores.set(b4a.toString(this.referrer, 'hex'), referrer)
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
    this._sharedDiscovery = this.swarm.join(this.shared.discoveryKey, {
      server: true,
      client: false
    })
  }

  async close() {
    this.swarm.off('connection', this._onconnection)
    // Null if it closes before it opened
    if (this._discovery !== null) await this._discovery.destroy()
    if (this._sharedDiscovery !== null) await this._sharedDiscovery.destroy()
    for (const session of [this._session, this._collectors, this.writers]) {
      if (session !== null) session.destroy()
    }
    if (this._blind !== null) await this._blind.close()
  }

  /** Closes the views of the shared database that are open for the blind peers. */
  async closeViews() {
    for (const view of this._views) await view.close()
  }

  /** Puts an install log on the blind peers of the metrics token. */
  keep(core) {
    if (this._blind === null) return
    this._blind.addCoreBackground(core, { target: this.referrer, referrer: this.referrer })
  }

  /**
   * Names an accepted log to the collectors that are connected, but not to
   * the one that named it. The others get it in the list when they connect.
   *
   * @param {Hypercore} core
   * @param {object | null} from - The connection that named the log, if one
   *   did.
   */
  name(core, from) {
    for (const peer of this._collectors.peers) {
      if (peer.stream !== from) this._name(peer, [core])
    }
  }

  /** Asks the writers that are connected to add the log of this collector. */
  ask() {
    this._ask(this.writers.peers)
  }

  // A peer came to one of the sessions, or left it. A collector is a peer of
  // more than one session.
  _peer(change) {
    const before = this._peers
    this._peers += change
    if (this.isClosing()) return // the sessions close, the peers leave

    if (before === 0) this.emit('connect')
    if (this._peers === 0) this.emit('disconnect')
  }

  // Gives a core of the shared database to a peer that asks for it: the logs
  // of the writers and the views, which the blind peers hold too. A peer gets
  // no other core this way, and no core that it did not ask for.
  async _serve(connection, discoveryKey) {
    if (this.isClosing()) return // the connections of the swarm stay open

    const views = this.shared.views()
    const key = [...(await this.shared.logs()), ...views].find((key) =>
      b4a.equals(crypto.discoveryKey(key), discoveryKey)
    )
    if (key !== undefined) await this._replicate(connection, [key])
  }

  async _replicate(connection, keys) {
    for (const key of keys) {
      const core = this.store.get({ key })
      await core.ready()
      core.replicate(connection)
      await core.close()
    }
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
    const { key, length } = this.shared.local
    for (const peer of peers) this.writers.announce(peer, [{ key, length }])
  }

  // Adds the logs that collectors of the developer named, as writers of the
  // shared database
  async _add(logs) {
    if (!this.shared.writable) return
    await this.shared.write({ add: logs.map(({ key }) => key) })
  }
}
