const test = require('brittle')
const tmp = require('test-tmp')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const IdEnc = require('hypercore-id-encoding')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const PearMetrics = require('pear-metrics')
const entry = require('pear-metrics/lib/entry')
const {
  MINUTE,
  HOUR,
  DAY,
  TIME,
  FINAL,
  requests,
  startTotals,
  sample,
  total,
  readFirstSample,
  getLength,
  downloaded,
  createNetwork,
  startCollector,
  createInstall,
  createInstalls,
  within,
  waitUntil,
  waitFor
} = require('./helpers')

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
