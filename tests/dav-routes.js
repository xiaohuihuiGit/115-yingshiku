'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dav-routes-'));
const cfgFile = path.join(temp, 'dav.json');
const libFile = path.join(temp, 'library.json');
const cacheFile = path.join(temp, 'pickcodes.json');
fs.writeFileSync(cfgFile, JSON.stringify({ password: 'testpass', createdAt: '2026-12-11T00:00:00.000Z' }), 'utf8');
fs.writeFileSync(libFile, JSON.stringify({
  items: [
    { id: 'done1', fid: 'fid1', title: '测试电影', finalName: '测试电影.mkv', dir: '电影', state: 'done', percent: 100, files: [{ name: '测试电影.mkv', size: 1000 }, { name: '测试电影.srt', size: 10 }] },
    { id: 'done2', title: '4K测试', finalName: '4K测试.mkv', dir: '4K原盘电影', state: 'done', percent: 100 },
    { id: 'deleted', title: '已删除', finalName: 'x.mkv', dir: '电影', state: 'deleted', deletedAt: 1 },
    { id: 'failed', title: '下载失败', finalName: 'y.mkv', dir: '电影', state: 'dl_failed', percent: 12 },
    { id: 'nofile', title: '没文件', dir: '剧集', state: 'done', percent: 100 },
    { id: 'folderonly', title: '只有文件夹', finalName: '剧集文件夹', dir: '剧集', state: 'done', percent: 100 },
  ],
}), 'utf8');
process.env.HUB115_DAV_CFG = cfgFile;
process.env.HUB115_DAV_LIBRARY = libFile;
process.env.HUB115_DAV_CACHE = cacheFile;
// 测试必须只看临时库；否则本机存在 data/cache/library-live.json 时，
// 真实库会盖掉 fixtures，CI 和本地就会出现两套结果。
process.env.HUB115_DAV_LIVE = path.join(temp, 'live-missing.json');

const N = require('../lib/n115');
let searchCalls = 0;
let downloadCalls = 0;
let listCalls = 0;
N.listAll = async () => {
  listCalls++;
  return [
    { fid: 'x1', n: '测试电影.mkv', s: 1000, pc: 'pc1' },
    { fid: 'x2', n: '测试电影.srt', s: 10, pc: 'pc2' },
  ];
};
N.searchFiles = async (name) => {
  searchCalls++;
  return [{ name, pc: 'pc1' }];
};
N.fileDownloadUrl = async (pc) => {
  downloadCalls++;
  return { ok: true, url: 'https://115.example/' + pc };
};

const C = require('../lib/dav-cache');
const DAV = require('../lib/routes/dav');
const routes = DAV({});
C._clear();

