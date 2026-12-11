'use strict';
// 维护锁测试：既测同进程语义，也真的起多个独立 Node 进程抢同一把文件锁。
// 原来只测同一进程内重复获取，测不出“两个服务同时启动”时两边都拿到锁的问题。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// 测试不能跟正在运行的 7788 抢同一把锁；用临时锁文件隔离。
// 子进程要沿用父进程指定的同一个锁文件，不能各自再算一个，否则等于各抢各的。
const TMP = path.join(os.tmpdir(), 'hub115-maint-lock-' + process.pid + '-' + Date.now() + '.json');
if (!process.env.HUB115_MAINT_LOCK_FILE) process.env.HUB115_MAINT_LOCK_FILE = TMP;
// 心跳和超时调小，才测得出“续租有效”和“心跳停了能回收”，不然要等两分钟。
if (!process.env.HUB115_MAINT_LOCK_HB_MS) process.env.HUB115_MAINT_LOCK_HB_MS = '200';
if (!process.env.HUB115_MAINT_LOCK_STALE_MS) process.env.HUB115_MAINT_LOCK_STALE_MS = '1500';

if (process.argv.includes('--child')) {
  runChild();
} else {
  runMain().catch((e) => {
    console.error(e && e.stack || e);
    process.exitCode = 1;
  });
}

function argOf(name, def) {
  const hit = process.argv.find((a) => a.indexOf('--' + name + '=') === 0);
  return hit ? hit.slice(name.length + 3) : def;
}

function spinUntil(ts) {
  while (Date.now() < ts) { /* 自旋，保证几个子进程尽量同时动手 */ }
}

function sleepSpin(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* 同上，子进程里不需要事件循环 */ }
}

function runChild() {
  const L = require('../lib/maint-lock');
  const mode = argOf('mode', 'once');
  const start = Number(argOf('start', '0'));
  const end = Number(argOf('end', '0'));
  const journal = argOf('journal', '');
  spinUntil(start);

  if (mode === 'once') {
    // 抢到锁的进程要一直按住，等父进程确认完再放；否则先后抢到会被误判成“都成功了”。
    const h = L.enter('一次性争抢');
    const result = argOf('result', '');
    const go = argOf('go', '');
    if (result) fs.writeFileSync(result, JSON.stringify({ pid: process.pid, got: !!h }), 'utf8');
    if (h) {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && !(go && fs.existsSync(go))) sleepSpin(10);
      h.release();
    }
    process.exit(0);
  }

  // 循环抢锁：抢到就记一条 E，放掉记一条 X；父进程据此判断有没有同时两个人持锁。
  while (Date.now() < end) {
    const h = L.enter('循环争抢');
    if (h) {
      fs.appendFileSync(journal, 'E ' + Date.now() + '\n');
      sleepSpin(25);
      fs.appendFileSync(journal, 'X ' + Date.now() + '\n');
      h.release();
    } else {
      sleepSpin(5 + Math.floor(Math.random() * 10));
    }
  }
  process.exit(0);
}

function spawnChild(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [__filename, '--child'].concat(args), {
      env: Object.assign({}, process.env, { HUB115_MAINT_LOCK_FILE: TMP }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    const timer = setTimeout(() => { try { p.kill(); } catch (e) { /* 忽略 */ } reject(new Error('子进程超时：' + args.join(' '))); }, 20000);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error('子进程退出码 ' + code + ' ' + err));
      resolve({ out, err, pid: p.pid });
    });
  });
}

function parseGot(out) {
  const s = String(out || '').trim();
  const i = s.lastIndexOf('{');
  if (i < 0) return null;
  try { return JSON.parse(s.slice(i)); } catch (e) { return null; }
}

function writeLockFile(rec, ageMs) {
  fs.writeFileSync(TMP, JSON.stringify(rec, null, 1), 'utf8');
  const when = (Date.now() - Number(ageMs || 0)) / 1000;
  fs.utimesSync(TMP, when, when);
}

