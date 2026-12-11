const test = require('brittle')
const tmp = require('test-tmp')
const b4a = require('b4a')
const fs = require('bare-fs')
const path = require('bare-path')
const crypto = require('hypercore-crypto')
const IdEnc = require('hypercore-id-encoding')
const Corestore = require('corestore')
const repl = require('../lib/repl')
const totals = require('../lib/totals')
const types = require('../lib/types')
const {
  MINUTE,
  HOUR,
  DAY,
  TIME,
  FINAL,
  row,
  requests,
  startTotals,
  sample,
  total,
  bucketName,
  twoPeriods,
  createReader,
  createBlindPeerReader,
  connect,
  rows,
  waitForRows,
  createNetwork,
  startCollector,
  waitUntil,
  waitFor
} = require('./helpers')

test('totals: counts the installs and the firewalled DHT nodes', async (t) => {
  const { collector, send } = await startTotals(t, 3)

  await send(0, sample({ game: true, updater: true }))
  await send(1, sample({ game: false, updater: true }))
  await send(2, sample({ game: false }))
  await collector.summarize()

  t.alike(await total(collector), {
    installs: 3,
    samples: 3,
    dht: {
      game: { installs: 3, firewalled: 1 },
      updater: { installs: 2, firewalled: 2 }
    }
  })
})

test('totals: an install counts once, with its last sample', async (t) => {
  const { collector, send } = await startTotals(t, 1)

  await send(0, sample({ game: true }))
  await collector.summarize()
  t.alike(await total(collector), {
    installs: 1,
    samples: 1,
    dht: { game: { installs: 1, firewalled: 1 } }
  })

  for (let i = 0; i < 10; i++) await send(0, sample({ game: i < 9 })) // up to entry 11
  await collector.summarize(FINAL)
  t.alike(await total(collector), {
    installs: 1,
    samples: 11,
    dht: { game: { installs: 1, firewalled: 0 } }
  })
})

test('totals: counts the samples, also several of one install', async (t) => {
  const { collector, send } = await startTotals(t, 2)

  for (let i = 0; i < 3; i++) await send(0, sample({ game: true }))
  await send(1, sample({ game: true }))
  await send(1, { ...sample({ game: true }), version: '../x' }) // does not count
  await collector.summarize()

  const { installs, samples } = await total(collector)
  t.is(installs, 2)
  t.is(samples, 4)
})

test('totals: a state counts installs per value, with their last sample', async (t) => {
  const { collector, send } = await startTotals(t, 3)
  const natType = (value) => sample({}, { dht: { game: { natType: value } } })

  await send(0, natType('unknown'))
  await send(0, natType('random'))
  await send(1, natType('random'))
  await send(2, natType('open'))
  await collector.summarize()

  t.alike(await total(collector), {
    installs: 3,
    samples: 4,
    dht: { game: { installs: 3, natType: { open: 1, consistent: 0, random: 2, unknown: 0 } } }
  })
})

test('totals: a gauge gives the p50 and p99 over the installs', async (t) => {
  const { collector, send } = await startTotals(t, 3)
  const lag = (p50, p99) => sample({}, { loopLag: { p50, p99 } })

  // Per install: the median of its p50 and the largest p99
  await send(0, lag(9, 10))
  await send(0, lag(1, 70.5))
  await send(0, lag(2, 30))
  await send(1, lag(4, 20))
  await send(2, lag(3, 100))
  await collector.summarize()

  t.alike(await total(collector), {
    installs: 3,
    samples: 5,
    dht: {},
    loopLag: { p50: { p50: 3, p99: 4 }, p99: { p50: 70.5, p99: 100 } }
  })
})

test('totals: a gauge over many values', (t) => {
  const { count } = types.gauge(50)
  const values = []
  for (let i = 1000; i > 0; i--) values.push(i) // not sorted

  t.alike(count(values), { p50: 500, p99: 990 })
  t.alike(count([7]), { p50: 7, p99: 7 })
  t.is(values[0], 1000, 'input not changed')
})

test('totals: null means not measured', async (t) => {
  const { collector, send } = await startTotals(t, 1)

  await send(0, sample({ game: true }, { loopLag: null }))
  await send(0, sample({ game: true }, { loopLag: { p50: 1, p99: 2 } }))
  await send(0, sample({ game: false }, { loopLag: null }))
  await collector.summarize()

  t.alike(await total(collector), {
    installs: 1,
    samples: 3,
    dht: { game: { installs: 1, firewalled: 0 } },
    loopLag: { p50: { p50: 1, p99: 1 }, p99: { p50: 2, p99: 2 } }
  })
})

