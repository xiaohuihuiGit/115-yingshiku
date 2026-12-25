'use strict';
// 按账号归并观看记录，供每日推荐判断「谁看过、谁没看、谁喜欢哪类」。
// 数据源就是 lib/progress.js 写出的 data/db/progress/<uid>.json，不额外复制观看记录。
const fs = require('fs');
const path = require('path');
const P = require('./paths');
const C = require('./classify');
const HOT = require('./hot');

const PROGRESS_DIR = P.p('db', 'progress');
const norm = HOT.norm;
const keyOf = (name) => norm(C.cleanTitle(name));
const EPISODE_TAIL = /第\s*(?:\d+|[一二三四五六七八九十百]+)\s*[集话]|全\s*\d+\s*[集话]/g;
// 剧集文件名常带「第01集」，cleanTitle 不会去掉它；去掉后再比，和整季条目对得上
const baseKeyOf = (name) => keyOf(String(name || '').replace(EPISODE_TAIL, ''));
const ENGAGED_RATIO = 0.2;   // 看了 20% 以上算「看过/有兴趣」，不等于看完
const FINISHED_RATIO = 0.9;  // 单片看到 90% 以上算看完；剧集只在单集层面记完成

function readJson(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch (e) { return {}; }
}

function progressOf(uid) {
  try { return readJson(path.join(PROGRESS_DIR, String(uid || 'local') + '.json')); }
  catch (e) { return {}; }
}

function dirOf(x) {
  if (x && x.dir) return String(x.dir);
  const p = C.parse(x && x.name);
  return p.isAnime ? '动画' : p.isSeries ? '剧集' : '电影';
}

// 清理自动入库时用更宽松的匹配：剧集进度可能写成「某剧 第01集」，台账名是整季，
  // 只要同一部剧且只多出「第N集/第N话」这种集数尾巴，就算正在看，别误删。
function episodeTailMatch(b, sk) {
  if (!b || !sk || b.length < 2 || sk.length <= b.length || !sk.startsWith(b)) return false;
  return /^第?(?:\d+|[一二三四五六七八九十百]+)(?:集|话)$/.test(sk.slice(b.length));
}

function addProfile(user) {
  const d = progressOf(user.uid);
  const items = new Map();
  const dirWeights = {};
  const seenDirs = new Set();
  const seen = Array.isArray(d.seen) ? d.seen : [];
  const recent = Array.isArray(d.recent) ? d.recent : [];
  // seen 是长期沉淀；旧文件还没 seen 时先用 recent 兼容
  const rows = seen.length ? seen : recent;
  rows.forEach((x) => {
    if (!x || !x.id) return;
    const key = keyOf(x.name);
    if (!key) return;
    const pos = Math.max(0, Number(x.pos) || 0);
    const dur = Math.max(0, Number(x.dur) || 0);
    const ratio = dur > 0 ? Math.min(1, pos / dur) : 0;
    const isSeries = !!C.parse(x.name).isSeries;
    const engaged = ratio >= ENGAGED_RATIO || pos >= 300;
    const finished = ratio >= FINISHED_RATIO && !isSeries;
    if (!engaged && !finished) return;
    const prev = items.get(key);
    if (prev) {
      prev.engaged = prev.engaged || engaged;
      prev.finished = prev.finished || finished;
      prev.ratio = Math.max(prev.ratio, ratio);
      prev.lastAt = Math.max(prev.lastAt, Number(x.at) || 0);
      return;
    }
    items.set(key, {
      key,
      name: String(x.name || ''),
      dir: dirOf(x),
      ratio,
      engaged,
      finished,
      lastAt: Number(x.at) || 0,
    });
  });
  // 同一部剧看多集时只算一次分类偏好，避免一集一票把权重刷爆
  items.forEach((it) => {
    if (!it.dir || seenDirs.has(it.key + '|' + it.dir)) return;
    seenDirs.add(it.key + '|' + it.dir);
    dirWeights[it.dir] = (dirWeights[it.dir] || 0) + (it.finished ? 2 : 1);
  });
  return {
    uid: String(user.uid || 'local'),
    name: user.name || '本机',
    role: user.role || 'member',
    items,
    dirWeights,
  };
}

