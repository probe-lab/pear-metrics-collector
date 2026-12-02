// Counts installs per 5 minutes. Each install has one note per 5 minutes with
// what its last sample says. A total is counted from the notes, again each
// time, so a sample that is read twice counts once.
const isName = require('pear-metrics/lib/name')

const BUCKET = 5 * 60_000
const LATE = 24 * 60 * 60_000 // later samples do not change a total
const EARLY = 5 * 60_000 // for clocks that are ahead

/**
 * Takes what the totals need from a sample. The sample comes from the network,
 * so it can be anything.
 *
 * @param {object} sample
 * @param {number} now
 * @returns {{ bucket: string, group: string, note: object } | null} Null if the
 *   sample does not count.
 */
exports.read = function read({ time, version, platform, process, dht }, now) {
  if (!Number.isSafeInteger(time) || time <= now - LATE || time > now + EARLY) return null
  if (!isName(version) || !isName(platform) || !isName(process)) return null

  const nodes = readNodes(dht)
  if (nodes === null) return null

  return {
    bucket: bucket(time),
    group: `${version}/${platform}/${process}`,
    note: { dht: nodes }
  }
}

/**
 * Counts the notes of one group in one bucket.
 *
 * @param {object[]} notes - One per install.
 */
exports.count = function count(notes) {
  const nodes = new Map()

  for (const { dht } of notes) {
    for (const [name, { firewalled }] of Object.entries(dht)) {
      if (!nodes.has(name)) nodes.set(name, { installs: 0, firewalled: 0 })
      const node = nodes.get(name)
      node.installs++
      if (firewalled) node.firewalled++
    }
  }

  return { installs: notes.length, dht: Object.fromEntries(nodes) }
}

/**
 * The oldest bucket that can still get samples.
 */
exports.oldest = function oldest(now) {
  return bucket(now - LATE)
}

// In UTC, such as 2026-12-02T10:05
function bucket(time) {
  return new Date(time - (time % BUCKET)).toISOString().slice(0, 16)
}

function readNodes(dht) {
  if (!isObject(dht)) return null

  const nodes = []
  for (const [name, node] of Object.entries(dht)) {
    if (!isName(name) || !isObject(node) || typeof node.firewalled !== 'boolean') return null
    nodes.push([name, { firewalled: node.firewalled }])
  }

  return Object.fromEntries(nodes)
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
