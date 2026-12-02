const b4a = require('b4a')

// Range of every key under a path that ends with a slash
module.exports = function under(dir) {
  return { gte: b4a.from(dir), lt: b4a.concat([b4a.from(dir), b4a.from([0xff])]) }
}
