const test = require('brittle')
const tmp = require('test-tmp')
const Autobee = require('autobee')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const entry = require('pear-metrics/lib/entry')
const repl = require('../lib/repl')
const Shared = require('../lib/shared')
const {
  row,
  createShared,
  createReader,
  createAttacker,
  applyAll,
  connect,
  rows,
  waitForRows,
  holds,
  rawBlocks,
  waitUntil
} = require('./helpers')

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