async function runMain() {
  const L = require('../lib/maint-lock');

  // ---------- 一、同进程语义 ----------
  const a = L.enter('容量清理');
  assert.ok(a, '第一个任务应拿到锁');
  assert.strictEqual(L.state().label, '容量清理');
  assert.strictEqual(L.enter('回收站清理'), null, '第二个任务不能同时拿锁');
  a.release();
  assert.strictEqual(L.state(), null);

  const b = L.enter('回收站清理');
  assert.ok(b);
  a.release(); // 旧任务重复释放，不能误删新锁
  assert.strictEqual(L.state().label, '回收站清理');
  b.release();
  b.release();
  assert.strictEqual(L.state(), null);

  // ---------- 二、pidAlive 不能把“没权限”当成“进程已死” ----------
  assert.strictEqual(L.pidAlive(process.pid), true, '自己一定活着');
  assert.strictEqual(L.pidAlive(0), false);
  assert.strictEqual(L.pidAlive(-1), false);

  // 活着的别人 + 心跳是新的：锁不能被抢
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(function(){}, 60000)'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 250));
  writeLockFile({ id: 'alive-token', pid: sleeper.pid, host: os.hostname(), label: '别人的归档', at: Date.now() }, 0);
  assert.strictEqual(L.enter('容量清理'), null, '持锁进程还活着且心跳是新的时不能抢锁');
  assert.ok(L.inspect(), '锁文件应仍然存在');

  // 活着的别人但心跳早停了：说明卡死或 PID 被复用，允许回收
  writeLockFile({ id: 'frozen-token', pid: sleeper.pid, host: os.hostname(), label: '卡死的归档', at: Date.now() - 5000 }, 5000);
  const revived = L.enter('容量清理');
  assert.ok(revived, '进程还活着但心跳停了，应能回收（纯时间兜底 12 小时的做法已去掉）');
  revived.release();
  try { sleeper.kill(); } catch (e) { /* 忽略 */ }

  // ---------- 三、死锁能回收 ----------
  const gone = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await new Promise((r) => gone.on('exit', r));
  assert.strictEqual(L.pidAlive(gone.pid), false, '已经退出的进程应被判为不存在');
  writeLockFile({ id: 'dead-token', pid: gone.pid, host: os.hostname(), label: '崩掉的归档', at: Date.now() - 120000 }, 120000);
  const stolen = L.enter('容量清理');
  assert.ok(stolen, '持锁进程已经死了，应该能回收死锁');
  assert.strictEqual(L.inspect().label, '容量清理');
  stolen.release();
  assert.strictEqual(fs.existsSync(TMP), false, '释放后锁文件应删除');

  // ---------- 四、损坏的锁文件能被回收 ----------
  fs.writeFileSync(TMP, '{ 这不是 JSON', 'utf8');
  const old = (Date.now() - 10000) / 1000;
  fs.utimesSync(TMP, old, old);
  const fixed = L.enter('容量清理');
  assert.ok(fixed, '损坏的锁文件应能被回收');
  fixed.release();

  // 刚写下去、还没写完的锁（2 秒内）不许抢
  fs.writeFileSync(TMP, '', 'utf8');
  assert.strictEqual(L.enter('容量清理'), null, '刚创建的空锁文件不能立刻被抢，可能是别人正在写');
  fs.rmSync(TMP, { force: true });

  // ---------- 四之二、持有期间心跳确实在续租 ----------
  const hb = L.enter('心跳测试');
  assert.ok(hb);
  const t0 = L.__test.statLock().mtimeMs;
  await new Promise((r) => setTimeout(r, 700)); // HB_MS=200，至少续租两次
  const t1 = L.__test.statLock().mtimeMs;
  assert.ok(t1 > t0 + 200, '持锁期间应持续 touch 锁文件当心跳，实际只走了 ' + Math.round(t1 - t0) + 'ms');
  hb.release();

  // ---------- 四之三、回收时撞上新锁必须放回去 ----------
  // 场景：我们读到一把死锁 → 别人把它清掉并建了新锁 → 我们这时才去搬。
  writeLockFile({ id: 'stale-A', pid: 999999, host: os.hostname(), label: '死锁A', at: Date.now() - 60000 }, 60000);
  const entryA = L.__test.statLock();
  writeLockFile({ id: 'fresh-B', pid: process.pid, host: os.hostname(), label: '新锁B', at: Date.now() }, 0);
  const stole = L.__test.steal(entryA);
  assert.strictEqual(stole, false, '要搬的不是原来那把，必须放弃这轮回收');
  assert.strictEqual(L.inspect().id, 'fresh-B', '别人刚建的新锁必须留在原位，不能被搬走');
  fs.rmSync(TMP, { force: true });

  // ---------- 四之四、旧持有者延迟释放不能删掉新锁 ----------
  const slow = L.enter('慢任务');
  assert.ok(slow);
  fs.writeFileSync(TMP, JSON.stringify({ id: 'new-owner', pid: 4242, host: os.hostname(), label: '后来者', at: Date.now() }), 'utf8');
  slow.release();
  assert.ok(fs.existsSync(TMP), '旧持有者释放时不能删掉别人新建的锁');
  assert.strictEqual(L.inspect().id, 'new-owner', '锁文件里仍是后来者的那把');
  fs.rmSync(TMP, { force: true });

  // ---------- 四之五、心跳不能给别人的锁续命 ----------
  const hp = L.enter('心跳竞争');
  assert.ok(hp);
  fs.rmSync(TMP, { force: true });
  fs.writeFileSync(TMP, JSON.stringify({ id: 'other-owner', pid: 4242, host: os.hostname(), label: '别人', at: Date.now() }), 'utf8');
  const m0 = fs.statSync(TMP).mtimeMs;
  assert.strictEqual(L.__test.touchHeld(), false, '锁已经被换人，续租必须失败');
  assert.strictEqual(fs.statSync(TMP).mtimeMs, m0, '不能修改别人锁的文件时间');
  hp.release();
  assert.ok(fs.existsSync(TMP), '释放也不能删掉别人的锁');
  assert.strictEqual(L.inspect().id, 'other-owner', '别人的锁内容不能被改动');
  fs.rmSync(TMP, { force: true });

  // ---------- 五、四个独立进程同时抢，只能有一个成功 ----------
  const start = Date.now() + 800;
  const goFile = TMP + '.go';
  const resultFiles = [0, 1, 2, 3].map((i) => TMP + '.result-' + i);
  const onceKids = resultFiles.map((rf) => spawnChild(['--mode=once', '--start=' + start, '--result=' + rf, '--go=' + goFile]));

  // 等四个子进程都写完自己的结果（抢到锁那个会一直按住）
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !resultFiles.every((f) => fs.existsSync(f))) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const results = resultFiles.filter((f) => fs.existsSync(f)).map((f) => {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; }
  }).filter(Boolean);
  const winners = results.filter((o) => o.got);
  assert.strictEqual(results.length, 4, '四个子进程都应报告结果，实际 ' + results.length + ' 个');
  assert.strictEqual(winners.length, 1, '四个进程同时抢锁，应恰好只有一个成功，实际 ' + winners.length + ' 个');
  assert.ok(fs.existsSync(TMP), '抢到锁的进程还按着锁，文件应该还在');

  fs.writeFileSync(goFile, 'release', 'utf8');
  await Promise.all(onceKids);
  resultFiles.concat([goFile]).forEach((f) => { try { fs.rmSync(f, { force: true }); } catch (e) { /* 忽略 */ } });
  assert.strictEqual(fs.existsSync(TMP), false, '子进程释放后锁文件应删除');

  // ---------- 六、循环争抢期间不能出现两个人同时持锁 ----------
  const stressStart = Date.now() + 600;
  const stressEnd = stressStart + 900;
  const journals = [0, 1, 2].map((i) => path.join(os.tmpdir(), 'hub115-lock-journal-' + process.pid + '-' + i + '-' + Date.now() + '.txt'));
  await Promise.all(journals.map((j) => spawnChild(['--mode=stress', '--start=' + stressStart, '--end=' + stressEnd, '--journal=' + j])));

  const events = [];
  let enters = 0;
  for (const j of journals) {
    if (!fs.existsSync(j)) continue;
    for (const line of fs.readFileSync(j, 'utf8').split('\n')) {
      const m = line.trim().split(' ');
      if (m.length !== 2) continue;
      events.push({ ts: Number(m[1]), type: m[0] });
      if (m[0] === 'E') enters++;
    }
    fs.rmSync(j, { force: true });
  }
  events.sort((x, y) => (x.ts - y.ts) || (x.type === 'X' ? -1 : 1));
  let active = 0;
  let maxActive = 0;
  for (const ev of events) {
    active += ev.type === 'E' ? 1 : -1;
    if (active > maxActive) maxActive = active;
    assert.ok(active >= 0, '事件顺序异常：还没抢到就放锁');
  }
  assert.strictEqual(maxActive, 1, '循环争抢期间出现了多人同时持锁，最大并发 ' + maxActive);
  assert.ok(enters >= 3, '循环争抢应至少成功几次，实际 ' + enters + ' 次');
  assert.strictEqual(active, 0, '收尾后应全部释放');
  fs.rmSync(TMP, { force: true });

  console.log('maint-lock PASS（含 4 进程一次性争抢 + 3 进程循环争抢）');
}
