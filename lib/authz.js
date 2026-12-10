'use strict';
/*
 * 破坏性 / 共享配置类接口的权限清单
 *
 * 背景：全站已经有 authed(req) 这道登录门禁，但那只是「你进得来」。
 * 删片、彻底删除、清空队列、改片源这类动作一旦落到成员账号（role=member）手里，
 * 一次误点就是数据没了，而且 115 那边未必能找回。这里把它们统一收到管理员：
 *   - 本机直连（127.0.0.1 / ::1）照旧放行，你自己的电脑不受影响
 *   - 老「访问密码」登录照旧放行
 *   - 账号登录必须是 role=admin
 *
 * 只收「破坏 / 共享配置」两类，不收日常使用：
 *   入库、播放、收藏、追更、投屏、观看记录这些成员正常要用的接口，仍然只要求登录。
 */

// 精确路径（method + path）
const EXACT = [
  ['POST', '/api/file/delete'],     // 移入回收站
  ['POST', '/api/file/restore'],    // 从回收站找回
  ['POST', '/api/file/purge'],      // 彻底删除（带密钥时真删，释放空间）
  ['POST', '/api/delete'],          // 老接口别名
  ['POST', '/api/restore'],         // 老接口别名
  ['POST', '/api/purge'],           // 老接口别名
  ['POST', '/api/repack'],          // 让 115 重新打包（动网盘文件）
  ['POST', '/api/clear-tasks'],     // 清空任务队列
  ['POST', '/api/queue/switch'],    // 换源（取消任务并删云下载里的半成品）
  ['POST', '/api/intro/scan'],      // 重扫全库简介
  ['POST', '/api/stats/rebuild'],   // 重算统计（长时间占资源）
  ['POST', '/api/scrape/one'],      // 单条刮削（外部站点请求）
  ['POST', '/api/sources'],         // 改片源列表（全站共享配置）
  ['POST', '/api/sources/remove'],  // 删片源
  ['POST', '/api/site/login'],      // 改站点登录态（全站共享）
  ['POST', '/api/site/reset'],      // 清站点登录态
  ['POST', '/api/paths'],           // 改影视库根目录 / 云下载目录（全站共享）
  ['POST', '/api/paths/init'],      // 一键建库（会在网盘里建目录）
];

const KEY = new Map(EXACT.map(([m, p]) => [m + ' ' + p, true]));

// method + path → 是否需要管理员
function needsAdmin(method, path) {
  return KEY.has(String(method || '').toUpperCase() + ' ' + String(path || ''));
}

module.exports = { EXACT, needsAdmin };
