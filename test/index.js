const test = require('brittle')
const tmp = require('test-tmp')
const Autobee = require('autobee')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const IdEnc = require('hypercore-id-encoding')
const BlindPeer = require('blind-peer')
const BlindPeering = require('blind-peering')
const Corestore = require('corestore')
const DHT = require('hyperdht')
const Hyperbee = require('hyperbee2')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const Wakeup = require('protomux-wakeup')
const z32 = require('z32')
const PearMetrics = require('pear-metrics')
const entry = require('pear-metrics/lib/entry')
const Token = require('pear-metrics/lib/token')
const { topic } = require('pear-metrics/lib/format')
const Main = require('..')
const Collector = require('../lib/collector')
const Keys = require('../lib/keys')
const ReadToken = require('../lib/read-token')
const Reader = require('../lib/reader')
const repl = require('../lib/repl')
const Shared = require('../lib/shared')
const totals = require('../lib/totals')
const types = require('../lib/types')

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
// One time for all samples, so they share a total. Its 5 minutes are over, so
// the next count step writes the total, and its grace time is not.
const TIME = Date.now() - 10 * MINUTE
// After the grace time of the 5 minutes and the hour of TIME: a count step
// counts their totals one more time, with the samples that came late
const FINAL = TIME + 2 * HOUR

test('reads the samples of an install that joins while it runs', async (t) => {
  const net = await createNetwork(t)
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)

  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const sample = waitFor(collector, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.send()
  await accepted
  await install.sample({ firewalled: true })

  const [, value] = await sample
  t.alike(value, { type: 'sample', firewalled: true })
})

test('saves the newest sample of an install that sent before it started, and reads the next one', async (t) => {
  const net = await createNetwork(t)
  const install = await createInstall(t, net)
  await install.join()
  await install.sample({ firewalled: false })
  await install.send()

  const collector = await startCollector(t, net, { ready: false })
  const seen = []
  collector.on('sample', (key, value) => seen.push(value))
  await collector.ready()

  const latest = async () => (await collector.install(install.key))?.latest
  t.ok(await waitUntil(latest), 'saved')
  t.alike(await latest(), { index: 1, value: { type: 'sample', firewalled: false } })

  const next = waitFor(collector, 'sample', (key) => b4a.equals(key, install.key))
  await install.sample({ firewalled: true })
  await next
  t.alike(seen, [{ type: 'sample', firewalled: true }], 'the sample from before is not read')
})

test('rejects an install without a valid join entry, and reads no further', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const collector = await startCollector(t, net, { store })
  const member = await createInstall(t, net)
  await member.join()

  const cases = [
    ['sample as the first entry', (install) => install.sample({ firewalled: false })],
    ['unreadable first entry', (install) => install.core.append(b4a.from('null'))],
    ['join entry of another log', async (install) => install.core.append(await member.core.get(0))]
  ]

  for (const [name, writeFirst] of cases) {
    const install = await createInstall(t, net)
    await writeFirst(install)
    await install.sample({ firewalled: true })

    const rejected = waitFor(collector, 'reject', (key) => b4a.equals(key, install.key))
    await install.send()
    await rejected

    const core = store.get({ key: install.key })
    await core.ready()
    t.absent(await core.has(1), `${name}: rejected, later entries not downloaded`)
    t.is(await collector.install(install.key), null, `${name}: not saved`)
    await core.close()
  }
})

test('ignores bad entries from a member', async (t) => {
  const net = await createNetwork(t)
  const collector = await startCollector(t, net)
  const other = await createInstall(t, net)
  await other.join()
  await other.sample({ firewalled: true })

  const install = await createInstall(t, net)
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.send()
  await accepted

  const values = []
  collector.on('sample', (key, value) => {
    if (b4a.equals(key, install.key)) values.push(value)
  })
  const last = waitFor(collector, 'sample', (key, value) => value.last === true)
  await install.core.append(await other.core.get(1)) // a real sample of another install
  await install.core.append(b4a.from('not sealed'))
  await install.core.append(install.seal({ type: 'unknown' }))
  await install.sample({ firewalled: false, last: true })
  await last

  t.alike(values, [{ type: 'sample', firewalled: false, last: true }])
})

test('accepts and counts an install with a public token', async (t) => {
  const net = await createNetwork(t, { sealed: false })
  const { collector, installs, send } = await startTotals(t, 1, { net })

  await send(0, sample({ game: true }))
  await collector.summarize()

  t.ok(await collector.install(installs[0].key), 'saved')
  t.is((await total(collector)).installs, 1)
})

test('rejects entries of the wrong kind, sealed and public', async (t) => {
  for (const sealed of [true, false]) {
    const name = sealed ? 'sealed' : 'public'
    const net = await createNetwork(t, { sealed })
    const collector = await startCollector(t, net)
    const wrong = sealed ? null : net.collectorKeyPair.publicKey

    const install = await createInstall(t, net, wrong)
    await install.join()
    const rejected = waitFor(collector, 'reject', (key) => b4a.equals(key, install.key))
    await install.send()
    await rejected
    t.is(await collector.install(install.key), null, `${name}: install not saved`)

    const member = await createInstall(t, net)
    const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, member.key))
    await member.join()
    await member.send()
    await accepted

    const values = []
    collector.on('sample', (key, value) => values.push(value))
    const last = waitFor(collector, 'sample', (key, value) => value.n === 2)
    await member.core.append(entry.seal({ type: 'sample', n: 1 }, member.key, wrong))
    await member.sample({ n: 2 })
    await last
    t.alike(values, [{ type: 'sample', n: 2 }], `${name}: sample of a member not read`)
  }
})

test('saves an accepted install and its latest sample', async (t) => {
  const net = await createNetwork(t)
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)

  t.is(await collector.install(install.key), null, 'unknown before it joins')

  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const second = waitFor(collector, 'sample', (key, value) => value.n === 2)
  await install.join()
  await install.send()
  await accepted
  await install.sample({ n: 1 })
  await install.sample({ n: 2 })
  await second

  const saved = await collector.install(install.key)
  t.ok(saved.accepted <= Date.now(), 'accepted time')
  t.alike(saved.latest, { index: 2, value: { type: 'sample', n: 2 } })
})

test('keeps the saved installs after a restart', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())

  const first = await startCollector(t, net, { store })
  const install = await createInstall(t, net)
  const accepted = waitFor(first, 'accept', (key) => b4a.equals(key, install.key))
  const sample = waitFor(first, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.send()
  await accepted
  await install.sample({ n: 1 })
  await sample
  const saved = await first.install(install.key)
  await first.close()

  const second = await startCollector(t, net, { store })

  t.alike(await second.install(install.key), saved)
})

test('after a restart, goes on with every saved install from its last sample', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const installs = await createInstalls(t, net, 33) // the blind peer lists 32 on connect

  const first = await startCollector(t, net, { store })
  const accepted = Promise.all(
    installs.map((install) => waitFor(first, 'accept', (key) => b4a.equals(key, install.key)))
  )
  const firstSamples = Promise.all(
    installs.map((install) => waitFor(first, 'sample', (key) => b4a.equals(key, install.key)))
  )
  for (const install of installs) await install.send()
  await accepted
  for (const install of installs) await install.sample({ n: 1 })
  await firstSamples
  await first.summarize() // saves the time: the next start is after a short time away
  await first.close()

  // While the collector is down
  for (const install of installs) await install.sample({ n: 2 })
  const held = await Promise.all(installs.map((install) => net.held(install.key, 3)))
  t.ok(held.every(Boolean), 'the blind peer holds the new samples')

  const second = await startCollector(t, net, { store, ready: false })
  const seen = []
  let accepts = 0
  second.on('sample', (key, value) => seen.push(value.n))
  second.on('accept', () => accepts++)
  await second.ready()

  const news = () => seen.filter((n) => n === 2).length
  t.ok(await waitUntil(() => news() >= installs.length), `every install goes on (${news()})`)
  t.alike(
    seen.filter((n) => n !== 2),
    [],
    'no sample read twice'
  )
  t.is(accepts, 0, 'saved installs are not checked again')
})

test('start value: a new collector downloads two entries of a log with 100, and counts no old sample', async (t) => {
  const net = await createNetwork(t)
  const install = await createInstall(t, net)
  await install.join()
  for (let n = 1; n <= 99; n++) await install.sample({ ...sample({}, requests(n, 0)), n })
  await install.send()
  t.ok(await net.held(install.key, 100), 'the blind peer holds the log')

  const collector = await startCollector(t, net, { ready: false })
  const seen = []
  collector.on('sample', (key, value) => seen.push(value.n))
  await collector.ready()

  const latest = async () => (await collector.install(install.key))?.latest
  t.ok(await waitUntil(async () => (await latest()) !== undefined), 'accepted')
  t.ok(await waitUntil(async () => (await latest()) !== null), 'the newest entry is saved')
  t.is((await latest()).index, 99)
  t.is((await latest()).value.n, 99)
  t.alike(await downloaded(collector, install.key), [0, 99], 'two entries are downloaded')
  await collector.summarize()
  t.is(await total(collector), null, 'no old sample counts')

  const next = waitFor(collector, 'sample', (key, value) => value.n === 100)
  await install.sample({ ...sample({}, requests(105, 2)), n: 100 })
  await next
  await collector.summarize()

  t.alike(seen, [100], 'no old sample is read')
  t.alike(await downloaded(collector, install.key), [0, 99, 100])
  t.alike(await total(collector), {
    installs: 1,
    samples: 1,
    dht: { game: { installs: 1, requests: { responses: 6, timeouts: 2 } } }
  })
})

test('start value: the next sample counts from 0 when its start is different', async (t) => {
  const net = await createNetwork(t)
  const install = await createInstall(t, net)
  await install.join()
  await install.sample(sample({}, requests(10, 1)))
  await install.send()
  t.ok(await net.held(install.key, 2), 'the blind peer holds the log')

  const collector = await startCollector(t, net)
  const latest = async () => (await collector.install(install.key))?.latest
  t.ok(await waitUntil(latest), 'the newest entry is saved')

  const next = waitFor(collector, 'sample', (key, value) => value.n === 2)
  await install.sample({ ...sample({}, requests(4, 0)), start: TIME - MINUTE, n: 2 })
  await next
  await collector.summarize()

  t.alike(await total(collector), {
    installs: 1,
    samples: 1,
    dht: { game: { installs: 1, requests: { responses: 4, timeouts: 0 } } }
  })
})

test('start value: a log with only the join entry has none, and its first sample counts in full', async (t) => {
  const net = await createNetwork(t)
  const install = await createInstall(t, net)
  await install.join()
  await install.send()
  t.ok(await net.held(install.key, 1), 'the blind peer holds the log')

  const collector = await startCollector(t, net, { ready: false })
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  await collector.ready()
  await accepted

  const first = waitFor(collector, 'sample', (key, value) => value.n === 1)
  await install.sample({ ...sample({}, requests(10, 1)), n: 1 })
  t.ok(await within(first), 'the first sample is read')
  await collector.summarize()

  t.alike((await total(collector))?.dht.game.requests, { responses: 10, timeouts: 1 })
})

test('start value: a newest entry that is no valid sample is none, and the next sample counts in full', async (t) => {
  const net = await createNetwork(t)
  const entries = [{ type: 'unknown' }, { type: 'sample', bad: true }]
  const installs = []
  for (const newest of entries) {
    const install = await createInstall(t, net)
    await install.join()
    await install.sample(sample({}, requests(10, 1)))
    await install.core.append(install.seal(newest))
    await install.send()
    t.ok(await net.held(install.key, 3), 'the blind peer holds the log')
    installs.push(install)
  }

  const collector = await startCollector(t, net, { ready: false })
  const seen = []
  collector.on('sample', (key, value) => seen.push(value.n))
  const accepted = installs.map(({ key }) =>
    waitFor(collector, 'accept', (k) => b4a.equals(k, key))
  )
  await collector.ready()
  await Promise.all(accepted)
  const saved = async () => (await collector.install(installs[1].key)).latest
  t.ok(await waitUntil(saved), 'a sample that does not count is saved')
  t.is((await collector.install(installs[0].key)).latest, null, 'an entry of another kind is not')

  const next = waitFor(collector, 'sample', (key, value) => value.n === 2)
  for (const [n, install] of installs.entries()) {
    await install.sample({ ...sample({}, requests(12, 1)), n: n + 1 })
  }
  await next
  await collector.summarize()

  t.alike(seen.sort(), [1, 2], 'no old entry is read')
  for (const { key } of installs) t.alike(await downloaded(collector, key), [0, 2, 3])
  t.alike(await total(collector), {
    installs: 2,
    samples: 2,
    dht: { game: { installs: 2, requests: { responses: 24, timeouts: 2 } } }
  })
})

test('start value: a log that grows while a new collector starts has no entry skipped or counted twice', async (t) => {
  const net = await createNetwork(t)
  const install = await createInstall(t, net)
  await install.join()
  let n = 0
  const grow = () => install.sample({ ...sample({}, requests(++n, 0)), n })
  while (n < 5) await grow()
  await install.send()
  t.ok(await net.held(install.key, 6), 'the blind peer holds the log')

  const collector = await startCollector(t, net, { ready: false })
  const seen = []
  collector.on('sample', (key, value) => seen.push(value.n))
  const ready = collector.ready()

  // A new entry each 20 ms, until the collector has read some
  while (seen.length < 5) {
    await grow()
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  await ready
  t.ok(await waitUntil(() => seen.at(-1) === n), 'it reads up to the newest entry')
  await collector.summarize()

  const first = seen[0]
  t.ok(first > 5, `the first entry that is read is a new one (${first} of ${n})`)
  t.alike(
    seen,
    Array.from({ length: n + 1 - first }, (_, i) => first + i),
    'each entry after the start value, one time'
  )
  const counted = await total(collector)
  t.is(counted.samples, seen.length)
  t.is(counted.dht.game.requests.responses, n + 1 - first, 'the change since the start value')
})

test('start value: also for an install that connects to a collector that runs, with no blind peer', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)
  await install.join()
  for (let n = 1; n <= 5; n++) await install.sample({ ...sample({}, requests(n, 0)), n })

  const seen = []
  collector.on('sample', (key, value) => seen.push(value.n))
  await install.connect()
  const latest = async () => (await collector.install(install.key))?.latest
  t.ok(await waitUntil(latest), 'the newest entry is saved')
  t.is((await latest()).index, 5)
  t.alike(await downloaded(collector, install.key), [0, 5], 'two entries are downloaded')

  const next = waitFor(collector, 'sample', (key, value) => value.n === 6)
  await install.sample({ ...sample({}, requests(8, 0)), n: 6 })
  await next
  await collector.summarize()

  t.alike(seen, [6], 'no old sample is read')
  t.is((await total(collector)).dht.game.requests.responses, 3, 'the change since the start value')
})

test('start value: after a restart, no entry before the saved one is downloaded', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const install = await createInstall(t, net)
  await install.join()
  await install.sample(sample({}, requests(10, 1)))
  await install.sample({ bad: true }) // the newest sample does not count
  await install.send()
  t.ok(await net.held(install.key, 3), 'the blind peer holds the log')

  const first = await startCollector(t, net, { store })
  const latest = async () => (await first.install(install.key))?.latest
  t.ok(await waitUntil(latest), 'the newest entry is saved')
  await first.summarize()
  await first.close()

  const second = await startCollector(t, net, { store })
  const old = async () => (await downloaded(second, install.key)).includes(1)
  t.absent(await waitUntil(old, 1000), 'the entry before it is not downloaded')

  const next = waitFor(second, 'sample', (key, value) => value.n === 3)
  await install.sample({ ...sample({}, requests(12, 1)), n: 3 })
  await next
  await second.summarize()

  t.alike(await downloaded(second, install.key), [0, 2, 3])
  t.alike((await total(second)).dht.game.requests, { responses: 12, timeouts: 1 }, 'in full')
})

test('away: after 2 hours, takes the newest entry of a saved install and reads no entry that it missed', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const first = await startTotals(t, 1, { store })
  const [install] = first.installs
  await first.send(0, sample({}, requests(10, 1)))
  await first.send(0, sample({}, requests(12, 1)))
  const saved = await first.collector.install(install.key)

  // The last count step was 2 hours ago
  const batch = first.collector.installs.write()
  batch.tryPut(b4a.from('counted'), b4a.from(JSON.stringify(Date.now() - 2 * HOUR)))
  await batch.flush()
  await first.collector.close()

  // While the collector is down
  for (const n of [3, 4, 5]) await install.sample({ ...sample({}, requests(10 + 2 * n, 1)), n })
  t.ok(await first.net.held(install.key, 6), 'the blind peer holds the new samples')

  const second = await startCollector(t, first.net, { store, ready: false })
  const seen = []
  let accepts = 0
  second.on('sample', (key, value) => seen.push(value.n))
  second.on('accept', () => accepts++)
  await second.ready()
  const latest = async () => (await second.install(install.key)).latest
  t.ok(await waitUntil(async () => (await latest()).index === 5), 'the newest entry is saved')
  t.alike(await downloaded(second, install.key), [0, 1, 2, 5], 'no missed entry is downloaded')

  const next = waitFor(second, 'sample', (key, value) => value.n === 6)
  await install.sample({ ...sample({}, requests(23, 2)), n: 6 })
  await next
  await second.summarize()

  t.alike(seen, [6], 'no missed entry is read')
  t.is(accepts, 0, 'the saved install is not checked again')
  t.is((await second.install(install.key)).accepted, saved.accepted, 'its rows stay')
  t.alike(
    await total(second),
    {
      installs: 1,
      samples: 3,
      dht: { game: { installs: 1, requests: { responses: 15, timeouts: 2 } } }
    },
    'the samples from before, and the change since the newest entry'
  )
})