test('totals: counters are added up over installs', async (t) => {
  const { collector, send } = await startTotals(t, 2)
  const counters = (client, server, random) => ({
    swarms: { game: { connects: { client, server: { opened: server } } } },
    dht: { game: { punches: { random } } }
  })

  await send(0, sample({}, counters({ attempted: 4, opened: 3 }, 1, 2)))
  await send(0, sample({}, counters({ attempted: 6, opened: 5 }, 1, 2)))
  await send(1, sample({}, counters({ attempted: 5, opened: 0 }, 3, 1)))
  await collector.summarize()

  t.alike(await total(collector), {
    installs: 2,
    samples: 3,
    swarms: {
      game: {
        installs: 2,
        connects: { client: { attempted: 11, opened: 5 }, server: { opened: 4 } }
      }
    },
    dht: { game: { installs: 2, punches: { random: 3 } } }
  })
})

test('totals: each 5 minutes gets what was added in them', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const earlier = TIME - 5 * MINUTE

  await send(0, sample({}, { ...requests(10, 1), time: earlier }))
  await send(0, sample({}, { ...requests(15, 1), time: earlier }))
  await send(0, sample({}, requests(18, 3)))
  await collector.summarize()

  t.alike((await total(collector, earlier)).dht.game.requests, { responses: 15, timeouts: 1 })
  t.alike((await total(collector)).dht.game.requests, { responses: 3, timeouts: 2 })
})

test('totals: counters go on from 0 when the app restarts', async (t) => {
  const { collector, send } = await startTotals(t, 1)

  await send(0, sample({}, requests(10, 1)))
  await send(0, sample({}, { ...requests(12, 0), start: TIME - MINUTE }))
  await collector.summarize()

  t.alike((await total(collector)).dht.game.requests, { responses: 22, timeouts: 1 })
})

test('totals: the next sample makes up for one that does not count', async (t) => {
  const { collector, send } = await startTotals(t, 1)

  await send(0, sample({}, requests(10, 1)))
  await send(0, { ...sample({}, requests(15, 1)), version: '../x' })
  await send(0, sample({}, requests(17, 4)))
  await collector.summarize()

  t.alike((await total(collector)).dht.game.requests, { responses: 17, timeouts: 4 })
})

test('totals: skips a sample with a counter that drops', async (t) => {
  const { collector, send } = await startTotals(t, 1)

  await send(0, sample({}, requests(10, 1)))
  await send(0, sample({}, requests(12, 0)))
  await collector.summarize()

  t.alike((await total(collector)).dht.game.requests, { responses: 10, timeouts: 1 })
})

test('totals: app counters are added up over installs, per label value', async (t) => {
  const { collector, send } = await startTotals(t, 2)
  const app = (started, win, loss) => ({
    app: { games_started_total: started, games_ended_total: { result: { win, loss } } }
  })

  await send(0, sample({}, app(2, 1, 0)))
  await send(0, sample({}, app(5, 2, 1)))
  await send(1, sample({}, app(3, 0, 3)))
  await collector.summarize()

  t.alike((await total(collector)).app, {
    games_started_total: 8,
    games_ended_total: { result: { win: 2, loss: 4 } }
  })
})

test('totals: app counters with two labels, and from 0 after a restart', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const ended = (solo, duo) => ({
    app: { ended_total: { result: { win: { mode: { solo, duo } } } } }
  })

  await send(0, sample({}, ended(1, 2)))
  await send(0, sample({}, ended(4, 2)))
  await send(0, sample({}, { ...ended(1, 1), start: TIME - MINUTE }))
  await collector.summarize()

  t.alike((await total(collector)).app, {
    ended_total: { result: { win: { mode: { solo: 5, duo: 3 } } } }
  })
})

test('totals: skips a sample with an app counter that drops', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const reasons = []
  collector.on('skip', (key, reason) => reasons.push(reason))

  await send(0, sample({}, { app: { a_total: { result: { win: 3 } } } }))
  await send(0, sample({}, { app: { a_total: { result: { win: 2 } } } }))
  await collector.summarize()

  t.alike(reasons, ['a counter dropped'])
  t.alike((await total(collector)).app, { a_total: { result: { win: 3 } } })
})

test('totals: app counters that are new or change their labels count in full', (t) => {
  const { change } = types.counters

  t.alike(change({ a_total: 3, b_total: 2 }, { a_total: 1 }), { a_total: 2, b_total: 2 })
  t.alike(
    change({ a_total: { result: { win: 2, loss: 1 } } }, { a_total: { result: { win: 1 } } }),
    { a_total: { result: { win: 1, loss: 1 } } }
  )
  t.alike(change({ a_total: { result: { win: 2 } } }, { a_total: 5 }), {
    a_total: { result: { win: 2 } }
  })
  t.alike(change({ a_total: 2 }, { a_total: { result: { win: 5 } } }), { a_total: 2 })
})

