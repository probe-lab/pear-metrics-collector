const test = require('brittle')
const tmp = require('test-tmp')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const DHT = require('hyperdht')
const Hyperbee = require('hyperbee2')
const Hyperswarm = require('hyperswarm')
const Wakeup = require('protomux-wakeup')
const PearMetrics = require('pear-metrics')
const entry = require('pear-metrics/lib/entry')
const { topic } = require('pear-metrics/lib/format')
const Collector = require('../lib/collector')
const ReadToken = require('../lib/read-token')
const repl = require('../lib/repl')
const totals = require('../lib/totals')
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
  downloaded,
  bucketName,
  createShared,
  createBlindPeerReader,
  createBlindPeerWriter,
  startDirectTotalsWithToken,
  createTokenReader,
  connect,
  rows,
  pending5m,
  waitForRows,
  sameRows,
  writersKey,
  createPeer,
  createNetwork,
  startCollector,
  createInstall,
  within,
  waitUntil,
  waitFor
} = require('./helpers')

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
  const sent = [first, second].map((collector) => collector._network.wakeup.stats.wireAnnounce.tx)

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

  const [a, b] = [first, second].map((collector) => collector._network.wakeup.stats.wireAnnounce.tx)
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
  t.is(second._network.wakeup.stats.wireAnnounce.rx, 3, 'the list came in three parts')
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

  const sent = second._network.wakeup.stats.wireAnnounce.tx
  await second.summarize()
  t.is(second._network.wakeup.stats.wireAnnounce.tx, sent, 'not after it is a writer')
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
  t.ok(await waitUntil(() => again._network.writers.peers.length === 1), 'connected to the first')
  t.is(again._network.wakeup.stats.wireAnnounce.tx, 0, 'no notice')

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