test('away: with no saved time, starts as after a long time away', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const first = await startTotals(t, 1, { store })
  const [install] = first.installs
  await first.send(0, sample({}, requests(10, 1)))
  await first.collector.close() // before its first count step

  // While the collector is down
  for (const n of [2, 3]) await install.sample({ ...sample({}, requests(10 * n, 1)), n })
  t.ok(await first.net.held(install.key, 4), 'the blind peer holds the new samples')

  const second = await startCollector(t, first.net, { store, ready: false })
  const seen = []
  second.on('sample', (key, value) => seen.push(value.n))
  await second.ready()
  const latest = async () => (await second.install(install.key)).latest
  t.ok(await waitUntil(async () => (await latest()).index === 3), 'the newest entry is saved')

  t.alike(await downloaded(second, install.key), [0, 1, 3], 'no missed entry is downloaded')
  t.alike(seen, [], 'no missed entry is read')
})

test('away: after 10 minutes, reads and counts each entry that it missed', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const first = await startTotals(t, 1, { store })
  const [install] = first.installs
  await first.send(0, sample({}, requests(10, 1)))
  await first.send(0, sample({}, requests(12, 1)))
  await first.collector.summarize(Date.now() - 10 * MINUTE) // the last count step
  await first.collector.close()

  // While the collector is down
  for (const n of [3, 4, 5]) await install.sample({ ...sample({}, requests(10 + 2 * n, 1)), n })
  t.ok(await first.net.held(install.key, 6), 'the blind peer holds the new samples')

  const second = await startCollector(t, first.net, { store, ready: false })
  const seen = []
  second.on('sample', (key, value) => seen.push(value.n))
  await second.ready()
  t.ok(await waitUntil(() => seen.length >= 3), 'it reads the entries')
  await second.summarize(FINAL)

  t.alike(seen, [3, 4, 5])
  t.alike(await total(second), {
    installs: 1,
    samples: 5,
    dht: { game: { installs: 1, requests: { responses: 20, timeouts: 1 } } }
  })
})

test('away: the limit can be set, and with 0 the missed entries are read after 2 hours', async (t) => {
  for (const maxOutage of [0, 3 * HOUR]) {
    const store = new Corestore(await tmp(t))
    t.teardown(() => store.close())
    const first = await startTotals(t, 1, { store })
    const [install] = first.installs
    await first.send(0, sample({}, requests(10, 1)))
    await first.collector.summarize(Date.now() - 2 * HOUR) // the last count step
    await first.collector.close()

    // While the collector is down
    for (const n of [2, 3]) await install.sample({ ...sample({}, requests(10 * n, 1)), n })
    t.ok(await first.net.held(install.key, 4), 'the blind peer holds the new samples')

    const second = await startCollector(t, first.net, { store, maxOutage, ready: false })
    const seen = []
    second.on('sample', (key, value) => seen.push(value.n))
    await second.ready()
    t.ok(await waitUntil(() => seen.length >= 2), `limit ${maxOutage}: it reads the entries`)
    t.alike(seen, [2, 3])
  }
})

test('away: with 0, the missed entries are not read after more than the retention', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const first = await startTotals(t, 1, { store })
  const [install] = first.installs
  await first.send(0, sample({}, requests(10, 1)))
  await first.collector.summarize(Date.now() - 2 * HOUR) // the last count step
  await first.collector.close()

  // While the collector is down. The install can have dropped them.
  for (const n of [2, 3]) await install.sample({ ...sample({}, requests(10 * n, 1)), n })
  t.ok(await first.net.held(install.key, 4), 'the blind peer holds the new samples')

  const options = { store, maxOutage: 0, retention: HOUR, ready: false }
  const second = await startCollector(t, first.net, options)
  const seen = []
  second.on('sample', (key, value) => seen.push(value.n))
  await second.ready()
  const latest = async () => (await second.install(install.key)).latest
  t.ok(await waitUntil(async () => (await latest()).index === 3), 'the newest entry is saved')

  t.alike(await downloaded(second, install.key), [0, 1, 3], 'no missed entry is downloaded')
  t.alike(seen, [], 'no missed entry is read')
})

test('retention: 7 days by default, and a setting', async (t) => {
  const net = await createNetwork(t)
  t.is((await startCollector(t, net)).retention, 7 * DAY)
  t.is((await startCollector(t, net, { retention: DAY })).retention, DAY)
})

test('retention: drops the entries that are older, but not the join entry and not the newest one that it read', async (t) => {
  const { collector, installs, send } = await startTotals(t, 1)
  const [install] = installs
  for (const n of [1, 2, 3]) await send(0, sample({}, requests(10 * n, 1)))
  const now = Date.now()
  await collector.summarize(now)
  await send(0, sample({}, requests(40, 1)))

  await collector.summarize(now + 6 * DAY)
  t.alike(await downloaded(collector, install.key), [0, 1, 2, 3, 4], 'no entry before 7 days')

  await collector.summarize(now + 7 * DAY)
  t.alike(await downloaded(collector, install.key), [0, 3, 4], 'the old entries are dropped')

  await send(0, sample({}, requests(50, 1)))
  t.is((await collector.install(install.key)).latest.index, 5, 'it goes on with the next entry')
})

test('retention: the time can be set', async (t) => {
  const { collector, installs, send } = await startTotals(t, 1, { retention: DAY })
  const [install] = installs
  for (const n of [1, 2, 3]) await send(0, sample({}, requests(10 * n, 1)))
  const now = Date.now()
  await collector.summarize(now)

  await collector.summarize(now + DAY - MINUTE)
  t.alike(await downloaded(collector, install.key), [0, 1, 2, 3], 'no entry before one day')

  await collector.summarize(now + DAY)
  t.alike(await downloaded(collector, install.key), [0, 3])
})

test('retention: after a drop and a restart, goes on after the saved entry', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const first = await startTotals(t, 1, { store })
  const [install] = first.installs
  for (const n of [1, 2, 3]) await first.send(0, sample({}, requests(10 * n, 1)))
  const now = Date.now()
  await first.collector.summarize(now - 8 * DAY)
  await first.collector.summarize(now - 10 * MINUTE) // drops, and is the last count step
  t.alike(await downloaded(first.collector, install.key), [0, 3], 'the old entries are dropped')
  await first.collector.close()

  // While the collector is down
  for (const n of [4, 5]) await install.sample({ ...sample({}, requests(10 * n, 1)), n })
  t.ok(await first.net.held(install.key, 6), 'the blind peer holds the new samples')

  const second = await startCollector(t, first.net, { store, ready: false })
  const seen = []
  second.on('sample', (key, value) => seen.push(value.n))
  await second.ready()
  t.ok(await waitUntil(() => seen.length >= 2), 'it reads the entries that it missed')
  await second.summarize(FINAL)

  t.alike(seen, [4, 5])
  t.alike(await downloaded(second, install.key), [0, 3, 4, 5], 'no dropped entry is downloaded')
  t.alike(
    (await total(second)).dht.game.requests,
    { responses: 50, timeouts: 1 },
    'counted on from the saved entry'
  )
})

test('retention: keeps an entry that it did not read, also when it is old', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const install = await createInstall(t, net)
  await install.join()
  await install.send()

  const first = await startCollector(t, net, { store, ready: false })
  const accepted = waitFor(first, 'accept', (key) => b4a.equals(key, install.key))
  await first.ready()
  await accepted
  const read = waitFor(first, 'sample', (key, value) => value.n === 1)
  await install.sample({ ...sample({}, requests(10, 1)), n: 1 })
  await read
  await first.summarize()
  await first.close()

  // While the collector is down: the store gets the length of the log and
  // entry 3, not entry 2. Then no peer has entry 2.
  for (const n of [2, 3]) await install.sample({ ...sample({}, requests(10 * n, 1)), n })
  const core = store.get({ key: install.key })
  await core.ready()
  const stream = core.replicate(true)
  stream.pipe(install.core.replicate(false)).pipe(stream)
  t.ok(await within(core.update({ wait: true })), 'the store gets the length')
  t.ok(await within(core.get(3)), 'and entry 3')
  stream.destroy()
  await core.close()
  await install.close()
  await net.stop()

  const second = await startCollector(t, net, { store })
  t.alike(await downloaded(second, install.key), [0, 1, 3], 'it waits for entry 2')
  const now = Date.now()
  await second.summarize(now + DAY)
  await second.summarize(now + 9 * DAY)

  const kept = await downloaded(second, install.key)
  t.ok(kept.includes(1), 'the newest entry that it read stays')
  t.ok(kept.includes(3), 'the entry that it did not read stays')
})

test('retention: a new collector takes the newest entry of a pear-metrics install that dropped its old entries', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const metrics = new PearMetrics({
    swarms: { game: swarm },
    version: '1.0.0',
    storage: (await tmp(t)) + '/pear-metrics',
    token: net.token,
    interval: 50,
    lookupInterval: 500,
    retention: 1000
  })
  t.teardown(async () => {
    await metrics.close()
    await swarm.destroy()
  })
  await metrics.enable()
  await new Promise((resolve) => setTimeout(resolve, 2500)) // no collector yet

  const collector = await startCollector(t, net, { ready: false })
  const seen = []
  collector.on('sample', (key, value) => {
    if (b4a.equals(key, metrics.key)) seen.push(value)
  })
  await collector.ready()

  const latest = async () => (await collector.install(metrics.key))?.latest
  t.ok(await waitUntil(async () => (await latest()) !== undefined, 30000), 'accepted')
  t.ok(await waitUntil(async () => Boolean(await latest())), 'the newest entry is saved')
  t.absent((await downloaded(collector, metrics.key)).includes(1), 'no old entry')
  t.ok(await waitUntil(() => seen.length >= 1), 'it counts the next one')
})

test('dropped: goes on at the newest entry when the install dropped entries that it did not read', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const install = await createInstall(t, net)
  await install.join()
  await readFirstSample(t, net, store, install)

  // While the collector is down: the install drops entries 2 and 3
  for (const n of [2, 3, 4]) await install.sample({ ...sample({}, requests(10 * n, 1)), n })
  await install.core.clear(2, 4)
  t.absent(await install.core.has(2), 'the install has no entry 2')

  const second = await startCollector(t, net, { store, recheck: 100 })
  const seen = []
  second.on('sample', (key, value) => seen.push(value.n))
  await install.connect()

  const latest = async () => (await second.install(install.key)).latest
  t.ok(await waitUntil(async () => (await latest()).index === 4), 'the newest entry is the start')
  const next = waitFor(second, 'sample', (key, value) => value.n === 5)
  await install.sample({ ...sample({}, requests(50, 2)), n: 5 })
  t.ok(await within(next, 20000), 'it reads the next sample')
  await second.summarize(FINAL)

  t.alike(seen, [5], 'the newest entry is not counted')
  t.alike(await downloaded(second, install.key), [0, 1, 4, 5])
  t.alike(
    (await total(second)).dht.game.requests,
    { responses: 20, timeouts: 2 },
    'the sample from before, and the change since the newest entry'
  )
})

test('dropped: goes on at the newest entry when the blind peer cleared the log, with no install connected', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const install = await createInstall(t, net)
  await install.join()
  await install.send()
  await readFirstSample(t, net, store, install)

  // While the collector is down: the blind peer gets entries 2 and 3, then
  // clears the log, as above its disk limit. The install sends only to it.
  // The store of the collector has the length of the log: a blind peer that
  // cleared it cannot prove a length to a log that is older than the clear.
  for (const n of [2, 3]) await install.sample({ ...sample({}, requests(10 * n, 1)), n })
  t.ok(await net.held(install.key, 4), 'the blind peer holds the new samples')
  await getLength(t, store, install)
  t.ok(await net.clear(install.key), 'the blind peer clears the log')

  const second = await startCollector(t, net, { store, recheck: 100 })
  const seen = []
  second.on('sample', (key, value) => seen.push(value.n))
  const peer = () => second.logs.get(b4a.toString(install.key, 'hex')).peers.length > 0
  t.ok(await waitUntil(peer), 'it follows the log at the blind peer')
  await new Promise((resolve) => setTimeout(resolve, 1000))
  t.is((await second.install(install.key)).latest.index, 1, 'no entry to start from yet')

  await install.sample({ ...sample({}, requests(40, 1)), n: 4 })
  const latest = async () => (await second.install(install.key)).latest
  t.ok(await waitUntil(async () => (await latest()).index === 4), 'the new entry is the start')
  const next = waitFor(second, 'sample', (key, value) => value.n === 5)
  await install.sample({ ...sample({}, requests(50, 2)), n: 5 })
  t.ok(await within(next, 20000), 'it reads the next sample')
  await second.summarize(FINAL)

  t.alike(seen, [5], 'the start is not counted')
  t.alike(await downloaded(second, install.key), [0, 1, 4, 5])
  t.alike(
    (await total(second)).dht.game.requests,
    { responses: 20, timeouts: 2 },
    'the sample from before, and the change since the start'
  )
})

test('dropped: a new collector does not reject a log without the join entry, and takes it from the install', async (t) => {
  const net = await createNetwork(t)
  const install = await createInstall(t, net)
  await install.join()
  await install.sample({ n: 1 })
  await install.send()
  t.ok(await net.held(install.key, 2), 'the blind peer holds the log')
  t.ok(await net.clear(install.key), 'the blind peer clears the log')

  const collector = await startCollector(t, net, { recheck: 1000, ready: false })
  const id = b4a.toString(install.key, 'hex')
  let rejects = 0
  collector.on('reject', () => rejects++)
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  await collector.ready()
  await collector.swarm.flush()

  t.ok(await waitUntil(() => collector.logs.has(id)), 'the blind peer names it')
  t.ok(await waitUntil(() => !collector.logs.has(id)), 'it does not wait for the join entry')
  t.is(rejects, 0, 'not rejected')
  t.is(await collector.install(install.key), null, 'not saved')

  await install.connect()
  t.ok(await within(accepted, 20000), 'accepted from the install')
  t.is(rejects, 0, 'never rejected')
})

test('dropped: does not go on while the install is offline, and reads each entry when it is back', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const install = await createInstall(t, net)
  await install.join()
  await readFirstSample(t, net, store, install)

  // While the collector is down. Its store gets the length of the log, and
  // no entry.
  for (const n of [2, 3]) await install.sample({ ...sample({}, requests(10 * n, 1)), n })
  await getLength(t, store, install)

  const second = await startCollector(t, net, { store, recheck: 100 })
  const seen = []
  second.on('sample', (key, value) => seen.push(value.n))
  await new Promise((resolve) => setTimeout(resolve, 1500)) // the install is offline
  t.is((await second.install(install.key)).latest.index, 1, 'it waits for entry 2')
  t.alike(await downloaded(second, install.key), [0, 1])

  await install.connect()
  t.ok(await waitUntil(() => seen.length >= 2), 'it reads the entries when the install is back')
  await second.summarize(FINAL)

  t.alike(seen, [2, 3])
  t.alike((await total(second)).dht.game.requests, { responses: 30, timeouts: 1 }, 'all counted')
})

test('dropped: does not go on while a peer that has the entry answers late', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const install = await createInstall(t, net)
  await install.join()
  await readFirstSample(t, net, store, install)

  // While the collector is down. A peer gets entries 0, 2 and 3, and not
  // entry 1, so it says that it has 2 and 3 only when the collector asks.
  for (const n of [2, 3]) await install.sample({ ...sample({}, requests(10 * n, 1)), n })
  const slow = new Corestore(await tmp(t))
  t.teardown(() => slow.close())
  const copy = slow.get({ key: install.key })
  await copy.ready()
  const stream = copy.replicate(true)
  stream.pipe(install.core.replicate(false)).pipe(stream)
  t.ok(await within(Promise.all([0, 2, 3].map((i) => copy.get(i)))), 'the peer gets the entries')
  stream.destroy()
  await install.close() // the install is offline from now on

  const second = await startCollector(t, net, { store, recheck: 100 })
  const seen = []
  second.on('sample', (key, value) => seen.push(value.n))

  // Each message of the peer comes one second late
  const a = store.replicate(true)
  const b = slow.replicate(false)
  a.on('data', (data) => b.write(data))
  b.on('data', (data) => setTimeout(() => a.write(data), 1000))
  t.teardown(() => {
    a.destroy()
    b.destroy()
  })

  t.ok(await waitUntil(() => seen.length >= 2), 'it reads the entries from the peer')
  await second.summarize()

  t.alike(seen, [2, 3], 'no entry skipped')
  t.is((await second.install(install.key)).latest.index, 3)
})

test('direct: reads the samples of an install that connects to it, with no blind peer', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)

  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const first = waitFor(collector, 'sample', (key, value) => value.n === 1)
  await install.join()
  await install.connect()
  await accepted
  await install.sample({ n: 1 })
  await first

  const second = waitFor(collector, 'sample', (key, value) => value.n === 2)
  await install.sample({ n: 2 })
  const [key] = await second
  t.alike(key, install.key, 'a sample from after the connect')
})

test('direct: rejects an install without a valid join entry, and reads no further', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const collector = await startCollector(t, net, { store })
  const install = await createInstall(t, net)
  await install.sample({ firewalled: false }) // the first entry is not a join entry
  await install.sample({ firewalled: true })

  const rejected = waitFor(collector, 'reject', (key) => b4a.equals(key, install.key))
  await install.connect()
  await rejected

  const core = store.get({ key: install.key })
  await core.ready()
  t.absent(await core.has(1), 'later entries not downloaded')
  t.is(await collector.install(install.key), null, 'not saved')
  await core.close()
})

