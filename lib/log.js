// One install log. Checks that it starts with a join entry, reads its
// samples, and writes what each sample adds to the local database. Where it
// starts to read depends on how the collector got the log (see the modes).
const b4a = require('b4a')
const IdEnc = require('hypercore-id-encoding')
const safetyCatch = require('safety-catch')
const entry = require('pear-metrics/lib/entry')
const retention = require('pear-metrics/lib/retention')
const rows = require('./rows')
const totals = require('./totals')

// A log that a peer named, and that is not accepted yet. The collector checks
// its join entry. The samples that the log has by then are not read: the
// newest one is the start value of the counters.
const NEW = 'new'

// A log that was accepted before a restart. The collector reads on from the
// entry after the latest sample that it saved.
const RESUMED = 'resumed'

// A log that was accepted before a restart, after a long time away. The
// entries that the collector missed are not read: the newest one is the start
// value of the counters, as for a new log.
const OUTAGE = 'outage'

// Entries of a log that samples() asks the peers for at once
const CHUNK = 256

// Entries of a log that samples() looks at, at most, from the newest one
// back: 5 weeks with one sample each minute
const SCAN = 50_000

module.exports = class Log {
  /**
   * @param {Logs} logs - The install logs of the app, which this one is in.
   * @param {Hypercore} core
   * @param {string} mode - `Log.NEW`, `Log.RESUMED` or `Log.OUTAGE`.
   * @param {object} [opts]
   * @param {number} [opts.start] - Not with `Log.NEW`: the entry after the
   *   latest sample that the collector saved, or 1 if it saved none.
   * @param {object} [opts.from] - With `Log.NEW`: the connection that named
   *   the log, if one did.
   */
  constructor(logs, core, mode, { start = 1, from = null } = {}) {
    this.logs = logs
    this.core = core
    this.mode = mode
    this.start = start
    this.from = from

    this.id = null // the log key as in the rows, after the log is open
    this._first = -1 // the entry that is the start value, if there is one
    this._previous = null // the sample that the next one is compared with
  }

  /**
   * Reads the log, until the collector closes. Rejects then. Resolves early
   * for a log that is not accepted.
   */
  async follow() {
    const { core, logs } = this

    await core.ready()
    this.id = IdEnc.encode(core.key)
    logs.onopen(core)

    if (this.mode === NEW && !(await this._accept())) return

    logs.accepted.set(core, this)
    logs.onaccept(core, this.from)

    let i = await this._begin()
    this._previous = await this._lastCounted()

    while (!logs.isClosing()) {
      const block = await this._entry(i)

      if (block === null) i = await this._skip(i)
      else await this._take(i++, block)
    }
  }

  // See samples() in lib/collector.js
  async samples({ from = 0, to = Infinity, wait = 0 } = {}) {
    // Its own session: the read of the log clears the requests of its session
    // (see _entry)
    const session = this.core.session()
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
          const value = block === null ? null : this._read(block)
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

  // Drops the entries that are older than the retention. Only entries that
  // were read, and not the newest of them: a collector that gets the log from
  // this one reads it.
  async drop(now) {
    const latest = await this.logs.local.get(rows.latest(this.id))
    if (latest !== null) await retention.drop(this.core, latest.index, this.logs.retention, now)
  }

  // Checks that the first entry is a join entry, and saves the install if it is
  async _accept() {
    const { core, logs } = this

    // Only the first entry is downloaded until it checks out
    const block = await this._entry(0)

    // Gone, such as at a blind peer that cleared the log. The log is not
    // rejected: the collector forgets it, and checks it again when a peer
    // names it again.
    if (block === null) {
      logs.cores.delete(b4a.toString(core.key, 'hex'))
      await core.close()
      return false
    }

    const join = entry.unseal(block, core.key, logs.collectorKeyPair)
    const member = join !== null && join.type === 'join'

    if (!member) {
      logs.emit('reject', core.key)
      return false
    }

    await logs.local.write((batch) => this._putInfo(batch))
    logs.emit('accept', core.key)
    return true
  }

  // The first entry to read
  async _begin() {
    const { core } = this

    // After a long time away, a saved log is as long as it was. The first
    // peer that has the log says how long it is now.
    if (this.mode === OUTAGE) {
      if (core.peers.length === 0) await new Promise((resolve) => core.once('peer-add', resolve))
      await core.update({ wait: true })
    }

    const start = this.mode === NEW ? 1 : this.start

    // A log with samples that the collector did not read: from before it saw
    // the log, or from the time it was away. They are not read: the newest
    // one is the start value of the counters, saved and not counted. The
    // length of a new log came with its first entry. A length is signed.
    if (this.mode === RESUMED || core.length <= start) return start

    this._first = core.length - 1
    return this._first
  }

  // No connected peer has entry i any more: the install or a blind peer
  // dropped it. The newest entry is the start value, as for a new log. If no
  // newer entry is known, the collector waits at this one: a peer can bring
  // it back, or a newer one. A blind peer that cleared the entries cannot
  // prove a newer length to a log that is older than its clear.
  // Returns the entry to read next.
  async _skip(i) {
    await this.core.update({ wait: true })

    const newest = this.core.length - 1
    if (newest <= i) return i

    this._first = newest
    this._previous = null
    return newest
  }

  // Saves the sample in entry i, and what it adds to the totals
  async _take(i, block) {
    const { core, logs, id } = this

    const value = this._read(block)
    if (value === null || logs.isClosing()) return

    if (i === this._first) {
      await logs.local.write((batch) => batch.put(rows.latest(id), { index: i, value }))
      this._previous = totals.read(value).sample
      return
    }

    const { sample, changes, periods, reason } = compare(value, this._previous)

    await logs.local.write(async (batch) => {
      // Only missing when someone removed it
      if ((await logs.local.get(rows.info(id))) === null) this._putInfo(batch)
      batch.put(rows.latest(id), { index: i, value })

      if (reason !== null) return
      const { time, group } = sample
      batch.put(rows.sample(totals.row(time), group, id, i), changes)
      for (const period of periods) batch.put(rows.mark(period, group), true)
    })

    if (sample !== null) this._previous = sample
    logs.emit('sample', core.key, value)
    if (reason !== null) logs.emit('skip', core.key, reason)
  }

  // The saved sample of the install, if the next one can be compared with it
  async _lastCounted() {
    const latest = await this.logs.local.get(rows.latest(this.id))
    return latest === null ? null : totals.read(latest.value).sample
  }

  // The sample in an entry, or null if it is not one
  _read(block) {
    const value = entry.unseal(block, this.core.key, this.logs.collectorKeyPair)
    return value !== null && value.type === 'sample' ? value : null
  }

  // Entry i of the log, or null when no connected peer has it any more. It
  // waits while no peer is connected, and while a peer has the entry or did
  // not say yet that it does not have it. One request stays open, so a slow
  // peer can answer it.
  async _entry(i) {
    const { core } = this

    let skip = false
    const check = setInterval(() => {
      if (!gone(core, i)) return
      skip = true
      core.clearRequests(core.activeRequests) // only this one on the session
    }, this.logs.recheck)

    try {
      return await core.get(i)
    } catch (err) {
      if (!skip) throw err
      return null
    } finally {
      clearInterval(check)
    }
  }

  _putInfo(batch) {
    batch.put(rows.info(this.id), { accepted: Date.now() })
  }
}

module.exports.NEW = NEW
module.exports.RESUMED = RESUMED
module.exports.OUTAGE = OUTAGE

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
