const test = require('brittle')
const tmp = require('test-tmp')
const fs = require('bare-fs')
const path = require('bare-path')
const Keys = require('../lib/keys')
const { init } = require('../cmd')

test('cmd: init writes the metrics token to pear.json', async (t) => {
  const dir = await tmp(t)
  const file = path.join(dir, 'pear.json')
  const storage = path.join(dir, 'storage')
  const multisig = { publicKeys: ['a', 'b'], namespace: 'test/app', quorum: 2 }
  fs.writeFileSync(file, JSON.stringify({ multisig }, null, 2) + '\n')

  await init({ flags: { storage, config: file } })

  const { token } = Keys.load(storage)
  const text = fs.readFileSync(file, 'utf8')
  t.alike(JSON.parse(text), { multisig, metrics: { token } })
  t.ok(text.endsWith('}\n'), 'ends with a newline')
})

test('cmd: init makes pear.json with only the metrics section', async (t) => {
  const dir = await tmp(t)
  const file = path.join(dir, 'pear.json')
  const storage = path.join(dir, 'storage')

  await init({ flags: { storage, config: file } })

  const { token } = Keys.load(storage)
  t.alike(JSON.parse(fs.readFileSync(file, 'utf8')), { metrics: { token } })
})

test('cmd: init refuses a pear.json with a metrics token and makes no keys', async (t) => {
  const dir = await tmp(t)
  const file = path.join(dir, 'pear.json')
  const storage = path.join(dir, 'storage')
  const text = JSON.stringify({ metrics: { token: 'old' } }, null, 2) + '\n'
  fs.writeFileSync(file, text)

  await t.exception(
    init({ flags: { storage, config: file } }),
    new RegExp(`${file} already has a metrics token`)
  )

  t.is(fs.readFileSync(file, 'utf8'), text, 'file not changed')
  t.absent(Keys.has(storage), 'no keys')
})
