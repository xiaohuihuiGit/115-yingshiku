# 人在外面怎么用（手机 / 平板 / 公司电脑）

这台机器只是跑了个网页服务，要能从外面打开，得解决两件事：**别人能找到它**、**只有你能进**。

> 本文里的 `你的域名.com`、`v6.<你的域名>`、`<tailnet>` 都是占位符，不是任何人的真实地址；域名需要自己购买、自己配置，本项目不附带域名。

---

## 一、先搞清楚现在有哪几个地址

打开页面 → 右上角 `⚙ 设置` → **远程访问**，会列出：

| 地址 | 什么时候能用 |
|---|---|
| `http://127.0.0.1:7788` | 只能在这台电脑上用 |
| `http://192.168.x.x:7788` | **手机连同一个 Wi-Fi** 就能用（不用装任何东西） |
| `http://100.x.x.x:7788` | 装了 Tailscale 之后出现，**在外面也能用** |

点地址就能复制。手机上直接把局域网地址存成书签/主屏幕图标即可。

> 服务现在已经监听所有网卡（`0.0.0.0`）。第一次启动 Windows 会弹防火墙提示，**勾选「专用网络」并允许**，否则手机连不上。
> 只想本机用，把启动命令改成 `set HOST=127.0.0.1 && node server.js` 即可。

---

## 二、人在外面：三条路，按「省事程度」排

### 方案 A：Tailscale（推荐，真免费）

原理：给这台电脑和你的手机各发一个「虚拟局域网 IP」，两边像在同一间屋子里。不走公网端口，不用域名，不改路由器。

- 免费额度：个人版 **6 个用户、自己名下设备数量不限**（2026 年 11 月核对），个人使用完全够。
- 客户端开源，底层是 WireGuard；手机端有 iOS / Android App。

步骤：

1. 电脑上装 Tailscale（<https://tailscale.com/download/windows>），用 Google / Microsoft / GitHub 账号登录。
2. 手机应用商店装 Tailscale，**登同一个账号**。
3. 电脑上 `⚙ 设置 → 远程访问`，看到 `Tailscale http://100.x.x.x:7788` 就成了；在外面用手机打开这个地址。
4. 想用名字访问：后台开 MagicDNS，就能用 `http://<电脑名>:7788`（比如 `http://desktop-abc:7788`）。
5. 想给手机「装成 App」：Tailscale 的 `http://100.x.x.x` 不是 HTTPS，Chrome 不允许「添加到主屏幕」。这时在电脑上跑一次：

   ```bat
   tailscale serve --bg 7788
   ```

   它会给你一个 `https://<电脑名>.<你的 tailnet>.ts.net` 的地址，带证书、只有你账号能进，这个地址就可以在手机上「添加到主屏幕」，用起来跟 App 一样（本项目已经带 `manifest.json` 和图标）。

注意：

- 电脑不能睡眠，否则连不上。设置 → 系统 → 电源，把「睡眠」设为「从不」；或管理员 CMD 执行 `powercfg /change standby-timeout-ac 0`。
- 手机端偶尔会被系统省电杀掉，把 Tailscale 加进「不受限制」的白名单。
- 免费版限**非商业用途**，自己用没问题。

### 方案 B：Cloudflare Tunnel（想「浏览器直接输网址」就选它）

`cloudflared` 是开源的，但**需要你自己买一个域名**并托管到 Cloudflare；本项目不附带域名，也不代管域名或 Cloudflare 账号。下面出现 `你的域名.com` 的地方都是占位符，必须换成你自己买的域名。

**域名在哪买**

- 国内：阿里云万网、腾讯云 DNSPod、华为云等；通常要实名认证，价格、续费规则以注册商页面为准。
- 国外：Cloudflare Registrar、Namecheap、Porkbun 等；支付方式和实名要求以商家页面为准。
- 买好后在 Cloudflare 控制台「Add a site」添加域名，按提示把 DNS 服务器改成 Cloudflare 给的两条 NS，等状态变成 **Active**。

