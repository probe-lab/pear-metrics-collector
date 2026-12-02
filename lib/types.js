// The types of a metric. A type has four functions:
//   check(value)             is this value from the network good?
//   change(value, previous)  what a sample adds to the previous one, or null
//                            if that is not possible
//   add(sum, change)         puts the changes of one install together
//   count(sums)              makes the total from the sums of all installs

// How often something happened since the app started
exports.counter = {
  check: (value) => Number.isSafeInteger(value) && value >= 0,
  change: (value, previous) => (value < previous ? null : value - previous),
  add: (sum, change) => sum + change,
  count: (sums) => sums.reduce((total, sum) => total + sum, 0)
}

// Yes or no. The total is how many installs last said yes.
exports.flag = {
  check: (value) => typeof value === 'boolean',
  change: (value) => value,
  add: (sum, change) => change,
  count: (sums) => sums.filter((sum) => sum).length
}

// One of a list of values. The total is how many installs last had each value.
// Values come from installs and totals are shared, so only listed ones count.
exports.state = (values) => ({
  check: (value) => values.includes(value),
  change: (value) => value,
  add: (sum, change) => change,
  count: (sums) =>
    Object.fromEntries(values.map((value) => [value, sums.filter((sum) => sum === value).length]))
})