test('totals: app counters of installs that disagree add up in any order', (t) => {
  const { count } = types.counters
  const values = [{ a_total: 3 }, { a_total: { result: { win: 1 } } }, { a_total: 2, b_total: 1 }]
  const expected = { a_total: 5, b_total: 1 }

  t.alike(count(values), expected)
  t.alike(count([...values].reverse()), expected)
  t.alike(count([values[1], values[0], values[2]]), expected)
  t.alike(values[1], { a_total: { result: { win: 1 } } }, 'input not changed')
})

test('totals: counters go on when the collector restarts', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const first = await startTotals(t, 1, { store })
  await first.send(0, sample({}, requests(10, 1)))
  await first.collector.summarize() // saves the time: the next start is after a short time away
  await first.collector.close()

  const second = await startCollector(t, first.net, { store })
  const next = waitFor(second, 'sample', (key, value) => value.n === 2)
  await first.installs[0].sample({ ...sample({}, requests(12, 1)), n: 2 })
  await next
  await second.summarize(FINAL)

  t.alike((await total(second)).dht.game.requests, { responses: 12, timeouts: 1 })
})

test('totals: skips fields that are no metric', async (t) => {
  const { collector, send } = await startTotals(t, 1)

  await send(
    0,
    sample({}, { ip: '203.0.113.7', dht: { game: { ip: '203.0.113.7', sends: true } } })
  )
  await collector.summarize()

  t.alike(await total(collector), { installs: 1, samples: 1, dht: { game: { installs: 1 } } })
})

test('totals: goes on with rows from another version of the collector', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  await send(0, sample({ game: true }))

  const path = `${bucketName(TIME)}/1.0.0/darwin/worker`
  const old = { dht: { game: { firewalled: true, gone: 5 } }, removed: { x: 1 } }
  await collector._local.write((batch) => {
    for (const n of ['0000000001', '0000000002']) batch.put(`samples/${path}/aaa/${n}`, old)
  })
  await collector.summarize()

  t.alike(await total(collector), {
    installs: 2,
    samples: 3,
    dht: { game: { installs: 2, firewalled: 2 } }
  })
})

test('totals: one per version, platform, process and 5 minutes', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const earlier = TIME - 5 * MINUTE

  await send(0, sample({ game: true }))
  await send(0, sample({ game: true }, { version: '1.0.1' }))
  await send(0, sample({ game: true }, { platform: 'linux' }))
  await send(0, sample({ game: true }, { process: 'bare' }))
  await send(0, sample({ game: true }, { time: earlier }))
  await collector.summarize()

  const run = (line) => repl.run(collector.shared.bee, line)
  t.is(await run('ls agg'), '1.0.0/\n1.0.1/')
  t.is(await run('ls agg/1.0.0'), 'darwin/\nlinux/')
  t.is(await run('ls agg/1.0.0/darwin'), 'bare/\nworker/')
  t.is(await run('ls agg/1.0.0/darwin/worker/5m'), `${bucketName(earlier)}\n${bucketName(TIME)}`)
})

test('totals: one per period of 5 minutes, 1 hour and 1 day', async (t) => {
  const { collector, send } = await startTotals(t, 2)
  const { first, second, hour, day } = twoPeriods()
  const run = (line) => repl.run(collector.shared.bee, line)
  const value = (installs, samples, firewalled) => ({
    installs,
    samples,
    dht: { game: { installs, firewalled } }
  })

  await send(0, sample({ game: true }, { time: first }))
  await send(0, sample({ game: false }, { time: second }))
  await send(1, sample({ game: true }, { time: second }))
  await collector.summarize(day + DAY + MINUTE)

  t.is(await run('ls agg/1.0.0/darwin/worker'), '1d/\n1h/\n5m/')
  t.alike(await total(collector, first), value(1, 1, 1))
  t.alike(await total(collector, second), value(2, 2, 1))
  // Install 0 counts once, with its last sample
  t.alike(await total(collector, hour, HOUR), value(2, 3, 1))
  t.alike(await total(collector, day, DAY), value(2, 3, 1))
  t.is(await run('ls agg/1.0.0/darwin/worker/1h'), bucketName(hour, HOUR))
  t.is(await run('ls agg/1.0.0/darwin/worker/1d'), bucketName(day, DAY))
})

test('totals: a total of an hour or a day is written one minute after it is over', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  // Not in the last 5 minutes of the hour: those are over with the hour
  const { first: time, hour, day } = twoPeriods()

  await send(0, sample({ game: true }, { time }))
  await collector.summarize(hour + HOUR + MINUTE - 1)
  t.ok(await total(collector, time), '5 minutes')
  t.is(await total(collector, hour, HOUR), null, 'not the hour')

  await collector.summarize(hour + HOUR + MINUTE)
  t.is((await total(collector, hour, HOUR)).samples, 1, 'the hour')
  // The last hour of a day ends with the day
  if (hour + HOUR < day + DAY) {
    t.is(await total(collector, day, DAY), null, 'not the day')
    t.is(await repl.run(collector.installs, 'ls dirty'), '1d/', 'the mark of the day stays')
  }

  await collector.summarize(day + DAY + MINUTE)
  t.is((await total(collector, day, DAY)).samples, 1, 'the day')
  t.is(await repl.run(collector.installs, 'ls dirty'), '(empty)')
})

