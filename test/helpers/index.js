// What the test files share: a test network, collectors, installs and readers
// on it, and the times of the samples.
const tmp = require('test-tmp')
const Autobee = require('autobee')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const BlindPeer = require('blind-peer')
const BlindPeering = require('blind-peering')
const Corestore = require('corestore')
const DHT = require('hyperdht')
const Hyperbee = require('hyperbee2')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const Wakeup = require('protomux-wakeup')
const entry = require('pear-metrics/lib/entry')
const Token = require('pear-metrics/lib/token')
const { topic } = require('pear-metrics/lib/format')
const Main = require('../..')
const Collector = require('../../lib/collector')
const Keys = require('../../lib/keys')
const ReadToken = require('../../lib/read-token')
const Reader = require('../../lib/reader')
const Shared = require('../../lib/shared')
const totals = require('../../lib/totals')

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
// One time for all samples, so they share a total. Its 5 minutes are over, so
// the next count step writes the total, and its grace time is not.
const TIME = Date.now() - 10 * MINUTE
// After the grace time of the 5 minutes and the hour of TIME: a count step
// counts their totals one more time, with the samples that came late
const FINAL = TIME + 2 * HOUR

module.exports = {
  MINUTE,
  HOUR,
  DAY,
  TIME,
  FINAL,
  createKeys,
  readTokenFields,
  row,
  requests,
  startTotals,
  sample,
  total,
  readFirstSample,
  getLength,
  downloaded,
  bucketName,
  twoPeriods,
  createBee,
  createShared,
  createReader,
  createBlindPeerReader,
  createBlindPeerWriter,
  startTotalsWithToken,
  startDirectTotalsWithToken,
  createTokenReader,
  createAttacker,
  applyAll,
  connect,
  rows,
  pending5m,
  waitForRows,
  sameRows,
  holds,
  rawBlocks,
  writersKey,
  createPeer,
  createNetwork,
  startCollector,
  startMain,
  createInstall,
  createInstalls,
  within,
  waitUntil,
  waitFor
}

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

// Two times in one hour, in two periods of 5 minutes that follow each other,
// with the start of their hour and of their day. A sample of each time counts
// at any time of the clock: no grace time is over, and no time is more than 5
// minutes ahead. `first` is not in the last 5 minutes of the hour.
function twoPeriods() {
  const now = Date.now()
  const current = now - (now % (5 * MINUTE))
  // The 5 minutes before the ones that run. At the start of an hour they are
  // in the hour before, so the two times are the ones that run and the next.
  const first = current % HOUR === 0 ? current : current - 5 * MINUTE
  const hour = first - (first % HOUR)
  return { first, second: first + 5 * MINUTE, hour, day: hour - (hour % DAY) }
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
