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

const OB = require('../lib/submit-outbox');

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
  const db = JSON.parse(fs.readFileSync(OB.FILE, 'utf8'));
  const got = db.items.map((x) => x.key).sort();
  assert.deepStrictEqual(got, keys.slice().sort(), '三个进程同时记录，三条都不该丢，实际：' + JSON.stringify(got));
  console.log('submit-outbox PASS（含 3 进程并发写入不丢）');
  fs.rmSync(path.dirname(process.env.HUB115_DB_DIR), { recursive: true, force: true });
}

multiProcess().catch((e) => {
  console.error(e && e.stack || e);
  process.exitCode = 1;
});
