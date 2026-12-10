// The shared database: the totals, for dashboards. An encrypted Autobee that
// only the collectors of the developer write to. The read token may be public,
// so holding both keys must not be enough to change anything in it.
const Autobee = require('autobee')
const b4a = require('b4a')
const ReadyResource = require('ready-resource')
const json = require('./json')
const rows = require('./rows')

module.exports = class Shared extends ReadyResource {
  /**
   * @param {Corestore} store - Where the database is stored. Stays open on
   *   close.
   * @param {object} [opts] - Both keys to open a database that exists.
   *   Without them it is a new one, with keys made from the store.
   * @param {Buffer} [opts.key]
   * @param {Buffer} [opts.encryptionKey]
   * @param {boolean} [opts.fastForward] - False builds each row from the
   *   logs. By default the database can take the rows that a writer built,
   *   and then it has only the rows that it read: a read of a different row
   *   waits for a peer.
   */
  constructor(store, { key = null, encryptionKey = null, fastForward = true } = {}) {
    super()
    if (key !== null && encryptionKey === null) throw new Error('missing the encryption key')

    this.store = store
    this.autobee = null // to replicate, and for the blind peers
    this._keys = { key, encryptionKey }
    this._fastForward = fastForward
  }

  /**
   * @param {Buffer} row - A row of the database, as `bee` gives it.
   * @returns {object} Its value, without the count.
   */
  static value(row) {
    return json.decode(row).value
  }

  /**
   * @param {Buffer} row - A row of the database, as `bee` gives it.
   * @returns {number} Its count: for a total, the number of samples in it.
   */
  static count(row) {
    return json.decode(row).count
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

  get discoveryKey() {
    return this.autobee.discoveryKey
  }

  /**
   * True when this one can write to the database: the first writer, or one
   * that a writer added.
   */
  get writable() {
    return this.autobee !== null && this.autobee.writable
  }

  /**
   * The log of this one in the database. A collector that is not a writer
   * yet names it to the writers, and one of them adds it.
   */
  get local() {
    return this.autobee.local
  }

  /**
   * @returns {Promise<Buffer[]>} The keys of the logs of the database: of
   *   each writer, and of this one if it is not a writer yet.
   */
  async logs() {
    const keys = [this.autobee.key, this.autobee.local.key]

    for await (const { key } of this.bee.createReadStream(rows.under(rows.WRITERS))) {
      keys.push(b4a.from(rows.parseWriter(b4a.toString(key)), 'hex'))
    }
    return keys
  }

  /**
   * @returns {Buffer[]} The keys of the views of the database: the rows as
   *   the writers built them. The blind peers hold them too.
   */
  views() {
    return this.autobee.views().map(({ key }) => key)
  }

  async _open() {
    const { key, encryptionKey } = this._keys

    // Autobee closes the store it gets, so it gets its own. Not with
    // session(): that one is outside the namespace, and Autobee names its log
    // 'local', the same in every database of the store.
    this.autobee = new Autobee(this.store.namespace('autobee'), key, {
      encryptionKey: encryptionKey || (await createEncryptionKey(this.store)),
      fastForward: this._fastForward ? {} : false,
      apply,
      // By default, entries of any log get to apply, and the version of the
      // database that any log has is trusted and can replace ours. Trusted
      // are the first writer and the writers that apply added.
      optimistic: false,
      isTrusted: async (writer, view) =>
        b4a.equals(writer, this.autobee.key) ||
        (await view.get(b4a.from(rows.writer(b4a.toString(writer, 'hex'))))) !== null
    })
    await this.autobee.ready()
  }

  async _close() {
    if (this.autobee !== null) await this.autobee.close() // null if never opened
  }

  /**
   * Puts and deletes rows and adds writers, all at once. A put replaces a row
   * only if its count is higher, or equal with greater bytes (see apply).
   *
   * @param {object} changes
   * @param {object} [changes.put] - Rows by key, each `{ count, value }` with
   *   a JSON object as value.
   * @param {string[]} [changes.del] - Keys of rows.
   * @param {Buffer[]} [changes.add] - Keys of the logs of new writers.
   * @throws If this is a reader.
   */
  async write({ put = {}, del = [], add = [] }) {
    if (!this.autobee.writable) throw new Error('a reader cannot write')
    add = add.map((key) => b4a.toString(key, 'hex'))
    await this.autobee.append(json.encode({ put, del, add }))
  }
}

// Every reader builds its rows with this function, from the same entries. It
// must do the same for an entry forever, also in later versions, so it knows
// nothing about metrics: it compares a count and bytes.
async function apply(nodes, view, host) {
  for (const node of nodes) {
    // Only the entries of writers get here. No throw for a bad entry or a bad
    // row: that closes the database for every peer.
    const entry = decode(node.value)
    if (entry === null) continue

    const { put, del, add } = entry
    const batch = view.write()

    for (const [key, row] of Object.entries(put)) {
      if (!isValid(row)) continue

      const next = json.encode({ count: row.count, value: row.value })
      const current = await view.get(b4a.from(key))
      if (current !== null && !replaces(row.count, next, current.value)) continue

      batch.tryPut(b4a.from(key), next)
    }
    // A delete always applies. A later put brings the row back.
    for (const key of del) batch.tryDelete(b4a.from(key))

    // Each writer can add a writer. The row says who is one (see isTrusted).
    for (const key of add) {
      await host.addWriter(key)
      batch.tryPut(b4a.from(rows.writer(key)), json.encode(true))
    }

    // Per entry, so the next entry reads the rows of this one
    await batch.flush()
  }
}

// An entry is { put, del, add }: rows by key, keys of rows, and keys of logs
// as hex. Null if it is not valid.
function decode(value) {
  try {
    const { put, del, add } = json.decode(value)
    const ok =
      json.isObject(put) &&
      Array.isArray(del) &&
      del.every((key) => typeof key === 'string') &&
      Array.isArray(add) &&
      add.every((key) => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key))

    return ok ? { put, del, add } : null
  } catch {
    return null
  }
}

// A row is { count, value }
function isValid(row) {
  if (row === null || !Number.isSafeInteger(row.count) || row.count < 0) return false
  return json.isObject(row.value)
}

// The higher count wins. With an equal count the greater bytes win, so two
// puts give the same row in each order.
function replaces(count, row, current) {
  const other = json.decode(current).count
  return count > other || (count === other && b4a.compare(row, current) > 0)
}

async function createEncryptionKey(store) {
  const { secretKey } = await store.createKeyPair('shared-encryption')
  return secretKey.subarray(0, 32)
}