test('direct: an install that also sends to the blind peer is read one time', async (t) => {
  const net = await createNetwork(t)
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)

  const seen = []
  let accepts = 0
  collector.on('sample', (key, value) => seen.push(value.n))
  collector.on('accept', () => accepts++)

  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const first = waitFor(collector, 'sample', (key, value) => value.n === 1)
  await install.join()
  await install.send()
  await accepted
  await install.sample({ ...sample({}, requests(10, 1)), n: 1 })
  await first

  // The collector has the log from the blind peer, and gets a second notice
  t.is(await install.connect(), 1, 'connected to the collector')
  const second = waitFor(collector, 'sample', (key, value) => value.n === 2)
  await install.sample({ ...sample({}, requests(15, 1)), n: 2 })
  await second
  await collector.summarize()

  t.alike(seen, [1, 2], 'each entry one time')
  t.is(accepts, 1)
  t.alike((await total(collector)).dht.game.requests, { responses: 15, timeouts: 1 })
})

test('direct: after a restart, goes on with an install that connects again', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const install = await createInstall(t, net)
  await install.join()

  const first = await startCollector(t, net, { store })
  const accepted = waitFor(first, 'accept', (key) => b4a.equals(key, install.key))
  const sample = waitFor(first, 'sample', (key, value) => value.n === 1)
  await install.connect()
  await accepted
  await install.sample({ n: 1 })
  await sample
  await first.summarize() // saves the time: the next start is after a short time away
  await first.close()
  await first.swarm.destroy() // the next start has a new swarm, with a new key

  // While the collector is down
  await install.sample({ n: 2 })

  const second = await startCollector(t, net, { store })
  const seen = []
  let accepts = 0
  second.on('sample', (key, value) => seen.push(value.n))
  second.on('accept', () => accepts++)
  await install.connect()
  await install.sample({ n: 3 })

  t.ok(await waitUntil(() => seen.length >= 2), 'the missed sample and a new one')
  t.alike(seen, [2, 3], 'no sample read twice')
  t.is(accepts, 0, 'the saved install is not checked again')
})

test('direct: reads the samples of a pear-metrics install, with no blind peer', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collector = await startCollector(t, net)
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const metrics = new PearMetrics({
    swarms: { game: swarm },
    version: '1.0.0',
    storage: (await tmp(t)) + '/pear-metrics',
    token: net.token,
    interval: 100
  })
  t.teardown(async () => {
    await metrics.close()
    await swarm.destroy()
  })

  const seen = []
  collector.on('sample', (key, value) => {
    if (b4a.equals(key, metrics.key)) seen.push(value)
  })
  await metrics.enable()

  t.ok(await waitUntil(() => seen.length >= 2), 'the first sample and a later one')
  t.ok(
    seen.every((value) => value.dht.game.sends),
    'sent over the node of the swarm'
  )
})

test('direct: a peer without the key of the private database cannot download it', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const saved = waitFor(collector, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.connect()
  await accepted
  await install.sample({ n: 1 })
  await saved

  const database = collector.installs.core
  t.ok(database.length > 0, 'the private database has rows')

  // A peer with the metrics token and the key of one install log
  const store = new Corestore(await tmp(t))
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const wakeup = new Wakeup()
  wakeup.session(net.fields.referrer, {
    onpeeractive: (peer, session) => session.announce(peer, [{ key: install.key, length: 0 }])
  })
  swarm.on('connection', (connection) => {
    store.replicate(connection)
    wakeup.addStream(connection)
  })
  t.teardown(async () => {
    await swarm.destroy()
    await store.close()
  })

  // By name: the names of the collector make other keys in another store
  const guess = new Hyperbee(store.namespace('installs'))
  await guess.ready()
  t.unlike(guess.core.key, database.key, 'the same name gives another key')

  // By discovery key, with a wrong key, as the test of hypercore does it
  const fake = store.get({ key: crypto.randomBytes(32) })
  await fake.ready()
  fake.core.discoveryKey = database.discoveryKey

  // The store asks for its open cores when it connects
  swarm.join(topic(net.fields.referrer), { server: false, client: true })
  await swarm.flush()

  const log = store.get({ key: install.key })
  t.alike(await log.get(1), await install.core.get(1), 'it gets the log that it names')
  t.is(guess.core.peers.length, 0, 'not the core with the guessed name')
  t.is(fake.peers.length, 0, 'not the private database')
  t.is(database.peers.length, 0, 'the collector sends the private database to no peer')
})

test('direct: an install that names its log gets a channel for that log only', async (t) => {
  const { net, collector, send } = await startTotals(t, 3)
  for (let i = 0; i < 3; i++) await send(i, sample({}))

  const install = await createInstall(t, net)
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const saved = waitFor(collector, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.connect()
  await accepted
  await install.sample({ firewalled: true })
  await saved

  t.is(install.offered.length, 0, 'no other core is offered to it')
})

test('direct: a peer that names no log gets no channel', async (t) => {
  const { net, send } = await startTotals(t, 3)
  for (let i = 0; i < 3; i++) await send(i, sample({}))

  const store = new Corestore(await tmp(t))
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const offered = []
  swarm.on('connection', (connection) => {
    store.replicate(connection)
    connection.userData.pair({ protocol: 'hypercore/alpha' }, (id) => offered.push(id))
  })
  t.teardown(async () => {
    await swarm.destroy()
    await store.close()
  })
  swarm.join(topic(net.fields.referrer), { server: false, client: true })
  await swarm.flush()
  t.is(swarm.connections.size, 1, 'connected to the collector')

  await send(0, sample({})) // time for the collector to offer its cores
  t.is(offered.length, 0, 'no core is offered to it')
})

test('direct: an install and a reader work with one collector at the same time', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const token = await Collector.readToken(store, net.token)
  const collector = await startCollector(t, net, { store })

  // The reader is there first, and the database is empty
  const reader = await createTokenReader(t, net, token)
  t.ok(await waitUntil(() => reader.connected), 'the reader is connected to the collector')

  const install = await createInstall(t, net)
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const saved = waitFor(collector, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  t.is(await install.connect(), 1, 'the install is connected to the collector')
  await accepted
  await install.sample(sample({ game: true }))
  await saved
  await collector.summarize()
  const totals = await rows(collector.shared)
  t.is(Object.keys(totals).length, 1)

  t.ok(await waitForRows(reader, totals), 'the reader gets the total of the install')
  t.is(install.offered.length, 0, 'no core of the database is offered to the install')
})

test('direct: a reader gets the cores of the shared database, and no other core', async (t) => {
  const { net, collector, install, token } = await startDirectTotalsWithToken(t)
  const database = collector.installs.core

  // More entries than a reader applies one by one when it has the views
  for (let i = 0; i < 640; i++) await collector.shared.write({ put: { ['agg/' + i]: row(i) } })
  const totals = await rows(collector.shared)

  // A reader by hand, to see what the collector offers to it
  const store = new Corestore(await tmp(t))
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const offered = []
  swarm.on('connection', (connection) => {
    store.replicate(connection)
    connection.userData.pair({ protocol: 'hypercore/alpha' }, (id) => offered.push(id))
  })
  t.teardown(async () => {
    await swarm.destroy()
    await store.close()
  })

  const { key, encryptionKey } = ReadToken.decode(token)
  const reader = await createShared(t, { store, key, encryptionKey })

  // It also asks for the log of the install
  const log = store.get({ key: install.key })
  await log.ready()

  swarm.join(reader.autobee.discoveryKey, { server: false, client: true })
  await swarm.flush()
  t.is(swarm.connections.size, 1, 'connected to the collector')

  t.ok(await waitForRows(reader, totals), 'it gets the totals')
  t.ok(reader.autobee.stats.fastForwards > 0, 'from the views, not entry by entry')
  t.is(offered.length, 0, 'no other core is offered to it')
  t.is(log.peers.length, 0, 'not the install log that it asks for')
  t.is(database.peers.length, 0, 'the collector sends the private database to no peer')
})

test('direct: after close, the collector is not on the topic and takes no connection', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collector = await startCollector(t, net)
  await collector.close()

  const dht = new DHT({ bootstrap: net.bootstrap })
  t.teardown(() => dht.destroy())

  const found = []
  for await (const { peers } of dht.lookup(topic(net.fields.referrer))) found.push(...peers)
  t.is(found.length, 0, 'not on the topic')

  const database = collector.shared.autobee.discoveryKey
  for await (const { peers } of dht.lookup(database)) found.push(...peers)
  t.is(found.length, 0, 'not on the topic of the shared database')

  // The swarm is still open
  const socket = dht.connect(collector.swarm.keyPair.publicKey)
  socket.on('error', () => {}) // closes while in use
  await new Promise((resolve) => socket.once('open', resolve))
  t.is(collector.swarm.listenerCount('connection'), 0, 'no listener for the new connection')
})

test('direct: after close, a peer that is still connected gets no core of the shared database', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collector = await startCollector(t, net)
  const { key } = collector.shared

  const store = new Corestore(await tmp(t))
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  swarm.on('connection', (connection) => store.replicate(connection))
  t.teardown(async () => {
    await swarm.destroy()
    await store.close()
  })
  swarm.join(collector.shared.autobee.discoveryKey, { server: false, client: true })
  await swarm.flush()
  await waitUntil(() => collector.swarm.connections.size === 1)

  await collector.close()

  // The swarm is still open, and so is the connection. The peer asks now.
  const [connection] = swarm.connections
  const log = store.get({ key })
  await log.ready()

  t.absent(await waitUntil(() => log.peers.length > 0, 1000), 'no core of the shared database')
  t.absent(connection.destroyed, 'no error: the connection is still open')
})

test('blind peer offline: opens and is on the topic, new and after a restart', async (t) => {
  for (const restart of [false, true]) {
    const name = restart ? 'restart' : 'new'
    const net = await createNetwork(t)
    const store = new Corestore(await tmp(t))
    t.teardown(() => store.close())

    // A saved install and a view of the shared database
    if (restart) {
      const first = await startTotals(t, 1, { net, store })
      await first.send(0, sample({ game: true }))
      await first.collector.summarize()
      await first.collector.close()
    }
    await net.stop()

    const collector = await startCollector(t, net, { store, ready: false })
    t.ok(await within(collector.ready().then(() => true)), `${name}: it opens`)
    await collector.swarm.flush()

    const dht = new DHT({ bootstrap: net.bootstrap })
    t.teardown(() => dht.destroy())
    const found = []
    for await (const { peers } of dht.lookup(topic(net.fields.referrer))) found.push(...peers)
    const { publicKey } = collector.swarm.keyPair
    t.ok(
      found.some((peer) => b4a.equals(peer.publicKey, publicKey)),
      `${name}: on the topic`
    )
  }
})

test('blind peer offline: reads the samples of an install that connects to it', async (t) => {
  const net = await createNetwork(t)
  await net.stop()
  const collector = await startCollector(t, net, { ready: false })
  t.ok(await within(collector.ready().then(() => true)), 'it opens')
  await collector.swarm.flush()
  const install = await createInstall(t, net)

  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const first = waitFor(collector, 'sample', (key, value) => value.n === 1)
  await install.join()
  t.is(await install.connect(), 1, 'connected to the collector')
  t.ok(await within(accepted), 'accepted')
  await install.sample({ n: 1 })
  t.ok(await within(first), 'the sample is read')
})

test('blind peer offline: gets a log from the blind peer when it starts again', async (t) => {
  const net = await createNetwork(t)
  const install = await createInstall(t, net)
  await install.join()
  await install.sample({ n: 1 })
  await install.send()
  t.ok(await net.held(install.key, 2), 'the blind peer holds the log')
  await install.close() // only the blind peer has the log
  await net.stop()

  const collector = await startCollector(t, net, { ready: false })
  t.ok(await within(collector.ready().then(() => true)), 'it opens')

  await net.start()
  const latest = async () => (await collector.install(install.key))?.latest
  t.ok(await waitUntil(latest), 'it accepts the log from the blind peer')
  t.is((await latest()).value.n, 1, 'and saves its newest sample')
})

test('blind peer offline: the collector closes', async (t) => {
  const net = await createNetwork(t)
  await net.stop()
  const collector = await startCollector(t, net, { ready: false })
  t.ok(await within(collector.ready().then(() => true)), 'it opens')
  t.ok(await within(collector.close().then(() => true)), 'it closes')
})

test('two collectors at one blind peer get each sample from after their start', async (t) => {
  const net = await createNetwork(t)
  const early = await createInstall(t, net)
  const late = await createInstall(t, net)
  const first = await startCollector(t, net)
  const second = await startCollector(t, net, { ready: false })

  const seen = [[], []]
  const accepts = [0, 0]
  for (const [i, collector] of [first, second].entries()) {
    collector.on('sample', (key, value) => seen[i].push(value.n))
    collector.on('accept', () => accepts[i]++)
  }

  // Before the second collector starts
  await early.join()
  await early.send()
  t.ok(await waitUntil(() => accepts[0] === 1), 'the first accepts the install')
  await early.sample({ n: 1 })
  t.ok(await waitUntil(() => seen[0].length === 1), 'the first gets it')
  await second.ready()
  const latest = async () => (await second.install(early.key))?.latest
  t.ok(await waitUntil(latest), 'the second saves it as the newest sample')

  // While the two run: a new entry in a log that they have, and a new log
  await early.sample({ n: 2 })
  await late.join()
  await late.send()
  t.ok(await waitUntil(() => accepts[0] === 2 && accepts[1] === 2), 'the two accept the new log')
  await late.sample({ n: 3 })

  await waitUntil(() => seen[0].length >= 3 && seen[1].length >= 2)
  t.alike(seen[0].sort(), [1, 2, 3], 'the first collector has all samples')
  t.alike(seen[1].sort(), [2, 3], 'the second collector has the samples from after its start')
})

test('collectors: one that starts later gets an install that stopped from another one', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  const install = await createInstall(t, net)

  const accepted = waitFor(first, 'accept', (key) => b4a.equals(key, install.key))
  const last = waitFor(first, 'sample', (key, value) => value.n === 5)
  await install.join()
  await install.connect()
  await accepted
  for (let n = 1; n <= 5; n++) await install.sample({ n })
  await last
  await install.close()

  const late = await startCollector(t, net, { ready: false })
  const seen = []
  late.on('sample', (key, value) => seen.push(value.n))
  await late.ready()

  const latest = async () => (await late.install(install.key))?.latest
  t.ok(await waitUntil(latest), 'it accepts the install, and saves its newest sample')
  t.alike(await latest(), { index: 5, value: { type: 'sample', n: 5 } })
  t.alike(await downloaded(late, install.key), [0, 5], 'it downloads two entries')
  t.alike(seen, [], 'it reads no old sample')
})

test('collectors: sealed, a peer without the collector secret key gets no list and no log', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const saved = waitFor(collector, 'sample', (key, value) => value.n === 1)
  await install.join()
  await install.connect()
  await accepted
  await install.sample({ n: 1 })
  await saved

  // The keys that the metrics token gives: the one of the session of the
  // installs, and the one of the session of the collectors in the public
  // scenario
  const { referrer } = net.fields
  const keys = [
    referrer,
    crypto.hash([b4a.from('pear-metrics/collectors-session'), referrer]),
    crypto.randomBytes(32)
  ]

  const store = new Corestore(await tmp(t))
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const wakeup = new Wakeup()
  const named = []
  const sessions = keys.map((key) =>
    wakeup.session(key, { onannounce: (logs) => named.push(...logs) })
  )
  const offered = []
  swarm.on('connection', (connection) => {
    store.replicate(connection)
    wakeup.addStream(connection)
    connection.userData.pair({ protocol: 'hypercore/alpha' }, (id) => offered.push(id))
  })
  t.teardown(async () => {
    await swarm.destroy()
    await store.close()
  })

  // On the topic as a collector is
  swarm.join(topic(referrer), { server: true, client: true })
  await swarm.flush()
  t.is(swarm.connections.size, 1, 'connected to the collector')
  t.ok(await waitUntil(() => sessions[0].peers.length === 1), 'in the session of the installs')

  const next = waitFor(collector, 'sample', (key, value) => value.n === 2)
  await install.sample({ n: 2 }) // time for the collector to send a list
  await next

  t.is(named.length, 0, 'no log is named to it')
  t.is(offered.length, 0, 'no core is offered to it')
})

test('collectors: public, a peer with only the metrics token gets the list', async (t) => {
  const net = await createNetwork(t, { sealed: false, direct: true })
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const saved = waitFor(collector, 'sample', (key, value) => value.n === 1)
  await install.join()
  await install.connect()
  await accepted
  await install.sample({ n: 1 })
  await saved
  await install.close()

  // A collector of someone else: the same metrics token, a secret key of its own
  const { secretKey } = crypto.encryptionKeyPair()
  const other = await startCollector(t, net, { collectorSecretKey: secretKey })

  const latest = async () => (await other.install(install.key))?.latest
  t.ok(await waitUntil(latest), 'it accepts the install')
  t.is((await latest()).value.n, 1, 'and saves its newest sample')
})

test('collectors: five get all installs when each install connects to three', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collectors = []
  for (let i = 0; i < 5; i++) collectors.push(await startCollector(t, net))

  const samples = collectors.map(() => 0)
  const accepts = collectors.map(() => 0)
  for (const [i, collector] of collectors.entries()) {
    collector.on('sample', () => samples[i]++)
    collector.on('accept', () => accepts[i]++)
  }

  // Two samples, after each collector has the log
  for (let i = 0; i < 10; i++) {
    const install = await createInstall(t, net)
    await install.join()
    await install.connect([0, 1, 2].map((j) => collectors[(i + j) % 5]))
    await waitUntil(() => accepts.every((count) => count === i + 1))
    await install.sample(sample({ game: true }))
    await install.sample(sample({ game: true }))
  }

  for (const [i, collector] of collectors.entries()) {
    await waitUntil(() => samples[i] >= 20)
    t.is(samples[i], 20, `collector ${i} has all samples`)
    t.is(accepts[i], 10, `collector ${i} accepted each install one time`)
    await collector.summarize()
  }

  const totals = await rows(collectors[0].shared)
  t.is((await total(collectors[0])).installs, 10)
  for (const [i, collector] of collectors.entries()) {
    t.ok(sameRows(await rows(collector.shared), totals), `collector ${i} has the same totals`)
  }
})

