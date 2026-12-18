// The types of a metric. A type has four functions:
//   check(value)             is this value from the network good?
//   change(value, previous)  what a sample adds to the previous one, or null
//                            if that is not possible
//   merge(changes)           makes one value for an install from its samples
//   count(values)            makes the total from the values of all installs
const { isName } = require('pear-metrics/lib/format')
const { isObject } = require('./json')

// How often something happened since the app started
exports.counter = {
  check: (value) => Number.isSafeInteger(value) && value >= 0,
  change: (value, previous) => (value < previous ? null : value - previous),
  merge: sum,
  count: sum
}

// Yes or no. The total is how many installs last said yes.
exports.flag = {
  check: (value) => typeof value === 'boolean',
  change: (value) => value,
  merge: last,
  count: (values) => values.filter((value) => value).length
}

// One of a list of values. The total is how many installs last had each value.
// Values come from installs and totals are shared, so only listed ones count.
exports.state = (list) => ({
  check: (value) => list.includes(value),
  change: (value) => value,
  merge: last,
  count: (values) =>
    Object.fromEntries(list.map((item) => [item, values.filter((value) => value === item).length]))
})

// A number that goes up and down. Each install counts with one percentile of
// its samples: 50 is the median, 100 the largest. The total is the p50 and the
// p99 over the installs.
exports.gauge = (percent) => ({
  check: (value) => Number.isFinite(value),
  change: (value) => value,
  merge: (values) => percentile(values, percent),
  count: (values) => ({ p50: percentile(values, 50), p99: percentile(values, 99) })
})

// The counters of the app, by name. A counter is a number, or an object of
// labels, each an object of label values, each again a counter:
// { games_total: 3, ended_total: { result: { win: 1, loss: 2 } } }. Installs
// choose the names, so a total has the names of all installs.
exports.counters = {
  check: isCounts,
  change: subtract,
  merge: (values) => values.reduce(add, {}),
  count: (values) => values.reduce(add, {})
}

// Counts by name: the counters of the app, or the values of one label
function isCounts(value) {
  return (
    isObject(value) &&
    Object.entries(value).every(([name, count]) => isName(name) && isCount(count))
  )
}

// A number, or counts per value of each label
function isCount(value) {
  if (exports.counter.check(value)) return true
  return (
    isObject(value) &&
    Object.entries(value).every(([label, values]) => isName(label) && isCounts(values))
  )
}

// What a value adds to the previous one. A count that is new, or that changed
// from a number to labels or back, counts in full.
function subtract(value, previous) {
  if (typeof value === 'number') {
    return typeof previous === 'number' ? exports.counter.change(value, previous) : value
  }
  if (!isObject(previous)) return value

  const changes = {}
  for (const [name, count] of Object.entries(value)) {
    changes[name] = Object.hasOwn(previous, name) ? subtract(count, previous[name]) : count
    if (changes[name] === null) return null
  }
  return changes
}

// Adds two values. Where one is a number and the other has labels, the number
// counts, so the total does not depend on the order of the installs.
function add(total, value) {
  if (typeof value === 'number') return typeof total === 'number' ? total + value : value
  if (typeof total === 'number') return total

  const result = { ...total }
  for (const [name, count] of Object.entries(value)) {
    result[name] = Object.hasOwn(result, name) ? add(result[name], count) : count
  }
  return result
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0)
}

function last(values) {
  return values[values.length - 1]
}

// The smallest value that at least this percent of the values do not exceed
function percentile(values, percent) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil((percent / 100) * sorted.length) - 1]
}