**域名怎么配**

1. 安装 Cloudflare 官方的 `cloudflared`：Windows 安装包或 `cloudflared.exe` 都可以（下载页：<https://github.com/cloudflare/cloudflared/releases/latest>）。
2. 在项目目录打开 CMD，执行下面的 `login` 和 `create`；浏览器会弹出 Cloudflare 授权页，选你刚添加的域名。
3. `route dns` 会在你的域名下生成 `hub` 子域名解析；想用别的子域名，把命令里的 `hub` 换掉。
4. 先在**启动服务的窗口**里执行 `set ALLOW_PUBLIC=1`，再双击 `启动.bat`（或执行 `node server.js`）；这个变量要传给 Node 服务，不是传给 cloudflared。
5. 另开一个 CMD，执行下面的登录和建隧道命令；`login` / `create` / `route dns` 第一次配好即可。
6. 在 `⚙ 设置 → 远程访问` 设一个访问密码，或者给域名套 Cloudflare Access；否则谁扫到这个域名都能操作你的 115。
7. 手机打开 `https://hub.你的域名.com`，能进登录页、输密码后能看片，才算配好。

```bat
:: 窗口 1：启动服务（保持开着）
set ALLOW_PUBLIC=1
启动.bat

:: 窗口 2：登录、建隧道、解析（第一次配好即可）
cloudflared tunnel login
cloudflared tunnel create 115-yingshiku
cloudflared tunnel route dns 115-yingshiku hub.你的域名.com
cloudflared tunnel run --url http://127.0.0.1:7788 115-yingshiku
```

**不想买域名**：用上面的 Tailscale，或 `手机远程访问.bat` 的临时隧道；临时地址每次重启会变，但不需要域名。

注意：这种方案是**真的把页面挂到公网**了。务必先在 `⚙ 设置 → 远程访问` 里设一个访问密码，或者用 Cloudflare Access 挡住，否则谁扫到域名都能操作你的 115。

### 方案 C：完全自建（要一台 VPS，适合折腾）

都需要一台带公网 IP 的服务器（约 ¥10~20/月），因此不是「免费」，但完全开源、数据自己拿：