const auth = 'Basic ' + Buffer.from('dav:testpass').toString('base64');
function req(pathname, headers) {
  return { url: pathname, headers: headers || {}, socket: { encrypted: false } };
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
async function call(key, pathname, headers) {
  const r = res();
  await routes[key](req(pathname, headers), null, {}, r);
  return r;
}
const enc = encodeURIComponent;
const dirMovie = enc('电影');
const dir4k = enc('4K原盘电影');
const title = enc('测试电影');

(async () => {
  try {
    const opt = await call('OPTIONS /dav', '/dav');
    assert.strictEqual(opt.statusCode, 200, 'OPTIONS 应 200');
    assert.ok(/PROPFIND/.test(opt.headers.Allow || ''), 'OPTIONS 应声明 PROPFIND');
    assert.ok(/1,2/.test(opt.headers.DAV || ''), 'OPTIONS 应声明 DAV 1,2');

    const noAuth = await call('PROPFIND /dav', '/dav');
    assert.strictEqual(noAuth.statusCode, 401, '无密码应 401');

    const root0 = await call('PROPFIND /dav', '/dav', { authorization: auth, depth: '0' });
    assert.strictEqual(root0.statusCode, 207);
    assert.ok(root0.body.includes('/dav/'), 'Depth 0 应包含自己');
    assert.ok(!root0.body.includes('/dav/' + dirMovie + '/'), 'Depth 0 不应列子目录');

    const root1 = await call('PROPFIND /dav', '/dav', { authorization: auth, depth: '1' });
    assert.strictEqual(root1.statusCode, 207);
    assert.ok(root1.body.includes('/dav/' + dirMovie + '/'), 'Depth 1 应列电影分类');
    assert.ok(root1.body.includes('/dav/' + dir4k + '/'), '应使用真实 4K原盘电影 目录');
    assert.ok(root1.body.includes('4K 原盘'), '4K 分类应有显示名');
    assert.ok(!root1.body.includes('已删除'), '已删除条目不应暴露');
    assert.ok(!root1.body.includes('下载失败'), '下载失败条目不应暴露');
    assert.ok(!root1.body.includes('/dav/' + enc('剧集') + '/'), '只有文件夹、没有媒体文件的分类不应出现');

    const cat4k = await call('PROPFIND /dav', '/dav/' + dir4k, { authorization: auth, depth: '1' });
    assert.strictEqual(cat4k.statusCode, 207);
    assert.ok(cat4k.body.includes('4K测试'), '真实 4K 目录应能列出条目');

    const item = await call('PROPFIND /dav', '/dav/' + dirMovie + '/' + title, { authorization: auth, depth: '1' });
    assert.strictEqual(item.statusCode, 207);
    assert.ok(item.body.includes('测试电影.mkv'), '应列视频');
    assert.ok(item.body.includes('测试电影.srt'), '应列字幕');

    const gone = await call('PROPFIND /dav', '/dav/' + dirMovie + '/' + enc('已删除'), { authorization: auth, depth: '1' });
    assert.strictEqual(gone.statusCode, 404, '已删除条目应 404');

    const filePath = '/dav/' + dirMovie + '/' + title + '/' + enc('测试电影.mkv');
    const g1 = await call('GET /dav', filePath, { authorization: auth });
    assert.strictEqual(g1.statusCode, 302, '第一次播放应 302 到 115');
    assert.ok(String(g1.headers.Location || '').includes('pc1'), '应拿到 pc1 直链');
    assert.strictEqual(searchCalls, 0, '文件夹条目应从 115 目录直接拿 pc，不再 searchFiles');
    assert.strictEqual(downloadCalls, 1, '第一次应换一次直链');
    assert.strictEqual(C.size(), 1, '应缓存 pickcode');
    assert.strictEqual(listCalls, 1, '同一条目只列一次 115 目录');

    const g2 = await call('GET /dav', filePath, { authorization: auth });
    assert.strictEqual(g2.statusCode, 302);
    assert.strictEqual(searchCalls, 0, '第二次应命中 pickcode 缓存');
    assert.strictEqual(listCalls, 1, '第二次不应再列 115 目录');
    assert.strictEqual(downloadCalls, 2, '第二次仍要换直链，直链不能长期缓存');

    const singlePath = '/dav/' + dir4k + '/' + enc('4K测试') + '/' + enc('4K测试.mkv');
    const s1 = await call('GET /dav', singlePath, { authorization: auth });
    assert.strictEqual(s1.statusCode, 302, '单文件条目也应能播');
    assert.strictEqual(searchCalls, 1, '单文件没有目录可列，才回退 searchFiles');
    assert.strictEqual(downloadCalls, 3, '单文件也应换一次直链');

    const missing = await call('GET /dav', '/dav/' + dirMovie + '/' + title + '/' + enc('不存在.mkv'), { authorization: auth });
    assert.strictEqual(missing.statusCode, 404, '不存在的文件应 404，不应去 115 查');

    console.log('dav-routes ok');
  } finally {
    delete process.env.HUB115_DAV_CFG;
    delete process.env.HUB115_DAV_LIBRARY;
    delete process.env.HUB115_DAV_CACHE;
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
})().catch((e) => { console.error(e); process.exit(1); });