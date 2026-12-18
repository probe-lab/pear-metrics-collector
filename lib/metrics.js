const { counter, counters, flag, gauge, state } = require('./types')

// The metrics in a sample and their types. Fields that are not listed do not
// count. { each } is an object with one entry per name, such as per swarm.
module.exports = {
  swarms: {
    each: {
      connects: {
        client: { attempted: counter, opened: counter },
        server: { opened: counter }
      }
    }
  },
  dht: {
    each: {
      firewalled: flag,
      natType: state(['open', 'consistent', 'random', 'unknown']),
      punches: { consistent: counter, random: counter, open: counter },
      requests: { responses: counter, timeouts: counter }
    }
  },
  // The counters that the app defines, by name
  app: counters,
  // Of the p50 and p99 in each sample: the typical p50, the worst p99
  loopLag: { p50: gauge(50), p99: gauge(100) }
}
