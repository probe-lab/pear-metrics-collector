// The values of the rows are JSON, in the local database and in the shared
// database. Every reader builds the rows of the shared database from the same
// entries, so these functions must give the same result forever.
const b4a = require('b4a')

/**
 * @param {any} value - A JSON value.
 * @returns {Buffer} The value of a row.
 */
exports.encode = function encode(value) {
  return b4a.from(JSON.stringify(value))
}

/**
 * @param {Buffer} buffer - The value of a row.
 * @returns {any} A JSON value.
 * @throws If the buffer is not JSON.
 */
exports.decode = function decode(buffer) {
  return JSON.parse(b4a.toString(buffer))
}

/** True for a JSON object: not null, and not an array. */
exports.isObject = function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