test('totals: pending leaves out the periods that run of other lengths', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const now = Date.now()
  const key = (length, label) => `agg/1.0.0/darwin/worker/${label}/` + bucketName(now, length)

  await send(0, sample({ game: true }, { time: now }))
  const keys = async (opts) => (await collector.pending(opts)).map(({ key }) => key)

  t.alike(await keys(), [key(DAY, '1d'), key(HOUR, '1h'), key(5 * MINUTE, '5m')])
  t.alike(await keys({ running: ['5m', '1h'] }), [key(HOUR, '1h'), key(5 * MINUTE, '5m')])
  t.alike(await keys({ running: [] }), [])
})

test('totals: cat shows the running total of a day', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const now = Date.now()
  const day = now - (now % DAY)
  const path = 'agg/1.0.0/darwin/worker/1d/' + bucketName(day, DAY)
  const both = [collector.shared.bee, collector.installs]
  const run = (line) => repl.run(both, line, { total: (key) => collector.total(key) })

  await send(0, sample({ game: true }, { time: now }))
  await collector.summarize(now)

  t.is(await total(collector, day, DAY), null, 'not written')
  t.ok((await run('cat ' + path)).includes('"samples": 1'))
})

test('totals: a sample is in 5 minutes, an hour and a day', (t) => {
  const time = Date.parse('2026-12-02T10:07:30Z')
  t.is(totals.row(time), '2026-12-02T10:05')
  t.alike(totals.periods(time, time), [
    '5m/2026-12-02T10:05',
    '1h/2026-12-02T10:00',
    '1d/2026-12-02T00:00'
  ])
  // The grace time is the length of the period, and at least 1 hour
  const end = Date.parse('2026-12-02T10:10Z')
  t.is(totals.periods(time, end + HOUR - 1).length, 3, 'the 5 minutes until 1 hour after')
  t.alike(totals.periods(time, end + HOUR), ['1h/2026-12-02T10:00', '1d/2026-12-02T00:00'])
  t.alike(totals.periods(time, Date.parse('2026-12-02T12:00Z')), ['1d/2026-12-02T00:00'])
  t.alike(totals.periods(time, Date.parse('2026-12-04T00:00Z') - 1), ['1d/2026-12-02T00:00'])
  t.alike(totals.periods(time, Date.parse('2026-12-04T00:00Z')), [], 'too old')
  t.alike(totals.periods(time, time - 6 * MINUTE), [], 'too far ahead')
  t.absent(totals.final('5m/2026-12-02T10:05', end + HOUR - 1))
  t.ok(totals.final('5m/2026-12-02T10:05', end + HOUR))
  t.ok(totals.final('1d/2026-12-02T00:00', Date.parse('2026-12-04T00:00Z')))
  t.is(totals.rows('5m/2026-12-02T10:05').join(), '2026-12-02T10:05')
  t.is(totals.rows('1h/2026-12-02T10:00').length, 12)
  t.is(totals.rows('1d/2026-12-02T00:00').length, 288)
  t.is(totals.rows('1d/2026-12-02T00:00').at(-1), '2026-12-02T23:55')
  t.alike(totals.rows('2h/2026-12-02T10:00'), [], 'not a length')
  t.alike(totals.rows('1h/x'), [], 'not a time')
})

test('totals: a total is not written before its 5 minutes are over', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const now = Date.now()
  const end = now - (now % (5 * MINUTE)) + 5 * MINUTE
  const { length } = collector.shared.autobee.local

  await send(0, sample({ game: true }, { time: now }))
  await collector.summarize(now)
  await collector.summarize(end + MINUTE - 1)

  t.is(await total(collector, now), null)
  t.is(collector.shared.autobee.local.length, length, 'no entry')
  t.is(await repl.run(collector.installs, 'ls dirty/5m'), bucketName(now) + '/', 'the mark stays')
})

test('totals: a total is written one time, one minute after its 5 minutes are over', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const now = Date.now()
  const end = now - (now % (5 * MINUTE)) + 5 * MINUTE
  const { length } = collector.shared.autobee.local

  await send(0, sample({ game: true }, { time: now }))
  await collector.summarize(now)
  await send(0, sample({ game: false }, { time: now }))
  await collector.summarize(end + MINUTE)
  await collector.summarize(end + 2 * MINUTE)

  t.is((await total(collector, now)).samples, 2)
  t.is(collector.shared.autobee.local.length, length + 1, 'one entry')
  t.is(await repl.run(collector.installs, 'ls dirty/5m'), '(empty)', 'the mark is gone')
})