// users 传 USERS.all()：只把仍可用的账号算进「几个账号」；
// 没有账号体系时退回本机记录，保证单人使用也能正常判断。
function build(users) {
  const active = (Array.isArray(users) ? users : [])
    .filter((u) => u && u.status === 'active')
    .map((u) => addProfile({ uid: u.id, name: u.nickname || u.name, role: u.role }));
  if (!active.length) active.push(addProfile({ uid: 'local', name: '本机', role: 'owner' }));
  // 旧版本没有账号体系时，观看记录写在 local.json；把这份历史并到管理员，
  // 避免升级账号系统后「以前看过的」全部失效。
  if (active.length) {
    let hasLocal = false;
    try { hasLocal = fs.existsSync(path.join(PROGRESS_DIR, 'local.json')); } catch (e) { hasLocal = false; }
    if (hasLocal) {
      const legacy = addProfile({ uid: 'local', name: '本机历史', role: 'owner' });
      const owner = active.find((p) => p.role === 'admin') || active[0];
      legacy.items.forEach((it) => {
        const prev = owner.items.get(it.key);
        if (prev) {
          prev.engaged = prev.engaged || it.engaged;
          prev.finished = prev.finished || it.finished;
          prev.ratio = Math.max(prev.ratio, it.ratio);
          prev.lastAt = Math.max(prev.lastAt, it.lastAt);
        } else {
          owner.items.set(it.key, it);
        }
      });
      Object.entries(legacy.dirWeights).forEach(([d, n]) => { owner.dirWeights[d] = (owner.dirWeights[d] || 0) + n; });
    }
  }

  const activeCount = active.length;
  // 刚注册、还没看过任何东西的账号先做冷启动：只计入「全家有几个人」，
  // 不参与「谁没看」的覆盖判断；等它第一次产生观看记录后再逐渐计入。
  const coverage = active.filter((p) => p.items.size > 0);
  const coverageCount = coverage.length;
  const titleStats = new Map();
  active.forEach((p) => {
    p.items.forEach((it) => {
      let s = titleStats.get(it.key);
      if (!s) {
        s = { key: it.key, dir: it.dir, watchers: new Set(), finishers: new Set(), lastAt: 0 };
        titleStats.set(it.key, s);
      }
      if (it.engaged) s.watchers.add(p.uid);
      if (it.finished) s.finishers.add(p.uid);
      s.lastAt = Math.max(s.lastAt, it.lastAt || 0);
    });
  });

  // 候选名和观看记录名可能相差年份/副标题，用主干名做一次近似匹配。
  function statsOf(name) {
    const k = keyOf(name);
    if (!k) return null;
    const exact = titleStats.get(k);
    if (exact) return exact;
    for (const [sk, s] of titleStats) {
      if (sk.length >= 3 && k.length >= 3 && (sk.startsWith(k) || k.startsWith(sk))) {
        if (Math.abs(sk.length - k.length) <= 2) return s;
      }
    }
    return null;
  }

  // 清理自动入库时用更宽松的匹配：剧集进度可能写成「某剧 第01集」，台账名是整季，
  // 只要同一部剧且只多出「第N集/第N话」这种集数尾巴，就算正在看，别误删。
  function statsOfLoose(name) {
    const direct = statsOf(name);
    if (direct && direct.watchers && direct.watchers.size) return direct;
    const b = baseKeyOf(name);
    if (!b) return null;
    const exact = titleStats.get(b);
    if (exact && exact.watchers && exact.watchers.size) return exact;
    for (const [sk, s] of titleStats) {
      if (!s || !s.watchers || !s.watchers.size) continue;
      if (sk === b || episodeTailMatch(b, sk)) return s;
    }
    return null;
  }

  function prefOf(p, dir) {
    const total = Object.values(p.dirWeights).reduce((a, b) => a + b, 0);
    return total ? (p.dirWeights[dir] || 0) / total : 0;
  }

  function unseenOf(stats) {
    if (!stats) return coverage.slice();
    return coverage.filter((p) => !stats.watchers.has(p.uid));
  }

  // 对某部候选，算「没看的人里有多少喜欢这个分类」。不是简单平均，
  // 每个人先按自己的观看总量归一化，避免看得多的人把全家的口味带偏。
  function unseenAffinity(stats, dir) {
    return unseenOf(stats).reduce((a, p) => a + prefOf(p, dir), 0);
  }

  const dirDemand = {};
  active.forEach((p) => {
    Object.entries(p.dirWeights).forEach(([d, n]) => { dirDemand[d] = (dirDemand[d] || 0) + n; });
  });
  const dirTotal = Object.values(dirDemand).reduce((a, b) => a + b, 0) || 1;
  function dirShare(dir) { return (dirDemand[dir] || 0) / dirTotal; }

  return { active, activeCount, coverageCount, titleStats, statsOf, statsOfLoose, unseenOf, unseenAffinity, prefOf, dirDemand, dirShare };
}

module.exports = { build, keyOf, baseKeyOf, episodeTailMatch };
