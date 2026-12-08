// Counts installs and their metrics per 5 minutes. Counters in a sample are
// running totals, so each sample becomes a row with what it adds to the one
// before. That depends on two entries of a log only, so a row is the same each
// time it is made. A total adds up the rows.
const { isName } = require('pear-metrics/lib/format')
const metrics = require('./metrics')

const BUCKET = 5 * 60_000
const LATE = 24 * 60 * 60_000 // later samples do not change a total
const EARLY = 5 * 60_000 // for clocks that are ahead
const OVER = 60_000 // after the end of a bucket, for its last samples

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
    sample: { time, start, group: `${version}/${platform}/${process}`, values },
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
  const values = installs.map((rows) => merge(metrics, rows))
  const samples = installs.reduce((sum, rows) => sum + rows.length, 0)
  return { installs: installs.length, samples, ...count(metrics, values) }
}

/**
 * The 5 minutes a time is in, in UTC, such as 2026-12-02T10:05.
 *
 * @returns {string | null} Null if the time is too old or too far ahead.
 */
exports.bucket = function (time, now) {
  return time > now - LATE && time <= now + EARLY ? bucket(time) : null
}

/**
 * The oldest bucket that can still get samples.
 */
exports.oldest = function oldest(now) {
  return bucket(now - LATE)
}

/**
 * The oldest bucket that is not over. A bucket is over one minute after its
 * end.
 */
exports.running = function running(now) {
  return bucket(now - OVER)
}

function skip(reason) {
  return { sample: null, reason }
}

function bucket(time) {
  return new Date(time - (time % BUCKET)).toISOString().slice(0, 16)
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
function merge(schema, rows) {
  if (isType(schema)) return schema.merge(rows)

  const merged = {}
  for (const [name, list] of group(schema, rows)) merged[name] = merge(child(schema, name), list)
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

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
