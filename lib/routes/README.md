# lib/routes —— 接口层（一个系统一个文件）

这里放 **HTTP 接口**，不放业务算法。业务算法在 `lib/` 根目录的领域模块里。

## 写法（照 maint.js 抄）

```js
'use strict';
module.exports = function xxxRoutes(ctx) {
  const { store, playhouse, runHeavy } = ctx;   // 依赖显式注入，别 require server.js
  return {
    'GET /api/xxx': async (req, u, body, res) => ({ ok: true }),
    'POST /api/xxx': async (req, u, body) => ({ ok: true }),
  };
};
```

`server.js` 里装配一行：

```js
...require('./lib/routes/xxx')({ store, playhouse, runHeavy }),
```

handler 签名固定四个：`(req, u, body, res)`
- `req` 原始请求，`u` 已解析 URL，`body` 已解析 JSON，`res` 需要自己写头/流时才用

## 规矩

1. **不 require server.js**：要什么从 `ctx` 拿。缺依赖就改 server.js 的装配行，别偷偷 require。
2. **键名原样搬**：`'GET /api/settings'` 这种字符串是唯一的路由标识，搬家时不准改名、不准加前缀。
3. **不写业务算法**：超过 40 行还全是计算，说明该沉到 `lib/` 里。
4. **不改语义**：搬家只动位置，返回字段一个都不能变；要改行为另开一次提交并写验证。
5. 搬完必须：`node --check lib/routes/xxx.js` + 该文件每个接口冒烟 + 留 `.bak` 备份。


## 现有文件

| 文件 | 接口 | 说明 |
|---|---|---|
| `auth.js` | 8 | 登录、注册、账号、令牌轮换 |
| `maint.js` | 9 | 设置、存储清理、备份与恢复 |
| `subs.js` | 7 | 追更（订阅）的增删查、立即检查、补抓 |
| `library.js` | 2 | 台账读取（缓存 + 实时目录） |
| `search.js` | 5 | 找片源搜索、搜索进度、源配置 |
| `media.js` | 22 | 海报代理、刮削、详情、边缘加速、发信、投屏 |
| `play.js` | 6 | 播放信息、m3u8、直连、分片、选集 |
| `dav.js` | 只读 | WebDAV，给爆米花挂库 |
| `grab.js` | 15 | 下载与任务：一键入库、入库并播、云下载归档、整理散落文件、队列维护 |
| `trash.js` | 6 | 回收站：删除、找回、彻底删除（`/api/file/*` 与老接口 `/api/delete|restore|purge` 两套键名并存） |
| `subtitles.js` | 2 | 字幕清单（115 挂的 + 同目录字幕文件）与取字幕文本转 vtt |
| `library-extra.js` | 6 | 台账周边：相似片推荐、自动片头扫描、重复片扫描与清理、体积统计重建 |
| `profile.js` | 6 | 每个账号自己的观看记录（4）与站内通知（2） |
| `daily.js` | 8 | 每日热门：设置、状态、清单、跑一轮、清理旧批、重置口味 |
| `site.js` | 4 | 片源站点登录：状态、验证码、登录、重置 |
| `system.js` | 7 | 内网主服务器：状态、访问地址、本机存储/备份、访问密码 |
| `login115.js` | 2 | 115 扫码登录：出二维码、轮询结果 |

现在是 **17 个文件、117 个接口键**，`server.js` 里一个 `/api/*` 键都不剩了。装配集中在 `server.js` 的 `Object.assign(routes, require(...)({...}))` 那一段。

### 注入里最容易错的一类：`let` 变量

`server.js` 里的 `DAILY_BUSY`、`dailyDay`、`HTTPS_ON` 是 `let`，会被运行时改写。**按值注入进去的是快照**，模块里读到的永远停在装配那一刻：

- `DAILY_BUSY` → 注入 `getDailyBusy: () => DAILY_BUSY`
- `dailyDay` → 注入 `resetDailyDay: () => { dailyDay = ''; }`
- `HTTPS_ON` → 注入 `isHttpsOn: () => HTTPS_ON`

`const` 对象（`LIVE`、`ST`、`QR_SESSION` 这类）按值注入没问题，因为改的是对象内部字段。

`grab.js` 是依赖最多的一份（25 个注入项：搜索、去重、归档、115 调用）。它不能在自己文件里重新 `require` 那些模块 —— 那会造出第二份队列/store 实例，所以必须从装配行注入。

`subtitles.js` 的 `subtitle/text` 是**四参** handler：它自己 `res.writeHead()` 写 `text/vtt` 再 `res.end()`，返回值是 `undefined`。分发点固定传四个参数，所以搬到模块里之后仍然拿得到 `res`。
