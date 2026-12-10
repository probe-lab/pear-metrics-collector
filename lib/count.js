// The count step: counts the totals of the marked periods from the sample
// rows of the local database, and writes them to the shared database.
const b4a = require('b4a')
const json = require('./json')
const rows = require('./rows')
const Shared = require('./shared')
const totals = require('./totals')

// Totals in one entry of the shared database: about 0.2 MB, and 3.3 MB if
// each total has as many names as one sample can hold. One entry cannot be
// larger than 15 MB.
const ROWS = 250

module.exports = class Count {
  /**
   * @param {Local} local - The local database, with the sample rows and the
   *   marks.
   * @param {Shared} shared - The shared database, for the totals.
   * @param {object} opts
   * @param {function(): boolean} opts.isClosing - True when the collector
   *   closes.
   */
  constructor(local, shared, { isClosing }) {
    this.local = local
    this.shared = shared
    this.isClosing = isClosing
  }

  // See total() in lib/collector.js
  async total(key) {
    const period = rows.parseTotal(key)
    const mark = rows.mark(period.path, period.group)
    return (await this.local.get(mark)) === null ? null : this._total(period)
  }

  // See pending() in lib/collector.js
  async pending({ running = totals.LENGTHS } = {}) {
    const now = Date.now()
    const list = []
    for (const mark of await this.local.keys(rows.under(rows.MARKS))) {
      if (this.isClosing()) break

      const period = rows.parseMark(mark)
      const { label, name } = period
      if (!running.includes(label) && name >= totals.running(label, now)) continue

      const value = await this._total(period)
      if (value === null) continue // someone removed the rows

      list.push({ key: rows.total(period.path, period.group), value })
    }
    return list
  }

  /**
   * Counts the totals of the marked periods that are over and writes them,
   * and deletes the sample rows that are no longer needed. Only a writer of
   * the shared database can do it.
   *
   * @param {number} now
   */
  async run(now) {
    // A total is written one time, after its period is over
    const marks = []
    for (const label of totals.LENGTHS) {
      const over = rows.before(rows.marks(label), totals.running(label, now))
      marks.push(...(await this.local.keys(over)))
    }
    if (marks.length > 0) await this.local.write((batch) => this._count(batch, marks, now))

    await this._clean(now)
  }

  // Deletes the sample rows that no total needs any more. They are in the
  // local database only. The rows of a day go in one delete, so it runs once
  // a day. The flush and the compaction take the rows from the disk.
  async _clean(now) {
    const old = rows.before(rows.SAMPLES, totals.oldest(now))
    if ((await this.local.db.peek(old)) === null || this.isClosing()) return

    await this.local.write((batch) => batch.delRange(old))
    await this.local.db.flush()
    await this.local.db.compactRange()
  }

  // Runs in the write queue, so no row changes in the meantime
  async _count(batch, marks, now) {
    const put = []
    const counted = []

    for (const mark of marks) {
      if (this.isClosing()) return // the marks stay

      // A total is counted when its period is over, and one more time when
      // its grace time is over, with the samples that came late. Until then
      // the mark of a late sample stays.
      const period = rows.parseMark(mark)
      const key = rows.total(period.path, period.group)
      const row = await this.shared.bee.get(b4a.from(key))
      if (row !== null && !totals.final(period.path, now)) continue
      counted.push(mark)

      const total = await this._total(period)
      if (total === null) continue // someone removed the rows

      const count = row === null ? 0 : Shared.count(row.value)

      // Only if it counts more samples than the row in the database
      if (total.samples > count) put.push([key, { count: total.samples, value: total }])
    }

    // All totals in one entry, or in parts if there are many. Before the
    // marks are deleted: after a crash in between, the totals are counted
    // again, with the same result, and not written again.
    for (let i = 0; i < put.length; i += ROWS) {
      await this.shared.write({ put: Object.fromEntries(put.slice(i, i + ROWS)) })
    }
    for (const mark of counted) batch.del(mark)
  }

  // The total of one group in one period, as parseMark() and parseTotal() of
  // lib/rows.js give them: of the sample rows in the 5 minutes of the period.
  // Null without rows.
  async _total({ path, group }) {
    const installs = new Map()

    for (const name of totals.rows(path)) {
      const dir = rows.samples(name, group)
      for await (const { key, value } of this.local.db.iterator(rows.under(dir))) {
        const { id, entry } = rows.parseSample(b4a.toString(key), dir)
        if (!installs.has(id)) installs.set(id, [])
        installs.get(id).push({ entry, row: json.decode(value) })
      }
    }
    if (installs.size === 0) return null

    // In the order of the log. The time of a later sample can be in earlier
    // 5 minutes, such as after the clock of the install changed.
    // The entry is padded, so the text sorts as the number.
    const ordered = [...installs.values()].map((list) =>
      list.sort((a, b) => (a.entry < b.entry ? -1 : 1)).map(({ row }) => row)
    )
    return totals.count(ordered)
  }
}
