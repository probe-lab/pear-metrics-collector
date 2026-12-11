// The subcommands of the terminal app. bin.mjs defines them with paparam and
// gives each function the parsed command. A function throws if it cannot
// start. collect prints the errors of the running collector itself.
const fs = require('bare-fs')
const process = require('bare-process')
const os = require('bare-os')
const tty = require('bare-tty')
const { isWindows } = require('which-runtime')
const path = require('bare-path')
const IdEnc = require('hypercore-id-encoding')
const Corestore = require('corestore')
const Token = require('pear-metrics/lib/token')
const pkg = require('./package.json')
const App = require('./app')
const Collector = require('./lib/collector')
const Keys = require('./lib/keys')

const appName = pkg.productName || pkg.name
const isDev = path.basename(Bare.argv[0]) === (isWindows ? 'bare.exe' : 'bare')

let prompting = false

// Creates the keys for a new app, writes its metrics token to pear.json and
// prints its tokens. pear.json is public: the other tokens never go there.
exports.init = async function init({ flags }) {
  const dir = storageDir(flags)
  const file = flags.config || 'pear.json'
  const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}

  // Before the keys are made, so a refused init leaves no keys
  if (config.metrics && config.metrics.token) {
    throw new Error(`${file} already has a metrics token`)
  }
  if (Keys.has(dir)) throw new Error(`${dir} already has keys`)

  const blindPeers = (flags.blindPeer || []).map((key) => IdEnc.decode(key))
  const keys = Keys.create(blindPeers, !flags.public)
  Keys.save(dir, { ...keys, readToken: await createShared(dir, keys.token) })
  console.log(`Keys saved in ${dir}.`)

  config.metrics = { ...config.metrics, token: keys.token }
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
  console.log(`Metrics token saved in ${file}.`)

  printTokens(dir)
}

// Prints the tokens again
exports.tokens = function tokens({ flags }) {
  printTokens(storageDir(flags))
}

// Runs the collector, and its terminal when there is one
exports.collect = async function collect({ flags }) {
  const dir = storageDir(flags)
  const updates = flags.updates
  const port = flags.port === undefined ? null : Number(flags.port)

  if (port !== null && !(Number.isInteger(port) && port > 0 && port < 65536)) {
    throw new Error('--port must be a number from 1 to 65535')
  }

  Keys.load(dir) // fails early if there are no keys

  console.log(`${appName} v${pkg.version}`)
  console.log(`Updates: ${updates === false ? 'disabled' : 'enabled'}`)

  const app = new App({
    dir,
    app: isDev ? null : os.execPath(),
    updates,
    version: pkg.version,
    upgrade: pkg.upgrade,
    name: isWindows ? appName + '.exe' : appName,
    bootstrap: flags.bootstrap || null,
    port,
    maxOutage: flags.maxOutage || null,
    retention: flags.retention || null
  })

  // Commands can be typed in a terminal, but not when the collector runs as a service
  const interactive = tty.isTTY(0) && tty.isTTY(1)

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
    if (interactive) readCommands(app)
  } catch (err) {
    console.error('[app:error]', err)
    await app.close().finally(() => Bare.exit(1))
  }
}

// The storage directory: --storage, or ~/.pear/metrics/<name> with the name
// from package.json in the current folder, the project folder of the app
function storageDir(flags) {
  if (flags.storage) return flags.storage

  const file = path.join(os.cwd(), 'package.json')
  const { name } = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  if (!name) throw new Error('no package.json with a name in this folder: give --storage <dir>')

  return path.join(os.homedir(), '.pear', 'metrics', name)
}

function printTokens(dir) {
  const { token, readToken } = Keys.load(dir)
  const scenario = Token.decode(token).collectorPublicKey === null ? 'public' : 'sealed'

  console.log(`\nScenario: ${scenario}`)
  console.log(`\nMetrics token, goes into the app:\n\n${token}`)
  console.log(`\nRead token, for dashboards:\n\n${readToken}`)
}

// Makes the shared database of a new app and returns its read token. Opens
// the store as workers/main.js does. A running collector has it locked.
async function createShared(dir, token) {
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

function readCommands(app) {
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
