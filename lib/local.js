// The local database: what the collector knows about each install. Never
// shared, because it holds per-install data. It is in the RocksDB of the
// store, next to the cores. A deleted row leaves the disk at a compaction.
// The rows:
//   inst/<log key>/info and latest               see install() in lib/collector.js
//   samples/<period>/<group>/<log key>/<entry>   see lib/totals.js
//   dirty/<length>/<period>/<group>              has rows that are not counted
//   counted                                      the time of the last count step
// A group is <version>/<platform>/<process>. A length is 5m, 1h or 1d.
// The sample rows are per 5 minutes.
const b4a = require('b4a')
const safetyCatch = require('safety-catch')
const json = require('./json')

module.exports = class Local {
  /**
   * @param {Corestore} store - Where the database is stored.
   */
  constructor(store) {
    this.store = store
    // The default column family: the cores are in another one
    this.db = store.storage.rocks.session()
    this._writing = Promise.resolve()
  }

  // The store opens the database, with its own checks
  ready() {
    return this.store.ready()
  }

  close() {
    return this.db.close()
  }

  /**
   * The rows, read-only, with the read methods of a Hyperbee: `get` and
   * `peek` give `{ key, value }` or null, and `createReadStream` gives
   * `{ key, value }`, as buffers.
   */
  reader() {
    return {
      get: async (key) => {
        const value = await this.db.get(key)
        return value === null ? null : { key, value }
      },
      peek: (range) => this.db.peek(range),
      createReadStream: (range) => this.db.iterator(range)
    }
  }

  /** Resolves when the last write is done, also one that failed. */
  flushed() {
    return this._writing
  }

  /**
   * @param {string} key
   * @returns {Promise<any>} The value of the row, or null without a row.
   */
  async get(key) {
    const value = await this.db.get(b4a.from(key))
    return value === null ? null : json.decode(value)
  }

  /**
   * @param {object} range - As `iterator` of the database takes it.
   * @returns {Promise<string[]>} The keys of the rows in the range.
   */
  async keys(range) {
    const keys = []
    for await (const key of this.db.keys(range)) keys.push(b4a.toString(key))
    return keys
  }

  /**
   * Writes rows, all at once. Writes run one after another, so close() of
   * the collector can wait for the last one.
   *
   * @param {function({ put: function(string, any), del: function(string), delRange: function({ gte: Buffer, lt: Buffer }) }): any} fill -
   *   Puts and deletes the rows of this write. Can be async. `delRange`
   *   deletes a range as lib/rows.js gives it.
   */
  write(fill) {
    const write = this._writing.then(async () => {
      const batch = this.db.write()
      try {
        await fill({
          put: (key, value) => batch.tryPut(b4a.from(key), json.encode(value)),
          del: (key) => batch.tryDelete(b4a.from(key)),
          delRange: ({ gte, lt }) => batch.tryDeleteRange(gte, lt)
        })
        await batch.flush()
      } finally {
        // A batch that is not destroyed keeps the store from closing
        batch.destroy()
      }
    })
    this._writing = write.catch(safetyCatch)
    return write
  }
}
