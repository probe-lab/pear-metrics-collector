const PearRuntime = require('pear-runtime') // pear-runtime on desktop; pear-mobile on mobile
const Hyperswarm = require('hyperswarm')
const Corestore = require('corestore')
const goodbye = require('graceful-goodbye')
const FramedStream = require('framed-stream')
const path = require('bare-path')
const dir = require('bare-storage')
const { isBareKit } = require('which-runtime')
const IdEnc = require('hypercore-id-encoding')
const Collector = require('../lib/collector')
const Keys = require('../lib/keys')
const repl = require('../lib/repl')

// mobile doesn't have the executable path (argv[0])
// and the worker entry path (argv[1]) in the workers argv‘s
// ... to reuse the same worker in all platforms this logic is needed
const argv = (index) => Bare.argv[index + (isBareKit ? 0 : 2)]

const updaterConfig = {
  updates: argv(0) !== 'false',
  version: argv(1),
  upgrade: argv(2),
  name: argv(3),
  dir: argv(4) || dir.persistent(), // argv[4] is undefined in mobile
  app: argv(5) // argv[5] is undefined in mobile
}

const bootstrap = argv(6) ? argv(6).split(',') : undefined
const maxOutage = argv(7) ? Number(argv(7)) * 60_000 : undefined // minutes
const retention = argv(8) ? Number(argv(8)) * 24 * 60 * 60_000 : undefined // days
const port = argv(9) ? Number(argv(9)) : undefined // of the DHT node, random without it

const pipe = new FramedStream(Bare.IPC)
const store = new Corestore(path.join(updaterConfig.dir, 'pear-runtime', 'corestore'))
// No limit on peers: the connections from installs and readers count too, and
// at the limit the swarm does not connect to another collector again
const swarm = new Hyperswarm({ bootstrap, port, maxPeers: Infinity })
const pear = new PearRuntime({ ...updaterConfig, swarm, store })

pear.updater.on('error', (err) => pipe.write('updater-error ' + err.message))

if (updaterConfig.updates !== false) {
  swarm.on('connection', (connection) => store.replicate(connection))
  swarm.join(pear.updater.drive.core.discoveryKey, {
    client: true,
    server: false
  })
}

// An append on the app's drive doesn't check for an update straight away: the
// updater defers it by a random delay of up to an hour (see PearRuntimeUpdater)
// so that a released fleet doesn't hit the seeder all at once. Forward the
// delay so the app can say it is waiting rather than look inert — without it,
// a staged update is indistinguishable from a broken updater for up to an hour.
pear.updater.on('update-scheduled', (delay) => pipe.write('update-scheduled ' + delay))
pear.updater.on('updating', () => pipe.write('updating'))
pear.updater.on('updated', () => pipe.write('updated'))
pear.on('minver-required', () => pipe.write('minver-required')) // for mobile store update notification

// Not in the store of the updater: with updates on, that one is replicated
// with each connection of the swarm
const collectorStore = new Corestore(path.join(updaterConfig.dir, 'app-storage'))
const { token, collectorSecretKey, readToken } = Keys.load(updaterConfig.dir)
const collector = new Collector(collectorStore, {
  swarm,
  token,
  collectorSecretKey,
  readToken,
  maxOutage,
  retention
})

collector.on('accept', (key) => pipe.write('accepted ' + IdEnc.encode(key)))
collector.on('reject', (key) => pipe.write('rejected ' + IdEnc.encode(key)))
collector.on('sample', (key) => pipe.write('sample ' + IdEnc.encode(key)))
collector.on('skip', (key, reason) => pipe.write(`skipped ${IdEnc.encode(key)}: ${reason}`))
start().catch((err) => pipe.write('collector-error ' + err.message))

goodbye(async () => {
  await collector.close()
  await swarm.destroy()
  await pear.close()
  await store.close()
  await collectorStore.close()
})

pipe.on('data', async (data) => {
  const message = data.toString()
  if (message.startsWith('repl ')) {
    const reply = await repl
      .run([collector.shared.bee, collector.installs], message.slice('repl '.length), {
        remove: (keys) => collector.remove(keys),
        total: (key) => collector.total(key)
      })
      .catch((err) => {
        return 'error: ' + err.message
      })
    pipe.write('repl ' + reply)
    return
  }

  if (message !== 'pear:applyUpdate') {
    pipe.write('unknown-message ' + message)
    return
  }

  try {
    await pear.ready()
    await pear.updater.applyUpdate()
    pipe.write('pear:updateApplied')
  } catch (err) {
    pipe.write('pear:updateFailed ' + err.message)
  }
})

async function start() {
  const { dht } = swarm

  // When the port is not free, the DHT node takes another one, and a
  // firewall rule for the port does not match then
  await dht.bind()
  const bound = dht.localAddress().port
  if (port && bound !== port) {
    pipe.write(`fatal UDP port ${port} is not free`)
    return
  }

  pipe.write('Collector started, waiting for installs')
  await collector.ready()

  // Says if peers reach the DHT node without a hole punch. The first check
  // is at the end of the bootstrap. The node checks again later, and when
  // its address changes.
  let last = null
  const report = () => {
    const address = dht.remoteAddress()
    const line =
      address === null
        ? `DHT node on UDP port ${bound}: firewalled, peers connect with a hole punch`
        : `DHT node ${address.host}:${address.port}: public, peers connect directly`
    if (line !== last) pipe.write(line)
    last = line
  }

  await dht.fullyBootstrapped()
  report()
  dht.on('persistent', report)
  dht.on('nat-update', report)
}
