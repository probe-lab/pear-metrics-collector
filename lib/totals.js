// Counts installs and their metrics per 5 minutes, per hour and per day.
// Counters in a sample are running totals, so each sample becomes a row with
// what it adds to the one before. That depends on two entries of a log only,
// so a row is the same each time it is made. A total adds up the rows.
const { isName } = require('pear-metrics/lib/format')
const { isObject } = require('./json')
const metrics = require('./metrics')
const rows = require('./rows')

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const EARLY = 5 * MINUTE // for clocks that are ahead
const OVER = MINUTE // after the end of a period, for its last samples

// The lengths of the periods, by their name in the keys. The sample rows are
// per 5 minutes: the total of an hour or a day adds up the rows of its 5
// minutes.
const LENGTHS = { '5m': 5 * MINUTE, '1h': HOUR, '1d': DAY }
const ROW = LENGTHS['5m']

// The grace time of a period: after its end, the time in which a late sample
// still counts in its total. The length of the period, and at least 1 hour,
// so a collector that was away for up to 1 hour (see --max-outage) still
// counts the samples that it missed.
const MIN_GRACE = HOUR

exports.LENGTHS = Object.keys(LENGTHS)

/**
 * Takes what the totals need from a sample. The sample comes from the network,
 * so it can be anything.
 *
 * @param {object} sample
 * @returns {{ sample: { time: number, start: number, group: string, values: object } | null, reason: string | null }}
 *   Either the sample, or the reason why it does not count.
 */
exports.read = function read({ time, start, version, platform, process, ...fields }) {
  if (!Number.isSafeInteger(time)) return skip('no valid time')
  if (!Number.isSafeInteger(start)) return skip('no valid start')
  if (!isName(version)) return skip('no valid version')
  if (!isName(platform)) return skip('no valid platform')
  if (!isName(process)) return skip('no valid process')

  const values = pick(metrics, fields)
  if (values === null) return skip('a metric is not valid')

  return {
    sample: { time, start, group: rows.group(version, platform, process), values },
    reason: null
  }
}

/**
 * @param {object} sample - From read().
 * @param {object | null} previous - The install's sample before it, from read().
 * @returns {object | null} What the sample adds. Null if a counter dropped, so
 *   the sample does not count.
 */
exports.change = function (sample, previous) {
  // Counters start at 0
  if (previous === null || previous.start !== sample.start) return sample.values
  return change(metrics, sample.values, previous.values)
}

/**
 * @param {object[]} installs - Per install, its rows in one bucket and group in
 *   the order of its log.
 * @returns {object} The total. `samples` is the number of rows in it.
 */
exports.count = function (installs) {
  const values = installs.map((list) => merge(metrics, list))
  const samples = installs.reduce((sum, list) => sum + list.length, 0)
  return { installs: installs.length, samples, ...count(metrics, values) }
}

/**
 * The 5 minutes of the sample row of a time, such as 2026-12-02T10:05.
 */
exports.row = function row(time) {
  return name(at('5m', time))
}

/**
 * The periods that a sample of this time counts in, such as 5m/2026-12-02T10:05,
 * 1h/2026-12-02T10:00 and 1d/2026-12-02T00:00: one per length, without the
 * periods whose grace time is over. Empty if the time is too old or too far
 * ahead.
 */
exports.periods = function periods(time, now) {
  if (time > now + EARLY) return []

  const list = []
  for (const label of exports.LENGTHS) {
    const period = at(label, time)
    if (now < period.final) list.push(rows.period(label, name(period)))
  }
  return list
}

/**
 * True if the grace time of a period is over: its total gets no more samples.
 *
 * @param {string} path - Such as 1h/2026-12-02T10:00.
 */
exports.final = function final(path, now) {
  const period = parse(path)
  return period !== null && now >= period.final
}

/**
 * The 5 minutes in a period, such as 1h/2026-12-02T10:00, that hold its sample
 * rows. Empty if it is not a period.
 */
