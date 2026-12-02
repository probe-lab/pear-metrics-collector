const test = require('brittle')
const tmp = require('test-tmp')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const IdEnc = require('hypercore-id-encoding')
const BlindPeer = require('blind-peer')
const BlindPeering = require('blind-peering')
const Corestore = require('corestore')
const DHT = require('hyperdht')
const Hyperbee = require('hyperbee2')
const createTestnet = require('hyperdht/testnet')
const entry = require('pear-metrics/lib/entry')
const Token = require('pear-metrics/lib/token')
const Collector = require('../lib/collector')
const format = require('../lib/format')
const Keys = require('../lib/keys')
const repl = require('../lib/repl')

test('reads the samples of an install that joins while it runs', async (t) => {
  const net = await createNetwork(t)
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)

  const sample = waitFor(collector, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.sample({ firewalled: true })
  await install.send()

  const [, value] = await sample
  t.alike(value, { type: 'sample', firewalled: true })
})

test('reads the samples of an install that sent before it started', async (t) => {
  const net = await createNetwork(t)
  const install = await createInstall(t, net)
  await install.join()
  await install.sample({ firewalled: false })
  await install.send()

  const collector = await startCollector(t, net, { ready: false })
  const sample = waitFor(collector, 'sample', (key) => b4a.equals(key, install.key))
  await collector.ready()

  const [, value] = await sample
  t.is(value.firewalled, false)
})