test('totals: a late sample for a written total is written when the grace time is over', async (t) => {
  const { collector, send } = await startTotals(t, 2)
  const now = Date.now()
  const grace = TIME - (TIME % (5 * MINUTE)) + 5 * MINUTE + HOUR // the end of the grace time
  const { length } = collector.shared.autobee.local

  await send(0, sample({ game: true }))
  await collector.summarize(now)
  t.is((await total(collector)).samples, 1)

  // While the next 5 minutes run
  await send(0, sample({ game: true }, { time: now }))
  await send(1, sample({ game: true }))
  await collector.summarize(now)

  t.is((await total(collector)).samples, 1, 'counted one time')
  t.is(await total(collector, now), null, 'the running total is not written')
  t.is(collector.shared.autobee.local.length, length + 1, 'no second entry')
  const marks = await repl.run(collector.installs, 'ls dirty/5m')
  t.ok(marks.startsWith(bucketName(TIME) + '/'), 'the mark stays')

  await collector.summarize(grace - 1)
  t.is((await total(collector)).samples, 1, 'not before the grace time is over')

  await collector.summarize(grace)
  t.is((await total(collector)).samples, 2, 'counted one more time')
})

test('totals: one count step writes its totals in one entry', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const { length } = collector.shared.autobee.local

  await send(0, sample({ game: true }))
  await send(0, sample({ game: true }, { version: '1.0.1' }))
  await send(0, sample({ game: true }, { platform: 'linux' }))
  await collector.summarize()

  t.is(Object.keys(await rows(collector.shared)).length, 3, 'three totals')
  t.is(collector.shared.autobee.local.length, length + 1, 'one entry')
  t.is(await repl.run(collector.installs, 'ls dirty/5m'), '(empty)')
})

test('totals: a count step with more than 250 totals writes them in several entries', async (t) => {
  const collector = await startCollector(t, await createNetwork(t))
  const { length } = collector.shared.autobee.local

  // As 251 samples of different versions leave them
  await collector._local.write((batch) => {
    for (let i = 0; i < 251; i++) {
      const path = `${bucketName(TIME)}/1.0.${i}/darwin/worker`
      batch.put(`samples/${path}/aaa/0000000001`, {})
      batch.put(`dirty/5m/${path}`, true)
    }
  })
  await collector.summarize()

  t.is(Object.keys(await rows(collector.shared)).length, 251, 'all totals')
  t.is(collector.shared.autobee.local.length, length + 2, 'two entries')
  t.is(await repl.run(collector.installs, 'ls dirty/5m'), '(empty)')
})

test('totals: a late sample counts only in the totals whose grace time is not over', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const now = Date.now()
  const late = now - 2 * HOUR - 10 * MINUTE // its 5 minutes and its hour have no grace time left
  const today = now - (now % DAY)
  const skipped = waitFor(collector, 'skip', () => true)

  await send(0, sample({ game: true }, { time: late }))
  // Before the count step: early in a day, the late sample is in the day
  // before, which is over, so the count step takes its mark
  t.is(await repl.run(collector.installs, 'ls dirty'), '1d/', 'in its day')
  await collector.summarize()
  t.is(await total(collector, late), null, 'not in its 5 minutes')
  t.is(await total(collector, late, HOUR), null, 'not in its hour')

  // The day before yesterday: the grace time of its day ended at midnight
  await send(0, sample({ game: true }, { time: today - DAY - MINUTE }))
  t.alike((await skipped).slice(1), ['too old or too far ahead'])
})

test('totals: a late sample raises the count, and the new total replaces the row', async (t) => {
  const { collector, send } = await startTotals(t, 2)
  const path = 'agg/1.0.0/darwin/worker/5m/' + bucketName(TIME)
  const game = (installs, firewalled) => ({ dht: { game: { installs, firewalled } } })

  await send(0, sample({ game: true }))
  await collector.summarize()
  t.alike(await rows(collector.shared), {
    [path]: row(1, { installs: 1, samples: 1, ...game(1, 1) })
  })

  await send(1, sample({ game: false }))
  await collector.summarize(FINAL)
  t.alike(await rows(collector.shared), {
    [path]: row(2, { installs: 2, samples: 2, ...game(2, 1) })
  })
})

