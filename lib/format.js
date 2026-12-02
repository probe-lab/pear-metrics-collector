// Turns what installs send into text for the terminal. Anyone with the app
// token can send anything, so nothing here trusts the shape or the content.

// Control characters, which could change the terminal. Newline is kept.
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g

/**
 * The firewalled flag of each DHT node in a sample, on one line.
 */
exports.firewalled = function firewalled(sample) {
  const dht = isObject(sample) && isObject(sample.dht) ? sample.dht : {}

  const flags = Object.entries(dht).map(([name, node]) => {
    const known = isObject(node) && typeof node.firewalled === 'boolean'
    return `${name}.firewalled=${known ? node.firewalled : 'unknown'}`
  })

  return clean(flags.join(' ')).replaceAll('\n', '')
}

/**
 * A value as indented JSON.
 */
exports.json = function json(value) {
  return clean(JSON.stringify(value, null, 2))
}

function clean(text) {
  return text.replace(CONTROL, '')
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
