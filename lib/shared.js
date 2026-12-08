// The shared database: the totals, for dashboards. An encrypted Autobee that
// only the collector writes to. The read token may be public, so holding both
// keys must not be enough to change anything in it.
const Autobee = require('autobee')
const b4a = require('b4a')
const ReadyResource = require('ready-resource')

module.exports = class Shared extends ReadyResource {
  /**
   * @param {Corestore} store - Where the database is stored. Stays open on
   *   close.
   * @param {object} [opts] - Both keys to read the database of a collector.
   *   Without them it is the collector's own, with keys made from the store.
   * @param {Buffer} [opts.key]
   * @param {Buffer} [opts.encryptionKey]
   */
  constructor(store, { key = null, encryptionKey = null } = {}) {
    super()
    if (key !== null && encryptionKey === null) throw new Error('missing the encryption key')

    this.store = store
    this.autobee = null // to replicate, and for the blind peers
    this._keys = { key, encryptionKey }
  }

  /**
   * @param {Buffer} row - A row of the database, as `bee` gives it.
   * @returns {object} Its value, without the count.
   */
  static value(row) {
    return JSON.parse(b4a.toString(row)).value
  }

  get key() {
    return this.autobee.key
  }

  get encryptionKey() {
    return this.autobee.encryptionKey
  }

  get bee() {
    return this.autobee.view
  }

  async _open() {
    const { key, encryptionKey } = this._keys

    // Autobee closes the store it gets, so it gets its own. Not with
    // session(): that one is outside the namespace, and Autobee names its log
    // 'local', the same in every database of the store.
    this.autobee = new Autobee(this.store.namespace('autobee'), key, {
      encryptionKey: encryptionKey || (await createEncryptionKey(this.store)),
      apply,
      // By default, entries of any writer get to apply, and the version of the
      // database that any writer has is trusted and can replace ours
      optimistic: false,
      isTrusted: (writer) => b4a.equals(writer, this.autobee.key)
    })
    await this.autobee.ready()
  }

  async _close() {
    if (this.autobee !== null) await this.autobee.close() // null if never opened
  }

  /**
   * Puts and deletes rows, all at once. A put replaces a row only if its
   * count is higher, or equal with greater bytes (see apply).
   *
   * @param {object} changes
   * @param {object} [changes.put] - Rows by key, each `{ count, value }` with
   *   a JSON object as value.
   * @param {string[]} [changes.del] - Keys of rows.
   * @throws If this is a reader.
   */
  async write({ put = {}, del = [] }) {
    if (!this.autobee.writable) throw new Error('a reader cannot write')
    await this.autobee.append(b4a.from(JSON.stringify({ put, del })))
  }
}

// Every reader builds its rows with this function, from the same entries. It
// must do the same for an entry forever, also in later versions, so it knows
// nothing about metrics: it compares a count and bytes.
async function apply(nodes, view, host) {
  for (const node of nodes) {
    // Acks have no value. Only the collector's entries count, and its key is
    // the key of the database.
    if (node.value === null || !b4a.equals(node.key, host.key)) continue

    const { put, del } = JSON.parse(b4a.toString(node.value))
    const batch = view.write()

    for (const [key, row] of Object.entries(put)) {
      // No throw for a bad row: that closes the database
      if (!isValid(row)) continue

      const next = b4a.from(JSON.stringify({ count: row.count, value: row.value }))
      const current = await view.get(b4a.from(key))
      if (current !== null && !replaces(row.count, next, current.value)) continue

      batch.tryPut(b4a.from(key), next)
    }
    // A delete always applies. A later put brings the row back.
    for (const key of del) batch.tryDelete(b4a.from(key))

    // Per entry, so the next entry reads the rows of this one
    await batch.flush()
  }
}

// A row is { count, value }
function isValid(row) {
  if (row === null || !Number.isSafeInteger(row.count) || row.count < 0) return false
  return typeof row.value === 'object' && row.value !== null && !Array.isArray(row.value)
}

// The higher count wins. With an equal count the greater bytes win, so two
// puts give the same row in each order.
function replaces(count, row, current) {
  const other = JSON.parse(b4a.toString(current)).count
  return count > other || (count === other && b4a.compare(row, current) > 0)
}

async function createEncryptionKey(store) {
  const { secretKey } = await store.createKeyPair('shared-encryption')
  return secretKey.subarray(0, 32)
}