test('collectors: two do not send a notice back and forth', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  const second = await startCollector(t, net)
  const install = await createInstall(t, net)

  // After the notice that makes the second a writer of the shared database
  await waitUntil(() => second.shared.autobee.writable)
  const sent = [first, second].map((collector) => collector._wakeup.stats.wireAnnounce.tx)

  const accepted = waitFor(second, 'accept', (key) => b4a.equals(key, install.key))
  const copied = waitFor(second, 'sample', (key, value) => value.n === 1)
  await install.join()
  await install.connect([first])
  await accepted
  await install.sample({ n: 1 })
  await copied

  const next = waitFor(second, 'sample', (key, value) => value.n === 2)
  await install.sample({ n: 2 }) // time for a notice to come back
  await next

  const [a, b] = [first, second].map((collector) => collector._wakeup.stats.wireAnnounce.tx)
  t.is(a - sent[0], 1, 'the first names the log to the second')
  t.is(b - sent[1], 0, 'the second does not name it to the first')
})

test('collectors: a list of 2,500 logs goes in three parts', { timeout: 2 * MINUTE }, async (t) => {
  const net = await createNetwork(t, { direct: true })
  const { referrer, collectorPublicKey } = net.fields
  const first = await startCollector(t, net)
  let accepts = 0
  first.on('accept', () => accepts++)

  // Many installs in one store, that name their logs in one notice
  const store = new Corestore(await tmp(t))
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const logs = []
  for (let i = 0; i < 2500; i++) {
    const core = store.get({ name: 'metrics-' + i })
    await core.ready()
    await core.append(entry.seal({ type: 'join' }, core.key, collectorPublicKey))
    logs.push({ key: core.key, length: 1 })
  }
  const wakeup = new Wakeup()
  wakeup.session(referrer, {
    onpeeractive: (peer, session) => session.announce(peer, logs)
  })
  swarm.on('connection', (connection) => {
    store.replicate(connection)
    wakeup.addStream(connection)
  })
  t.teardown(async () => {
    await swarm.destroy()
    await store.close()
  })
  swarm.joinPeer(first.swarm.keyPair.publicKey)
  t.ok(await waitUntil(() => accepts === logs.length, MINUTE), 'the first accepts all logs')

  const second = await startCollector(t, net, { ready: false })
  let copies = 0
  second.on('accept', () => copies++)
  await second.ready()

  t.ok(await waitUntil(() => copies === logs.length, MINUTE), 'the second accepts all logs')
  t.is(second._wakeup.stats.wireAnnounce.rx, 3, 'the list came in three parts')
})

test('collectors: a log without a valid join entry is not named to other collectors', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  const second = await startCollector(t, net)

  // Its join entry is sealed for the key of another collector
  const bad = await createInstall(t, net, crypto.encryptionKeyPair().publicKey)
  await bad.join()
  const rejected = waitFor(first, 'reject', (key) => b4a.equals(key, bad.key))
  await bad.connect([first])
  await rejected

  // A member after it, to see when the notices are through
  const install = await createInstall(t, net)
  await install.join()
  const accepted = waitFor(second, 'accept', (key) => b4a.equals(key, install.key))
  await install.connect([first])
  await accepted

  const late = await startCollector(t, net)
  const saved = () => late.install(install.key)
  t.ok(await waitUntil(saved), 'a collector that starts later gets the member')

  const id = b4a.toString(bad.key, 'hex')
  t.absent(second.logs.has(id), 'not in a notice')
  t.absent(late.logs.has(id), 'not in the list')
})

test('writers: a second collector opens the shared database of the first', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  const second = await startCollector(t, net)

  t.alike(second.shared.key, first.shared.key)
  t.alike(second.shared.encryptionKey, first.shared.encryptionKey)
  t.unlike(second.shared.autobee.local.key, first.shared.autobee.local.key, 'with its own log')
})

test('writers: a second collector becomes a writer, and its totals get to the first and to a reader', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  const second = await startCollector(t, net)
  t.ok(await waitUntil(() => second.shared.autobee.writable), 'the first adds it')

  // Only the second counts the total
  const install = await createInstall(t, net)
  const accepted = waitFor(second, 'accept', (key) => b4a.equals(key, install.key))
  const saved = waitFor(second, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.connect([second])
  await accepted
  await install.sample(sample({ game: true }))
  await saved
  await second.summarize()
  t.is((await total(second)).installs, 1)
  t.is(second.shared.autobee.local.length, 1, 'in the log of the second')

  const totals = await rows(second.shared)
  t.ok(await waitForRows(first.shared, totals), 'the first has the total')

  const reader = await createTokenReader(t, net, net.readToken)
  t.ok(await waitForRows(reader, totals), 'a reader has the total')
})

test('writers: a collector that is not a writer yet keeps its totals for later', async (t) => {
  const net = await createNetwork(t, { direct: true })

  // The first collector made the database, and is offline
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  net.readToken = await Collector.readToken(store, net.token)

  const second = await startCollector(t, net)
  const install = await createInstall(t, net)
  const accepted = waitFor(second, 'accept', (key) => b4a.equals(key, install.key))
  const saved = waitFor(second, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.connect()
  await accepted
  await install.sample(sample({ game: true }))
  await saved

  await second.summarize()
  t.absent(second.shared.autobee.writable, 'no writer is online to add it')
  t.is(await total(second), null, 'no total')
  t.is(await repl.run(second.installs, 'ls dirty/5m'), bucketName(TIME) + '/', 'the mark stays')
  const pending = await second.pending()
  t.alike(
    pending.map(({ key }) => key),
    [
      'agg/1.0.0/darwin/worker/1d/' + bucketName(TIME, DAY),
      'agg/1.0.0/darwin/worker/1h/' + bucketName(TIME, HOUR),
      'agg/1.0.0/darwin/worker/5m/' + bucketName(TIME)
    ],
    'the totals wait'
  )
  t.is(pending[0].value.installs, 1, 'and are counted from the sample rows')

  const first = await startCollector(t, net, { store })
  t.ok(await waitUntil(() => second.shared.autobee.writable), 'the first adds it')
  await second.summarize()
  t.is((await total(second)).installs, 1, 'the total of the time before')
  t.is(await repl.run(second.installs, 'ls dirty/5m'), '(empty)')
  t.alike(await pending5m(second), [], 'no total of 5 minutes waits')
  t.ok(await waitForRows(first.shared, await rows(second.shared)), 'the first has the total')
})

test('writers: a collector names its log at each count step until it is a writer', async (t) => {
  const net = await createNetwork(t, { direct: true })

  // The first collector made the database, and is offline
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  net.readToken = await Collector.readToken(store, net.token)

  // With a peer that has the collector secret key, and adds no writer
  const second = await startCollector(t, net)
  const peer = await createPeer(t, net, [writersKey(net.collectorKeyPair.secretKey)])
  const { key } = second.shared.autobee.local
  t.ok(await waitUntil(() => peer.named.length === 1), 'when it connects')
  t.alike(peer.named, [{ key, length: 0 }], 'its own log')

  await second.summarize()
  t.ok(await waitUntil(() => peer.named.length === 2, 5000), 'again at the count step')

  await startCollector(t, net, { store })
  t.ok(await waitUntil(() => second.shared.autobee.writable), 'the first adds it')

  const sent = second._wakeup.stats.wireAnnounce.tx
  await second.summarize()
  t.is(second._wakeup.stats.wireAnnounce.tx, sent, 'not after it is a writer')
})

test('writers: a writer that starts again names no log, and is not added again', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const second = await startCollector(t, net, { store })
  t.ok(await waitUntil(() => second.shared.autobee.writable), 'the first adds it')
  const { length } = first.shared.autobee.local
  await second.close()
  await second.swarm.destroy()

  const again = await startCollector(t, net, { store })
  t.ok(again.shared.autobee.writable, 'a writer when it opens')
  t.ok(await waitUntil(() => again._writers.peers.length === 1), 'connected to the first')
  t.is(again._wakeup.stats.wireAnnounce.tx, 0, 'no notice')

  // Time for the first to add it again
  await again.shared.write({ put: { 'agg/a': row(1) } })
  t.ok(await waitForRows(first.shared, await rows(again.shared)))
  t.is(first.shared.autobee.local.length, length, 'no second entry')
})

test('writers: a reader that is connected to one collector gets a total of a different one', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  const second = await startCollector(t, net)
  t.ok(await waitUntil(() => second.shared.autobee.writable), 'the first adds it')

  // A reader by hand, to connect it to the first only
  const store = new Corestore(await tmp(t))
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const reader = await createShared(t, { store, ...ReadToken.decode(net.readToken) })
  swarm.on('connection', (connection) => reader.autobee.replicate(connection))
  t.teardown(async () => {
    await swarm.destroy()
    await store.close()
  })
  swarm.joinPeer(first.swarm.keyPair.publicKey)

  await second.shared.write({ put: { 'agg/a': row(1) } })
  const totals = await rows(second.shared)
  t.ok(await waitForRows(reader, totals), 'from the log of the second, which the first has')
  t.is(swarm.connections.size, 1)
})

test('writers: a new reader takes the view of a collector from the blind peer, after its first start', async (t) => {
  const net = await createNetwork(t)
  const collector = await startCollector(t, net)

  // More entries than a reader applies one by one when it can take a view
  for (let i = 0; i < 640; i++) await collector.shared.write({ put: { ['agg/' + i]: row(i) } })
  const totals = await rows(collector.shared)

  const [system, view] = collector.shared.autobee.views()
  const held = [system, view].map(({ key, length }) => net.held(key, length))
  t.alike(await Promise.all(held), [true, true], 'the blind peer has the view')
  await collector.close()

  const reader = await createBlindPeerReader(t, net, ReadToken.decode(net.readToken))
  t.ok(await waitForRows(reader, totals), 'it gets the totals')
  t.ok(reader.autobee.stats.fastForwards > 0, 'from the view, not entry by entry')
  t.ok(reader.autobee.stats.applies < 640)
})

test('writers: three collectors, two stop, and a reader at the blind peer gets a total of the third', async (t) => {
  const net = await createNetwork(t)
  const collectors = []
  for (let i = 0; i < 3; i++) collectors.push(await startCollector(t, net))
  for (const [i, collector] of collectors.entries()) {
    t.ok(await waitUntil(() => collector.shared.autobee.writable), `collector ${i} can write`)
  }

  for (const collector of collectors.slice(0, 2)) {
    await collector.close()
    await collector.swarm.destroy()
  }
  await collectors[2].shared.write({ put: { 'agg/a': row(1) } })
  const totals = await rows(collectors[2].shared)
  t.alike(totals['agg/a'], row(1))

  const reader = await createBlindPeerReader(t, net, ReadToken.decode(net.readToken))
  t.ok(await waitForRows(reader, totals), 'the reader has the total')
})

test('writers: sealed, a peer with the two tokens and no collector secret key cannot become a writer', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collector = await startCollector(t, net)
  await collector.shared.write({ put: { 'agg/a': row(1) } })

  // The keys that the two tokens give
  const { referrer } = net.fields
  const { key, encryptionKey } = ReadToken.decode(net.readToken)
  const keys = [
    referrer,
    crypto.hash([b4a.from('pear-metrics/collectors-session'), referrer]),
    writersKey(referrer),
    writersKey(key),
    writersKey(encryptionKey),
    key
  ]
  const peer = await createPeer(t, net, keys)
  const shared = await createShared(t, { store: peer.store, key, encryptionKey })
  t.ok(await waitForRows(shared, { 'agg/a': row(1) }), 'it reads the database')
  t.is(peer.name(shared.autobee.local), 1, 'it names its log in the session that it is in')

  // Time for the collector to add it
  await collector.shared.write({ put: { 'agg/b': row(2) } })
  const expected = { 'agg/a': row(1), 'agg/b': row(2) }
  t.ok(await waitForRows(shared, expected))
  t.alike(await rows(collector.shared), expected, 'no writer is added')
  t.is(collector.shared.autobee.local.length, 2, 'no entry adds it')
  t.absent(shared.autobee.writable)
})

test('writers: public, a peer in the session of the collectors cannot become a writer', async (t) => {
  const net = await createNetwork(t, { sealed: false, direct: true })
  const collector = await startCollector(t, net)
  await collector.shared.write({ put: { 'agg/a': row(1) } })

  // The keys that the metrics token gives. The second one opens the session of
  // the collectors.
  const { referrer } = net.fields
  const keys = [
    referrer,
    crypto.hash([b4a.from('pear-metrics/collectors-session'), referrer]),
    writersKey(referrer)
  ]
  const peer = await createPeer(t, net, keys)
  const log = peer.store.get({ name: 'log' })
  await log.ready()
  t.is(peer.name(log), 2, 'it names a log in the sessions that it is in')

  // Time for the collector to add it
  const install = await createInstall(t, net, null)
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const saved = waitFor(collector, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.connect()
  await accepted
  await install.sample({ n: 1 })
  await saved

  t.alike(await rows(collector.shared), { 'agg/a': row(1) }, 'no writer is added')
  t.is(collector.shared.autobee.local.length, 1, 'no entry adds it')
})

test('writers: two collectors with different logs of one total keep the higher count', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  const second = await startCollector(t, net)
  t.ok(await waitUntil(() => second.shared.autobee.writable), 'the first adds it')
  const reader = await createTokenReader(t, net, net.readToken)

  // The two have the first install, and the second collector counts
  const one = await createInstall(t, net)
  const accepts = (install) =>
    [first, second].map((collector) =>
      waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
    )
  const accepted = accepts(one)
  const both = [first, second].map((collector) => waitFor(collector, 'sample', () => true))
  await one.join()
  await one.connect()
  await Promise.all(accepted)
  await one.sample(sample({ game: true }))
  await Promise.all(both)
  await second.summarize()
  t.is((await total(second)).samples, 1)

  // The first collector counts with one more install
  const two = await createInstall(t, net)
  const has = (key) => b4a.equals(key, two.key)
  const named = accepts(two)
  const [saved, copied] = [first, second].map((collector) => waitFor(collector, 'sample', has))
  await two.join()
  await two.connect([first])
  await Promise.all(named)
  await two.sample(sample({ game: false }))
  await saved
  await first.summarize(FINAL)
  t.is((await total(first)).samples, 2)

  const totals = await rows(first.shared)
  t.ok(await waitForRows(second.shared, totals), 'the second collector has the higher count')
  t.ok(await waitForRows(reader, totals), 'and a reader')

  // The second collector has the same logs now, and counts the same total
  await copied
  const lengths = () => [first, second].map((collector) => collector.shared.autobee.local.length)
  const before = lengths()
  await second.summarize()
  await first.summarize()
  t.alike(lengths(), before, 'no collector writes the total again')
  t.alike(await rows(second.shared), totals)
  t.alike(await rows(reader), totals)
})

test('writers: a new collector with empty storage has all old totals', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  for (let i = 0; i < 64; i++) await first.shared.write({ put: { ['agg/' + i]: row(i) } })

  const late = await startCollector(t, net)
  t.ok(await waitUntil(() => late.shared.autobee.writable), 'the first adds it')

  const totals = await rows(first.shared)
  t.is(Object.keys(totals).length, 65, 'the totals and the new writer')
  t.ok(await waitForRows(late.shared, totals))
})

test('writers: a new collector does not replace an old total that counts more samples', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  const install = await createInstall(t, net)
  const accepted = waitFor(first, 'accept', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.connect()
  await accepted
  const third = waitFor(first, 'sample', (key, value) => value.n === 3)
  for (const n of [1, 2, 3]) await install.sample({ ...sample({}, requests(10 * n, 0)), n })
  await third
  await first.summarize()
  t.is((await total(first)).samples, 3)

  // It gets the log from the first, and its newest entry is the start value
  const late = await startCollector(t, net)
  t.ok(await waitUntil(() => late.shared.autobee.writable), 'the first adds it')
  const totals = await rows(first.shared)
  t.ok(await waitForRows(late.shared, totals), 'it has the old total')
  t.ok(await waitUntil(async () => (await late.install(install.key))?.latest), 'and the log')

  // One more sample in the same 5 minutes. The first does not count again.
  const next = waitFor(late, 'sample', (key, value) => value.n === 4)
  await install.sample({ ...sample({}, requests(45, 0)), n: 4 })
  await next
  const key = 'agg/1.0.0/darwin/worker/5m/' + bucketName(TIME)
  t.alike(
    await late.total(key),
    {
      installs: 1,
      samples: 1,
      dht: { game: { installs: 1, requests: { responses: 15, timeouts: 0 } } }
    },
    'it counts the new sample only'
  )
  const { length } = late.shared.autobee.local
  await late.summarize()

  t.is(late.shared.autobee.local.length, length, 'it writes no total')
  t.alike(await rows(late.shared), totals, 'the old total stays')
})