test('rejects an install without a valid proof, and reads no further', async (t) => {
  const net = await createNetwork(t)
  const store = new Corestore(await tmp(t))
  t.teardown(() => store.close())
  const collector = await startCollector(t, net, { store })
  const member = await createInstall(t, net)
  await member.join()

  const cases = [
    ['wrong secret', (install) => install.join(crypto.randomBytes(32))],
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
  await install.join()
  await install.core.append(await other.core.get(1)) // a real sample of another install
  await install.core.append(b4a.from('not sealed'))
  await install.core.append(install.seal({ type: 'unknown' }))
  await install.sample({ firewalled: false, last: true })

  const values = []
  collector.on('sample', (key, value) => {
    if (b4a.equals(key, install.key)) values.push(value)
  })
  const last = waitFor(collector, 'sample', (key, value) => value.last === true)
  await install.send()
  await last

  t.alike(values, [{ type: 'sample', firewalled: false, last: true }])
})

test('saves an accepted install and its latest sample', async (t) => {
  const net = await createNetwork(t)
  const collector = await startCollector(t, net)
  const install = await createInstall(t, net)

  t.is(await collector.install(install.key), null, 'unknown before it joins')

  const second = waitFor(collector, 'sample', (key, value) => value.n === 2)
  await install.join()
  await install.sample({ n: 1 })
  await install.sample({ n: 2 })
  await install.send()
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
  const sample = waitFor(first, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.sample({ n: 1 })
  await install.send()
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
  const firstSamples = Promise.all(
    installs.map((install) => waitFor(first, 'sample', (key) => b4a.equals(key, install.key)))
  )
  for (const install of installs) {
    await install.sample({ n: 1 })
    await install.send()
  }
  await firstSamples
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

test('keys: save and load', async (t) => {
  const dir = await tmp(t)
  const keys = Keys.create([crypto.randomBytes(32)])

  Keys.save(dir, keys)

  t.alike(Keys.load(dir), keys)
})

test('keys: save never overwrites keys', async (t) => {
  const dir = await tmp(t)
  const keys = Keys.create([crypto.randomBytes(32)])
  Keys.save(dir, keys)

  t.exception(() => Keys.save(dir, Keys.create([crypto.randomBytes(32)])), /already has keys/)
  t.alike(Keys.load(dir), keys, 'old keys kept')
})

test('keys: load without keys says to run --init', async (t) => {
  const dir = await tmp(t)

  t.exception(() => Keys.load(dir), /--init/)
})

test('keys: create needs a blind peer', (t) => {
  t.exception(() => Keys.create([]), /blind peer/)
})

test('format: firewalled flag per DHT node', (t) => {
  const dht = { game: { firewalled: true }, updater: { firewalled: false } }

  t.is(format.firewalled({ dht }), 'game.firewalled=true updater.firewalled=false')
})

test('format: odd samples from an install never throw', (t) => {
  const odd = [null, 1, 'abc', [], {}, { dht: null }, { dht: 'abc' }, { dht: { app: null } }]

  for (const value of odd) t.execution(() => format.firewalled(value), JSON.stringify(value))
  t.is(format.firewalled({ dht: { app: null } }), 'app.firewalled=unknown')
  t.is(format.firewalled({ dht: { app: { firewalled: 'yes' } } }), 'app.firewalled=unknown')
})

test('format: no terminal control characters from an install', (t) => {
  const dht = { 'a\x1b[2J\x9b1m\n': { firewalled: true } }

  t.is(format.firewalled({ dht }), 'a[2J1m.firewalled=true')
  t.absent(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(format.json({ x: '\x1b\x7f\x9b' })), 'json')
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
  const sample = waitFor(collector, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.sample({ dht: { game: { firewalled: false } } })
  await install.send()
  await sample

  const id = IdEnc.encode(install.key)
  t.is(await repl.run(collector.installs, 'ls inst/'), id + '/')
  t.ok((await repl.run(collector.installs, `cat inst/${id}/latest`)).includes('firewalled'))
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
  const first = waitFor(collector, 'sample', (key, value) => value.n === 1)
  await install.join()
  await install.sample({ n: 1 })
  await install.send()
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

async function createNetwork(t) {
  const testnet = await createTestnet(3)
  const blindPeer = new BlindPeer(await tmp(t), { bootstrap: testnet.bootstrap })
  await blindPeer.listen()

  const collectorKeyPair = crypto.encryptionKeyPair()
  const fields = {
    referrer: crypto.keyPair().publicKey,
    appSecret: crypto.randomBytes(32),
    collectorPublicKey: collectorKeyPair.publicKey,
    blindPeers: [blindPeer.publicKey]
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

  return {
    bootstrap: testnet.bootstrap,
    fields,
    token: Token.encode(fields),
    collectorKeyPair,
    held
  }
}

async function startCollector(t, net, { store = null, ready = true } = {}) {
  if (store === null) {
    store = new Corestore(await tmp(t))
    t.teardown(() => store.close())
  }

  const dht = new DHT({ bootstrap: net.bootstrap })
  const collector = new Collector(store, {
    dht,
    token: net.token,
    collectorSecretKey: net.collectorKeyPair.secretKey
  })

  t.teardown(
    async () => {
      await collector.close()
      await dht.destroy()
    },
    { order: -1 }
  )

  if (ready) await collector.ready()
  return collector
}

// An install as pear-metrics will write it, sent to the blind peer by hand
async function createInstall(t, net) {
  const { referrer, appSecret, collectorPublicKey, blindPeers } = net.fields
  const store = new Corestore(await tmp(t))
  const core = store.get({ name: 'metrics' })
  await core.ready()

  const dht = new DHT({ bootstrap: net.bootstrap })
  const blind = new BlindPeering(dht, store, { blindPeers: blindPeers.map((key) => ({ key })) })

  t.teardown(async () => {
    await blind.close()
    await dht.destroy()
    await store.close()
  })

  const seal = (value) => entry.seal(value, core.key, collectorPublicKey)

  return {
    core,
    key: core.key,
    seal,
    join(secret = appSecret) {
      const proof = entry.createProof(crypto.keyPair(secret), referrer, core.key)
      return core.append(seal({ type: 'join', proof }))
    },
    sample(value) {
      return core.append(seal({ type: 'sample', ...value }))
    },
    send() {
      return blind.addCore(core, { target: referrer, referrer })
    }
  }
}

// Many joined installs that share one store and one connection to the blind peer
async function createInstalls(t, net, count) {
  const { referrer, appSecret, collectorPublicKey, blindPeers } = net.fields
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
    const proof = entry.createProof(crypto.keyPair(appSecret), referrer, core.key)
    await core.append(seal({ type: 'join', proof }))

    installs.push({
      key: core.key,
      sample: (value) => core.append(seal({ type: 'sample', ...value })),
      send: () => blind.addCore(core, { target: referrer, referrer })
    })
  }

  return installs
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
