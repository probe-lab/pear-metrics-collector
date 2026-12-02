const { counter, flag, state } = require('./types')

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
  }
}