test('writers: a collector that was away reads and writes each row when no peer is online', async (t) => {
  const net = await createNetwork(t)
  const first = await startCollector(t, net)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const second = await startCollector(t, net, { store })
  t.ok(await waitUntil(() => second.shared.autobee.writable), 'the first adds it')
  await second.close()
  await second.swarm.destroy()

  // More entries than a database applies one by one when it can take a
  // view, and more rows than it gets with the one row that it reads
  const value = { text: 'x'.repeat(200) }
  for (let i = 0; i < 300; i++) await first.shared.write({ put: { ['agg/' + i]: row(i, value) } })
  const totals = await rows(first.shared)
  const cores = [first.shared.autobee.local, ...first.shared.autobee.views()]
  const held = await Promise.all(cores.map(({ key, length }) => net.held(key, length)))
  t.absent(held.includes(false), 'the blind peer has the log and the view of the first')

  const again = await startCollector(t, net, { store })
  const newest = () => again.shared.bee.get(b4a.from('agg/299'))
  t.ok(await waitUntil(async () => (await newest()) !== null), 'it has the newest row')

  await first.close()
  await first.swarm.destroy()
  await net.stop()

  t.ok(sameRows(await within(rows(again.shared)), totals), 'it reads each row')
  const written = again.shared.write({ put: { 'agg/0': row(300) } }).then(() => true)
  t.ok(await within(written), 'it writes a total')
  t.is(again.shared.autobee.stats.fastForwards, 0, 'it did not take the view of the first')
})

test('writers: a peer with the read token cannot make a collector open cores', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collector = await startCollector(t, net)
  await collector.shared.write({ put: { 'agg/a': row(1) } })

  // A reader by hand, with the wakeup session of the database
  const { key, encryptionKey } = ReadToken.decode(net.readToken)
  const store = new Corestore(await tmp(t))
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const wakeup = new Wakeup()
  const session = wakeup.session(key)
  swarm.on('connection', (connection) => {
    store.replicate(connection)
    wakeup.addStream(connection)
  })
  t.teardown(async () => {
    await swarm.destroy()
    await store.close()
  })
  const reader = await createShared(t, { store, key, encryptionKey })
  swarm.join(reader.autobee.discoveryKey, { server: false, client: true })
  t.ok(await waitForRows(reader, { 'agg/a': row(1) }), 'it reads the database')

  const open = collector.store.cores.size
  const logs = Array.from({ length: 100 }, () => ({ key: crypto.randomBytes(32), length: 1 }))
  for (const peer of session.peers) session.announce(peer, logs)

  // Time for the collector to open a core for each key
  await collector.shared.write({ put: { 'agg/b': row(2) } })
  t.ok(await waitForRows(reader, { 'agg/a': row(1), 'agg/b': row(2) }), 'it still reads it')
  t.is(collector.store.cores.size, open, 'the collector opens no core for the keys')
})

test('writers: a collector that starts again gets a new entry of a writer from the blind peer', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const first = await startCollector(t, net, { store })
  const { writer, connect } = await createBlindPeerWriter(t, net)

  await first.shared.write({ add: [writer.autobee.local.key] })
  t.ok(await net.held(first.shared.key, 1), 'the blind peer has the entry that adds the writer')
  await first.close()
  await first.swarm.destroy()

  connect()
  t.ok(await waitUntil(() => writer.autobee.writable), 'the writer can write')

  const again = await startCollector(t, net, { store })
  await writer.write({ put: { 'agg/a': row(1) } })
  t.ok(await waitForRows(again.shared, await rows(writer)), 'the collector has the row')
  t.is(again.swarm.connections.size, 0, 'with no connection to the writer')
})

test('writers: a collector gets the entries of a new writer from the blind peer', async (t) => {
  const net = await createNetwork(t)
  const collector = await startCollector(t, net)
  const { writer, connect } = await createBlindPeerWriter(t, net)
  const { key } = writer.autobee.local

  // As a collector does it: on the blind peer first, then it asks
  connect()
  t.ok(await net.added(key), 'the blind peer knows the log of the writer')
  await collector.shared.write({ add: [key] })
  t.ok(await waitUntil(() => writer.autobee.writable), 'the writer can write')

  await writer.write({ put: { 'agg/a': row(1) } })
  t.ok(await waitForRows(collector.shared, await rows(writer)), 'the collector has the row')
  t.is(collector.swarm.connections.size, 0, 'with no connection to the writer')
})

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
  const batch = collector.installs.write()
  for (const n of ['0000000001', '0000000002']) {
    batch.tryPut(b4a.from(`samples/${path}/aaa/${n}`), b4a.from(JSON.stringify(old)))
  }
  await batch.flush()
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
  const { hour, day } = pastHour()
  const run = (line) => repl.run(collector.shared.bee, line)
  const value = (installs, samples, firewalled) => ({
    installs,
    samples,
    dht: { game: { installs, firewalled } }
  })

  await send(0, sample({ game: true }, { time: hour + 45 * MINUTE }))
  await send(0, sample({ game: false }, { time: hour + 55 * MINUTE }))
  await send(1, sample({ game: true }, { time: hour + 55 * MINUTE }))
  await collector.summarize(day + DAY + MINUTE)

  t.is(await run('ls agg/1.0.0/darwin/worker'), '1d/\n1h/\n5m/')
  t.alike(await total(collector, hour + 45 * MINUTE), value(1, 1, 1))
  t.alike(await total(collector, hour + 55 * MINUTE), value(2, 2, 1))
  // Install 0 counts once, with its last sample
  t.alike(await total(collector, hour, HOUR), value(2, 3, 1))
  t.alike(await total(collector, day, DAY), value(2, 3, 1))
  t.is(await run('ls agg/1.0.0/darwin/worker/1h'), bucketName(hour, HOUR))
  t.is(await run('ls agg/1.0.0/darwin/worker/1d'), bucketName(day, DAY))
})

test('totals: a total of an hour or a day is written one minute after it is over', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  const { hour, day } = pastHour()
  const time = hour + 50 * MINUTE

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
  const batch = collector.installs.write()
  for (let i = 0; i < 251; i++) {
    const path = `${bucketName(TIME)}/1.0.${i}/darwin/worker`
    batch.tryPut(b4a.from(`samples/${path}/aaa/0000000001`), b4a.from('{}'))
    batch.tryPut(b4a.from(`dirty/5m/${path}`), b4a.from('true'))
  }
  await batch.flush()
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
  await collector.summarize()
  t.is(await total(collector, late), null, 'not in its 5 minutes')
  t.is(await total(collector, late, HOUR), null, 'not in its hour')
  t.is(await repl.run(collector.installs, 'ls dirty'), '1d/', 'in its day')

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
    { ...good, swarms: { 'a/b': {} } }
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
  const batch = collector.installs.write()
  batch.tryPut(b4a.from(`dirty/5m/${bucketName(TIME)}/1.0.0/darwin/worker`), b4a.from('true'))
  await batch.flush()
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
  const batch = first.collector.installs.write()
  batch.tryPut(b4a.from(`dirty/5m/${bucketName(TIME)}/1.0.0/darwin/worker`), b4a.from('true'))
  await batch.flush()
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

  // The write to the private database that deletes the marks fails one
  // time. The write before it saves the time of the count step.
  const { write } = collector.installs
  let writes = 0
  collector.installs.write = () =>
    ++writes === 1
      ? write.call(collector.installs)
      : { tryDelete() {}, flush: () => Promise.reject(new Error('crash')) }
  await t.exception(collector.summarize(FINAL), /crash/)
  collector.installs.write = write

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

test('keys: create makes a token the collector can use', async (t) => {
  const blindPeer = crypto.randomBytes(32)
  const { token, collectorSecretKey } = Keys.create([blindPeer])
  const fields = Token.decode(token)

  t.alike(fields.blindPeers, [blindPeer])
  t.is(fields.referrer.byteLength, 32)

  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const referrer = store.get({ key: fields.referrer })
  await t.execution(referrer.ready(), 'referrer opens as a core')
  await referrer.close()

  const keyPair = { publicKey: fields.collectorPublicKey, secretKey: collectorSecretKey }
  const sealed = entry.seal({ type: 'sample' }, fields.referrer, fields.collectorPublicKey)
  t.alike(entry.unseal(sealed, fields.referrer, keyPair), { type: 'sample' }, 'key pair matches')
})

test('keys: create makes a public token without the collector key', (t) => {
  const { token, collectorSecretKey } = Keys.create([crypto.randomBytes(32)], false)

  t.is(Token.decode(token).collectorPublicKey, null)
  t.is(collectorSecretKey.byteLength, 32, 'the key pair is made in the two scenarios')
})

test('keys: save and load', async (t) => {
  const dir = await tmp(t)
  const keys = createKeys()

  Keys.save(dir, keys)

  t.alike(Keys.load(dir), keys)
})

test('keys: has says if a directory has keys', async (t) => {
  const dir = await tmp(t)
  t.absent(Keys.has(dir))

  Keys.save(dir, createKeys())
  t.ok(Keys.has(dir))
})

test('keys: load refuses keys without a read token', async (t) => {
  const dir = await tmp(t)
  Keys.save(dir, Keys.create([crypto.randomBytes(32)]))

  t.exception(() => Keys.load(dir), /no read token/)
})

test('keys: save never overwrites keys', async (t) => {
  const dir = await tmp(t)
  const keys = createKeys()
  Keys.save(dir, keys)

  t.exception(() => Keys.save(dir, createKeys()), /already has keys/)
  t.exception(() => Keys.save(dir, createKeys(false)), /already has keys/, 'other scenario')
  t.alike(Keys.load(dir), keys, 'old keys kept')
})

test('keys: load without keys says to run --init', async (t) => {
  const dir = await tmp(t)

  t.exception(() => Keys.load(dir), /--init/)
})

test('keys: create makes a token with no blind peer', (t) => {
  const { token } = Keys.create([])

  t.alike(Token.decode(token).blindPeers, [])
})

test('read token: decodes to what was encoded', (t) => {
  for (const count of [0, 1, 3]) {
    const fields = readTokenFields(count)

    t.alike(ReadToken.decode(ReadToken.encode(fields)), fields, `${count} blind peers`)
  }
})

test('read token: the format does not change by accident', (t) => {
  const fields = {
    key: b4a.alloc(32, 1),
    encryptionKey: b4a.alloc(32, 2),
    blindPeers: [b4a.alloc(32, 3)]
  }

  // type 114, version 1, the two keys, one blind peer: 99 bytes. Made by hand,
  // not with encode
  const literal =
    'qeyonyebyryonyebyryonyebyryonyebyryonyebyryonyebyryonyenyebyryonyebyryonyebyryonyebyryonyebyryonyebyryonyeyogyadycbogyadycbogyadycbogyadycbogyadycbogyadycbogya'

  t.is(ReadToken.encode(fields), literal)
  t.alike(ReadToken.decode(literal), fields)
})

test('read token: is not a metrics token, and the other way around', (t) => {
  const { token } = Keys.create([crypto.randomBytes(32)])

  t.exception(() => ReadToken.decode(token), /invalid token: not a read token/)
  t.exception(
    () => Token.decode(ReadToken.encode(readTokenFields(1))),
    /invalid token: unknown version/
  )
})

test('read token: rejects bad input', (t) => {
  const good = ReadToken.encode(readTokenFields(2))
  const bytes = z32.decode(good)

  const cases = [
    ['bytes, not a string', bytes, /invalid token: not a string/],
    ['nothing', undefined, /invalid token: not a string/],
    ['empty', '', /invalid token/],
    ['not z32', '!' + good.slice(1), /invalid token/],
    ['too short', z32.encode(bytes.subarray(0, bytes.byteLength - 1)), /invalid token/],
    ['no blind peer list', z32.encode(bytes.subarray(0, 66)), /invalid token/],
    ['extra bytes', z32.encode(b4a.concat([bytes, b4a.alloc(1)])), /invalid token: extra bytes/],
    [
      'unknown version',
      z32.encode(b4a.concat([b4a.from([114, 2]), bytes.subarray(2)])),
      /invalid token: unknown version/
    ]
  ]

  for (const [name, input, error] of cases) {
    t.exception(() => ReadToken.decode(input), error, name)
  }
})

test('read token: encode refuses keys of the wrong size', (t) => {
  const fields = readTokenFields(1)

  t.exception(() => ReadToken.encode({ ...fields, key: b4a.alloc(31) }))
  t.exception(() => ReadToken.encode({ ...fields, encryptionKey: b4a.alloc(64) }))
  t.exception(() => ReadToken.encode({ ...fields, blindPeers: [b4a.alloc(33)] }))
})

test('read token: reads the totals of the collector with the same store', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())

  // As --init does it: before the collector runs for the first time
  const token = await Collector.readToken(store, net.token)
  t.alike(ReadToken.decode(token).blindPeers, net.fields.blindPeers)

  const { collector, send } = await startTotals(t, 1, { net, store })
  await send(0, sample({ game: true }))
  await collector.summarize()
  const totals = await rows(collector.shared)
  t.is(Object.keys(totals).length, 1)

  const reader = await createReader(t, ReadToken.decode(token))
  connect(t, collector.shared.autobee, reader.autobee)
  t.ok(await waitForRows(reader, totals))

  await collector.close()
  t.is(await Collector.readToken(store, net.token), token, 'the same after the collector ran')
})

test('read token: has no blind peer when the metrics token has none', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const { token } = Keys.create([])

  t.alike(ReadToken.decode(await Collector.readToken(store, token)).blindPeers, [])
})

test('repl: ls and cat', async (t) => {
  const bee = await createBee(t, {
    'inst/aaa/info': { accepted: 1 },
    'inst/aaa/latest': { index: 3, value: { type: 'sample', dht: { app: { firewalled: true } } } },
    'inst/bbb/info': { accepted: 2 }
  })

  t.is(await repl.run(bee, 'ls'), 'inst/')
  t.is(await repl.run(bee, 'ls inst/'), 'aaa/\nbbb/')
  t.is(await repl.run(bee, '  ls   inst  '), 'aaa/\nbbb/', 'no slash, spaces')
  t.is(await repl.run(bee, 'ls inst/aaa/'), 'info\nlatest')
  t.is(await repl.run(bee, 'ls inst/a'), '(empty)', 'a path, not a text prefix')
  t.is(await repl.run(bee, 'cat inst/bbb/info'), '{\n  "accepted": 2\n}')
  t.is(await repl.run(bee, 'cat inst/zzz/info'), 'not found: inst/zzz/info')
})

test('repl: several databases as one', async (t) => {
  const first = await createBee(t, { 'agg/a': 1, 'both/x': 1 })
  const second = await createBee(t, { 'inst/aaa/info': 2, 'both/x': 2, 'both/y': 2 })
  const remove = async (keys) => {
    for (const bee of [first, second]) {
      const batch = bee.write()
      for (const key of keys) batch.tryDelete(b4a.from(key))
      await batch.flush()
    }
  }
  const run = (line) => repl.run([first, second], line, { remove })

  t.is(await run('ls'), 'agg/\nboth/\ninst/')
  t.is(await run('ls both'), 'x\ny', 'a row in both shows once')
  t.is(await run('cat inst/aaa/info'), '2')
  t.is(await run('cat both/x'), '1', 'the first database wins')
  t.is(await run('cat zzz'), 'not found: zzz')
  t.is(await run('rm both'), 'both has rows under it (use rm -r)')
  t.is(await run('rm -r both'), 'removed 2 rows', 'a row in both counts once')
  t.is(await run('ls'), 'agg/\ninst/')
})

test('repl: empty database, empty line and wrong input', async (t) => {
  const bee = await createBee(t, {})

  t.is(await repl.run(bee, 'ls'), '(empty)')
  t.is(await repl.run(bee, '   '), '')
  t.ok((await repl.run(bee, 'help')).includes('ls [path]'))
  t.is(await repl.run(bee, 'mv inst/'), 'unknown command: mv (try help)')
  t.is(await repl.run(bee, 'cat'), 'usage: cat <path>')
})

