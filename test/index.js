const test = require('brittle')
const tmp = require('test-tmp')
const b4a = require('b4a')
const IdEnc = require('hypercore-id-encoding')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const Main = require('..')
const Collector = require('../lib/collector')
const totals = require('../lib/totals')
const {
  TIME,
  FINAL,
  sample,
  bucketName,
  startTotalsWithToken,
  rows,
  pending5m,
  waitForRows,
  createNetwork,
  startCollector,
  startMain,
  createInstall,
  within,
  waitUntil,
  waitFor
} = require('./helpers')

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