exports.rows = function (path) {
  const period = parse(path)
  if (period === null) return []

  const list = []
  for (let time = period.start; time < period.end; time += ROW) list.push(exports.row(time))
  return list
}

/**
 * The oldest period of one length that is not over. A period is over one
 * minute after its end.
 *
 * @param {string} label - Such as 5m.
 */
exports.running = function running(label, now) {
  return name(at(label, now - OVER))
}

/**
 * The oldest 5 minutes whose sample rows are still needed: the rows of a day
 * are needed until the grace time of the day is over.
 */
exports.oldest = function oldest(now) {
  return name(at('1d', now - grace(DAY)))
}

// The times of a period, in ms: it runs from its start to its end, and it is
// final when its grace time is over. The functions above get each period
// from at() or from parse(), so its times are worked out in one place.
function times(start, length) {
  return { start, end: start + length, final: start + length + grace(length) }
}

// The period of one length that a time is in
function at(label, time) {
  const length = LENGTHS[label]
  return times(time - (time % length), length)
}

// The period of a path, such as 1h/2026-12-02T10:00. Null if it is not one.
function parse(path) {
  const parsed = rows.parsePeriod(path)
  const start = Date.parse(parsed.name + ':00.000Z')
  if (!Object.hasOwn(LENGTHS, parsed.label) || !Number.isSafeInteger(start)) return null

  return times(start, LENGTHS[parsed.label])
}

// The name of a period in the keys: its start, such as 2026-12-02T10:05
function name(period) {
  return new Date(period.start).toISOString().slice(0, 16)
}

function grace(length) {
  return Math.max(length, MIN_GRACE)
}

function skip(reason) {
  return { sample: null, reason }
}

// The values of the metrics in a sample, or null if one of them is bad. A
// metric can be missing or null: it was not measured, or this version of
// pear-metrics does not have it.
function pick(schema, value) {
  if (isType(schema)) return schema.check(value) ? value : null
  if (!isObject(value)) return null

  const picked = {}
  for (const name of schema.each ? Object.keys(value) : Object.keys(schema)) {
    if (schema.each && !isName(name)) return null
    if (!Object.hasOwn(value, name) || value[name] === null) continue

    picked[name] = pick(child(schema, name), value[name])
    if (picked[name] === null) return null
  }
  return picked
}

function change(schema, value, previous) {
  if (isType(schema)) return schema.change(value, previous)

  const changes = { ...value }
  for (const name of Object.keys(value)) {
    if (!Object.hasOwn(previous, name)) continue

    changes[name] = change(child(schema, name), value[name], previous[name])
    if (changes[name] === null) return null
  }
  return changes
}

// Makes one object from the rows of one install
function merge(schema, changes) {
  if (isType(schema)) return schema.merge(changes)

  const merged = {}
  for (const [name, list] of group(schema, changes)) merged[name] = merge(child(schema, name), list)
  return merged
}

// Makes the total from the objects of all installs
function count(schema, installs) {
  if (isType(schema)) return schema.count(installs)

  const total = {}
  for (const [name, list] of group(schema, installs)) {
    const counted = count(child(schema, name), list)
    total[name] = schema.each ? { installs: list.length, ...counted } : counted
  }
  return total
}

// The values of all objects, per name
function group(schema, objects) {
  const names = new Map()
  for (const object of objects) {
    for (const [name, value] of Object.entries(object)) {
      if (child(schema, name) === null) continue
      if (!names.has(name)) names.set(name, [])
      names.get(name).push(value)
    }
  }
  return names
}

// Null for a metric that this version of the collector does not know. It can
// be in a row from another version.
function child(schema, name) {
  if (schema.each) return schema.each
  return Object.hasOwn(schema, name) ? schema[name] : null
}

function isType(schema) {
  return typeof schema.check === 'function'
}
