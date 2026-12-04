const { LRUCache } = require('lru-cache')
const log = require('../../utils/util.log.server')

const cacheSize = 1024

class ChoiceCache {
  constructor () {
    this.cache = new LRUCache({
      maxSize: cacheSize,
      sizeCalculation: () => {
        return 1
      },
    })
  }

  get (key) {
    return this.cache.get(key)
  }

  getOrCreate (key, backupList) {
    log.info('get counter:', key)
    let item = this.cache.get(key)
    if (item == null) {
      item = new DynamicChoice(key)
      item.setBackupList(backupList)
      this.cache.set(key, item)
    }
    return item
  }
}

class DynamicChoice {
  constructor (key) {
    this.key = key
    this.countMap = {} /* ip -> count { value, total, error, keepErrorCount, successRate }  */
    this.value = null // 当前使用的host
    this.backupList = [] // 备选host列表
    this.createTime = new Date()
  }

  doRank () {
    // 将count里面根据成功率排序
    const countList = []
    for (const key in this.countMap) {
      countList.push(this.countMap[key])
    }

    // 将countList根据成功率排序
    countList.sort((a, b) => {
      return b.successRate - a.successRate
    })

    // 排除 key 自身：预设IP 全失败时 ipList 会 push(hostname) 进来，
    // hostname 作为“IP”参与选举会让 lookup 退化成系统 DNS（x.com 被墙 -> ENOTFOUND）。
    const ranked = countList.filter(item => item.value !== this.key)

    log.info('Do rank:', JSON.stringify(countList))

    const newBackupList = ranked.map(item => item.value)
    this.setBackupList(newBackupList)
  }

  /**
   * 设置新的backup列表
   * @param newBackupList 新的backupList
   */
  setBackupList (newBackupList) {
    // 备选里不要放 key 自身（DNS 场景会 push(hostname)），否则会选到 hostname -> 系统 DNS
    this.backupList = [...newBackupList].filter(v => v !== this.key)
    let defaultTotal = newBackupList.length
    for (const ip of newBackupList) {
      if (!this.countMap[ip]) {
        this.countMap[ip] = { value: ip, total: defaultTotal, error: 0, keepErrorCount: 0, successRate: 0.5 }
        defaultTotal--
      }
    }
    this.value = this.backupList.shift()
    this.doCount(this.value, false)
  }

  countStart (value) {
    this.doCount(value, false)
  }

  /**
   * 换下一个
   * @param count 计数器
   */
  changeNext (count) {
    log.info('切换backup', count, this.backupList)
    count.keepErrorCount = 0 // 清空连续失败
    count.total = 0
    count.error = 0

    const valueBackup = this.value
    this.backupList = this.backupList.filter(v => v !== this.key)
    if (this.backupList.length > 0) {
      this.value = this.backupList.shift()
      log.info(`切换backup完成: ${this.key}, ip: ${valueBackup} ➜ ${this.value}, this:`, this)
    } else {
      // 所有备选都失败过：重置计数后重新开始。
      // 不能直接置 null：预设 IP 全部被标记失败后，lookup 会退化成 hostname，
      // 而 x.com 这类被墙域名走系统 DNS 只会得到 ENOTFOUND，且不会自愈。
      log.info(`切换backup完成: ${this.key}, backupList为空，重置计数后重新开始. this:`, this)
      for (const k in this.countMap) {
        const c = this.countMap[k]
        c.total = 0
        c.error = 0
        c.keepErrorCount = 0
        c.successRate = 0.5
      }
      this.doRank()
    }
  }

  /**
   * 记录使用次数或错误次数
   * @param ip
   * @param isError
   */
  doCount (ip, isError) {
    let count = this.countMap[ip]
    if (count == null) {
      count = this.countMap[ip] = { value: ip, total: 5, error: 0, keepErrorCount: 0, successRate: 1 }
    }

    if (isError) {
      count.error++ // 失败次数+1
      count.keepErrorCount++ // 累计连续失败次数+1
    }
    count.total++ // 总次数+1

    // 计算成功率
    count.successRate = 1.0 - (count.error / count.total)

    // 判断是否需要切换下一个
    if (isError && this.value === ip) {
      if (count.keepErrorCount >= 3) {
        // 连续错误3次，切换下一个
        this.changeNext(count)
      } else if (count.successRate < 0.4) {
        // 成功率小于40%,切换下一个
        this.changeNext(count)
      }
    }
  }
}

module.exports = {
  DynamicChoice,
  ChoiceCache,
}
