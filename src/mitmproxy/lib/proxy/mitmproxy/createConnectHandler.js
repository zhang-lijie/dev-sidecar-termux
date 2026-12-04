const net = require('node:net')
const URL = require('node:url')
const jsonApi = require('../../../json')
const log = require('../../../utils/util.log.server')
const DnsUtil = require('../../dns')
const dnsLookup = require('./dnsLookup')

const localIP = '127.0.0.1'

function isSslConnect (sslConnectInterceptors, req, cltSocket, head) {
  for (const intercept of sslConnectInterceptors) {
    const ret = intercept(req, cltSocket, head)
    log.debug('当前拦截器返回结果：', ret, `, url: ${req.url}, intercept:`, intercept)
    if (ret == null) {
      continue
    }
    return !(ret === false || ret === 'false')
  }
  return false
}

// create connectHandler function
module.exports = function createConnectHandler (sslConnectInterceptor, middlewares, fakeServerCenter, dnsConfig, compatibleConfig) {
  // return
  const sslConnectInterceptors = []
  sslConnectInterceptors.push(sslConnectInterceptor)
  for (const middleware of middlewares) {
    if (middleware.sslConnectInterceptor) {
      sslConnectInterceptors.push(middleware.sslConnectInterceptor)
    }
  }

  return function connectHandler (req, cltSocket, head, ssl) {
    const url = `${ssl ? 'https' : 'http'}://${req.url}`
    // eslint-disable-next-line node/no-deprecated-api
    let { hostname, port } = URL.parse(url)
    port = Number.parseInt(port)

    if (isSslConnect(sslConnectInterceptors, req, cltSocket, head)) {
      // 需要拦截，代替目标服务器，让客户端连接DS在本地启动的代理服务
      fakeServerCenter.getServerPromise(hostname, port, ssl, compatibleConfig).then((serverObj) => {
        log.info(`----- fakeServer connect: ${localIP}:${serverObj.port} ➜ ${req.url} -----`)
        connect(req, cltSocket, head, localIP, serverObj.port, null, false, hostname)
      }, (e) => {
        log.error(`----- fakeServer getServerPromise error: ${hostname}:${port}, error:`, e)
      }).catch((e) => {
        log.error(`----- fakeServer getServerPromise error: ${hostname}:${port}, error:`, e)
      })
    } else {
      log.info(`不拦截请求，直连目标服务器: ${hostname}:${port}, headers:`, jsonApi.stringify2(req.headers))
      connect(req, cltSocket, head, hostname, port, dnsConfig, true)
    }
  }
}

