// Reads the shared database of a collector with its read token, from the
// blind peers. pear-dashboard uses it.
const ReadyResource = require('ready-resource')
const ReadToken = require('./read-token')
const Shared = require('./shared')

// Time before the next try to connect to a blind peer, in ms. The last one
// repeats.
const BACKOFF = [1000, 2000, 5000, 15_000, 30_000, 60_000]

// A connection that stayed open for this long was a good one: the next try
// starts from the first wait again
const STABLE = 10_000

module.exports = class Reader extends ReadyResource {
  /**
   * Emits `update` when the rows changed, and `connect` and `disconnect` when
   * `connected` changes.
   *
   * @param {Corestore} store - Where the copy of the database is stored. Stays
   *   open on close.
   * @param {object} opts
   * @param {HyperDHT} opts.dht - Used to reach the blind peers. Stays open on
   *   close.
   * @param {string} opts.token - The read token.
   * @param {number[]} [opts.backoff] - Time before each next try to connect to
   *   a blind peer, in ms.
   * @throws If the token is not a valid read token.
   */
  constructor(store, { dht, token, backoff = BACKOFF }) {
    super()

    const { key, encryptionKey, blindPeers } = ReadToken.decode(token)

    this.dht = dht
    this.blindPeers = blindPeers
    this.backoff = backoff

    // Each database in its own part of the store, so a new token does not
    // open the copy that an earlier token left there
    this._shared = new Shared(store.namespace(key), { key, encryptionKey })
    this._sockets = new Set()
    this._timers = new Set()
    this._connections = 0 // open ones
  }

  /** The rows of the database, as a Hyperbee. Read-only. */
  get bee() {
    return this._shared.bee
  }

  /**
   * True while a connection to a blind peer is open. The rows that the reader
   * has can also be read without one.
   */
  get connected() {
    return this._connections > 0
  }

  async _open() {
    await this._shared.ready()
    this.bee.on('update', () => this.emit('update'))

    // blind-peering puts the database on the blind peers closest to its key,
    // not on all of them. Connecting to all finds it without the same math.
    for (const key of this.blindPeers) this._connect(key, 0)
  }

  async _close() {
    for (const timer of this._timers) clearTimeout(timer)
    for (const socket of this._sockets) socket.destroy()
    await this._shared.close()
  }

  // Keeps one connection to a blind peer, until close. `tries` counts the
  // connections before this one that did not hold.
  _connect(key, tries) {
    if (this.closing || this.dht.destroyed) return

    const socket = this.dht.connect(key)
    let openedAt = 0

    this._sockets.add(socket)
    this._shared.autobee.replicate(socket)

    socket.on('error', () => {}) // the close that follows is handled
    socket.on('open', () => {
      openedAt = Date.now()
      if (++this._connections === 1) this.emit('connect')
    })
    socket.on('close', () => {
      this._sockets.delete(socket)
      if (openedAt > 0 && --this._connections === 0) this.emit('disconnect')
      if (this.closing) return

      if (openedAt > 0 && Date.now() - openedAt >= STABLE) tries = 0
      const wait = this.backoff[Math.min(tries, this.backoff.length - 1)]

      // Not all readers at the same time, after a blind peer was away
      const timer = setTimeout(
        () => {
          this._timers.delete(timer)
          this._connect(key, tries + 1)
        },
        wait + Math.random() * 0.5 * wait
      )
      this._timers.add(timer)
    })
  }
}
