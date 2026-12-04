#!/data/data/com.termux/files/usr/bin/bash
# net-guard —— 手机网络的看门狗（Termux 侧）
#
# 手机全局代理指向 127.0.0.1:31180（Termux 里的 dev-sidecar），
# 所以 Termux 一挂 / dss 一挂 = 整机断网。这个脚本负责自愈：
#
#  1) dss 进程或端口没了        -> 自动拉起
#  2) WiFi 换了（wlan0 IP 变了） -> 重启 dss：
#        旧 socket 池里的连接已被对端 FIN 掉（ECONNRESET / write EPIPE 的来源），
#        且"预设IP优选"是按旧网络测速选出来的，换网后大概率不可用
#  3) PAC 服务(31190) 挂了        -> 拉起（Android 拉不到 PAC 会清掉 global_proxy_pac_url）
#  4) 手机全局代理被系统清掉      -> 用 px(rish/adb) 写回 127.0.0.1:31180
#  5) wake lock 丢失              -> 重新获取，避免 Android 回收 Termux
#
# 用法：net-guard.sh [once|loop]，默认 loop
set -u
HOME_DIR="$HOME"
LOG="$HOME_DIR/net-guard.log"
HTTP_PORT=31180
PAC_PORT=31190
# dss-local stop 会写这个文件，表示“人工停止”，看门狗不要自动拉起
PAUSE_FILE="$HOME_DIR/.dev-sidecar/.paused"
INTERVAL=${NET_GUARD_INTERVAL:-10}
PX="$HOME_DIR/bin/px"

# 功能探测用的 curl。端口在监听 != 代理还能用：
# 之前遇到过 dev-sidecar 进程假死（accept 队列塞满、几百条 CLOSE_WAIT 残留），
# 端口照常 LISTEN，但手机所有 App 都连不上代理，整机表现为“断网”。
# 所以除了探活，还要真的发一个请求走代理。
CURL_BIN="${CURL_BIN:-/data/data/com.termux/files/usr/bin/curl}"
# 探测地址：华为 204 探测接口，响应极小（204）、国内直连稳定。
# 用逗号分隔多个地址，任一成功即算通过，避免单个探测点抽风就误重启 dss。
if [ -n "${NET_GUARD_PROBE_URL:-}" ]; then
  PROBE_URLS="$NET_GUARD_PROBE_URL"
else
  PROBE_URLS="http://connectivitycheck.platform.hicloud.com/generate_204,http://connectivitycheck.cbg-app.huawei.com/generate_204"
fi
# 每几轮探测一次（INTERVAL=10s 时约 30s 一次）
PROBE_EVERY="${NET_GUARD_PROBE_EVERY:-3}"
probe_tick=0

log() { echo "[$(date '+%F %T')] $*" >>"$LOG"; }

_alive() { timeout 1 bash -c "cat < /dev/null > /dev/tcp/127.0.0.1/$1" 2>/dev/null; }

# 当前 wlan0 IP（换网检测的唯一依据）
wlan_ip() {
  ifconfig wlan0 2>/dev/null | awk '/inet /{print $2; exit}'
}

dss_pid() {
  python3 -c "import json;print(json.load(open('$HOME_DIR/.dev-sidecar/dev-sidecar.pid'))['pid'])" 2>/dev/null
}

dss_alive() {
  local pid; pid=$(dss_pid)
  # runas_app 域启动的进程 Termux 看不到 /proc/$pid，此时以端口为准
  if [ -n "${pid:-}" ] && [ -d "/proc/$pid" ] 2>/dev/null; then
    return 0
  fi
  _alive "$HTTP_PORT"
}

start_pac() {
  mkdir -p "$HOME_DIR/pac"
  nohup python3 -m http.server "$PAC_PORT" --bind 127.0.0.1 --directory "$HOME_DIR/pac" \
    >>"$HOME_DIR/pac.log" 2>&1 &
  log "PAC 服务已拉起 :$PAC_PORT"
}

# 手机端代理设置自愈（失败不影响其它功能）
fix_phone_proxy() {
  [ -x "$PX" ] || return 0
  local cur pac
  # PAC 分流模式: PAC URL 已设置时, http_proxy 必须保持 :0 (否则全局代理优先于 PAC)
  pac=$(timeout 20 "$PX" shell 'settings get global global_proxy_pac_url' 2>/dev/null | tr -d '\r\n')
  if [ -n "$pac" ] && [ "$pac" != "null" ] && [ "$pac" != "" ]; then
    cur=$(timeout 20 "$PX" shell 'settings get global http_proxy' 2>/dev/null | tr -d '\r\n')
    if [ "$cur" != ":0" ]; then
      log "PAC 模式下 http_proxy 异常: '$cur' -> :0"
      timeout 20 "$PX" shell "settings put global http_proxy :0" >/dev/null 2>&1
    fi
    return 0
  fi
  # 全局代理模式
  cur=$(timeout 20 "$PX" shell 'settings get global http_proxy' 2>/dev/null | tr -d '\r\n')
  [ "$cur" = "127.0.0.1:$HTTP_PORT" ] && return 0
  log "手机全局代理异常: '$cur' -> 重新写入 127.0.0.1:$HTTP_PORT"
  timeout 20 "$PX" shell "settings put global http_proxy 127.0.0.1:$HTTP_PORT" >/dev/null 2>&1
  timeout 20 "$PX" shell "settings put global global_http_proxy_host 127.0.0.1" >/dev/null 2>&1
  timeout 20 "$PX" shell "settings put global global_http_proxy_port $HTTP_PORT" >/dev/null 2>&1
}

