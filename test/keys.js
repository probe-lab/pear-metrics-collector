const test = require('brittle')
const tmp = require('test-tmp')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const entry = require('pear-metrics/lib/entry')
const Token = require('pear-metrics/lib/token')
const Keys = require('../lib/keys')
const { createKeys } = require('./helpers')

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

test('keys: load without keys says to run init', async (t) => {
  const dir = await tmp(t)

  t.exception(() => Keys.load(dir), /run init first/)
})

test('keys: create makes a token with no blind peer', (t) => {
  const { token } = Keys.create([])

  t.alike(Token.decode(token).blindPeers, [])
})
