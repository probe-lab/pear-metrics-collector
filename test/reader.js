const test = require('brittle')
const tmp = require('test-tmp')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const DHT = require('hyperdht')
const ReadToken = require('../lib/read-token')
const Reader = require('../lib/reader')
const totals = require('../lib/totals')
const {
  FINAL,
  readTokenFields,
  sample,
  startTotalsWithToken,
  startDirectTotalsWithToken,
  createTokenReader,
  rows,
  waitForRows,
  sameRows,
  createNetwork,
  startCollector,
  waitUntil,
  waitFor
} = require('./helpers')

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