test('totals: skips samples with bad input', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const good = sample({ game: true })

  const bad = [
    { ...good, time: Date.now() + HOUR },
    { ...good, time: String(good.time) },
    { ...good, time: null },
    { ...good, start: undefined },
    { ...good, start: '1' },
    { ...good, version: undefined },
    { ...good, version: '../../inst' },
    { ...good, platform: 'a/b' },
    { ...good, process: 'x'.repeat(33) },
    { ...good, dht: [] },
    { ...good, dht: { game: { firewalled: 'yes' } } },
    { ...good, dht: { 'a\x1b[2J': { firewalled: true } } },
    { ...good, dht: { game: { requests: { timeouts: -1 } } } },
    { ...good, dht: { game: { requests: { timeouts: 1.5 } } } },
    { ...good, dht: { game: { requests: { timeouts: '1' } } } },
    { ...good, dht: { game: { requests: { timeouts: 1e300 } } } },
    { ...good, dht: { game: { requests: 1 } } },
    { ...good, dht: { game: { natType: 'my own text' } } },
    { ...good, dht: { game: { natType: 'toString' } } },
    { ...good, dht: { game: { natType: ['open'] } } },
    { ...good, swarms: { game: { connects: { client: 1 } } } },
    { ...good, loopLag: 1 },
    { ...good, loopLag: { p50: '1' } },
    { ...good, loopLag: { p99: [1] } },
    { ...good, swarms: { 'a/b': {} } },
    { ...good, app: [] },
    { ...good, app: { 'a/b': 1 } },
    { ...good, app: { a_total: -1 } },
    { ...good, app: { a_total: '1' } },
    { ...good, app: { a_total: { result: 1 } } },
    { ...good, app: { a_total: { result: { 'a b': 1 } } } },
    { ...good, app: { a_total: { result: { win: { mode: [] } } } } }
  ]
  for (const value of bad) await send(0, value)
  await collector.summarize()
  t.is(await repl.run(collector.shared.bee, 'ls agg'), '(empty)')

  // Names that every object already has
  await send(0, sample({ constructor: true, toString: false }))
  await collector.summarize()
  t.alike(await total(collector), {
    installs: 1,
    samples: 1,
    dht: {
      constructor: { installs: 1, firewalled: 1 },
      toString: { installs: 1, firewalled: 0 }
    }
  })
})

test('totals: says why a sample does not count', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const good = sample({ game: true }, { dht: { game: { requests: { timeouts: 5 } } } })
  const reasons = []
  collector.on('skip', (key, reason) => reasons.push(reason))

  await send(0, good)
  await send(0, { ...good, time: null })
  await send(0, { ...good, start: undefined })
  await send(0, { ...good, version: 'a\x1b[2J' })
  await send(0, { ...good, platform: undefined })
  await send(0, { ...good, process: undefined })
  await send(0, { ...good, dht: { game: { firewalled: 'yes' } } })
  await send(0, { ...good, dht: { game: { requests: { timeouts: 4 } } } })
  await send(0, { ...good, time: Date.now() - 3 * DAY })
  await send(0, { ...good, time: Date.now() + HOUR })

  t.alike(reasons, [
    'no valid time',
    'no valid start',
    'no valid version',
    'no valid platform',
    'no valid process',
    'a metric is not valid',
    'a counter dropped',
    'too old or too far ahead',
    'too old or too far ahead'
  ])
})

test('totals: samples from before a restart are counted after it', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const first = await startTotals(t, 1, { store })
  await first.send(0, sample({ game: true }))
  await first.collector.close()

  const second = await startCollector(t, first.net, { store })
  t.is(await total(second), null, 'not counted yet')
  await second.summarize()

  t.is((await total(second)).installs, 1)
})

test('totals: samples that are read again count once', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const first = await startTotals(t, 1, { store })
  await first.send(0, sample({}, requests(10, 2)))
  await first.send(0, sample({}, requests(20, 4)))
  await first.collector.summarize()
  const before = await total(first.collector)

  // Without the latest row of the install, the log is read again from the start
  const id = IdEnc.encode(first.installs[0].key)
  await repl.run(first.collector.installs, `rm inst/${id}/latest`, {
    remove: (keys) => first.collector.remove(keys)
  })
  await first.collector.close()
  const second = await startCollector(t, first.net, { store, ready: false })
  const again = waitFor(second, 'sample', (key, value) => value.n === 2)
  await second.ready()
  await again
  await second.summarize()

  t.alike(before, {
    installs: 1,
    samples: 2,
    dht: { game: { installs: 1, requests: { responses: 20, timeouts: 4 } } }
  })
  t.alike(await total(second), before)
})

test('totals: the sample rows are deleted 24 hours after their day, the totals stay', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const run = (line) => repl.run(collector.installs, line)
  const end = TIME - (TIME % DAY) + DAY
  await send(0, sample({ game: true }))
  await collector.summarize()

  await collector.summarize(end + DAY - 1)
  t.is(await run('ls samples'), bucketName(TIME) + '/', 'kept for late samples')

  await collector.summarize(end + DAY)
  t.is(await run('ls samples'), '(empty)')
  t.is(await run('ls dirty'), '(empty)')
  t.is((await total(collector)).installs, 1)
  t.is((await total(collector, TIME, DAY)).installs, 1)
})

