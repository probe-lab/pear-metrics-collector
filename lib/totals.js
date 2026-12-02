// Counts installs and their metrics per 5 minutes. Counters in a sample are
// running totals, so each sample becomes a row with what it adds to the one
// before. That depends on two entries of a log only, so a row is the same each
// time it is made. A total adds up the rows.
const isName = require('pear-metrics/lib/name')
const metrics = require('./metrics')

const BUCKET = 5 * 60_000
const LATE = 24 * 60 * 60_000 // later samples do not change a total
const EARLY = 5 * 60_000 // for clocks that are ahead

/**
 * Takes what the totals need from a sample. The sample comes from the network,
 * so it can be anything.
 *
 * @param {object} sample
 * @returns {{ time: number, start: number, group: string, values: object } | null}
 *   Null if the sample does not count.
 */
exports.read = function read(sample) {
  const { time, start, version, platform, process } = sample

  if (!Number.isSafeInteger(time) || !Number.isSafeInteger(start)) return null
  if (!isName(version) || !isName(platform) || !isName(process)) return null

  const values = pick(metrics, sample)
  if (values === null) return null

  return { time, start, group: `${version}/${platform}/${process}`, values }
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
 * @returns {object} The total.
 */
exports.count = function (installs) {
  const sums = installs.map((rows) => rows.reduce((sum, row) => add(metrics, sum, row), {}))
  return { installs: installs.length, ...count(metrics, sums) }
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

function bucket(time) {
  return new Date(time - (time % BUCKET)).toISOString().slice(0, 16)
}

// The values of the metrics in a sample, or null if one of them is bad. A
// metric can be missing: not every version of pear-metrics has all of them.
function pick(schema, value) {
  if (isType(schema)) return schema.check(value) ? value : null
  if (!isObject(value)) return null

  const picked = {}
  for (const name of schema.each ? Object.keys(value) : Object.keys(schema)) {
    if (schema.each && !isName(name)) return null
    if (!Object.hasOwn(value, name)) continue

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

function add(schema, sum, row) {
  if (isType(schema)) return schema.add(sum, row)

  const added = { ...sum }
  for (const [name, value] of Object.entries(row)) {
    if (child(schema, name) === null) continue
    added[name] = Object.hasOwn(sum, name) ? add(child(schema, name), sum[name], value) : value
  }
  return added
}

function count(schema, sums) {
  if (isType(schema)) return schema.count(sums)

  const names = new Map()
  for (const sum of sums) {
    for (const [name, value] of Object.entries(sum)) {
      if (child(schema, name) === null) continue
      if (!names.has(name)) names.set(name, [])
      names.get(name).push(value)
    }
  }

  const total = {}
  for (const [name, values] of names) {
    const counted = count(child(schema, name), values)
    total[name] = schema.each ? { installs: values.length, ...counted } : counted
  }
  return total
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