test('repl: reads what the collector saved', async (t) => {
  const net = await createNetwork(t)
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const sample = waitFor(collector, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.send()
  await accepted
  await install.sample({ dht: { game: { firewalled: false } } })
  await sample

  const id = IdEnc.encode(install.key)
  t.is(await repl.run(collector.installs, 'ls inst/'), id + '/')
  t.ok((await repl.run(collector.installs, `cat inst/${id}/latest`)).includes('firewalled'))
})

test('repl: cat prints no control characters from an install', async (t) => {
  const bee = await createBee(t, { 'inst/aaa/latest': { value: 'a\x1b[2J\x7f\x9b1mb' } })

  t.is(await repl.run(bee, 'cat inst/aaa/latest'), '{\n  "value": "a\\u001b[2J1mb"\n}')
})

test('repl: rm', async (t) => {
  const bee = await createBee(t, {
    'inst/aaa/info': { accepted: 1 },
    'inst/aaa/latest': { index: 3 },
    'inst/aaab/info': { accepted: 2 }
  })
  const remove = async (keys) => {
    const batch = bee.write()
    for (const key of keys) batch.tryDelete(b4a.from(key))
    await batch.flush()
  }
  const run = (line) => repl.run(bee, line, { remove })

  t.is(await run('rm'), 'usage: rm [-r] <path>')
  t.is(await run('rm -r'), 'usage: rm [-r] <path>')
  t.is(await run('rm inst/zzz'), 'not found: inst/zzz')
  t.is(await run('rm inst/aaa'), 'inst/aaa has rows under it (use rm -r)')
  t.is(await run('rm inst/aaa/'), 'inst/aaa/ has rows under it (use rm -r)')
  t.is(await run('ls inst/aaa'), 'info\nlatest', 'nothing removed so far')

  t.is(await run('rm inst/aaa/latest'), 'removed 1 row')
  t.is(await run('ls inst/aaa'), 'info')
  t.is(await run('rm -r inst/aaa'), 'removed 1 row')
  t.is(await run('ls inst'), 'aaab/', 'a path, not a text prefix')
})

test('repl: rm without write access', async (t) => {
  const bee = await createBee(t, { 'inst/aaa/info': { accepted: 1 } })

  t.is(await repl.run(bee, 'rm inst/aaa/info'), 'this database is read-only')
  t.is(await repl.run(bee, 'ls inst/aaa'), 'info')
})

test('a removed install comes back with its next sample', async (t) => {
  const net = await createNetwork(t)
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const first = waitFor(collector, 'sample', (key, value) => value.n === 1)
  await install.join()
  await install.send()
  await accepted
  await install.sample({ n: 1 })
  await first

  const remove = (keys) => collector.remove(keys)
  const id = IdEnc.encode(install.key)
  t.is(await repl.run(collector.installs, `rm -r inst/${id}`, { remove }), 'removed 2 rows')
  t.is(await collector.install(install.key), null, 'removed')

  const second = waitFor(collector, 'sample', (key, value) => value.n === 2)
  await install.sample({ n: 2 })
  await second

  const saved = await collector.install(install.key)
  t.ok(saved.accepted <= Date.now(), 'has an accepted time again')
  t.is(saved.latest.value.n, 2)
})

test('shared: reads back what was written', async (t) => {
  const shared = await createShared(t)

  await shared.write({ put: { 'agg/a/1': row(1), 'agg/a/2': row(2) } })
  t.alike(await rows(shared), { 'agg/a/1': row(1), 'agg/a/2': row(2) })

  await shared.write({ put: { 'agg/a/1': row(3) } })
  t.alike(await rows(shared), { 'agg/a/1': row(3), 'agg/a/2': row(2) }, 'changed')

  await shared.write({ del: ['agg/a/2', 'agg/a/9'] })
  t.alike(await rows(shared), { 'agg/a/1': row(3) }, 'deleted')

  await shared.write({ put: { 'agg/a/3': row(4) }, del: ['agg/a/1'] })
  t.alike(await rows(shared), { 'agg/a/3': row(4) }, 'put and deleted in one entry')
})

test('shared: a put with a higher count replaces the row, a lower count does not', async (t) => {
  const shared = await createShared(t)

  await shared.write({ put: { 'agg/a': row(1) } })
  await shared.write({ put: { 'agg/a': row(3) } })
  t.alike(await rows(shared), { 'agg/a': row(3) }, 'higher')

  await shared.write({ put: { 'agg/a': row(2) } })
  t.alike(await rows(shared), { 'agg/a': row(3) }, 'lower')

  const reader = await createReader(t, shared)
  connect(t, shared.autobee, reader.autobee)
  t.ok(await waitForRows(reader, { 'agg/a': row(3) }), 'the same for a reader that opens late')
})

test('shared: a put with an equal count replaces the row only with greater bytes', async (t) => {
  const shared = await createShared(t)
  const [lower, greater] = [row(1, { installs: 1 }), row(1, { installs: 2 })]

  await shared.write({ put: { 'agg/a': lower } })
  await shared.write({ put: { 'agg/a': greater } })
  t.alike(await rows(shared), { 'agg/a': greater }, 'greater')

  await shared.write({ put: { 'agg/a': lower } })
  t.alike(await rows(shared), { 'agg/a': greater }, 'lower')
})

test('shared: two puts with an equal count give the same row in the two orders', async (t) => {
  const [first, second] = [await createShared(t), await createShared(t)]
  const [a, b] = [row(1, { installs: 1 }), row(1, { installs: 2 })]

  for (const value of [a, b]) await first.write({ put: { 'agg/a': value } })
  for (const value of [b, a]) await second.write({ put: { 'agg/a': value } })

  t.alike(await rows(first), await rows(second))
})

test('shared: a put that is not valid changes nothing', async (t) => {
  const shared = await createShared(t)
  await shared.write({ put: { 'agg/a': row(1) } })

  const bad = [
    null,
    2,
    'x',
    [],
    {},
    { value: {} },
    { count: -1, value: {} },
    { count: 1.5, value: {} },
    { count: '2', value: {} },
    { count: 1e300, value: {} },
    { count: 2 },
    { count: 2, value: null },
    { count: 2, value: 2 },
    { count: 2, value: 'x' },
    { count: 2, value: [] }
  ]
  for (const value of bad) await shared.write({ put: { 'agg/a': value, 'agg/b': value } })
  t.alike(await rows(shared), { 'agg/a': row(1) })

  await shared.write({ put: { 'agg/b': row(0) } })
  t.alike(await rows(shared), { 'agg/a': row(1), 'agg/b': row(0) }, 'and the database still works')
})

test('shared: an entry that is not valid changes nothing', async (t) => {
  const shared = await createShared(t)
  await shared.write({ put: { 'agg/a': row(1) } })

  const key = b4a.toString(crypto.randomBytes(32), 'hex')
  const bad = [
    'not JSON',
    'null',
    '2',
    '"x"',
    '[]',
    '{"put":null}',
    '{"put":2}',
    '{"put":[]}',
    '{"del":null}',
    '{"del":"agg/a"}',
    '{"del":{"0":"agg/a"}}',
    '{"del":["agg/a",2]}',
    '{"add":null}',
    `{"add":"${key}"}`,
    '{"add":[2]}',
    '{"add":["agg/a"]}',
    `{"add":["${key.slice(2)}"]}`,
    `{"add":["${key}zz"]}`,
    `{"put":{},"del":[],"add":[["${key}"]]}`,
    `{"put":{},"del":[["agg/a"]],"add":[]}`,
    // One field of the wrong type: nothing of the entry applies
    `{"put":{"agg/b":{"count":2,"value":{}}},"del":["agg/a"],"add":[2]}`,
    `{"put":2,"del":["agg/a"],"add":["${key}"]}`
  ]
  for (const entry of bad) await shared.autobee.append(b4a.from(entry))
  t.alike(await rows(shared), { 'agg/a': row(1) })
  t.absent(shared.autobee.closing, 'the database is open')

  await shared.write({ put: { 'agg/b': row(0) } })
  t.alike(await rows(shared), { 'agg/a': row(1), 'agg/b': row(0) }, 'and the database still works')
})

test('shared: a delete always applies, and a later put brings the row back', async (t) => {
  const shared = await createShared(t)
  await shared.write({ put: { 'agg/a': row(3) } })

  await shared.write({ del: ['agg/a'] })
  t.alike(await rows(shared), {})

  await shared.write({ put: { 'agg/a': row(1) } })
  t.alike(await rows(shared), { 'agg/a': row(1) }, 'also with a lower count')
})

test('shared: an entry without a value changes nothing', async (t) => {
  const shared = await createShared(t)
  await shared.write({ put: { 'agg/a': row(1) } })

  await shared.autobee.append(null) // as an ack does

  await shared.write({ put: { 'agg/b': row(2) } })
  t.alike(await rows(shared), { 'agg/a': row(1), 'agg/b': row(2) })
})

test('shared: keeps its keys and rows after a restart', async (t) => {
  const dir = await tmp(t)
  const before = new Corestore(dir)
  const first = await createShared(t, { store: before })
  const { key, encryptionKey } = first
  await first.write({ put: { 'agg/a': row(1) } })
  await first.close()
  t.absent(first.store.closed, 'the store of the caller stays open')
  await before.close()

  const after = new Corestore(dir)
  t.teardown(() => after.close())
  const second = await createShared(t, { store: after })

  t.alike(second.key, key)
  t.alike(second.encryptionKey, encryptionKey)
  t.alike(await rows(second), { 'agg/a': row(1) })

  await second.write({ put: { 'agg/b': row(2) } })
  t.alike(await rows(second), { 'agg/a': row(1), 'agg/b': row(2) }, 'can still write')
})

test('shared: both keys come from the store', async (t) => {
  const primaryKey = crypto.randomBytes(32)
  const shared = []
  for (let i = 0; i < 2; i++) {
    const store = new Corestore(await tmp(t), { primaryKey, unsafe: true })
    t.teardown(() => store.close())
    shared.push(await createShared(t, { store }))
  }

  t.is(shared[0].encryptionKey.byteLength, 32)
  t.alike(shared[0].encryptionKey, shared[1].encryptionKey)
  t.alike(shared[0].key, shared[1].key)
  t.unlike(shared[0].encryptionKey, (await createShared(t)).encryptionKey, 'another store')
})

test('shared: two databases in one store are apart', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())

  const [a, b] = ['a', 'b'].map((name) => new Shared(store.namespace(name)))
  for (const shared of [a, b]) {
    t.teardown(() => shared.close(), { order: -1 })
    await shared.ready()
  }

  t.unlike(a.key, b.key)
  t.unlike(a.encryptionKey, b.encryptionKey)

  await a.write({ put: { 'agg/a': row(1) } })
  await b.write({ put: { 'agg/b': row(2) } })
  t.alike(await rows(a), { 'agg/a': row(1) })
  t.alike(await rows(b), { 'agg/b': row(2) })
})

test('shared: a reader gets the rows, also those written later', async (t) => {
  const collector = await createShared(t)
  await collector.write({ put: { 'agg/a': row(1), 'agg/b': row(2) } })

  const reader = await createReader(t, collector)
  connect(t, collector.autobee, reader.autobee)
  t.ok(await waitForRows(reader, { 'agg/a': row(1), 'agg/b': row(2) }))

  await collector.write({ put: { 'agg/a': row(3), 'agg/c': row(4) } })
  t.ok(
    await waitForRows(reader, { 'agg/a': row(3), 'agg/b': row(2), 'agg/c': row(4) }),
    'written later'
  )

  await collector.write({ del: ['agg/b'] })
  t.ok(await waitForRows(reader, { 'agg/a': row(3), 'agg/c': row(4) }), 'deleted later')
})

test('shared: a reader gets rows with a count, and value() gives the value', async (t) => {
  const collector = await createShared(t)
  await collector.write({ put: { 'agg/a': row(2, { installs: 1 }) } })

  const reader = await createReader(t, collector)
  connect(t, collector.autobee, reader.autobee)
  t.ok(await waitForRows(reader, { 'agg/a': { count: 2, value: { installs: 1 } } }))

  const { value } = await reader.bee.get(b4a.from('agg/a'))
  t.alike(Shared.value(value), { installs: 1 })
})

test('shared: a reader that opens late gets everything', async (t) => {
  const collector = await createShared(t)
  const expected = {}
  for (let i = 0; i < 200; i++) {
    const key = 'agg/' + (i % 80)
    expected[key] = row(i)
    await collector.write({ put: { [key]: row(i) } })
  }
  await collector.write({ del: ['agg/0'] })
  delete expected['agg/0']

  const reader = await createReader(t, collector)
  connect(t, collector.autobee, reader.autobee)

  t.ok(await waitForRows(reader, expected))
  await collector.write({ put: { 'agg/last': row(1) } })
  t.ok(await waitForRows(reader, { ...expected, 'agg/last': row(1) }), 'and what comes after')
})

test('shared: a reader cannot write', async (t) => {
  const collector = await createShared(t)
  await collector.write({ put: { 'agg/a': row(1) } })
  const reader = await createReader(t, collector)
  connect(t, collector.autobee, reader.autobee)
  t.ok(await waitForRows(reader, { 'agg/a': row(1) }))

  await t.exception(reader.write({ put: { 'agg/a': row(2) } }), /a reader cannot write/)

  await collector.write({ put: { 'agg/b': row(2) } })
  t.ok(await waitForRows(reader, { 'agg/a': row(1), 'agg/b': row(2) }), 'reader still works')
  t.is(reader.autobee.local.length, 0, 'nothing that could reach the collector')
  t.alike(await rows(collector), { 'agg/a': row(1), 'agg/b': row(2) })
})

test('shared: a reader needs the right encryption key', async (t) => {
  const collector = await createShared(t)
  await collector.write({ put: { 'agg/a': row(1) } })

  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  t.exception(() => new Shared(store, { key: collector.key }), /encryption key/)

  const reader = await createShared(t, { key: collector.key, encryptionKey: b4a.alloc(32, 1) })
  connect(t, collector.autobee, reader.autobee)

  t.ok(await waitUntil(() => holds(reader, collector.autobee.local)), 'has the entry')
  await reader.autobee.update()
  t.alike(await rows(reader), {}, 'but cannot read it')
})

test('shared: a holder of both keys cannot change it', async (t) => {
  const collector = await createShared(t)
  const reader = await createReader(t, collector)
  connect(t, collector.autobee, reader.autobee)
  const expected = { 'agg/a': row(1), 'agg/b': row(2) }
  await collector.write({ put: expected })
  t.ok(await waitForRows(reader, expected))

  // The strongest position: connected to both, with the defaults of Autobee,
  // and an apply that lets everything in
  const attacker = await createAttacker(t, collector)
  connect(t, attacker, collector.autobee)
  connect(t, attacker, reader.autobee)
  t.ok(await waitUntil(async () => (await attacker.view.get(b4a.from('agg/b'))) !== null))

  // Enough entries for Autobee to skip ahead to the attacker's own version of
  // the rows, which it does from 16
  for (let i = 0; i < 40; i++) {
    const entry = { put: { 'agg/a': row(666), ['agg/fake' + i]: row(666) }, del: ['agg/b'] }
    await attacker.append(b4a.from(JSON.stringify(entry)), { optimistic: true })
  }
  t.is(attacker.local.length, 40)
  t.ok(await attacker.view.get(b4a.from('agg/fake39')), 'the attacker sees its own rows')

  for (const shared of [collector, reader]) {
    t.ok(await waitUntil(() => holds(shared, attacker.local)), 'the attack arrived')
  }

  for (let i = 0; i < 3; i++) {
    expected['agg/later' + i] = row(i)
    await collector.write({ put: { ['agg/later' + i]: row(i) } })
    t.ok(await waitForRows(reader, expected), 'the reader gets new rows, and only those')
    t.alike(await rows(collector), expected, 'the collector has only its own rows')
  }

  // Also not recorded, so the attacker cannot make the database grow
  t.is(collector.autobee.flushes, 4, 'only the entries of the collector were processed')
  t.is(reader.autobee.flushes, 4)
})

test('shared: a writer adds a second writer, and each gets the rows of the other', async (t) => {
  const first = await createShared(t)
  const second = await createReader(t, first)
  connect(t, first.autobee, second.autobee)
  const writer = 'writer/' + b4a.toString(second.autobee.local.key, 'hex')

  await first.write({ put: { 'agg/a': row(1) }, add: [second.autobee.local.key] })
  t.ok(await waitUntil(() => second.autobee.writable), 'the second can write')

  await second.write({ put: { 'agg/b': row(2) } })
  const expected = { 'agg/a': row(1), 'agg/b': row(2), [writer]: true }
  t.ok(await waitForRows(first, expected), 'the first has the row of the second')
  t.ok(await waitForRows(second, expected), 'the second has the row of the first')
})

test('shared: a reader takes the view of a writer that was added', async (t) => {
  const first = await createShared(t)
  const second = await createReader(t, first)
  const reader = await createReader(t, first)
  connect(t, first.autobee, second.autobee)
  connect(t, first.autobee, reader.autobee)
  const writer = 'writer/' + b4a.toString(second.autobee.local.key, 'hex')

  await first.write({ add: [second.autobee.local.key] })
  t.ok(await waitUntil(() => second.autobee.writable), 'the second can write')
  t.ok(await waitForRows(reader, { [writer]: true }), 'the reader knows the second writer')
  await first.close()

  // More entries than a reader applies one by one when it can take a view
  for (let i = 0; i < 640; i++) await second.write({ put: { ['agg/' + i]: row(i) } })

  connect(t, second.autobee, reader.autobee)
  t.ok(await waitForRows(reader, await rows(second)), 'it gets the rows')
  t.ok(reader.autobee.stats.fastForwards > 0, 'from the view of the second, not entry by entry')
})

test('shared: a holder of both keys cannot add a writer', async (t) => {
  const collector = await createShared(t)
  const reader = await createReader(t, collector)
  connect(t, collector.autobee, reader.autobee)
  await collector.write({ put: { 'agg/a': row(1) } })

  const attacker = await createAttacker(t, collector)
  connect(t, attacker, collector.autobee)
  connect(t, attacker, reader.autobee)
  t.ok(await waitUntil(async () => (await attacker.view.get(b4a.from('agg/a'))) !== null))

  // In the two ways that Autobee has: an entry that adds its log, and an
  // entry that needs no writer
  const key = b4a.toString(attacker.local.key, 'hex')
  const add = b4a.from(JSON.stringify({ put: {}, del: [], add: [key] }))
  for (let i = 0; i < 40; i++) await attacker.append(add, { optimistic: true })
  t.is(attacker.local.length, 40)

  for (const shared of [collector, reader]) {
    t.ok(await waitUntil(() => holds(shared, attacker.local)), 'the attack arrived')
  }

  await collector.write({ put: { 'agg/b': row(2) } })
  const expected = { 'agg/a': row(1), 'agg/b': row(2) }
  t.ok(await waitForRows(reader, expected), 'the reader has only the rows of the collector')
  t.alike(await rows(collector), expected, 'and so does the collector')
  t.is(collector.autobee.flushes, 2, 'only the entries of the collector were processed')
  t.is(reader.autobee.flushes, 2)
})

test('shared: holds no plaintext', async (t) => {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const shared = await createShared(t, { store })
  await shared.write({ put: { 'agg/marker': row(1, { marker: 'marker' }) } })
  t.absent((await rawBlocks(store, shared.autobee)).includes('marker'))

  // The same check finds it in a database that is not encrypted
  const plain = new Autobee(store.namespace('plain'), { apply: applyAll })
  t.teardown(() => plain.close(), { order: -1 })
  await plain.append(b4a.from(JSON.stringify({ put: { 'agg/marker': 'marker' }, del: [] })))
  const blocks = await rawBlocks(store, plain)
  t.ok(blocks.includes('"agg/marker":"marker"'), 'control: in the log')
  t.ok(blocks.replace('"agg/marker":"marker"', '').includes('marker'), 'control: in the view')
})

