// 简单的日志控制台输出，不依赖 log4js
const dateUtil = require('./util.date')

function prefix (level) {
  return `[${dateUtil.now()}][${level}]`
}

// DSS_LOG_LEVEL: 只输出 >= 该级别的日志，默认全输出（与原版行为一致）。
// 可选值: debug(默认) < info < warn < error
// 用途: 后台守护进程每请求打好几行 DEBUG/INFO，日志一天涨几十 MB，
//       设 warn 后只保留 WARN/ERROR（dss-local 默认即设此值）。
const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 }
const configured = String(process.env.DSS_LOG_LEVEL || 'debug').toLowerCase()
const threshold = LEVELS[configured] != null ? LEVELS[configured] : LEVELS.debug

function emit (level, method, args) {
  if (LEVELS[level] >= threshold) {
    console[method](prefix(level.toUpperCase()), ...args)
  }
}

module.exports = {
  debug (...args) { emit('debug', 'debug', args) },
  info (...args) { emit('info', 'info', args) },
  warn (...args) { emit('warn', 'warn', args) },
  error (...args) { emit('error', 'error', args) },
}
