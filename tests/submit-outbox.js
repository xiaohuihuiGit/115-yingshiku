'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');

// 子进程要跟父进程用同一个库目录，不能各自再建一个临时目录。
if (!process.env.HUB115_DB_DIR) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-outbox-test-'));
  process.env.HUB115_DB_DIR = path.join(tmp, 'db');
}
fs.mkdirSync(process.env.HUB115_DB_DIR, { recursive: true });
// 测试里把等锁时间调短，不然“拿不到锁”这一条要等两秒
if (!process.env.HUB115_OUTBOX_LOCK_MS) process.env.HUB115_OUTBOX_LOCK_MS = '400';
// 锁路径按约定自己算，这样同一份测试也能拿去跑老版本做对照
const LOCKFILE = path.join(process.env.HUB115_DB_DIR, 'submit-outbox.json.lock');

const OB = require('../lib/submit-outbox');
const FL = require('../lib/file-lock');

if (process.argv.includes('--child')) {
  const argOf = (n) => {
    const hit = process.argv.find((a) => a.indexOf('--' + n + '=') === 0);
    return hit ? hit.slice(n.length + 3) : '';
  };
  const start = Number(argOf('start') || 0);
  while (Date.now() < start) { /* 等齐再写 */ }
  OB.record(argOf('key'), argOf('url'), 'offline');
  process.exit(0);
}

const key = 'offline:abc123';
const url = 'magnet:?xt=urn:btih:ABC123';
OB.record(key, url, 'offline');

let block = OB.recentBlock(key);
assert.ok(block.blocked, '待提交记录应在短时间内挡住重复提交');
assert.strictEqual(block.status, 'pending');

const again = OB.record(key, url, 'offline');
assert.strictEqual(again.attempts, 2, '重复记录应累加尝试次数，便于排查反复提交');

OB.mark(key, 'submitted', { hash: 'hash-1' });
block = OB.recentBlock(key);
assert.ok(block.blocked, '已提交记录仍应在 60 秒内挡住重复提交');
assert.strictEqual(block.status, 'submitted');

OB.mark(key, 'unknown');
block = OB.recentBlock(key);
assert.ok(block.blocked, '结果未知记录应在 30 秒内挡住重复提交');
assert.strictEqual(block.status, 'unknown');

const pending = OB.pending();
assert.ok(pending.some((x) => x.key === key), '待对账记录应进入 pending 列表');

const remaining = OB.reconcile([{ url, hash: 'hash-2' }]);
assert.ok(!remaining.some((x) => x.key === key), '对账到 115 任务后不应再留在 pending');

OB.mark(key, 'failed');
block = OB.recentBlock(key);
assert.ok(block.blocked, '被 115 拒绝后也应有很短的重复提交保护');
assert.strictEqual(block.status, 'failed');

// ---------- 只有 hash 没有链接时也能认回来 ----------
const key2 = 'offline:byhash';
OB.record(key2, '', 'offline');
OB.mark(key2, 'unknown', { hash: 'H-ONLY' });
const left2 = OB.reconcile([{ hash: 'H-ONLY' }]);
assert.ok(!left2.some((x) => x.key === key2), '任务列表只回 hash 时，也应对账成功');

const s = OB.stats();
assert.ok(s.total >= 2 && s.submitted >= 1 && s.failed >= 1, '统计应反映各状态条数：' + JSON.stringify(s));

// ---------- 拿不到锁时不能写主文件 ----------
function lockedWriteTest() {
  OB.clear();
  OB.record('base-1', 'magnet:?xt=base', 'offline'); // 先有主文件
  const before = fs.readFileSync(OB.FILE, 'utf8');
  const beforeMtime = fs.statSync(OB.FILE).mtimeMs;

  // 假装另一个进程正拿锁不放
  fs.writeFileSync(LOCKFILE, JSON.stringify({ id: 'other-owner', pid: 424242, at: Date.now() }), { flag: 'wx' });
  try {
    const t0 = Date.now();
    OB.record('locked-1', 'magnet:?xt=locked', 'offline');
    const cost = Date.now() - t0;
    assert.ok(cost >= 200, '拿不到锁应当等一会儿再放弃，实际只等了 ' + cost + 'ms');
    assert.strictEqual(fs.readFileSync(OB.FILE, 'utf8'), before, '没拿到锁就绝不该改主文件');
    assert.strictEqual(fs.statSync(OB.FILE).mtimeMs, beforeMtime, '主文件修改时间也不该变');
    const seen = OB.pending().map((x) => x.key);
    assert.ok(seen.indexOf('locked-1') >= 0, '拿不到锁的记录应写进自己的分片，读取时能看见，实际：' + JSON.stringify(seen));
    const shard = path.join(process.env.HUB115_DB_DIR, 'submit-outbox.' + process.pid + '.json');
    assert.ok(fs.existsSync(shard), '应生成自己 pid 的分片文件');
  } finally {
    try { fs.rmSync(LOCKFILE, { force: true }); } catch (e) { /* 忽略 */ }
  }

  // 锁放开后，下一次写入应把分片合并进主文件
  OB.record('base-2', 'magnet:?xt=base2', 'offline');
  const merged = JSON.parse(fs.readFileSync(OB.FILE, 'utf8')).items.map((x) => x.key);
  assert.ok(merged.indexOf('locked-1') >= 0, '合并后主文件应包含之前分片里的记录：' + JSON.stringify(merged));
  assert.ok(merged.indexOf('base-1') >= 0 && merged.indexOf('base-2') >= 0, '主文件原有记录不能丢：' + JSON.stringify(merged));
  console.log('outbox 未持锁不写主文件 PASS');
}

