import { command, flag, summary, bail } from 'paparam'
import { isWindows } from 'which-runtime'
import path from 'bare-path'
import pkg from './package.json'
import { init, tokens, collect } from './cmd.js'

const appName = pkg.productName || pkg.name
const isDev = path.basename(Bare.argv[0]) === (isWindows ? 'bare.exe' : 'bare')

const cmd = command(
  appName,
  summary(pkg.description),
  command(
    'init',
    summary(
      'Create the keys for a new app, write its metrics token to pear.json, print its tokens'
    ),
    flag('--storage <dir>', 'storage directory (default: ~/.pear/metrics/<name>)'),
    flag('--config <path>', 'pear.json to write the metrics token to (default: ./pear.json)'),
    flag('--public', 'everyone with the metrics token can read the samples'),
    flag('--blind-peer <key>', 'blind peer key, can be given more than once').multiple(),
    init
  ),
  command(
    'tokens',
    summary('Print the tokens again'),
    flag('--storage <dir>', 'storage directory (default: ~/.pear/metrics/<name>)'),
    tokens
  ),
  command(
    'collect',
    summary('Run the collector'),
    flag('--storage <dir>', 'storage directory (default: ~/.pear/metrics/<name>)'),
    flag('--no-updates', 'disable OTA updates for this run'),
    flag('--bootstrap <nodes>', 'DHT bootstrap nodes as host:port,host:port (for a test network)'),
    flag('--port <port>', 'UDP port of the DHT node, to open it in a firewall (default: random)'),
    flag(
      '--max-outage <minutes>',
      'missed samples are read after an outage up to this (default 60)'
    ),
    flag('--retention <days>', 'entries of install logs are kept for this time (default 7)'),
    collect
  ),
  // Prints the error without a stack, such as for an unknown flag or no keys
  bail(({ reason, flag, arg, err }) => {
    const detail = flag ? ': --' + flag.name : arg ? ': ' + arg.value : ''
    console.error('[app:error]', err ? err.message : reason + detail)
    Bare.exit(1)
  }),
  () => console.log(cmd.help())
)

cmd.parse(Bare.argv.slice(isDev ? 2 : 1))
