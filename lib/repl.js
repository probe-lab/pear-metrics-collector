// The commands of the terminal: look around in a database like in a directory.
const b4a = require('b4a')
const json = require('./json')
const rows = require('./rows')
const Shared = require('./shared')

// Control characters, which could change the terminal. Newline is kept.
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g

const HELP = `ls [path]       list what is under a path, such as: ls inst/
cat <path>      show one row, such as: cat inst/<log key>/latest
rm [-r] <path>  remove one row, or with -r every row under a path
help            show this text`

/**
 * Runs one line and returns the text to print.
 *
 * @param {object|object[]} bees - The database to read: a Hyperbee, or
 *   `installs` of the collector. Several are shown as one, listed in the
 *   order given.
 * @param {string} line
 * @param {object} [opts]
 * @param {function(string[]): Promise} [opts.remove] - Removes rows by key.
 *   Without it, the database is read-only.
 * @param {function(string): Promise<object | null>} [opts.total] - Counts a
 *   total that is not written yet, by its key. Without it, cat shows only
 *   rows.
 * @returns {Promise<string>}
 */
exports.run = async function run(bees, line, { remove = null, total = null } = {}) {
  bees = [].concat(bees)
  const [command, ...args] = line.trim().split(/\s+/)
  const path = args[0] || ''

  if (command === '') return ''
  if (command === 'ls') return await ls(bees, path)
  if (command === 'cat') return path === '' ? 'usage: cat <path>' : await cat(bees, path, total)
  if (command === 'rm') return await rm(bees, args, remove)
  if (command === 'help') return HELP
  return `unknown command: ${command} (try help)`
}

async function ls(bees, path) {
  const dir = toDir(path)
  const names = new Set()

  for (const bee of bees) {
    for await (const { key } of bee.createReadStream(range(dir))) {
      const name = b4a.toString(key).slice(dir.length)
      const end = name.indexOf('/')
      names.add(end === -1 ? name : name.slice(0, end + 1))
    }
  }

  return names.size === 0 ? '(empty)' : [...names].join('\n')
}

async function cat(bees, path, total) {
  const isTotal = rows.isTotal(path)
  let node = null
  for (const bee of bees) {
    node = await bee.get(b4a.from(path))
    if (node !== null) break
  }

  // A total is shown without its count. One that is not written yet is
  // counted.
  let value = null
  if (node === null) value = isTotal && total !== null ? await total(path) : null
  else value = isTotal ? Shared.value(node.value) : json.decode(node.value)
  if (value === null) return `not found: ${path}`

  // Installs can send anything, so the text is cleaned for the terminal
  return JSON.stringify(value, null, 2).replace(CONTROL, '')
}

async function rm(bees, args, remove) {
  const recursive = args[0] === '-r'
  const path = args[recursive ? 1 : 0] || ''
  if (path === '') return 'usage: rm [-r] <path>'
  if (remove === null) return 'this database is read-only'

  const keys = new Set()

  for (const bee of bees) {
    if ((await bee.get(b4a.from(path))) !== null) keys.add(path)

    for await (const { key } of bee.createReadStream(range(toDir(path)))) {
      if (!recursive) return `${path} has rows under it (use rm -r)`
      keys.add(b4a.toString(key))
    }
  }

  if (keys.size === 0) return `not found: ${path}`
  await remove([...keys])
  return `removed ${keys.size} ${keys.size === 1 ? 'row' : 'rows'}`
}

function toDir(path) {
  return path === '' || path.endsWith('/') ? path : path + '/'
}

function range(dir) {
  return dir === '' ? {} : rows.under(dir)
}
