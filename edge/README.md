# 边缘加速：让视频不经过本机

## 为什么需要它

同一网络看没问题，但**在外面看、或者几个人同时看**就会卡。原因不是网盘慢，而是这条路：

```
115 网盘 → 本机 → Cloudflare 隧道 → 对方电脑
                ↑ 卡在这里：家用宽带下行高、上行低，上行往往只有下行的几十分之一
```

1080P 一集大约 3–6 Mbps，10M 上行理论上只够 1～2 个人，三个人必然卡。

**办法**：把「代持 115 Cookie 的那一层」搬到 Cloudflare 边缘。

```
115 网盘 → Cloudflare 边缘 → 对方电脑
   （本机只负责点开时的控制请求，不传视频）
```

---

## 为什么不能让浏览器直接连 115

我实测过，不行，两个硬限制：

1. 115 的分片**必须带 Cookie**，不带直接 `403`；
2. 它的 `Access-Control-Allow-Origin` 固定是 `https://115.com`，浏览器从你站点的域名去取，**跨域必被拦**。

所以中间必须有一个"拿着 Cookie 的代理"。放在本机就占本地上行，放在 Cloudflare 边缘就不占。

---

## 部署步骤（免费，大约 5 分钟）

### 1. 建一个 Worker

1. 打开 <https://dash.cloudflare.com> 注册/登录（免费账号）
2. 左侧 **Workers & Pages** → **Create** → **Worker** → 起个名字（如 `hub-edge`）→ **Deploy**
3. 点 **Edit code**，把项目里 `edge/worker.js` 的全部内容粘进去覆盖，再 **Deploy**

记下它给的地址，形如：`https://hub-edge.你的名字.workers.dev`

### 2. 加三个变量

在这个 Worker 的 **Settings → Variables and Secrets**：

| 变量名 | 类型 | 值 |
|---|---|---|
| `COOKIE` | **Secret（加密）** | 115 的 Cookie 整串 |
| `EDGE_KEY` | **Secret（加密）** | 本机生成的签名密钥，必须和 `data/config/edge-key.txt` 一致 |
| `ALLOW` | Text | 你的站点地址，如 `https://xxxx.trycloudflare.com` |

拿 Cookie 的办法：在**这台电脑**上打开助手 → 设置 → 边缘加速 → 点 **「复制 115 Cookie」**，直接粘进去即可。

`EDGE_KEY` 不用自己手写：在项目目录执行 `node tools/deploy-edge.js`，脚本会生成
`data/config/edge-key.txt` 并自动写进 Cloudflare Secret。手动在网页上部署时，先在项目目录执行：

```bat
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

把输出保存到 `data/config/edge-key.txt`（一行），再原样填进 Worker 的 `EDGE_KEY` Secret。

> Cookie 和 EDGE_KEY 都等于钥匙，只放在 Cloudflare 的加密变量里，别发群里、别贴截图。  
> Worker 没有 `EDGE_KEY` 会直接拒绝播放，不会出现「拿着 Cookie 裸奔」的旧版本。

### 3. 填回助手

设置 → **边缘加速** → 填 `https://hub-edge.你的名字.workers.dev` → **保存** → **测试**。

看到「边缘在线 · auth on」就生效了。之后播放会显示从边缘拉流，**本地上行基本不占**。

---

## 注意

- **Cookie 会过期**（115 会定期失效）。表现是视频 403 / 一直转圈，这时重新点一次「复制 115 Cookie」更新 Worker 变量即可。
- **旧 Worker 必须先重部署**：1.1.9 起所有播放地址都带 HMAC 签名；旧 Worker 没有 `EDGE_KEY` 校验，继续用会 401/503。重新跑一次 `node tools/deploy-edge.js` 即可。
- `ALLOW` 只管浏览器跨域读取，**不是身份认证**。真正的调用者鉴权靠 `EDGE_KEY` 签名；`ALLOW` 仍建议填成你实际的站点地址。
- Worker 会拒绝重复 `pc/u` 和白名单外参数；签名校验与取流使用同一份解析结果，不能靠重复参数或换参数顺序绕过。
- 当前链接在 TTL 内仍可被原样重放；后续如果要做一次性票据，需要在 Worker 或服务端增加 nonce/短期记录并配套测试。
- 免费额度：每天 10 万次请求、单次运行 CPU 时间有限。视频是**透传不转码**，CPU 几乎不消耗；正常几个人看片够用。
- 关掉边缘加速（把地址清空保存）就回到本机代理，功能不受影响。

---

## 没部署 Worker 时会怎样

画质**不做任何限制**：能跑多高就跑多高（ABR 自适应，你也可以在播放器右下角手动选最高档）。但视频仍然经过本地上行上行，10M 上行大约只够 1～2 个人同时看 1080P，人多就会卡——这时候除了上 Worker，没有别的办法绕开物理带宽。