// ---------- 旧持有者释放不能删掉新锁 ----------
function unlockGuardTest() {
  OB.clear();
  const mine = OB.__test.tryLock(200);
  assert.ok(mine, '应当能创建锁');
  // 在“决定释放 → 真正动手”之间插一手：锁被后来者接管（模拟旧持有者卡了一下）
  let fired = false;
  FL.__test.setHook((point) => {
    if (point !== 'beforeReleaseRename' || fired) return;
    fired = true;
    fs.rmSync(LOCKFILE, { force: true });
    fs.writeFileSync(LOCKFILE, JSON.stringify({ id: 'later-owner', pid: 999, host: os.hostname(), at: Date.now() }), 'utf8');
  });
  try {
    OB.__test.unlock(mine);
  } finally {
    FL.__test.setHook(null);
  }
  assert.ok(fired, '钩子应被触发，否则这条测试没测到竞争窗口');
  assert.ok(fs.existsSync(LOCKFILE), '释放时发现锁不是自己的，不能删');
  assert.strictEqual(JSON.parse(fs.readFileSync(LOCKFILE, 'utf8')).id, 'later-owner', '锁里应仍是后来者的 id');
  fs.rmSync(LOCKFILE, { force: true });
  console.log('outbox 延迟释放 PASS');
}

// ---------- 回收过期锁时撞上别人新建的锁 ----------
function staleRaceTest() {
  OB.clear();
  // 造一把“看着过期”的锁：老 owner、60 秒前的时间
  fs.writeFileSync(LOCKFILE, JSON.stringify({ id: 'old-owner', pid: 909090, host: os.hostname(), at: Date.now() - 60000 }), 'utf8');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(LOCKFILE, old, old);

  // 在“判定过期 → rename 搬走”之间插一手：换成别人刚建的新锁
  let fired = false;
  FL.__test.setHook((point) => {
    if (point !== 'beforeStealRename' || fired) return;
    fired = true;
    fs.rmSync(LOCKFILE, { force: true });
    fs.writeFileSync(LOCKFILE, JSON.stringify({ id: 'new-owner', pid: 777, host: os.hostname(), at: Date.now() }), 'utf8');
  });

  let mine = null;
  try {
    mine = OB.__test.tryLock(150);
  } finally {
    FL.__test.setHook(null);
  }

  assert.strictEqual(mine, null, '要回收的已经不是我判定过期的那把，不能把锁抢过来');
  assert.ok(fs.existsSync(LOCKFILE), '别人新建的锁必须还在原位');
  assert.strictEqual(JSON.parse(fs.readFileSync(LOCKFILE, 'utf8')).id, 'new-owner', '新锁不能被搬走或删掉');
  if (mine) OB.__test.unlock(mine);
  fs.rmSync(LOCKFILE, { force: true });
  console.log('outbox 回收撞新锁 PASS');
}

// ---------- 三个进程同时各记一条，不能互相覆盖 ----------
async function multiProcess() {
  OB.clear();
  const start = Date.now() + 400;
  const keys = ['k-1', 'k-2', 'k-3'];
  await Promise.all(keys.map((k) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [__filename, '--child', '--start=' + start, '--key=' + k, '--url=magnet:?xt=' + k], {
      env: Object.assign({}, process.env, { HUB115_DB_DIR: process.env.HUB115_DB_DIR }),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('子进程失败 ' + code + ' ' + err))));
  })));

  // 主文件可能还没合并，写在分片里的也要能读到
  const seen = OB.pending().map((x) => x.key).sort();
  assert.deepStrictEqual(seen, keys.slice().sort(), '三个进程同时记录，三条都不该丢，实际：' + JSON.stringify(seen));

  // 再触发一次写入，把分片合并进主文件
  OB.record('k-4', 'magnet:?xt=k-4', 'offline');
  const merged = JSON.parse(fs.readFileSync(OB.FILE, 'utf8')).items.map((x) => x.key).sort();
  assert.deepStrictEqual(merged, keys.concat(['k-4']).sort(), '合并进主文件后四条都要在，实际：' + JSON.stringify(merged));
  console.log('submit-outbox PASS（含 3 进程并发写入不丢）');
  fs.rmSync(path.dirname(process.env.HUB115_DB_DIR), { recursive: true, force: true });
}

lockedWriteTest();
unlockGuardTest();
staleRaceTest();
multiProcess().catch((e) => {
  console.error(e && e.stack || e);
  process.exitCode = 1;
});
