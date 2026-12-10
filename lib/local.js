// The local database: what the collector knows about each install. Never
// shared, because it holds per-install data. The rows:
//   inst/<log key>/info and latest               see install() in lib/collector.js
//   samples/<period>/<group>/<log key>/<entry>   see lib/totals.js
//   dirty/<length>/<period>/<group>              has rows that are not counted
//   counted                                      the time of the last count step
// A group is <version>/<platform>/<process>. A length is 5m, 1h or 1d.
// The sample rows are per 5 minutes.
const b4a = require('b4a')
const Hyperbee = require('hyperbee2')
const safetyCatch = require('safety-catch')
const json = require('./json')

// Database nodes kept in memory. Writes get slow when the nodes in use do not
// fit: the default of 4096 is enough for 10,000 installs, but not for 100,000.
const CACHE = 65536

module.exports = class Local {
  /**
   * @param {Corestore} store - Where the database is stored.
   */
  constructor(store) {
    this.bee = new Hyperbee(store, { maxCacheSize: CACHE })
    this._writing = Promise.resolve()
  }

  ready() {
    return this.bee.ready()
  }

  close() {
    return this.bee.close()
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
    const node = await this.bee.get(b4a.from(key))
    return node === null ? null : json.decode(node.value)
  }

  /**
   * @param {object} range - As `createReadStream` of the database takes it.
   * @returns {Promise<string[]>} The keys of the rows in the range.
   */
  async keys(range) {
    const keys = []
    for await (const { key } of this.bee.createReadStream(range)) keys.push(b4a.toString(key))
    return keys
  }

  /**
   * Writes rows, all at once. Writes run one after another, so close() of
   * the collector can wait for the last one.
   *
   * @param {function({ put: function(string, any), del: function(string) }): any} fill -
   *   Puts and deletes the rows of this write. Can be async.
   */
  write(fill) {
    const write = this._writing.then(async () => {
      const batch = this.bee.write()
      await fill({
        put: (key, value) => batch.tryPut(b4a.from(key), json.encode(value)),
        del: (key) => batch.tryDelete(b4a.from(key))
      })
      await batch.flush()
    })
    this._writing = write.catch(safetyCatch)
    return write
  }
}
