'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'strm-routes-'));
const davCfg = path.join(temp, 'dav.json');
const strmCfg = path.join(temp, 'strm.json');
const libFile = path.join(temp, 'library.json');
const cacheFile = path.join(temp, 'pickcodes.json');
fs.writeFileSync(davCfg, JSON.stringify({ password: 'testpass', createdAt: '2026-12-11T00:00:00.000Z' }), 'utf8');
fs.writeFileSync(libFile, JSON.stringify({
  items: [
    {
      id: 'folder1', fid: 'fid1', title: '测试剧', finalName: '测试剧文件夹', dir: '剧集',
      state: 'done', percent: 100,
      files: [{ name: '测试剧 S01E01.mkv', size: 1000 }, { name: '测试剧 S01E01.srt', size: 10 }, { name: '测试剧 S01E02.mkv', size: 2000 }],
    },
    { id: 'movie1', title: '测试电影', finalName: '测试电影.mkv', dir: '电影', state: 'done', percent: 100, files: [{ name: '测试电影.mkv', size: 5000 }] },
  ],
}), 'utf8');
process.env.HUB115_DAV_CFG = davCfg;
process.env.HUB115_STRM_CFG = strmCfg;
process.env.HUB115_DAV_LIBRARY = libFile;
// 测试必须只看临时库：本机存在 data/cache/library-live.json 时，DAV 会优先读真实库，
// 导致测试条目被真实数据盖掉（本地跑 404，CI 却是绿的）。
process.env.HUB115_DAV_LIVE = path.join(temp, 'library-live.json');
process.env.HUB115_DAV_CACHE = cacheFile;
delete process.env.HUB115_STRM_BASE;

const N = require('../lib/n115');
let listCalls = 0;
let downloadCalls = 0;
N.listAll = async () => {
  listCalls++;
  return [
    { fid: 'x1', n: '测试剧 S01E01.mkv', s: 1000, pc: 'pc1' },
    { fid: 'x2', n: '测试剧 S01E01.srt', s: 10, pc: 'pc2' },
    { fid: 'x3', n: '测试剧 S01E02.mkv', s: 2000, pc: 'pc3' },
  ];
};
N.fileDownloadUrl = async (pc) => {
  downloadCalls++;
  return { ok: true, url: 'https://115.example/' + pc };
};

const DAV = require('../lib/routes/dav');
const STRM = require('../lib/routes/strm');
const TOKEN = require('../lib/strm-token');
const davRoutes = DAV({});
const strmRoutes = STRM({});
const auth = 'Basic ' + Buffer.from('dav:testpass').toString('base64');
const enc = encodeURIComponent;

function req(pathname, headers) {
  return { url: pathname, headers: Object.assign({ host: '192.168.1.10:7788' }, headers || {}), socket: { encrypted: false } };
}
function res() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers || {}; },
    end(body) { if (body != null) this.body += String(body); },
  };
}
async function call(routes, key, pathname, headers) {
  const r = res();
  await routes[key](req(pathname, headers), null, {}, r);
  return r;
}

(async () => {
  try {
    const opt = await call(strmRoutes, 'OPTIONS /strm', '/strm');
    assert.strictEqual(opt.statusCode, 200, 'STRM OPTIONS 应 200');
    assert.ok(/PROPFIND/.test(opt.headers.Allow || ''), 'STRM OPTIONS 应声明 PROPFIND');

    const root401 = await call(strmRoutes, 'PROPFIND /strm', '/strm', { depth: '1' });
    assert.strictEqual(root401.statusCode, 401, 'STRM 目录无密码应 401');

    const root = await call(strmRoutes, 'PROPFIND /strm', '/strm', { authorization: auth, depth: '1' });
    assert.strictEqual(root.statusCode, 207);
    assert.ok(root.body.includes('/strm/' + enc('剧集') + '/'), '应列出剧集分类');
    assert.ok(root.body.includes('/strm/' + enc('电影') + '/'), '应列出电影分类');

    const item = await call(strmRoutes, 'PROPFIND /strm', '/strm/' + enc('剧集') + '/' + enc('测试剧'), { authorization: auth, depth: '1' });
    assert.strictEqual(item.statusCode, 207);
    assert.ok(item.body.includes('测试剧 S01E01.strm'), '应生成第一集 strm');
    assert.ok(item.body.includes('测试剧 S01E02.strm'), '应生成第二集 strm');
    assert.ok(item.body.includes('测试剧 S01E01.srt'), '字幕应顺带挂在目录里');
    assert.ok(!item.body.includes('测试剧 S01E01.mkv'), '不应把原始 mkv 暴露成 STRM 播放文件');

    const strmPath = '/strm/' + enc('剧集') + '/' + enc('测试剧') + '/' + enc('测试剧 S01E01.strm');
    const noAuth = await call(strmRoutes, 'GET /strm', strmPath, {});
    assert.strictEqual(noAuth.statusCode, 401, '读 .strm 仍需 DAV 密码');
    const strm = await call(strmRoutes, 'GET /strm', strmPath, { authorization: auth });
    assert.strictEqual(strm.statusCode, 200);
    assert.ok(strm.headers['Content-Type'].includes('text/plain'), '.strm 应是纯文本');
    assert.ok(strm.body.includes('http://192.168.1.10:7788/play/'), '.strm 应按客户端 Host 生成地址');
    assert.ok(!strm.body.includes('testpass'), '.strm 不能带 DAV 密码');
    assert.ok(!strm.body.includes('dav.json'), '.strm 不能提配置文件路径');
    const playURL = strm.body.trim();
    const playPath = new URL(playURL).pathname;

    const wrong = playPath.replace(/\/play\/[^/]+/, '/play/bad-token');
    const denied = await call(strmRoutes, 'GET /play', wrong, {});
    assert.strictEqual(denied.statusCode, 403, '错误 token 应 403');

    const played = await call(strmRoutes, 'GET /play', playPath, {});
    assert.strictEqual(played.statusCode, 302, '正确 token 应 302 到 115');
    assert.ok(String(played.headers.Location || '').includes('pc1'), '应播放第一集');
    assert.strictEqual(downloadCalls, 1, '播放应换一次直链');

    const subPath = '/strm/' + enc('剧集') + '/' + enc('测试剧') + '/' + enc('测试剧 S01E01.srt');
    const sub = await call(strmRoutes, 'GET /strm', subPath, { authorization: auth });
    assert.strictEqual(sub.statusCode, 302, '字幕应可走 DAV 读取');
    assert.ok(String(sub.headers.Location || '').includes('pc2'), '字幕应拿字幕 pc');

    const oldToken = playPath;
    TOKEN.resetCfg();
    const expired = await call(strmRoutes, 'GET /play', oldToken, {});
    assert.strictEqual(expired.statusCode, 403, '轮换 secret 后旧 .strm 链接应失效');
    const fresh = await call(strmRoutes, 'GET /strm', strmPath, { authorization: auth });
    const freshPath = new URL(fresh.body.trim()).pathname;
    const freshPlay = await call(strmRoutes, 'GET /play', freshPath, {});
    assert.strictEqual(freshPlay.statusCode, 302, '轮换后重新生成的 .strm 应能播放');

    assert.ok(listCalls >= 1, '应通过 115 实际目录取每集 pc');
    console.log('strm-routes ok');
  } finally {
    delete process.env.HUB115_DAV_CFG;
    delete process.env.HUB115_STRM_CFG;
    delete process.env.HUB115_DAV_LIBRARY;
    delete process.env.HUB115_DAV_LIVE;
    delete process.env.HUB115_DAV_CACHE;
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
})().catch((e) => { console.error(e); process.exit(1); });
