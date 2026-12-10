import { command, flag, summary } from 'paparam'
import { persistent } from 'bare-storage'
import process from 'bare-process'
import os from 'bare-os'
import tty from 'bare-tty'
import { isWindows } from 'which-runtime'
import path from 'bare-path'
import IdEnc from 'hypercore-id-encoding'
import Corestore from 'corestore'
import pkg from './package.json'
import App from './app.js'
import Collector from './lib/collector.js'
import Keys from './lib/keys.js'
import Token from 'pear-metrics/lib/token.js'

const appName = pkg.productName || pkg.name
const isDev = path.basename(Bare.argv[0]) === (isWindows ? 'bare.exe' : 'bare')

const cmd = command(
  appName,
  summary(pkg.description),
  flag('--storage <dir>', 'custom storage directory'),
  flag('--no-updates', 'disable OTA updates for this run'),
  flag('--init', 'create the keys for a new app and print its tokens'),
  flag('--public', 'with --init: everyone with the metrics token can read the samples'),
  flag('--tokens', 'print the tokens again'),
  flag('--blind-peer <key>', 'blind peer key for --init, can be given more than once').multiple(),
  flag('--bootstrap <nodes>', 'DHT bootstrap nodes as host:port,host:port (for a test network)'),
  flag('--port <port>', 'UDP port of the DHT node, to open it in a firewall (default: random)'),
  flag('--max-outage <minutes>', 'missed samples are read after an outage up to this (default 60)'),
  flag('--retention <days>', 'entries of install logs are kept for this time (default 7)')
)

cmd.parse(Bare.argv.slice(isDev ? 2 : 1))
if (cmd.flags.help) Bare.exit()

const updates = cmd.flags.updates
const storage = cmd.flags.storage || (isDev ? null : path.join(persistent(), appName))
const dir = storage || path.join(os.tmpdir(), 'pear', appName)
const port = cmd.flags.port === undefined ? null : Number(cmd.flags.port)

try {
  if (port !== null && !(Number.isInteger(port) && port > 0 && port < 65536)) {
    throw new Error('--port must be a number from 1 to 65535')
  }

  if (cmd.flags.init) {
    if (Keys.has(dir)) throw new Error(`${dir} already has keys`)

    const blindPeers = (cmd.flags.blindPeer || []).map((key) => IdEnc.decode(key))
    const keys = Keys.create(blindPeers, !cmd.flags.public)
    Keys.save(dir, { ...keys, readToken: await createShared(keys.token) })
    console.log(`Keys saved in ${dir}.`)
  }

  const { token, readToken } = Keys.load(dir) // fails early if there are no keys

  if (cmd.flags.init || cmd.flags.tokens) {
    const scenario = Token.decode(token).collectorPublicKey === null ? 'public' : 'sealed'
    console.log(`\nScenario: ${scenario}`)
    console.log(`\nMetrics token, goes into the app:\n\n${token}`)
    console.log(`\nRead token, for dashboards:\n\n${readToken}`)
    Bare.exit()
  }
} catch (err) {
  console.error('[app:error]', err.message)
  Bare.exit(1)
}

console.log(`${appName} v${pkg.version}`)
console.log(`Updates: ${updates === false ? 'disabled' : 'enabled'}`)

const app = new App({
  dir,
  app: isDev ? null : os.execPath(),
  updates,
  version: pkg.version,
  upgrade: pkg.upgrade,
  name: isWindows ? appName + '.exe' : appName,
  bootstrap: cmd.flags.bootstrap || null,
  port,
  maxOutage: cmd.flags.maxOutage || null,
  retention: cmd.flags.retention || null
})

// Commands can be typed in a terminal, but not when the collector runs as a service
const interactive = tty.isTTY(0) && tty.isTTY(1)
let prompting = false

app.on('message', (message) => print(() => console.log(message)))
app.on('reply', (reply) => print(() => reply && console.log(reply)))
app.on('updating', () => print(() => console.log('[updater] getting new update')))
app.on('updating-delta', (delta) => print(() => console.log('[updater]', delta)))
app.on('updated', () => print(() => console.log('[updater] update complete... applying')))
app.on('update-applied', () =>
  print(() => console.log('[updater] applied update, restart to run latest version'))
)
app.on('error', (err) => print(() => console.error('[app:error]', err)))
// The collector cannot run, such as with a port that is not free
app.on('fatal', (err) => {
  print(() => console.error('[app:error]', err.message))
  app.exit(1)
})

process.on('SIGHUP', () => app.exit(129))
process.on('SIGINT', () => app.exit(130))
process.on('SIGQUIT', () => app.exit(131))
process.on('SIGTERM', () => app.exit(143))

try {
  await app.ready()
  console.log('\nCLI ready. Press Ctrl+C to stop.\n')
  if (interactive) readCommands()
} catch (err) {
  console.error('[app:error]', err)
  await app.close().finally(() => Bare.exit(1))
}

// Makes the shared database of a new app and returns its read token. Opens
// the store as workers/main.js does. A running collector has it locked.
async function createShared(token) {
  const store = new Corestore(path.join(dir, 'app-storage'))

  try {
    return await Collector.readToken(store, token)
  } catch (err) {
    throw new Error(`cannot open the storage, stop the collector first (${err.message})`)
  } finally {
    await store.close().catch(() => {})
  }
}

// Prints above the prompt. A half-typed line is hidden by this, but not lost.
function print(write) {
  if (prompting) process.stdout.write('\r\x1b[K')
  write()
  if (prompting) process.stdout.write('> ')
}

function readCommands() {
  let rest = ''

  process.stdin.on('data', (data) => {
    const lines = (rest + data.toString()).split('\n')
    rest = lines.pop()
    for (const line of lines) app.command(line)
  })
  process.stdin.on('end', () => (prompting = false)) // Ctrl+D: the collector goes on
  app.on('close', () => {
    prompting = false
    process.stdin.destroy()
  })

  console.log('Type help for commands.')
  prompting = true
  process.stdout.write('> ')
}
