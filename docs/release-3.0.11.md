# 115 影视库 3.0.11

服务隔三差五挂掉、打开控制台只看到「正在连接」、控制台页面一开服务就卡，这一版一起修了。

## 修了什么

1. **服务不再被一个小异常带走**：`lib/site.js` 里超时放弃响应时 `r.body.cancel()` 返回的 Promise 拒收没接住，Node 22 会当成未捕获异常直接退出（日志里 `Invalid state: ReadableStream is locked` 就是它）。两处都补了 `.catch`。
2. **进程兜底**：`server.js` 加了 `unhandledRejection` / `uncaughtException` 兜底，异常记到 `data/logs/crash.log`，不再让单个漏掉的 Promise 把整个服务杀掉。
3. **`/api/storage` 不再把服务卡住 5~10 秒**：备份快照统计原来每次遍历 60 份快照、十几万个文件（还扫了两遍），控制台页面一拉就把整个服务堵死。现在合并成一次扫描并缓存 30 秒，清理/保存/备份这些写操作后立刻失效。
4. **看门狗可暂停 + 定时自愈**：`data/watchdog.paused` 存在时看门狗不拉起服务（供控制台「停止服务」用）；计划任务 `115影视库服务` 增加每 5 分钟重复触发，睡眠/休眠把看门狗带走后也会自己回来。
5. **桌面控制台加状态条**：顶部常驻「● 服务运行中 · PID xxxx / ● 服务已停止」状态灯，右侧 启动服务 / 停止服务 / 重启服务 / 浏览器打开 四个按钮；服务没起时不再干等 90 秒，直接显示状态页和绿色「启动服务」大按钮。

## 怎么验证的

- 控制台点「停止服务」→ `/api/version` 立即拒绝连接，页面切回状态页；点「启动服务」→ 3 秒内返回 200 且 PID 变化；点「重启服务」→ PID 连续两次不同，状态灯始终正确。
- `node --check server.js lib/routes/system.js lib/site.js` 语法检查通过。
- 看门狗在 09:13 自动拉起过一次服务：`probe failed → relaunch issued pid=20044 → service recovered`。

## 安装包

`115-yingshiku-3.0.11.zip`（约 8.2 MB），直接覆盖程序文件，`data` 目录原样保留。