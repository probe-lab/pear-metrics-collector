const test = require('brittle')
const b4a = require('b4a')
const IdEnc = require('hypercore-id-encoding')
const repl = require('../lib/repl')
const {
  sample,
  createBee,
  createNetwork,
  startCollector,
  createInstall,
  waitFor
} = require('./helpers')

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

test('repl: several databases as one', async (t) => {
  const first = await createBee(t, { 'agg/a': 1, 'both/x': 1 })
  const second = await createBee(t, { 'inst/aaa/info': 2, 'both/x': 2, 'both/y': 2 })
  const remove = async (keys) => {
    for (const bee of [first, second]) {
      const batch = bee.write()
      for (const key of keys) batch.tryDelete(b4a.from(key))
      await batch.flush()
    }
  }
  const run = (line) => repl.run([first, second], line, { remove })

  t.is(await run('ls'), 'agg/\nboth/\ninst/')
  t.is(await run('ls both'), 'x\ny', 'a row in both shows once')
  t.is(await run('cat inst/aaa/info'), '2')
  t.is(await run('cat both/x'), '1', 'the first database wins')
  t.is(await run('cat zzz'), 'not found: zzz')
  t.is(await run('rm both'), 'both has rows under it (use rm -r)')
  t.is(await run('rm -r both'), 'removed 2 rows', 'a row in both counts once')
  t.is(await run('ls'), 'agg/\ninst/')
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
  const accepted = waitFor(collector, 'accept', (key) => b4a.equals(key, install.key))
  const sample = waitFor(collector, 'sample', (key) => b4a.equals(key, install.key))
  await install.join()
  await install.send()
  await accepted
  await install.sample({ dht: { game: { firewalled: false } } })
  await sample

  const id = IdEnc.encode(install.key)
  t.is(await repl.run(collector.installs, 'ls inst/'), id + '/')
  t.ok((await repl.run(collector.installs, `cat inst/${id}/latest`)).includes('firewalled'))
})

test('repl: cat prints no control characters from an install', async (t) => {
  const bee = await createBee(t, { 'inst/aaa/latest': { value: 'a\x1b[2J\x7f\x9b1mb' } })

  t.is(await repl.run(bee, 'cat inst/aaa/latest'), '{\n  "value": "a\\u001b[2J1mb"\n}')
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
