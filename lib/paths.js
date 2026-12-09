'use strict';
// 所有运行期文件的落点，全在这个文件里定义一次。
// 规矩：整个项目就是一个文件夹，数据、配置、缓存、日志、密钥都在 data/ 下面分类放好，
// 不往用户目录、C 盘、临时目录写任何东西 —— 这样打包 / 拷给别人 / 备份都只是「整个文件夹搬走」。
//
//   data/config   能改的配置（设置、源、订阅、邮件、偏好）
//   data/db       业务数据 / 台账（入库记录、收藏、账号、观看记录、每日推荐账本）
//   data/cache    能重建的缓存（影视库目录、刮削结果、海报图、体积统计、推荐候选）
//   data/logs     日志（审计、隧道）
//   data/secrets  敏感的登录态（115 cookie、资源站 cookie、回收站密钥）
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');

const DIRS = {
  data: DATA,
  config: path.join(DATA, 'config'),
  db: path.join(DATA, 'db'),
  cache: path.join(DATA, 'cache'),
  logs: path.join(DATA, 'logs'),
  backups: path.join(DATA, 'backups'),
  secrets: path.join(DATA, 'secrets'),
};

function ensure() {
  Object.values(DIRS).forEach((d) => {
    try { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); } catch (e) { /* 忽略 */ }
  });
}
ensure();

// p('config', 'edge.json') → <项目>/data/config/edge.json
function p(kind, name) {
  const d = DIRS[kind] || DIRS.data;
  try { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); } catch (e) { /* 忽略 */ }
  return name ? path.join(d, name) : d;
}

module.exports = { ROOT, DATA, DIRS, p, ensure };