test('shared: repl ls and cat', async (t) => {
  const collector = await createShared(t)
  await collector.write({
    put: { 'agg/1.0.0/darwin/worker/2026-12-02T10:05': row(1, { installs: 1 }) }
  })
  const reader = await createReader(t, collector)
  connect(t, collector.autobee, reader.autobee)
  t.ok(await waitUntil(async () => Object.keys(await rows(reader)).length === 1))

  for (const { bee } of [collector, reader]) {
    t.is(await repl.run(bee, 'ls'), 'agg/')
    t.is(await repl.run(bee, 'ls agg/1.0.0/darwin/worker'), '2026-12-02T10:05')
    t.is(
      await repl.run(bee, 'cat agg/1.0.0/darwin/worker/2026-12-02T10:05'),
      '{\n  "installs": 1\n}'
    )
    t.is(await repl.run(bee, 'rm -r agg'), 'this database is read-only')
  }
})

test('reader: gets the totals from the blind peer while the collector is offline', async (t) => {
  const { net, collector, token, totals } = await startTotalsWithToken(t)
  await collector.close()

  const reader = await createTokenReader(t, net, token)
  t.ok(await waitForRows(reader, totals))
})

test('reader: says when the collector changes a total', async (t) => {
  const { net, collector, send, token, totals } = await startTotalsWithToken(t)
  const reader = await createTokenReader(t, net, token)
  t.ok(await waitForRows(reader, totals))

  // What a dashboard does: it reads the rows each time the reader says so,
  // and at no other time
  let seen = Promise.resolve(null)
  reader.on('update', () => {
    seen = seen.then(() => rows(reader))
  })

  await send(0, sample({ game: false }))
  await collector.summarize(FINAL)
  const changed = await rows(collector.shared)
  t.unlike(changed, totals)

  t.ok(await waitUntil(async () => sameRows(await seen, changed)))
})

test('reader: finds the database when a blind peer in the token does not answer', async (t) => {
  const { net, collector, token, totals } = await startTotalsWithToken(t)
  await collector.close() // or the reader gets the database from the collector
  const fields = ReadToken.decode(token)
  const other = ReadToken.encode({
    ...fields,
    blindPeers: [crypto.randomBytes(32), ...fields.blindPeers, crypto.randomBytes(32)]
  })

  const reader = await createTokenReader(t, net, other)
  t.ok(await waitForRows(reader, totals))
})

test('reader: connects again after it loses the blind peer', async (t) => {
  const { net, collector, token, totals } = await startTotalsWithToken(t)
  await collector.close() // or the reader has a connection to the collector too
  const reader = await createTokenReader(t, net, token, { backoff: [50] })
  t.absent(reader.connected, 'not while it opens')

  await waitFor(reader, 'connect', () => true)
  t.ok(reader.connected)
  t.ok(await waitForRows(reader, totals))

  const lost = waitFor(reader, 'disconnect', () => true)
  t.is(net.drop(reader.dht.defaultKeyPair.publicKey), 1, 'the blind peer drops the reader')
  await lost
  t.absent(reader.connected)

  await waitFor(reader, 'connect', () => true)
  t.ok(reader.connected)
})

test('reader: a new token in the same store reads the database of that token', async (t) => {
  const old = await startTotalsWithToken(t)
  const next = await startTotalsWithToken(t, sample({ game: true }, { version: '2.0.0' }))
  t.unlike(next.totals, old.totals)

  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())

  const first = await createTokenReader(t, old.net, old.token, { store })
  t.ok(await waitForRows(first, old.totals))
  await first.close()

  const second = await createTokenReader(t, next.net, next.token, { store })
  t.ok(await waitForRows(second, next.totals), 'and nothing of the old one')
  await second.close()

  const again = await createTokenReader(t, old.net, old.token, { store })
  t.alike(await rows(again), old.totals, 'the old one is still there')
})

test('reader: gets the totals from the collector when the token has no blind peer', async (t) => {
  const { net, collector, install, token, totals } = await startDirectTotalsWithToken(t)
  const reader = await createTokenReader(t, net, token)
  t.ok(await waitForRows(reader, totals))
  t.ok(reader.connected)

  let seen = Promise.resolve(null)
  reader.on('update', () => {
    seen = seen.then(() => rows(reader))
  })

  const saved = waitFor(collector, 'sample', (key, value) => value.n === 2)
  await install.sample({ ...sample({ game: false }), n: 2 })
  await saved
  await collector.summarize(FINAL)
  const changed = await rows(collector.shared)
  t.unlike(changed, totals)

  t.ok(await waitUntil(async () => sameRows(await seen, changed)))
})

test('reader: finds the collector again after it restarts with a new key', async (t) => {
  const { net, store, collector, install, token, totals } = await startDirectTotalsWithToken(t)
  const reader = await createTokenReader(t, net, token, { backoff: [50] })
  t.ok(await waitForRows(reader, totals))

  const lost = waitFor(reader, 'disconnect', () => true)
  await collector.close()
  await collector.swarm.destroy() // the next start has a new swarm, with a new key
  await lost
  t.absent(reader.connected)

  // Away for longer than a lookup takes, so one finds no collector
  await new Promise((resolve) => setTimeout(resolve, 300))

  const second = await startCollector(t, net, { store })
  const saved = waitFor(second, 'sample', (key, value) => value.n === 2)
  await install.sample({ ...sample({ game: false }), n: 2 })
  await install.connect()
  await saved
  await second.summarize(FINAL)
  const changed = await rows(second.shared)
  t.unlike(changed, totals)

  t.ok(await waitForRows(reader, changed), 'a total from after the restart')
  t.ok(reader.connected)
})

test('reader: closes without being opened', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  const dht = new DHT({ bootstrap: net.bootstrap })
  t.teardown(async () => {
    await dht.destroy()
    await store.close()
  })

  const reader = new Reader(store, { dht, token: ReadToken.encode(readTokenFields(1)) })
  await t.execution(reader.close())
})

test('reader: refuses a token that is not a read token', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  const dht = new DHT({ bootstrap: net.bootstrap })
  t.teardown(async () => {
    await dht.destroy()
    await store.close()
  })

  t.exception(() => new Reader(store, { dht, token: net.token }), /invalid token/, 'metrics token')
  t.exception(() => new Reader(store, { dht, token: '' }), /invalid token/, 'empty')
})

test('connected: says when the first peer comes and when the last one goes', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collector = await startCollector(t, net)
  t.is(collector.connected, false, 'not with no peer')

  const install = await createInstall(t, net)
  const connected = waitFor(collector, 'connect', () => true)
  await install.join()
  await install.connect()
  t.ok(await within(connected), 'connect')
  t.is(collector.connected, true)

  const disconnected = waitFor(collector, 'disconnect', () => true)
  await install.close()
  t.ok(await within(disconnected), 'disconnect')
  t.is(collector.connected, false)
})

test('connected: a collector counts as one peer, and emits no event on close', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  const events = []
  first.on('connect', () => events.push('connect'))
  first.on('disconnect', () => events.push('disconnect'))

  const second = await startCollector(t, net)
  t.ok(await waitUntil(() => first.connected && second.connected))

  await second.close()
  await second.swarm.destroy()
  t.ok(await waitUntil(() => !first.connected))
  t.alike(events, ['connect', 'disconnect'], 'one of each, for the two sessions of a collector')

  await first.close()
  t.alike(events, ['connect', 'disconnect'], 'none on close')
})

test('update: says when a total changed, and bee has the totals', async (t) => {
  const { collector, send } = await startTotals(t, 1)
  t.is(collector.writable, true, 'the first collector can write')

  let updates = 0
  collector.on('update', () => updates++)
  await send(0, sample({ game: true }))
  await collector.summarize()

  t.ok(await waitUntil(() => updates > 0))
  t.is(collector.bee, collector.shared.bee)
  t.is((await total(collector)).installs, 1)
})

test('samples: of one install in a time range, oldest first', async (t) => {
  const { collector, installs, send } = await startTotals(t, 2)
  const ns = (samples) => samples.map(({ value }) => value.n)

  await send(0, { ...sample({ game: true }), time: TIME })
  await send(0, { ...sample({ game: false }), time: TIME + 1000 })
  await send(1, { ...sample({ game: true }), time: TIME + 1500 })
  await send(0, { ...sample({ game: true }), time: TIME + 2000 })

  const all = await collector.samples(installs[0].key)
  t.alike(ns(all), [1, 2, 4], 'only of this install')
  t.alike(
    all.map(({ index }) => index),
    [1, 2, 3],
    'with the entry in the log'
  )
  t.is(all[0].value.type, 'sample')
  t.is(all[1].value.dht.game.firewalled, false, 'the sample as the install wrote it')

  t.alike(ns(await collector.samples(installs[0].key, { from: TIME + 1000 })), [2, 4], 'from')
  t.alike(ns(await collector.samples(installs[0].key, { to: TIME + 1000 })), [1, 2], 'to')
  t.alike(
    ns(await collector.samples(installs[0].key, { from: TIME + 1000, to: TIME + 1000 })),
    [2],
    'from and to'
  )
  t.alike(await collector.samples(installs[0].key, { from: TIME + 3000 }), [], 'none in the range')
  t.alike(ns(await collector.samples(installs[1].key)), [3], 'the other install')
  t.alike(ns(await collector.samples(IdEnc.encode(installs[1].key))), [3], 'by its id')
  await t.exception(collector.samples('not a key'), 'a bad key')
})

test('samples: null for a log that the collector did not accept', async (t) => {
  const { collector } = await startTotals(t, 1)
  t.is(await collector.samples(crypto.randomBytes(32)), null, 'a log that it never saw')
  t.is(await collector.samples(collector.referrer), null, 'a log that is not an install')
})

test('samples: with wait, gets the entries from before it saw the log from a peer', async (t) => {
  const net = await createNetwork(t)
  const [install] = await createInstalls(t, net, 1)
  for (let n = 1; n <= 3; n++) await install.sample({ ...sample({ game: true }), n })
  await install.send()
  t.ok(await net.held(install.key, 4), 'the blind peer has the log')

  const collector = await startCollector(t, net)
  t.ok(
    await waitUntil(async () => (await collector.install(install.key))?.latest),
    'the collector read the newest entry'
  )
  const ns = (samples) => samples.map(({ value }) => value.n)

  t.alike(ns(await collector.samples(install.key)), [3], 'it has only the newest entry')
  t.alike(ns(await collector.samples(install.key, { wait: 5000 })), [1, 2, 3], 'from the peer')
  t.alike(ns(await collector.samples(install.key)), [1, 2, 3], 'and it keeps them')
})

test('samples: with wait, does not wait when no peer is connected', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)
  const saved = waitFor(collector, 'sample', (key, value) => value.n === 2)
  await install.join()
  await install.sample({ ...sample({ game: true }), n: 1 })
  await install.connect()
  await install.sample({ ...sample({ game: true }), n: 2 })
  await saved
  await install.close()
  t.ok(await waitUntil(() => !collector.connected))

  const start = Date.now()
  const samples = await collector.samples(install.key, { wait: 10_000 })
  t.alike(
    samples.map(({ value }) => value.n),
    [1, 2],
    'entry 1 was the start value, entry 2 was counted'
  )
  t.ok(Date.now() - start < 5000, 'no wait')
})

test('writers: a collector that closes right after a write does not block a reader', async (t) => {
  const net = await createNetwork(t)
  const first = await startCollector(t, net)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())

  // Such as a dashboard that collects, and that its user closes
  const second = await startCollector(t, net, { store })
  t.ok(await waitUntil(() => second.shared.autobee.writable), 'the first adds it')
  await first.shared.write({ put: { 'agg/a': row(1) } })
  t.ok(await waitForRows(second.shared, await rows(first.shared)))

  // The blind peer and the first collector may or may not get this entry
  await second.shared.write({ put: { 'agg/b': row(1) } })
  await second.close()
  await second.swarm.destroy()

  const reader = await createTokenReader(t, net, net.readToken)
  t.ok(
    await waitUntil(async () => {
      const got = await rows(reader)
      return 'agg/a' in got && sameRows(got, await rows(first.shared))
    }),
    'a new reader has what the first collector has'
  )

  const again = await startCollector(t, net, { store })
  const all = await rows(again.shared)
  t.alike(all['agg/b'], row(1), 'the collector has its total after a restart')
  t.ok(await waitForRows(first.shared, all), 'the first collector gets it')
  t.ok(await waitForRows(reader, all), 'the reader gets it')
})

test('class: read-only, reads the totals of a collector and says when they change', async (t) => {
  const { net, collector, send, totals } = await startTotalsWithToken(t)
  const { main, swarm } = await startMain(t, net, { readOnly: true })

  t.ok(await waitForRows(main, totals), 'bee has the totals')
  t.is(main.readOnly, true)
  t.is(main.connected, true)
  t.is(main.writable, false)
  t.is(main.installs, null)

  let updates = 0
  main.on('update', () => updates++)
  await send(0, sample({ game: false }))
  await collector.summarize(FINAL)
  t.ok(await waitForRows(main, await rows(collector.shared)), 'the new total')
  t.ok(updates > 0, 'update')

  t.is([...swarm.topics()].length, 0, 'it joins no topic')
  t.is(swarm.connections.size, 0, 'and has no connection of the swarm')
})

test('class: read-only, does not collect', async (t) => {
  const { net, collector } = await startTotalsWithToken(t)
  const { main } = await startMain(t, net, { readOnly: true })
  const [key] = [...collector.logs.values()].map((core) => core.key)

  await t.exception(main.install(key), /read-only/)
  await t.exception(main.samples(key), /read-only/)
  await t.exception(main.remove(['agg/a']), /read-only/)
  await t.exception(main.total('agg/a'), /read-only/)
  await t.exception(main.pending(), /read-only/)
  await t.exception(main.summarize(), /read-only/)
})

test('class: read-only, refuses a token that is not a read token', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const swarm = { dht: null }

  t.exception(
    () => new Main(store, { swarm, readToken: net.token, readOnly: true }),
    /invalid token/
  )
})

test('class: collects by default, as one more collector of the app', async (t) => {
  const net = await createNetwork(t, { direct: true })
  const first = await startCollector(t, net)
  const { main, swarm } = await startMain(t, net)
  t.is(main.readOnly, false)
  t.ok(await waitUntil(() => main.writable), 'the first collector adds it as a writer')

  const install = await createInstall(t, net)
  const accepted = waitFor(main, 'accept', (key) => b4a.equals(key, install.key))
  const saved = waitFor(main, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.connect([{ swarm }])
  t.ok(await within(accepted), 'accept')
  await install.sample({ ...sample({ game: true }), n: 1 })
  t.ok(await within(saved), 'sample')
  t.is(main.connected, true)
  t.is((await main.pending()).length, 3, 'the totals of 5 minutes, the hour and the day wait')

  await main.summarize()
  const totals = await rows(main)
  t.is(Object.keys(totals).filter((key) => key.startsWith('agg/')).length, 1, 'bee has the total')
  t.ok(await waitForRows(first.shared, totals), 'and the first collector gets it')

  t.is((await main.install(install.key)).latest.value.n, 1)
  t.is((await main.install(IdEnc.encode(install.key))).latest.value.n, 1, 'by its id')
  t.is((await main.samples(install.key)).length, 1)
  t.ok(await main.installs.get(b4a.from(`inst/${IdEnc.encode(install.key)}/info`)), 'installs')
  t.is(await main.total('agg/1.0.0/darwin/worker/5m/' + bucketName(TIME)), null, 'none waits')
  t.alike(await pending5m(main), [], 'none waits in the list')

  await main.remove(Object.keys(totals).filter((key) => key.startsWith('agg/')))
  t.is(Object.keys(await rows(main)).filter((key) => key.startsWith('agg/')).length, 0, 'remove')
})

test('class: makes the read token of a new app, as lib/collector.js', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())

  t.is(await Main.readToken(store, net.token), await Collector.readToken(store, net.token))
})

test('class: closes without being opened, in the two modes', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  net.readToken = await Collector.readToken(store, net.token)

  for (const readOnly of [true, false]) {
    const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
    const keys = { token: net.token, collectorSecretKey: net.collectorKeyPair.secretKey }
    const main = new Main(store, { swarm, readToken: net.readToken, readOnly, ...keys })
    await main.close()
    await swarm.destroy()
    t.pass(readOnly ? 'read-only' : 'collects')
  }
})

// Keys as --init saves them
function createKeys(sealed) {
  const keys = Keys.create([crypto.randomBytes(32)], sealed)
  return { ...keys, readToken: ReadToken.encode(readTokenFields(1)) }
}

function readTokenFields(count) {
  return {
    key: crypto.randomBytes(32),
    encryptionKey: crypto.randomBytes(32),
    blindPeers: Array.from({ length: count }, () => crypto.randomBytes(32))
  }
}

// A row of the shared database
function row(count, value = {}) {
  return { count, value }
}

// The DHT requests of one node, as running totals
function requests(responses, timeouts) {
  return { dht: { game: { requests: { responses, timeouts } } } }
}

