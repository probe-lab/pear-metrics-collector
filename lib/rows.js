// The keys of the rows, built and split in this file only.
//
// The local database (see lib/local.js):
//   inst/<log key>/info and latest
//   samples/<period>/<group>/<log key>/<entry>
//   dirty/<length>/<period>/<group>
//   counted
// The shared database (see lib/shared.js):
//   agg/<group>/<length>/<period>
//   writer/<log key as hex>
//
// A group is <version>/<platform>/<process>. A length is 5m, 1h or 1d, and
// the name of a period is its start, such as 2026-12-02T10:05. The two
// together are the path of a period, such as 5m/2026-12-02T10:05. Every
// reader builds the rows of the shared database from the same entries, so
// its keys never change.
const b4a = require('b4a')

const INSTALLS = 'inst/'
const SAMPLES = 'samples/'
const MARKS = 'dirty/'
const TOTALS = 'agg/'
const WRITERS = 'writer/'

// Entry numbers in a key are padded, so the text sorts as the number
const ENTRY_DIGITS = 10

exports.INSTALLS = INSTALLS
exports.SAMPLES = SAMPLES
exports.MARKS = MARKS
exports.WRITERS = WRITERS

// The time of the last count step
exports.COUNTED = 'counted'

// The names of the two rows of an install
exports.INFO = 'info'
exports.LATEST = 'latest'

/**
 * The range of every key under a path that ends with a slash.
 *
 * @param {string} dir
 * @returns {{ gte: Buffer, lt: Buffer }}
 */
exports.under = function under(dir) {
  return { gte: b4a.from(dir), lt: b4a.concat([b4a.from(dir), b4a.from([0xff])]) }
}

/**
 * The range of the keys under a path that sort before one name in it.
 *
 * @param {string} dir
 * @param {string} name
 * @returns {{ gte: Buffer, lt: Buffer }}
 */
exports.before = function before(dir, name) {
  return { gte: b4a.from(dir), lt: b4a.from(dir + name) }
}

exports.info = function info(id) {
  return `${INSTALLS}${id}/info`
}

exports.latest = function latest(id) {
  return `${INSTALLS}${id}/latest`
}

/**
 * @param {string} key - `inst/<log key>/<row>`
 * @returns {{ id: string, row: string }}
 */
exports.parseInstall = function parseInstall(key) {
  const [, id, row] = key.split('/')
  return { id, row }
}

exports.group = function group(version, platform, process) {
  return `${version}/${platform}/${process}`
}

exports.period = function period(label, name) {
  return `${label}/${name}`
}

/**
 * @param {string} path - `<length>/<period>`
 * @returns {{ label: string, name: string }}
 */
exports.parsePeriod = function parsePeriod(path) {
  const [label, name] = path.split('/')
  return { label, name }
}

/**
 * The path of the sample rows of one group in 5 minutes. It ends with a slash.
 *
 * @param {string} name - The name of the 5 minutes.
 * @param {string} group
 */
exports.samples = function samples(name, group) {
  return `${SAMPLES}${name}/${group}/`
}

/**
 * @param {string} name - The name of the 5 minutes.
 * @param {string} group
 * @param {string} id - The log key.
 * @param {number} index - The entry of the sample in the log.
 */
exports.sample = function sample(name, group, id, index) {
  return `${exports.samples(name, group)}${id}/${String(index).padStart(ENTRY_DIGITS, '0')}`
}

/**
 * @param {string} key - The key of a sample row.
 * @param {string} dir - The path that the row is under, from samples().
 * @returns {{ id: string, entry: string }} The entry as in the key, padded.
 */
exports.parseSample = function parseSample(key, dir) {
  const [id, entry] = key.slice(dir.length).split('/')
  return { id, entry }
}

/** The path of the marks of one length. It ends with a slash. */
exports.marks = function marks(label) {
  return `${MARKS}${label}/`
}

/**
 * @param {string} path - The path of the period, `<length>/<period>`.
 * @param {string} group
 */
exports.mark = function mark(path, group) {
  return `${MARKS}${path}/${group}`
}

/**
 * @param {string} key - `dirty/<length>/<period>/<group>`
 * @returns {{ label: string, name: string, path: string, group: string }}
 */
exports.parseMark = function parseMark(key) {
  const [, label, name, ...group] = key.split('/')
  return { label, name, path: exports.period(label, name), group: group.join('/') }
}

/**
 * @param {string} path - The path of the period, `<length>/<period>`.
 * @param {string} group
 */
exports.total = function total(path, group) {
  return `${TOTALS}${group}/${path}`
}

/**
 * @param {string} key - `agg/<group>/<length>/<period>`
 * @returns {{ label: string, name: string, path: string, group: string }}
 */
exports.parseTotal = function parseTotal(key) {
  const [, ...group] = key.split('/')
  const name = group.pop()
  const label = group.pop()
  return { label, name, path: exports.period(label, name), group: group.join('/') }
}

exports.isTotal = function isTotal(key) {
  return key.startsWith(TOTALS)
}

/** @param {string} id - The key of the log of a writer, as hex. */
exports.writer = function writer(id) {
  return WRITERS + id
}

/**
 * @param {string} key - `writer/<log key as hex>`
 * @returns {string} The key of the log, as hex.
 */
exports.parseWriter = function parseWriter(key) {
  return key.slice(WRITERS.length)
}