function connect (req, cltSocket, head, hostname, port, dnsConfig = null, isDirect = false, target = null) {
  // tunneling https
  // log.info('connect:', hostname, port)
  const start = Date.now()
  const isDnsIntercept = {}
  let hostport = `${hostname}:${port}`

  // 用于记录日志
  const connectInfo = isDirect ? hostport : `fakeServer: ${hostport}, target: ${target}`

  try {
    // 客户端的连接事件监听
    cltSocket.on('timeout', () => {
      log.error(`cltSocket timeout: ${connectInfo}`)
    })
    cltSocket.on('error', (e) => {
      log.error(`cltSocket error:   ${connectInfo}, errorMsg: ${e.message}`)
    })
    // 开发过程中，如有需要可以将此参数临时改为true，打印所有事件的日志
    const printDebugLog = process.env.NODE_ENV === 'development' && false
    if (printDebugLog) {
      cltSocket.on('close', (hadError) => {
        log.debug('【cltSocket close】', hadError)
      })
      cltSocket.on('connect', () => {
        log.debug('【cltSocket connect】')
      })
      cltSocket.on('connectionAttempt', (ip, port, family) => {
        log.debug(`【cltSocket connectionAttempt】${ip}:${port}: ${connectInfo}, family:`, family)
      })
      cltSocket.on('connectionAttemptFailed', (ip, port, family) => {
        log.debug(`【cltSocket connectionAttemptFailed】${ip}:${port}: ${connectInfo}, family:`, family)
      })
      cltSocket.on('connectionAttemptTimeout', (ip, port, family) => {
        log.debug(`【cltSocket connectionAttemptTimeout】${ip}:${port}: ${connectInfo}, family:`, family)
      })
      cltSocket.on('data', (_data) => {
        log.debug(`【cltSocket data】${connectInfo}`)
      })
      cltSocket.on('drain', () => {
        log.debug(`【cltSocket drain】${connectInfo}`)
      })
      cltSocket.on('end', () => {
        log.debug(`【cltSocket end】${connectInfo}`)
      })
      // cltSocket.on('lookup', (err, address, family, host) => {
      // })
      cltSocket.on('ready', () => {
        log.debug(`【cltSocket ready】${connectInfo}`)
      })
    }

    // ---------------------------------------------------------------------------------------------------

    // 上游连接超时（毫秒），可用环境变量覆盖：
    //   DSS_CONNECT_TIMEOUT     TCP 建连阶段超时
    //   DSS_TUNNEL_IDLE_TIMEOUT 隧道建好之后仍无数据往来的空闲超时
    // 为什么必须加：换 WiFi 后旧连接会“黑洞化”（TCP 建连成功但对端不再回数据），
    // 而 Node 的 net.connect 并不认 connectTimeout 选项（实测 v26 仍然忽略），
    // 没有超时这些 socket 会一直挂着，几百条就能把 accept 队列塞满，
    // 手机全局代理随之失灵，整机表现为“断网”。
    const CONNECT_TIMEOUT = Number(process.env.DSS_CONNECT_TIMEOUT || 10000)
    const TUNNEL_IDLE_TIMEOUT = Number(process.env.DSS_TUNNEL_IDLE_TIMEOUT || 120000)

    const options = {
      port,
      host: hostname,
      connectTimeout: CONNECT_TIMEOUT,
    }
    if (dnsConfig && dnsConfig.dnsMap) {
      const dnsAndFamily = DnsUtil.getDNSAndFamily(dnsConfig, hostname)
      if (dnsAndFamily) {
        options.lookup = dnsLookup.createLookupFunc(null, dnsAndFamily, 'connect', hostport, port, isDnsIntercept)
        if (dnsAndFamily.family === 6) {
          options.family = 6
          hostport += '(IPv6)'
        }
      }
    }
    // 代理连接事件监听
    let tunnelEstablished = false
    const proxySocket = net.connect(options, () => {
      tunnelEstablished = true
      // 建连成功后换成“隧道空闲超时”
      proxySocket.setTimeout(TUNNEL_IDLE_TIMEOUT)
      if (!isDirect) {
        log.info(`Proxy connect start: ${hostport}`)
      } else {
        log.debug('Direct connect start:', hostport)
      }

      cltSocket.write('HTTP/1.1 200 Connection Established\r\n'
        + 'Proxy-agent: dev-sidecar-standalone\r\n'
        + '\r\n')
      proxySocket.write(head)
      proxySocket.pipe(cltSocket)

      cltSocket.pipe(proxySocket)
    })
    // 建连阶段超时：Node 忽略 connectTimeout 选项，只能显式 setTimeout
    proxySocket.setTimeout(CONNECT_TIMEOUT)
    proxySocket.on('timeout', () => {
      const cost = Date.now() - start
      if (tunnelEstablished) {
        // 隧道已建立，只是空闲超时：直接断开，不能往 TLS 流里塞 HTTP 错误
        const errorMsg = `${isDirect ? '直连' : '代理连接'}隧道空闲超时: ${hostport}, cost: ${cost} ms`
        log.error(errorMsg)
        cltSocket.destroy()
        proxySocket.destroy()
        return
      }
      const errorMsg = `${isDirect ? '直连' : '代理连接'}超时: ${hostport}, cost: ${cost} ms`
      log.error(errorMsg)

      cltSocket.write('HTTP/1.1 408 Proxy connect timeout\r\n'
        + 'Proxy-agent: dev-sidecar-standalone\r\n'
        + '\r\n')
      cltSocket.end()
      cltSocket.destroy()

      if (isDnsIntercept && isDnsIntercept.dns && isDnsIntercept.ip !== isDnsIntercept.hostname) {
        const { dns, ip, hostname } = isDnsIntercept
        dns.count(hostname, ip, true)
        log.error(`记录ip失败次数，用于优选ip！ hostname: ${hostname}, ip: ${ip}, reason: ${errorMsg}, dns: ${dns.dnsName}`)
      }
    })
    proxySocket.on('error', (e) => {
      // 连接失败，可能被GFW拦截，或者服务端拥挤
      const cost = Date.now() - start
      const errorMsg = `${isDirect ? '直连' : '代理连接'}失败: ${hostport}, cost: ${cost} ms, errorMsg: ${e.message}`
      log.error(`${errorMsg}\r\n`, e)

      cltSocket.write(`HTTP/1.1 400 Proxy connect error: ${e.message}\r\n`
        + 'Proxy-agent: dev-sidecar-standalone\r\n'
        + '\r\n')
      cltSocket.end()
      cltSocket.destroy()

      if (isDnsIntercept && isDnsIntercept.dns && isDnsIntercept.ip !== isDnsIntercept.hostname) {
        const { dns, ip, hostname } = isDnsIntercept
        dns.count(hostname, ip, true)
        log.error(`记录ip失败次数，用于优选ip！ hostname: ${hostname}, ip: ${ip}, reason: ${errorMsg}, dns: ${dns.dnsName}`)
      }
    })

    if (printDebugLog) {
      proxySocket.on('close', (hadError) => {
        log.debug('【proxySocket close】', hadError)
      })
      proxySocket.on('connect', () => {
        log.debug('【proxySocket connect】')
      })
      proxySocket.on('connectionAttempt', (ip, port, family) => {
        log.debug(`【proxySocket connectionAttempt】${ip}:${port}, family:`, family)
      })
      proxySocket.on('connectionAttemptFailed', (ip, port, family) => {
        log.debug(`【proxySocket connectionAttemptFailed】${ip}:${port}, family:`, family)
      })
      proxySocket.on('connectionAttemptTimeout', (ip, port, family) => {
        log.debug(`【proxySocket connectionAttemptTimeout】${ip}:${port}, family:`, family)
      })
      proxySocket.on('data', (_data) => {
        log.debug('【proxySocket data】')
      })
      proxySocket.on('drain', () => {
        log.debug('【proxySocket drain】')
      })
      proxySocket.on('end', () => {
        log.debug('【proxySocket end】')
      })
      // proxySocket.on('lookup', (err, address, family, host) => {
      // })
      proxySocket.on('ready', () => {
        log.debug('【proxySocket ready】')
      })
    }

    return proxySocket
  } catch (e) {
    log.error(`${isDirect ? '直连' : '代理连接'}错误: ${hostport}, error:`, e)
  }
}
