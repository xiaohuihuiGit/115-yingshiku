# 115 影视库 3.0.12

控制台日志面板的排序和时间显示，这一版统一了。

## 修了什么

1. **所有日志都「最新的在最前面」**：运行日志、HTTP 访问日志、账号与操作日志、播放 / STRM 日志，四类日志方向统一；原来访问日志是旧的在前、账号和播放日志又反转了一次，各看各的。
2. **每行日志都带年月日时间**：统一显示本地时间 `YYYY-MM-DD HH:MM:SS`（原来只显示时分秒，而且用的是 UTC 时间）；时间列加宽到 132px 不折行；面板底部「刷新时间」和顶部「服务运行中」也带完整年月日。
3. **运行日志不再滞后、不再没时间戳**：服务进程自己给每条 console 输出打时间戳写进 `data/logs/server.log`（错误写 `server.err.log`），不管是谁拉起的（看门狗 / 桌面控制台 / 启动脚本）都有日志；升级前没有时间戳的旧行，用文件最后写入时间补齐显示。
4. **启动脚本不再覆盖日志**：`tools/start-hidden.vbs`、`tools/start-and-open.vbs`、`autostart-server.bat` 的 stdout / stderr 重定向改到 `server-stdout.log` / `server-stdout.err.log`，避免和进程自己写的 `server.log` 互相覆盖、重复。

## 怎么验证的

- `node --check server.js` 通过；`public/console.html` 内联脚本语法校验通过。
- 重启后 `/api/logs/system` 每行以 `YYYY-MM-DD HH:MM:SS` 开头、最新在前；访问 / 账号 / 播放日志首行时间为最新。

## 安装包

`115-yingshiku-3.0.12.zip`，直接覆盖程序文件，`data` 目录原样保留。