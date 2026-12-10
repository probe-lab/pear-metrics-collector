const test = require('brittle')
const tmp = require('test-tmp')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const z32 = require('z32')
const Token = require('pear-metrics/lib/token')
const Collector = require('../lib/collector')
const Keys = require('../lib/keys')
const ReadToken = require('../lib/read-token')
const totals = require('../lib/totals')
const {
  readTokenFields,
  startTotals,
  sample,
  createReader,
  connect,
  rows,
  waitForRows,
  createNetwork
} = require('./helpers')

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