// A collector and joined installs. send() resolves when the collector has saved
// the sample.
async function startTotals(t, count, { net = null, ...opts } = {}) {
  if (net === null) net = await createNetwork(t)
  const collector = await startCollector(t, net, opts)
  const installs = await createInstalls(t, net, count)
  // Before the first sample: the newest sample of a log that the collector
  // sees for the first time does not count
  const accepted = installs.map(({ key }) =>
    waitFor(collector, 'accept', (k) => b4a.equals(k, key))
  )
  for (const install of installs) await install.send()
  await Promise.all(accepted)

  let n = 0
  async function send(i, value) {
    const id = ++n
    const saved = waitFor(collector, 'sample', (key, saved) => saved.n === id)
    await installs[i].sample({ ...value, n: id })
    await saved
  }

  return { net, collector, installs, send }
}

function sample(firewalled, opts) {
  const dht = {}
  for (const name of Object.keys(firewalled)) dht[name] = { firewalled: firewalled[name] }
  return {
    time: TIME,
    start: TIME - HOUR,
    version: '1.0.0',
    platform: 'darwin',
    process: 'worker',
    dht,
    ...opts
  }
}

async function total(collector, time = TIME, length = 5 * MINUTE) {
  const label = { [5 * MINUTE]: '5m', [HOUR]: '1h', [DAY]: '1d' }[length]
  const path = `agg/1.0.0/darwin/worker/${label}/` + bucketName(time, length)
  const node = await collector.shared.bee.get(b4a.from(path))
  return node === null ? null : Shared.value(node.value)
}

// A collector accepts the install and reads its first sample, with 10
// responses and 1 timeout. Then it stops, so that its next start is after a
// short time away.
async function readFirstSample(t, net, store, install) {
  const collector = await startCollector(t, net, { store })
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  if (net.fields.blindPeers.length === 0) await install.connect()
  t.ok(await within(accepted, 20000), 'accepted')
  const read = waitFor(collector, 'sample', (key, value) => value.n === 1)
  await install.sample({ ...sample({}, requests(10, 1)), n: 1 })
  t.ok(await within(read, 20000), 'the first sample is read')
  await collector.summarize()
  await collector.close()
  await collector.swarm.destroy() // the next start has a new swarm, with a new key
}

// The store gets the length of the log from the install, and no entry
async function getLength(t, store, install) {
  const core = store.get({ key: install.key })
  await core.ready()
  const stream = core.replicate(true)
  stream.pipe(install.core.replicate(false)).pipe(stream)
  t.ok(await within(core.update({ wait: true })), 'the store gets the length')
  stream.destroy()
  await core.close()
}

// The entries of a log that a collector has
async function downloaded(collector, key) {
  const core = collector.logs.get(b4a.toString(key, 'hex'))
  const entries = []
  for (let i = 0; i < core.length; i++) if (await core.has(i)) entries.push(i)
  return entries
}

// Such as 2026-12-02T10:05
function bucketName(time, length = 5 * MINUTE) {
  return new Date(time - (time % length)).toISOString().slice(0, 16)
}

// The start of the hour before this one, and of its day. Its grace time is not
// over, nor the grace time of its last 5 minutes.
function pastHour() {
  const now = Date.now()
  const hour = now - (now % HOUR) - HOUR
  return { hour, day: hour - (hour % DAY) }
}

async function createBee(t, rows) {
  const store = new Corestore(await tmp(t))
  const bee = new Hyperbee(store)
  t.teardown(() => bee.close())

  const batch = bee.write()
  for (const [key, value] of Object.entries(rows)) {
    batch.tryPut(b4a.from(key), b4a.from(JSON.stringify(value)))
  }
  if (Object.keys(rows).length > 0) await batch.flush()

  return bee
}

// Opens the shared database: the collector's own one, or with keys as a reader
async function createShared(t, { store = null, ...keys } = {}) {
  if (store === null) {
    store = new Corestore(await tmp(t))
    t.teardown(() => store.close())
  }

  const shared = new Shared(store.namespace('shared'), keys)
  t.teardown(() => shared.close(), { order: -1 })
  await shared.ready()
  return shared
}

function createReader(t, { key, encryptionKey }) {
  return createShared(t, { key, encryptionKey })
}

// A reader that is connected to the blind peer only, as a dashboard on
// another machine
async function createBlindPeerReader(t, net, keys) {
  const reader = await createReader(t, keys)
  const dht = new DHT({ bootstrap: net.bootstrap })
  const socket = dht.connect(net.fields.blindPeers[0])
  socket.on('error', () => {}) // closes while in use
  reader.autobee.replicate(socket)

  t.teardown(
    async () => {
      socket.destroy()
      await dht.destroy()
    },
    { order: -2 }
  )

  return reader
}

// A writer of the shared database by hand, that is not on the topic of the
// app: the blind peer is its only path to a collector. connect() puts the
// database on the blind peer.
async function createBlindPeerWriter(t, net) {
  const store = new Corestore(await tmp(t))
  const dht = new DHT({ bootstrap: net.bootstrap })
  const blind = new BlindPeering(dht, store, {
    blindPeers: net.fields.blindPeers.map((key) => ({ key }))
  })
  t.teardown(async () => {
    await blind.close()
    await dht.destroy()
    await store.close()
  })

  const writer = await createShared(t, { store, ...ReadToken.decode(net.readToken) })
  return { writer, connect: () => blind.addAutobaseBackground(writer.autobee) }
}

// A collector with one total that is on the blind peer, and its read token
async function startTotalsWithToken(t, value = sample({ game: true })) {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const token = await Collector.readToken(store, net.token)

  const { collector, send } = await startTotals(t, 1, { net, store })
  await send(0, value)
  await collector.summarize()
  const totals = await rows(collector.shared)

  const keys = ReadToken.decode(token)
  await waitForRows(await createBlindPeerReader(t, net, keys), totals)

  return { net, collector, send, token, totals }
}

// A collector with one total and no blind peer, and its read token. The
// install is connected to the collector.
async function startDirectTotalsWithToken(t) {
  const net = await createNetwork(t, { direct: true })
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const token = await Collector.readToken(store, net.token)

  const collector = await startCollector(t, net, { store })
  const install = await createInstall(t, net)
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const saved = waitFor(collector, 'sample', (key, value) => value.n === 1)
  await install.join()
  await install.connect()
  await accepted
  await install.sample({ ...sample({ game: true }), n: 1 })
  await saved
  await collector.summarize()
  const totals = await rows(collector.shared)

  return { net, store, collector, install, token, totals }
}

// A dashboard on another machine: all it has is the read token
async function createTokenReader(t, net, token, { store = null, ...opts } = {}) {
  if (store === null) {
    store = new Corestore(await tmp(t))
    t.teardown(() => store.close())
  }

  const dht = new DHT({ bootstrap: net.bootstrap })
  const reader = new Reader(store, { dht, token, ...opts })

  t.teardown(
    async () => {
      await reader.close()
      await dht.destroy()
    },
    { order: -1 }
  )

  await reader.ready()
  return reader
}

// Autobee with its default options
async function createAttacker(t, { key, encryptionKey }) {
  const store = new Corestore(await tmp(t))
  const attacker = new Autobee(store, key, { encryptionKey, apply: applyAll })
  t.teardown(() => attacker.close(), { order: -1 })
  await attacker.ready()
  return attacker
}

// Like the shared database, but with rows from anyone
async function applyAll(nodes, view) {
  const batch = view.write()
  for (const { value } of nodes) {
    const { put, del } = JSON.parse(b4a.toString(value))
    for (const key of Object.keys(put)) {
      batch.tryPut(b4a.from(key), b4a.from(JSON.stringify(put[key])))
    }
    for (const key of del) batch.tryDelete(b4a.from(key))
  }
  await batch.flush()
}

function connect(t, a, b) {
  const s1 = a.replicate(true)
  const s2 = b.replicate(false)
  for (const stream of [s1, s2]) stream.on('error', () => {}) // closes while in use
  s1.pipe(s2).pipe(s1)
  t.teardown(
    () => {
      s1.destroy()
      s2.destroy()
    },
    { order: -2 }
  )
}

// Without the totals of an hour and a day: whether they are over depends on
// the time of the test. Tests of those totals read them by their key.
async function rows({ bee }) {
  const all = {}
  for await (const { key, value } of bee.createReadStream()) {
    const path = b4a.toString(key)
    if (!/\/1[hd]\//.test(path)) all[path] = JSON.parse(b4a.toString(value))
  }
  return all
}

// The totals of 5 minutes that wait: whether the day is over depends on the
// time of the test
async function pending5m(collector) {
  return (await collector.pending()).filter(({ key }) => key.includes('/5m/'))
}

function waitForRows(shared, expected) {
  return waitUntil(async () => sameRows(await rows(shared), expected))
}

function sameRows(a, b) {
  const sorted = (all) => JSON.stringify(Object.entries(all).sort())
  return a !== null && b !== null && sorted(a) === sorted(b)
}

// True once a database downloaded the last block of a log
async function holds(shared, { key, length }) {
  const core = shared.autobee.store.get({ key })
  await core.ready()
  const ok = core.length >= length && (await core.has(length - 1))
  await core.close()
  return ok
}

// The blocks of a database as they are stored, as text
async function rawBlocks(store, autobee) {
  let text = ''
  for (const key of [autobee.local.key, ...autobee.views().map((view) => view.key)]) {
    const core = store.get({ key })
    await core.ready()
    for (let i = 0; i < core.length; i++) text += b4a.toString(await core.get(i), 'latin1')
    await core.close()
  }
  return text
}

// The key of the wakeup session between the writers of the shared database
function writersKey(secret) {
  return crypto.hash([b4a.from('pear-metrics/writers-session'), secret])
}

// A peer on the topic of the app, as a collector is, with a wakeup session
// for each key. name() names a log to each peer of each session.
async function createPeer(t, net, keys) {
  const store = new Corestore(await tmp(t))
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const wakeup = new Wakeup()
  const named = []
  const sessions = keys.map((key) =>
    wakeup.session(key, { onannounce: (logs) => named.push(...logs) })
  )
  swarm.on('connection', (connection) => {
    store.replicate(connection)
    wakeup.addStream(connection)
  })
  t.teardown(async () => {
    await swarm.destroy()
    await store.close()
  })

  swarm.join(topic(net.fields.referrer), { server: true, client: true })
  await swarm.flush()

  function name({ key, length }) {
    let peers = 0
    for (const session of sessions) {
      for (const peer of session.peers) session.announce(peer, [{ key, length }])
      peers += session.peers.length
    }
    return peers
  }

  return { store, named, name }
}

// direct: the token has no blind peer, so an install can only connect to the
// collector
async function createNetwork(t, { sealed = true, direct = false } = {}) {
  const testnet = await createTestnet(3)
  const dir = await tmp(t)
  let blindPeer = new BlindPeer(dir, { bootstrap: testnet.bootstrap })
  await blindPeer.listen()

  const collectorKeyPair = crypto.encryptionKeyPair()
  const fields = {
    referrer: crypto.keyPair().publicKey,
    collectorPublicKey: sealed ? collectorKeyPair.publicKey : null,
    blindPeers: direct ? [] : [blindPeer.publicKey]
  }

  t.teardown(
    async () => {
      await blindPeer.close()
      await testnet.destroy()
    },
    { order: 1 }
  )

  // True once the blind peer holds the first `length` entries of a log
  async function held(key, length) {
    const core = blindPeer.store.get({ key })
    await core.ready()
    const ok = await waitUntil(() => core.contiguousLength >= length)
    await core.close()
    return ok
  }

  // True once a peer put a core on the blind peer
  function added(key) {
    return waitUntil(() => blindPeer.store.storage.hasCore(crypto.discoveryKey(key)))
  }

  // Closes the connections that the blind peer has with one peer
  function drop(publicKey) {
    let dropped = 0
    for (const connection of blindPeer.swarm.connections) {
      if (!b4a.equals(connection.remotePublicKey, publicKey)) continue
      connection.destroy()
      dropped++
    }
    return dropped
  }

  // Runs the cleanup of the blind peer as above its disk limit: it clears all
  // entries of the logs, entry 0 included, and then takes new entries again.
  // True once the log has no entry.
  async function clear(key) {
    await blindPeer.flush()
    const { maxBytes } = blindPeer
    blindPeer.maxBytes = 0
    await blindPeer.flush()
    blindPeer.maxBytes = maxBytes

    const core = blindPeer.store.get({ key })
    await core.ready()
    const ok = await waitUntil(async () => !(await core.has(0)))
    await core.close()
    return ok
  }

  // After stop(): the same storage, so the same key and the same logs
  async function start() {
    blindPeer = new BlindPeer(dir, { bootstrap: testnet.bootstrap })
    await blindPeer.listen()
  }

  return {
    bootstrap: testnet.bootstrap,
    fields,
    token: Token.encode(fields),
    readToken: null, // made by the first collector
    collectorKeyPair,
    held,
    added,
    drop,
    clear,
    stop: () => blindPeer.close(),
    start
  }
}

async function startCollector(
  t,
  net,
  {
    store = null,
    ready = true,
    interval,
    maxOutage,
    retention,
    recheck,
    collectorSecretKey = net.collectorKeyPair.secretKey
  } = {}
) {
  if (store === null) {
    store = new Corestore(await tmp(t))
    t.teardown(() => store.close())
  }

  // As --init does it, in the store of the first collector
  if (net.readToken === null) net.readToken = await Collector.readToken(store, net.token)

  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const collector = new Collector(store, {
    swarm,
    token: net.token,
    collectorSecretKey,
    readToken: net.readToken,
    interval,
    maxOutage,
    retention,
    recheck
  })

  t.teardown(
    async () => {
      await collector.close()
      await swarm.destroy()
    },
    { order: -1 }
  )

  if (ready) {
    await collector.ready()
    await swarm.flush() // on the topic before an install looks it up
  }
  return collector
}

// The exported class, as pear-dashboard opens it: read-only, or as one more
// collector of the app
async function startMain(t, net, { readOnly = false } = {}) {
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())

  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const keys = readOnly
    ? {}
    : { token: net.token, collectorSecretKey: net.collectorKeyPair.secretKey }
  const main = new Main(store, { swarm, readToken: net.readToken, readOnly, ...keys })

  t.teardown(
    async () => {
      await main.close()
      await swarm.destroy()
    },
    { order: -1 }
  )

  await main.ready()
  if (!readOnly) await swarm.flush() // on the topic before an install looks it up
  return { main, swarm }
}

// An install as pear-metrics will write it, sent by hand: to the blind peer
// with send(), to the collectors on the topic with connect()
async function createInstall(t, net, collectorPublicKey = net.fields.collectorPublicKey) {
  const { referrer, blindPeers } = net.fields
  const store = new Corestore(await tmp(t))
  const core = store.get({ name: 'metrics' })
  await core.ready()

  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  const blind = new BlindPeering(swarm.dht, store, {
    blindPeers: blindPeers.map((key) => ({ key }))
  })

  // The notice goes to a peer only after it showed that it has the referrer
  const wakeup = new Wakeup()
  wakeup.session(referrer, {
    onpeeractive: (peer, session) =>
      session.announce(peer, [{ key: core.key, length: core.length }])
  })
  // The discovery keys of the cores that a peer offers and the install does
  // not have
  const offered = []
  swarm.on('connection', (connection) => {
    store.replicate(connection)
    wakeup.addStream(connection)
    connection.userData.pair({ protocol: 'hypercore/alpha' }, (id) => offered.push(id))
  })

  async function close() {
    await blind.close()
    await swarm.destroy()
    await store.close()
  }
  t.teardown(close)

  const seal = (value) => entry.seal(value, core.key, collectorPublicKey)

  return {
    core,
    key: core.key,
    offered,
    seal,
    close,
    join() {
      return core.append(seal({ type: 'join' }))
    },
    sample(value) {
      return core.append(seal({ type: 'sample', ...value }))
    },
    send() {
      return blind.addCore(core, { target: referrer, referrer })
    },
    // Looks up the topic again each time, or connects to the given
    // collectors only. Resolves after the notice is sent, with the number of
    // collectors it is connected to.
    async connect(collectors = null) {
      const sent = wakeup.stats.wireAnnounce.tx + (collectors === null ? 1 : collectors.length)
      if (collectors === null) {
        swarm.join(topic(referrer), { server: false, client: true })
        await swarm.flush()
      } else {
        for (const collector of collectors) swarm.joinPeer(collector.swarm.keyPair.publicKey)
      }
      await waitUntil(() => wakeup.stats.wireAnnounce.tx >= sent)
      return swarm.connections.size
    }
  }
}

// Many joined installs that share one store and one connection to the blind peer
async function createInstalls(t, net, count) {
  const { referrer, collectorPublicKey, blindPeers } = net.fields
  const store = new Corestore(await tmp(t))
  const dht = new DHT({ bootstrap: net.bootstrap })
  const blind = new BlindPeering(dht, store, { blindPeers: blindPeers.map((key) => ({ key })) })

  t.teardown(async () => {
    await blind.close()
    await dht.destroy()
    await store.close()
  })

  const installs = []
  for (let i = 0; i < count; i++) {
    const core = store.get({ name: 'metrics-' + i })
    await core.ready()

    const seal = (value) => entry.seal(value, core.key, collectorPublicKey)
    await core.append(seal({ type: 'join' }))

    installs.push({
      key: core.key,
      sample: (value) => core.append(seal({ type: 'sample', ...value })),
      send: () => blind.addCore(core, { target: referrer, referrer })
    })
  }

  return installs
}

// Null if a promise does not resolve in time
function within(promise, ms = 3000) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms, null))])
}

async function waitUntil(fn, ms = 20000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

function waitFor(emitter, event, match) {
  return new Promise((resolve) => {
    emitter.on(event, function onevent(...args) {
      if (!match(...args)) return
      emitter.off(event, onevent)
      resolve(args)
    })
  })
}
