// The read token: everything a dashboard needs to read the collector's shared
// database, as one z32 string. Built like the metrics token in pear-metrics,
// with a type number first.
const c = require('compact-encoding')
const z32 = require('z32')

// Metrics tokens start with their version, a small number, so neither token
// decodes as the other
const TYPE = 114 // r
const VERSION = 1

const BlindPeers = c.array(c.fixed32)

const ReadToken = {
  preencode(state, t) {
    c.uint.preencode(state, TYPE)
    c.uint.preencode(state, VERSION)
    c.fixed32.preencode(state, t.key)
    c.fixed32.preencode(state, t.encryptionKey)
    BlindPeers.preencode(state, t.blindPeers)
  },
  encode(state, t) {
    c.uint.encode(state, TYPE)
    c.uint.encode(state, VERSION)
    c.fixed32.encode(state, t.key)
    c.fixed32.encode(state, t.encryptionKey)
    BlindPeers.encode(state, t.blindPeers)
  },
  decode(state) {
    if (c.uint.decode(state) !== TYPE) throw new Error('not a read token')
    if (c.uint.decode(state) !== VERSION) throw new Error('unknown version')

    return {
      key: c.fixed32.decode(state),
      encryptionKey: c.fixed32.decode(state),
      blindPeers: BlindPeers.decode(state)
    }
  }
}

/**
 * Encodes the read token.
 *
 * @param {object} fields
 * @param {Buffer} fields.key - Key of the shared database.
 * @param {Buffer} fields.encryptionKey - The key that decrypts the shared
 *   database.
 * @param {Buffer[]} fields.blindPeers - Keys of the blind peers that hold the
 *   shared database.
 * @returns {string} The token as one z32 string.
 * @throws If a key is not 32 bytes.
 */
exports.encode = function encode(fields) {
  return z32.encode(c.encode(ReadToken, fields))
}

/**
 * Decodes a read token.
 *
 * @param {string} token - The token from `encode`.
 * @returns {{ key: Buffer, encryptionKey: Buffer, blindPeers: Buffer[] }} The
 *   fields given to `encode`.
 * @throws If the input is not a valid read token of this version.
 */
exports.decode = function decode(token) {
  if (typeof token !== 'string') throw new Error('invalid token: not a string')

  try {
    const buffer = z32.decode(token)
    const state = c.state(0, buffer.byteLength, buffer)
    const fields = ReadToken.decode(state)

    if (state.start !== state.end) throw new Error('extra bytes at the end')

    return fields
  } catch (err) {
    throw new Error('invalid token: ' + err.message)
  }
}