| 项目 | 是什么 | 适合 |
|---|---|---|
| [Headscale](https://github.com/juanfont/headscale) | 自建 Tailscale 的控制端，客户端还是官方 App | 不想依赖 Tailscale 公司 |
| [NetBird](https://github.com/netbirdio/netbird) | 开源的零信任组网，带管理后台 | 想要面板、多用户 |
| [Pangolin](https://github.com/fosrl/pangolin) | WireGuard + 反代，把内网服务暴露成域名 | 想给多个服务配域名 |
| [frp](https://github.com/fatedier/frp) / [rathole](https://github.com/rapid7/rathole) | 最传统的反向隧道（frps 在 VPS，frpc 在本机） | 只要能穿透，配置简单 |

不想租 VPS 的话，这三类都可以跳过，Tailscale 就是它们的「免费托管版」。

### 不建议的

- **把 7788 端口直接映射到公网**（路由器端口转发 / DMZ）：115 的登录态就存在这台机器上，等于把网盘交给全互联网。
- **ngrok / localtunnel 免费版**：地址每次随机、限制连接数、公开可访问，长期用不合适。
- **IPv6 + DDNS**：运营商得给公网 IPv6，且同样要处理「谁能进」的问题，比 Tailscale 麻烦。

---

<a id="webdav"></a>
## 三、WebDAV：给网易爆米花 / Infuse 挂库

项目自带一个只读 WebDAV，不用再装 Alist。

- 局域网地址：`http://<电脑局域网IP>:7788/dav`
- 用户名：随便填（`dav` 就行）
- 密码：打开 `data/config/dav.json`，复制 `password` 那一串。它不是网页访问密码，是 WebDAV 独立密码。
- 只读，只暴露影视库；不能写入、删除、改名。
- 播放：小文件 302 到 115；大文件 115 不给直链时由本机代拉，支持 Range，会占本机上行带宽。

如果 `dav.json` 还没有，先在浏览器打开一次 `http://<电脑IP>:7788/dav`，看到登录框后取消，文件就生成了。

爆米花怎么加：

1. 手机/电脑先连同一个 Wi-Fi，确认 `http://<电脑局域网IP>:7788` 能打开。
2. 爆米花 → 添加资源 → WebDAV。
3. 协议 `http`，地址填电脑局域网 IP，端口 `7788`，路径 `/dav`。
4. 用户名随便填，密码粘贴 `dav.json` 里的 `password`。
5. 进去后按电影/剧集/动画/4K 原盘分类浏览；播放时是 115 原文件，支持拖进度。

人在外面：

- 推荐 Tailscale：电脑和手机登同一个账号，地址换成 `http://100.x.x.x:7788/dav`（或 MagicDNS 名字），不要用 `127.0.0.1`。
- 不要把 7788 直接映射到公网。Cloudflare Tunnel 要 `set ALLOW_PUBLIC=1` 启动，并且务必加 Cloudflare Access；WebDAV 的 Basic 密码在公网 HTTP 上不安全。
- 电脑关机/睡眠、Tailscale 掉线，WebDAV 就断；这是“自己电脑当服务器”的硬限制，不是客户端问题。

几个已知限制：

- 爆米花 TV 端目前要跟手机填同一个局域网 IP；手机用局域网地址、电视用 Tailscale 地址这种混搭，可能获取地址失败。
- 爆米花通过 WebDAV 挂的库，暂时不能切清晰度；这是爆米花侧限制。
- 换 WebDAV 密码：删除 `data/config/dav.json` 后，下一次客户端请求会自动生成新密码；现有客户端要重新填。

<a id="strm"></a>
### STRM：让爆米花扫小文件，不反复扫 115

同一套 WebDAV，另挂一个 `/strm` 目录：

- 地址：局域网 `http://<电脑局域网IP>:7788/strm`；Tailscale 就换成 `http://100.x.x.x:7788/strm`。
- 用户名、密码和 `/dav` 完全一样，仍然是只读。
- 目录里每集是一个 `.strm` 小文本，不是视频；文本里只有一条带签名的播放地址。
- `.strm` 不含 WebDAV 密码、115 Cookie；单集 token 只对那一集有效，分享一集不会连带暴露其它集。
- 地址按客户端实际访问的 Host 生成：手机用局域网地址扫，就写局域网 IP；用 Tailscale 域名扫，就写 Tailscale 地址。不要用 `127.0.0.1` 去扫电视。
- 换 token：超级管理员调用 `POST /api/dav/strm/reset`，旧 `.strm` 里的链接立即失效，重新扫目录会生成新的。
- 字幕会旁挂在同一目录（`.srt`/`.ass` 等），但不同播放器是否自动按同名匹配不一样，不保证每个客户端都能自动挂上。

爆米花加 STRM：

1. 爆米花 → 添加资源 → WebDAV。
2. 地址填 `http://<电脑局域网IP>:7788`，路径 `/strm`，用户名随便填，密码填 `dav.json` 的 `password`。
3. 让爆米花扫这个库。它读到的是 `.strm` 文本，不会反复遍历 115 目录；播放时才按里面的 token 地址取流。

边界：STRM 降低的是“扫盘时反复请求 115 目录”的风控概率，不是完全不碰 115；每次播放仍要换一次直链。115 超限大文件仍由本机代拉，会占本机上行带宽。静态 `.strm` 不适合几小时就过期的 token，所以这里用的是可轮换的长期路径 token，不是投屏那种 6 小时一次性令牌。1.1.0 先做虚拟目录，不做一次性打包 ZIP；库变了重新扫一次目录即可。

## 四、安全检查清单

- [ ] 在 `⚙ 设置 → 远程访问` 设置了**访问密码**（只有 localhost 免密，忘了可在电脑上重设）
- [ ] 没有把 7788 端口映射到公网
- [ ] 用的是 Tailscale 这类「只有自己设备能连」的方式，或 Cloudflare Access
- [ ] 手机上「添加到主屏幕」后，确认打开不需要重新登录

密码存 `data/access.json`，只存 **scrypt + 随机盐**的哈希（旧版 sha256 会在下次登录时自动升级），没有明文；登录后浏览器记住 1 年，改密码会让所有设备重新登录。

---

## 五、程序自带的防护（默认就开，不用配置）

从这一版起，服务端做了几层「就算配置错了也不至于出事」的兜底：

| 防护 | 作用 |
|---|---|
| **公网来源直接拒绝** | 只放行本机、`10/192.168/172.16-31` 局域网、`100.64/10` Tailscale；其它 IP 一律 403。就算路由器误把 7788 映射出去，外面也打不开。 |
| **跨站请求拦截** | POST 请求的 `Origin` 与本站不一致就拒绝，防止别的网页借你的浏览器偷偷调用接口（CSRF）。 |
| **安全响应头** | 禁止被 iframe 嵌入、禁止猜测文件类型、不带 referrer、CSP 限制只能加载本站资源；走 HTTPS 时自动加 HSTS。 |
| **登录限速** | 同一 IP 连错 5 次锁 10 分钟，失败还会故意延迟 350ms，拖慢暴力破解。 |
| **WebDAV 限速** | `/dav` 和 `/strm` 的 Basic 密码同样按 IP 计数：10 分钟失败 5 次锁 10 分钟，锁定期间返回 429。 |
| **密码强哈希** | scrypt + 16 字节随机盐，比裸 sha256 抗暴力得多；Cookie 是 HttpOnly、SameSite=Lax，HTTPS 下自动加 Secure。 |
| **反代识别** | 经 `tailscale serve` / Cloudflare 反代进来时按 `X-Forwarded-For` 的真实来源判断，不会因为是 localhost 就免密。 |

> 走 Cloudflare Tunnel 的用户注意：真实来源是公网 IP，会被上面的「公网拒绝」挡住。这种情况用 `set ALLOW_PUBLIC=1` 启动，并**务必**配好访问密码或 Cloudflare Access。Tailscale 方案不需要这个开关。

### 防火墙（Windows，一次性）

Windows 默认会拦截入站。为了确保 7788/7789/7790 只对「专用/域」网络开放、对公用网络彻底关闭，右键**以管理员身份**运行项目里的 `remote-setup.bat`，它会：

1. 兼容旧安装自动创建的「115影视库 7788」等规则，把放行网络改为「专用/域」；
2. 允许「专用/域」网络的 7788/7789 (TCP) 和 7790 (UDP) 入站；
3. 明确**阻止公用网络（Public）**的 7788/7789 (TCP) 和 7790 (UDP) 入站。

脚本可重复运行；如果以前单独建过旧规则，也会被一起收紧。也可以手动执行：

```bat
netsh advfirewall firewall add rule name="115-yingshiku-允许内网" dir=in action=allow protocol=TCP localport=7788,7789 profile=private,domain
netsh advfirewall firewall add rule name="115-yingshiku-发现-允许内网" dir=in action=allow protocol=UDP localport=7790 profile=private,domain
netsh advfirewall firewall add rule name="115-yingshiku-拦截公网-TCP" dir=in action=block protocol=TCP localport=7788,7789 profile=public
netsh advfirewall firewall add rule name="115-yingshiku-拦截公网-UDP" dir=in action=block protocol=UDP localport=7790 profile=public
```

注：阻止规则优先于允许规则，所以旧规则和 Node.js 自动放行都盖不住公用网络的入站。