test('totals: the deleted sample rows free their disk space', async (t) => {
  const dir = await tmp(t)
  const store = new Corestore(dir)
  t.teardown(() => store.close())
  const collector = await startCollector(t, await createNetwork(t), { store })
  const end = TIME - (TIME % DAY) + DAY
  const flush = () => Promise.all([store.storage.rocks.flush(), store.storage.db.flush()])

  // As the samples of a day leave them
  await collector._local.write((batch) => {
    for (let i = 0; i < 5000; i++) {
      const id = String(i).padStart(10, '0')
      const value = { data: b4a.toString(crypto.randomBytes(150), 'hex') }
      batch.put(`samples/${bucketName(TIME)}/1.0.0/darwin/worker/${id}/0000000001`, value)
    }
  })
  await flush()
  const before = await size(path.join(dir, 'db'))

  await collector.summarize(end + DAY)
  t.is(await repl.run(collector.installs, 'ls samples'), '(empty)', 'the rows are gone')

  await flush()
  const after = await size(path.join(dir, 'db'))
  t.comment(`db/ ${before} B before, ${after} B after`)
  t.ok(after < before - 1_000_000, 'and their disk space')
})

test('totals: a count step without old sample rows writes only its time', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  await send(0, sample({ game: true }))
  await collector.summarize()

  const local = collector._local
  const { write } = local
  let writes = 0
  local.write = (fill) => {
    writes++
    return write.call(local, fill)
  }
  await collector.summarize()
  local.write = write

  t.is(writes, 1)
  t.not(await repl.run(collector.installs, 'ls samples'), '(empty)', 'the sample rows stay')
})

test('totals: are in the shared database, and nothing else is', async (t) => {
  const { collector, send } = await startTotals(t, 2)
  await send(0, sample({ game: true }))
  await send(1, sample({ game: false }))
  await collector.summarize()

  const path = 'agg/1.0.0/darwin/worker/5m/' + bucketName(TIME)
  const expected = {
    [path]: row(2, { installs: 2, samples: 2, dht: { game: { installs: 2, firewalled: 1 } } })
  }
  t.alike(await rows(collector.shared), expected)
  t.absent(
    (await repl.run(collector.installs, 'ls')).includes('agg/'),
    'no totals with the installs'
  )

  const reader = await createReader(t, collector.shared)
  connect(t, collector.shared.autobee, reader.autobee)
  t.ok(await waitForRows(reader, expected), 'a reader gets the totals and no other row')
})

test('totals: a total that is counted again stays the same', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  await send(0, sample({}, requests(10, 2)))
  await collector.summarize(FINAL)
  const before = await rows(collector.shared)
  const { length } = collector.shared.autobee.local

  // As after a crash between the total and the mark that it is counted
  await collector._local.write((batch) =>
    batch.put(`dirty/5m/${bucketName(TIME)}/1.0.0/darwin/worker`, true)
  )
  await collector.summarize(FINAL)

  t.is(Object.keys(before).length, 1)
  t.alike(await rows(collector.shared), before)
  t.is(collector.shared.autobee.local.length, length, 'and is not written again')
  t.is(await repl.run(collector.installs, 'ls dirty/5m'), '(empty)')
})

test('totals: a restart before the mark is deleted gives the same row', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const first = await startTotals(t, 1, { store })
  await first.send(0, sample({}, requests(10, 2)))
  await first.collector.summarize(FINAL)
  const before = await rows(first.collector.shared)
  const { length } = first.collector.shared.autobee.local

  // The total is written, and the mark is still there
  await first.collector._local.write((batch) =>
    batch.put(`dirty/5m/${bucketName(TIME)}/1.0.0/darwin/worker`, true)
  )
  await first.collector.close()

  const second = await startCollector(t, first.net, { store })
  await second.summarize(FINAL)

  t.is(Object.keys(before).length, 1)
  t.alike(await rows(second.shared), before)
  t.is(second.shared.autobee.local.length, length, 'and it is not written again')
  t.is(await repl.run(second.installs, 'ls dirty/5m'), '(empty)')
})

test('totals: a crash before the marks are deleted gives the same rows, and no second entry', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const { length } = collector.shared.autobee.local
  await send(0, sample({ game: true }))
  await send(0, sample({ game: true }, { version: '1.0.1' }))

  // The write to the local database that deletes the marks fails one
  // time. The write before it saves the time of the count step.
  const { db } = collector._local
  const { write } = db
  let writes = 0
  db.write = () =>
    ++writes === 1
      ? write.call(db)
      : { tryDelete() {}, flush: () => Promise.reject(new Error('crash')), destroy() {} }
  await t.exception(collector.summarize(FINAL), /crash/)
  db.write = write

  const before = await rows(collector.shared)
  t.is(Object.keys(before).length, 2, 'the totals are written')
  t.is(await repl.run(collector.installs, 'ls dirty/5m'), bucketName(TIME) + '/', 'the marks stay')

  await collector.summarize(FINAL)
  t.alike(await rows(collector.shared), before)
  t.is(collector.shared.autobee.local.length, length + 1, 'no second entry')
  t.is(await repl.run(collector.installs, 'ls dirty/5m'), '(empty)')
})