# 手机 PAC 指向自检
check_pac_url() {
  [ -x "$PX" ] || return 0
  local u
  u=$(timeout 20 "$PX" shell 'settings get global global_proxy_pac_url' 2>/dev/null | tr -d '\r\n')
  if [ -n "$u" ] && [ "$u" != "null" ] && [ "$u" != "http://127.0.0.1:$PAC_PORT/proxy.pac" ]; then
    log "PAC 地址异常: '$u' -> 写回"
    timeout 20 "$PX" shell "settings put global global_proxy_pac_url http://127.0.0.1:$PAC_PORT/proxy.pac" >/dev/null 2>&1
  fi
}

# 代理功能探测：真的发一个 HTTP 请求走代理。
# 代理假死（不再 accept 新连接）时这里会超时失败。
proxy_probe() {
  [ -x "$CURL_BIN" ] || return 0
  local u
  for u in $(echo "$PROBE_URLS" | tr ',' ' '); do
    if timeout 12 "$CURL_BIN" -sS -o /dev/null -f \
        -x "http://127.0.0.1:$HTTP_PORT" --max-time 10 "$u" >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

run_once() {
  # 人工 stop 后不要自动拉起
  if [ -f "$PAUSE_FILE" ]; then
    termux-wake-lock >/dev/null 2>&1
    return 0
  fi

  # 1) dss 存活
  if ! dss_alive || ! _alive "$HTTP_PORT"; then
    log "dss 未运行 -> 拉起"
    "$HOME_DIR/bin/dss-local" start >>"$LOG" 2>&1
    sleep 3
  fi

  # 2) PAC 服务
  if ! _alive "$PAC_PORT"; then
    start_pac
  fi

  # 3) wake lock
  termux-wake-lock >/dev/null 2>&1

  # 4) 功能探测：端口在监听不代表代理可用，假死就重启 dss
  probe_tick=$((probe_tick + 1))
  if [ $((probe_tick % PROBE_EVERY)) -eq 0 ]; then
    if proxy_probe; then
      log "代理探测正常 ($PROBE_URLS)"
    else
      sleep 3
      if proxy_probe; then
        log "代理探测重试通过（偶发抖动，未重启）"
      else
        log "代理探测连续失败 -> 判定代理假死，重启 dss"
        "$HOME_DIR/bin/dss-local" restart >>"$LOG" 2>&1
        sleep 6
        if proxy_probe; then
          log "重启 dss 后探测恢复"
        else
          log "重启 dss 后探测仍失败，需要人工检查"
        fi
      fi
    fi
  fi
}

main_loop() {
  local last_ip="" cur_ip
  # 防重复启动：用 flock，别用 pgrep —— pgrep -f 会把“调用它的外层 shell”也算进来
  exec 9>"$HOME_DIR/.net-guard.lock"
  if ! flock -n 9; then
    echo "net-guard 已在运行，退出"
    exit 0
  fi
  log "=== net-guard 启动 (pid $$) ==="
  while true; do
    cur_ip=$(wlan_ip)
    if [ -n "$cur_ip" ] && [ "$cur_ip" != "$last_ip" ]; then
      if [ -n "$last_ip" ]; then
        if [ -f "$PAUSE_FILE" ]; then
          log "检测到网络变化: $last_ip -> $cur_ip，但已暂停，跳过重启 dss"
        else
          log "检测到网络变化: $last_ip -> $cur_ip -> 重启 dss"
          "$HOME_DIR/bin/dss-local" restart >>"$LOG" 2>&1
          sleep 4
        fi
        fix_phone_proxy
      else
        log "首次获取到 wlan0 IP: $cur_ip"
      fi
      last_ip="$cur_ip"
    fi
    run_once
    sleep "$INTERVAL"
    # 每 5 轮做一次手机端设置自愈
    if [ $((RANDOM % 5)) -eq 0 ]; then
      fix_phone_proxy
      check_pac_url
    fi
  done
}

case "${1:-loop}" in
  once)  run_once; fix_phone_proxy; check_pac_url ;;
  loop)  main_loop ;;
  *) echo "用法: net-guard.sh [once|loop]" ;;
esac
