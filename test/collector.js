const test = require('brittle')
const b4a = require('b4a')
const IdEnc = require('hypercore-id-encoding')
const repl = require('../lib/repl')
const {
  startTotals,
  sample,
  total,
  createNetwork,
  startCollector,
  createInstall,
  waitUntil,
  waitFor
} = require('./helpers')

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