test('totals: cat shows the running total of 5 minutes that are not over', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const now = Date.now()
  const path = 'agg/1.0.0/darwin/worker/5m/' + bucketName(now)
  const both = [collector.shared.bee, collector.installs]
  const run = (line) => repl.run(both, line, { total: (key) => collector.total(key) })

  await send(0, sample({ game: true }, { time: now }))
  await send(0, sample({ game: false }, { time: now }))
  await collector.summarize(now)
  t.is(await total(collector, now), null, 'not written')

  const running = { installs: 1, samples: 2, dht: { game: { installs: 1, firewalled: 0 } } }
  t.is(await run('cat ' + path), JSON.stringify(running, null, 2))
  t.is(await run('cat agg/1.0.0/' + bucketName(now)), `not found: agg/1.0.0/${bucketName(now)}`)

  await collector.summarize(now + 6 * MINUTE)
  t.alike(await total(collector, now), running, 'written')
  t.is(await run('cat ' + path), JSON.stringify(running, null, 2), 'the same total')
})

test('totals: rm removes them from the shared database', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  await send(0, sample({ game: true }))
  await collector.summarize()

  const both = [collector.shared.bee, collector.installs]
  const run = (line) => repl.run(both, line, { remove: (keys) => collector.remove(keys) })
  t.ok((await run('ls')).startsWith('agg/\ncounted\n'), 'both databases as one')
  t.ok((await run('cat agg/1.0.0/darwin/worker/5m/' + bucketName(TIME))).includes('"installs": 1'))
  t.ok((await run('ls inst')).endsWith('/'), 'the second database')

  // The total of the hour, and of the day if it is over
  t.ok(/^removed [123] rows?$/.test(await run('rm -r agg')))
  t.is(await total(collector), null)
  t.is(await total(collector, TIME, HOUR), null)
  t.absent((await run('ls')).includes('agg/'))
})

test('totals: a removed total comes back with the next sample', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const remove = (keys) => collector.remove(keys)
  await send(0, sample({ game: true }))
  await collector.summarize()

  const path = 'agg/1.0.0/darwin/worker/5m/' + bucketName(TIME)
  t.is(await repl.run(collector.shared.bee, 'rm ' + path, { remove }), 'removed 1 row')
  await collector.summarize()
  t.is(await total(collector), null, 'removed')

  await send(0, sample({ game: true }))
  await collector.summarize()
  t.is((await total(collector)).samples, 2)
})

test('totals: a reader gets them from the blind peer while the collector is offline', async (t) => {
  const { net, collector, send } = await startTotals(t, 1)
  await send(0, sample({ game: true }))
  await collector.summarize()
  const totals = await rows(collector.shared)
  t.is(Object.keys(totals).length, 1)

  const keys = { key: collector.shared.key, encryptionKey: collector.shared.encryptionKey }
  const online = await createBlindPeerReader(t, net, keys)
  t.ok(await waitForRows(online, totals), 'from the blind peer')
  t.is(collector.logs.size, 2, 'the collector takes none of its logs for an install')

  await collector.close()
  const offline = await createBlindPeerReader(t, net, keys)
  t.ok(await waitForRows(offline, totals), 'while the collector is offline')
})

test('totals: after a restart, new ones get to the blind peer', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const first = await startTotals(t, 1, { store })
  await first.send(0, sample({ game: true }))
  await first.collector.summarize()
  const before = await rows(first.collector.shared)

  const keys = {
    key: first.collector.shared.key,
    encryptionKey: first.collector.shared.encryptionKey
  }
  t.ok(await waitForRows(await createBlindPeerReader(t, first.net, keys), before))
  await first.collector.close()

  const second = await startCollector(t, first.net, { store })
  const next = waitFor(second, 'sample', (key, value) => value.n === 2)
  await first.installs[0].sample({ ...sample({ game: true }, { version: '2.0.0' }), n: 2 })
  await next
  await second.summarize()
  const after = await rows(second.shared)
  t.is(Object.keys(after).length, 2, 'a new total')

  const reader = await createBlindPeerReader(t, first.net, keys)
  t.ok(await waitForRows(reader, after))
})

test('totals: counted on a timer', async (t) => {
  const { collector, send } = await startTotals(t, 1, { interval: 50 })

  await send(0, sample({ game: true }))

  t.ok(await waitUntil(async () => (await total(collector)) !== null))
})

// The size of the files in a directory, in bytes
async function size(dir) {
  let bytes = 0
  for (const name of await fs.promises.readdir(dir)) {
    bytes += (await fs.promises.stat(path.join(dir, name))).size
  }
  return bytes
}
