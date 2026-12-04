# dev-sidecar-termux

`dev-sidecar-standalone` 在 **Termux / Android** 上跑通的源码补丁、配置与运维脚本集合。

上游项目（请勿删除其许可证与致谢）：

- 直接上游：<https://github.com/yangpf5271/dev-sidecar-standalone>（纯服务器版，`dss` CLI）
- 原始项目：<https://github.com/docmirror/dev-sidecar>（Electron GUI 版，MPL-2.0）

本项目只保存"让它在手机上真正可用"的增量，**不包含** CA 私钥、adb key、任何 API token、日志或 `node_modules`。

## 关键结论（踩过的坑）

1. **不能直接用上游默认配置**：国内网络下 `config/default.json` 会让 YouTube / x.com 全部瞬间失败。必须带自定义配置启动：`dss start -c ~/.dev-sidecar/official-merged.json`。
2. **YouTube 视频播放依赖 IPv6**：官方远程配置（2026-11-19）对 `*.googlevideo.com` 和镜像域名 `*.xn--ngstr-lra8j.com` 设了 `familyMapping: "6"`，并用 `proxy: "${pre}.xn--ngstr-lra8j.com"` 改写 + `bebasid` DNS。官方更新日志原话："可在支持 IPv6 网络直连看 YouTube 视频了"。IPv4 下 `/videoplayback` 只会拿到 Google 404。
3. `8.137.102.117` 是假的 Google 前端（阿里云 IP），它会用自己的 IP 给视频 URL 签名，导致 404。官方配置已把它标为 `false`，本仓库的生效配置同样禁用了它。
4. `dns.bebasid.com` 这个域名本身在部分网络下解析不出来，所以生效配置里把 `bebasid` provider 改成了 IP `51.79.168.220` + `sni: baidu.com`。
5. net-guard 若用 PID 文件判断存活，跨域实例会误判并反复拉起（历史上 356 次拉起、343 次端口冲突）。停止前先写 `.dev-sidecar/.paused`。

## 目录结构

```
.                              上游 dev-sidecar-standalone 源码（含 8 处本地修改）
├── termux/
│   ├── config/official-merged.json   手机上的生效配置（已按官方规则修好）
│   ├── patches/local-patches.diff    相对上游的 334 行本地补丁
│   ├── official_remote-20261119.json5 官方远程配置参考快照
│   └── bin/                          Termux 运维脚本
│       ├── dss                       node 启动 wrapper（--max-http-header-size）
│       ├── dss-local                 start/stop/restart/status（含跨域 pid 处理）
│       ├── ds-ipv6                   YouTube DNS family 4/6 切换
│       ├── net-guard.sh              看门狗：保活 / 换网重启 / PAC / 手机代理设置
│       ├── px, psa                   以 shell(uid 2000) 权限操作手机（adb / rish）
│       ├── ds-warmup                 预热 DNS / IP 优选缓存
│       └── ds-local-proxy            输出本机代理地址（从日志解析端口）
```

## 恢复步骤（Termux）

```bash
cd ~
git clone https://github.com/yangpf5271/dev-sidecar-standalone.git
cd dev-sidecar-standalone
npm install
git apply ~/dev-sidecar-termux/termux/patches/local-patches.diff

mkdir -p ~/.dev-sidecar
cp ~/dev-sidecar-termux/termux/config/official-merged.json ~/.dev-sidecar/
cp ~/dev-sidecar-termux/termux/bin/* ~/bin/
chmod +x ~/bin/*

# 首次启动会生成 CA：~/.dev-sidecar/dev-sidecar.ca.crt
~/bin/dss-local start
```

CA 证书需要你在设备/浏览器里手工信任；**私钥不要提交到任何仓库**。恢复配置后如果浏览器仍报证书错误，用原来的 CA 证书替换新生成的即可（证书必须和私钥配对）。

YouTube 播放前确认 DNS family：

```bash
~/bin/ds-ipv6 status       # 应为 6
~/bin/ds-ipv6 6            # 切到 IPv6（会备份配置并干净重启）
~/bin/ds-ipv6 4            # 无 IPv6 的网络用，此时视频段为 404
```

## 已知限制

- `x.com` 偶发 `socket hang up`（Fastly 预设 IP 轮换），重试通常可恢复。
- `api.x.com` 根路径返回 404 属正常（接口本身无根路由），不是故障。
- 手机全局代理写入依赖 adb / Shizuku；`px` 无通道时 net-guard 无法写回系统代理设置。
- `ds-ipv6 status` 里的"本机 IPv6: 无"只反映 `curl -6 ipv6.google.com` 的解析结果；实际代理走 AAAA 可达与否以视频是否 200 为准。

## 许可证

上游代码为 MPL-2.0（见 `LICENSE` / `NOTICE`）。本仓库的增量脚本与配置按同样许可证提供。
