# 参与贡献

感谢愿意一起把 115 影视库做得更好。提问题时不用讲客套，把现象和复现步骤说清楚就行。

## 先搜一下

- 报 Bug 前先看 [Issues](https://github.com/xiaohuihuiGit/115-yingshiku/issues) 和 [Discussions](https://github.com/xiaohuihuiGit/115-yingshiku/discussions) 里有没有相同问题，避免重复开帖。
- 想加功能可以先开一条 Discussion 或 Feature Request，说明使用场景；大改动先对齐方向再写代码，省得白忙。

## 报 Bug 请带上

1. 使用的版本号（设置页或 `version.json`）和 Windows 版本。
2. 复现步骤：点了哪个页面、哪个按钮，原本期望什么，实际发生了什么。
3. 相关日志片段或截图；截图里如果带 115 Cookie、访问密码、域名、手机号等个人信息，请先打码。
4. 如果问题只出现在某部片子，带上片名、年份、文件格式（MKV/MP4/ISO）和是否能稳定复现。

## 本地运行与自测

- 环境：Node.js 18+，项目零第三方依赖，正常不用 `npm install`。
- 启动：项目根目录运行 `node server.js`，或双击 `启动.bat`。
- 改完代码先跑：

```bash
npm test
```

- 改了前端源码（`public/js/app.js`、`public/css/app.css` 等）后跑一次构建：

```bash
npm run build
```

- 改了前端交互或布局，再用浏览器在桌面和手机宽度各点一遍；有条件的跑 `npm run test:e2e`。新增或修复逻辑时，尽量在 `tests/` 补一条能稳定复现的回归测试。

## 代码约定

- 后端和脚本使用 CommonJS（`require` / `module.exports`），保持 Node 18 可直接运行，不随意引入新依赖。
- 面向用户的提示用直白中文，不用内部术语；注释写清「为什么这么做」，复杂逻辑留一个可复查的说明。
- 路径统一走 `lib/paths.js`，不要在项目外写运行文件；不要提交 `data/secrets/`、`data/db/progress/`、个人域名、IP、账号或密钥。
- 保留 `LICENSE`、`NOTICE`、`AUTHOR.json` 里的版权与来源说明，改完可跑 `npm run verify:author` 检查。
- 用户可见的改动，顺手在 `CHANGELOG.md` 顶部补一条说明。

## 提 Pull Request

1. 从 `main` 切一个分支，例如 `fix/player-subtitle` 或 `feat/webdav-docs`。
2. 提交时只带本次相关改动，不要把日志、备份、缓存或无关格式化混进来。
3. 按 [PR 模板](.github/PULL_REQUEST_TEMPLATE.md) 写清改了什么、为什么改、怎么验证的；UI 改动附前后对比截图。
4. 提交 PR 后维护者会尽快看；能直接合并的会合并，需要调整的会在 PR 里说明。

## 行为准则

参与讨论、提 Issue 和 PR 都请遵守 [行为准则](CODE_OF_CONDUCT.md)。对事不对人，技术分歧拿日志、步骤和测试说话。