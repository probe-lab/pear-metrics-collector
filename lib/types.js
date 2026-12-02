// The types of a metric. A type has four functions:
//   check(value)             is this value from the network good?
//   change(value, previous)  what a sample adds to the previous one, or null
//                            if that is not possible
//   merge(changes)           makes one value for an install from its samples
//   count(values)            makes the total from the values of all installs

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
