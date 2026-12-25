'use strict';
/*
 * 3.0 扩展接口：私人片库、多用户、AI 找片、为你推荐、备份恢复。
 *
 * 这一层只做“产品功能”，不碰服务启动和线上数据：
 *  - 私人片库必须 isOwnerReq；普通 admin 也不能管理或查看未共享的私人条目。
 *  - 所有列表/搜索/播放出口已经在各自路由里接 PRIVATE 过滤，这里只负责管理动作。
 *  - AI 找片先查本地规则；片名/角色线索认不出时会拿查询词去公开资料站和豆瓣核对，不上传观看记录；对话记录只按账号存本机。
 */
const path = require('path');
const PATHS = require('../paths');
const LIVE_TV = require('../live-tv');
const SITE = require('../site');
const { createEngine: createAiFind } = require('../ai-find');
const AI_CHAT = require('../ai-chat-store');
const AI_NOTICE = require('../ai-notice');

const MB = 1024 * 1024;
const GB = 1024 * MB;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function norm(s) { return String(s || '').toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】]/g, ''); }
function uniq(a) { return [...new Set(a.filter(Boolean))]; }
function fmtSize(b) { return Number(b) >= GB ? (Number(b) / GB).toFixed(1) + ' GB' : Math.round((Number(b) || 0) / MB) + ' MB'; }

// 给外部解析加一个硬上限：AI 找片不能因为豆瓣/资源站慢而把页面卡死。
function withTimeout(p, ms, fallback) {
  return Promise.race([
    Promise.resolve(p).catch(() => fallback),
    sleep(ms).then(() => fallback),
  ]);
}

const TYPE_WORDS = [
  ['科幻', ['科幻', '太空', '外星', '未来', '赛博']],
  ['喜剧', ['喜剧', '搞笑', '好笑', '幽默']],
  ['恐怖', ['恐怖', '吓人', '惊悚', '鬼片', '灵异']],
  ['动作', ['动作', '打斗', '枪战', '武侠', '功夫']],
  ['悬疑', ['悬疑', '推理', '烧脑', '反转']],
  ['爱情', ['爱情', '恋爱', '浪漫', '甜']],
  ['犯罪', ['犯罪', '警匪', '黑帮', '缉毒']],
  ['动画', ['动画', '动漫', '卡通', '番剧']],
  ['纪录片', ['纪录片', '纪实']],
  ['家庭', ['家庭', '亲子', '儿童', '小孩']],
  ['冒险', ['冒险', '探险']],
  ['奇幻', ['奇幻', '魔法', '神话']],
  ['战争', ['战争', '二战', '抗战']],
  ['剧情', ['剧情', '文艺']],
];
const REGION_WORDS = [
  ['国产', ['国产', '中国', '内地', '大陆']],
  ['香港', ['香港', '港片', '港剧']],
  ['台湾', ['台湾', '台剧']],
  ['日本', ['日本', '日剧', '日漫', '日影']],
  ['韩国', ['韩国', '韩剧', '韩影']],
  ['美国', ['美国', '美剧', '好莱坞']],
  ['英国', ['英国', '英剧']],
  ['法国', ['法国', '法剧']],
  ['泰国', ['泰国', '泰剧']],
  ['印度', ['印度', '宝莱坞']],
];
const MOODS = [
  ['轻松', ['轻松', '下饭', '解压', '不用动脑', '合家欢']],
  ['烧脑', ['烧脑', '费脑', '反转多']],
  ['刺激', ['刺激', '爽', '紧张', '高能']],
  ['治愈', ['治愈', '温暖', '暖心']],
  ['感动', ['感动', '好哭', '催泪']],
  ['适合孩子', ['适合孩子', '小孩看', '儿童', '亲子']],
  ['全家', ['全家', '一家人', '家庭一起']],
];

function parseIntent(q) {
  const raw = String(q || '').trim();
  const s = raw.toLowerCase();
  const types = [];
  for (const [name, words] of TYPE_WORDS) if (words.some((w) => s.includes(w))) types.push(name);
  const regions = [];
  for (const [name, words] of REGION_WORDS) if (words.some((w) => s.includes(w))) regions.push(name);
  const moods = [];
  for (const [name, words] of MOODS) if (words.some((w) => s.includes(w))) moods.push(name);
  let yearMin = 0, yearMax = 0;
  const ys = [...raw.matchAll(/(19|20)\d{2}/g)].map((m) => Number(m[0])).filter((y) => y >= 1900 && y <= 2035);
  if (ys.length) {
    const y = Math.min(...ys);
    yearMin = y; yearMax = y;
    if (/以后|之后|起|以来/.test(raw)) yearMax = 0;
  } else if (/90\s*年代|九十年代/.test(raw)) { yearMin = 1990; yearMax = 1999; }
  else if (/80\s*年代|八十年代/.test(raw)) { yearMin = 1980; yearMax = 1989; }
  else if (/老片|经典老片/.test(raw)) { yearMax = 2005; }
  else if (/新片|最近|今年|这两年|近期/.test(raw)) { yearMin = 2024; }
  let ratingMin = 0;
  const rm = raw.match(/(\d(?:\.\d)?)\s*分(?:以上|以上?的)?/);
  if (rm) ratingMin = Math.min(10, Math.max(0, Number(rm[1]) || 0));
  else if (/高分|口碑好|评分高|好评/.test(raw)) ratingMin = 8;
  // 去掉意图词，剩下的当作片名/人名线索
  let title = raw;
  for (const [, words] of TYPE_WORDS) for (const w of words) title = title.replace(new RegExp(w, 'gi'), '');
  for (const [, words] of REGION_WORDS) for (const w of words) title = title.replace(new RegExp(w, 'gi'), '');
  for (const [, words] of MOODS) for (const w of words) title = title.replace(new RegExp(w, 'gi'), '');
  title = title.replace(/\d{4}年|\d+(?:\.\d+)?\s*分|找|来|想看|推荐|一部|几部|点|的|片|电影|剧|电视剧|动漫|适合|有没有|有什么|给我|帮我|那种|类似|好看|高分|以上|左右|最好|最好看|片名|叫/g, ' ')
    .replace(/[，。！？、,.!?]/g, ' ').replace(/\s+/g, ' ').trim();
  // 单字不是有效片名线索（"适合全家看的科幻片"曾残留"看"，让《看不见的客人》误命中）
  title = title.split(' ').filter((t) => t && t.length >= 2).join(' ');
  return { raw, types, regions, moods, yearMin, yearMax, ratingMin, title };
}

function metaOf(SCRAPE, name) {
  try { return (SCRAPE && SCRAPE.get && SCRAPE.get(name)) || {}; } catch (e) { return {}; }
}

function yearOfName(name) {
  const m = String(name || '').match(/(19|20)\d{2}/);
  return m ? Number(m[0]) : 0;
}

function reasonOf(it, meta, intent, profile) {
  const parts = [];
  if (intent.types.length && meta.types && meta.types.some((t) => intent.types.includes(t))) parts.push(intent.types.filter((t) => meta.types.includes(t)).join('、'));
  if (intent.regions.length && meta.region && intent.regions.includes(meta.region)) parts.push(meta.region);
  if (intent.moods.length) parts.push(intent.moods.join('、'));
  if (meta.rate) parts.push('豆瓣 ' + meta.rate);
  if (profile && profile.dirWeights && profile.dirWeights[it.dir]) parts.push('你常看' + it.dir);
  if (!parts.length) parts.push(meta.types && meta.types.length ? meta.types.slice(0, 2).join('、') : (it.dir || '影视库'));
  return parts.join(' · ');
}

module.exports = function v3Extras(ctx) {
  const {
    PRIVATE, USERS, LIVE, BACKUP, WATCH, PROG, SCRAPE, META, C, REL, S, findWithFix,
    isOwnerReq, currentUser, ownerOf, audit, actorOf, ipOf, N, PATHS: P, favs, accountUid,
  } = ctx;

  const owner = (req) => !!(isOwnerReq && isOwnerReq(req));
  const me = (req) => { try { return currentUser ? currentUser(req) : null; } catch (e) { return null; } };
  const myUid = (req) => {
    if (typeof accountUid === 'function') {
      try { return String(accountUid(req) || 'guest'); } catch (e) { /* 回退旧口径 */ }
    }
    const u = me(req);
    if (u && u.id) return String(u.id);
    if (owner(req)) {
      try { return String((ownerOf && ownerOf().uid) || 'local'); } catch (e) { return 'local'; }
    }
    return 'guest';
  };
  const safeUsers = () => {
    try {
      return (USERS.all() || []).filter((u) => u && u.status === 'active').map((u) => ({
        id: String(u.id), name: String(u.nickname || u.name || u.phone || '未命名'),
        role: String(u.role || 'member'), phone: String(u.phone || ''), avatar: String(u.avatar || ''),
        createdAt: Number(u.createdAt) || 0,
      }));
    } catch (e) { return []; }
  };
  const visibleItems = (req) => {
    const rows = (LIVE.cache && LIVE.cache.items) || [];
    return PRIVATE && PRIVATE.visibleItems ? PRIVATE.visibleItems(req, rows) : rows;
  };
  const profileOf = (req) => {
    try {
      const p = WATCH.build(USERS.all());
      const uid = myUid(req);
      return (p.active || []).find((x) => String(x.uid) === uid) || null;
    } catch (e) { return null; }
  };
  const AI_FIND = createAiFind({ SCRAPE, META, REL, findWithFix, WATCH });
  const aiItems = (req) => visibleItems(req).filter((x) => x && x.name && !/\.(srt|ass|nfo|jpg|png)$/i.test(x.name));
  // 老对话里当时「库里没有」的片，如果现在已经入库，打开对话时补一条可播放通知
  const reconcileAiConv = (req, uid, conversation) => {
    try {
      return AI_NOTICE.reconcile(conversation, uid, aiItems(req), {
        chat: AI_CHAT,
        metaOf: (name) => metaOf(SCRAPE, name),
      });
    } catch (e) { return conversation; }
  };
  const aiRun = async (req, body, onStep) => {
    const q = String((body && body.q) || '').trim().slice(0, 120);
    if (!q) return { ok: false, msg: '说说你想看什么，比如“杨幂的电视剧”或“成龙电影”' };
    const profile = profileOf(req);
    const watched = new Set();
    if (profile) for (const k of profile.items.keys()) watched.add(k);
    const out = await AI_FIND.run({
      q, items: aiItems(req), profile, watched,
      // 新交互默认「输入一句话就自动去网上补搜」；只有老调用方显式传 web:false 才只查本地
      autoWeb: !(body && body.web === false),
      onStep,
    });
    // 对话记录按登录账号隔离保存在服务端，刷新/换设备都还在；保存失败不影响这次回答
    if (out && out.ok) {
      try {
        const saved = AI_CHAT.saveTurn(myUid(req), (body && body.cid) || '', q, out, (body && body.turnId) || '');
        if (saved) {
          out.conversationId = saved.conversation.id;
          out.conversationTitle = saved.conversation.title;
          out.turnId = saved.turnId;
        }
      } catch (e) { /* 记录落盘失败不打断找片 */ }
    }
    return out;
  };

  return {
    // ---------- 私人片库（只有 owner 能管理） ----------
    'GET /api/v3/private/list': async (req) => {
      if (!owner(req)) return { ok: false, msg: '只有超级管理员能管理私人片库' };
      return PRIVATE.list(req);
    },

    'POST /api/v3/private/add': async (req, u, body) => {
      if (!owner(req)) return { ok: false, msg: '只有超级管理员能管理私人片库' };
      const r = await PRIVATE.add(req, body || {});
      if (r.ok) { try { audit(ipOf(req), 'private-library', '设为私人：' + r.item.name, actorOf(req)); } catch (e) {} }
      return r;
    },

    'POST /api/v3/private/remove': async (req, u, body) => {
      if (!owner(req)) return { ok: false, msg: '只有超级管理员能管理私人片库' };
      const r = PRIVATE.remove(req, body || {});
      if (r.ok) { try { audit(ipOf(req), 'private-library', '取消私人：' + r.item.name, actorOf(req)); } catch (e) {} }
      return r;
    },

    'POST /api/v3/private/rebuild': async (req, u, body) => {
      if (!owner(req)) return { ok: false, msg: '只有超级管理员能管理私人片库' };
      return PRIVATE.rebuild(req, body || {});
    },

    'POST /api/v3/private/share': async (req, u, body) => {
      if (!owner(req)) return { ok: false, msg: '只有超级管理员能管理私人片库' };
      const r = PRIVATE.share(req, body || {});
      if (r.ok) { try { audit(ipOf(req), 'private-library', '共享私人片：' + r.item.name + ' → ' + (r.item.shareTo || []).length + ' 人', actorOf(req)); } catch (e) {} }
      return r;
    },

    // ---------- 多用户 ----------
    'GET /api/v3/users': async (req) => {
      if (!owner(req)) return { ok: false, msg: '需要超级管理员权限' };
      const users = safeUsers();
      let profiles = { active: [] };
      try { profiles = WATCH.build(USERS.all()); } catch (e) { profiles = { active: [] }; }
      const rows = users.map((u) => {
        const p = (profiles.active || []).find((x) => String(x.uid) === u.id);
        return {
          ...u,
          watched: p ? p.items.size : 0,
          dirs: p ? Object.entries(p.dirWeights || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([d]) => d) : [],
          owner: u.id === myUid(req),
        };
      });
      const privateList = (() => { try { return PRIVATE.list(req); } catch (e) { return { items: [] }; } })();
      return {
        ok: true, users: rows, count: rows.length,
        ownerUid: myUid(req),
        private: { total: privateList.count || 0, shared: privateList.sharedCount || 0 },
        note: 'owner 是 owner.json 里那个人；admin 只能管普通设置，不能看 owner 没共享的私人片。',
      };
    },

    // ---------- AI 找片（本地理解，不传云端） ----------
    // 返回结构兼容旧版（ok/q/intent/person/items/web/webTimeout/msg），
    // 新增 answer/steps/shortlist/miss/actions 供对话式界面使用。
    'POST /api/v3/ai-find': async (req, u, body) => aiRun(req, body || {}),

    // 当前账号的 AI 找片对话记录：列表 / 单条详情；只能读写自己账号的文件
    'GET /api/v3/ai-find/history': async (req, u) => {
      const uid = myUid(req);
      const cid = String(u.searchParams.get('cid') || '').trim();
      if (cid) {
        let conversation = AI_CHAT.get(uid, cid);
        if (!conversation) return { ok: false, msg: '这条对话记录不存在或已删除' };
        conversation = reconcileAiConv(req, uid, conversation);
        return { ok: true, conversation };
      }
      return { ok: true, items: AI_CHAT.list(uid) };
    },

    'POST /api/v3/ai-find/history/delete': async (req, u, body) => {
      const cid = String((body && body.cid) || '').trim();
      if (!cid) return { ok: false, msg: '缺少对话编号' };
      return AI_CHAT.remove(myUid(req), cid);
    },

    'POST /api/v3/ai-find/history/clear': async (req) => AI_CHAT.clear(myUid(req)),

    // 同一套检索的流式版：每完成一步写一行 NDJSON，让前端能显示「正在查作品 / 去网上搜」
    'POST /api/v3/ai-find/stream': async (req, u, body, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      });
      try { res.flushHeaders(); } catch (e) { /* 忽略 */ }
      let closed = false;
      res.on('close', () => { closed = true; });
      const write = (obj) => {
        if (closed || res.writableEnded) return;
        try { res.write(JSON.stringify(obj) + '\n'); } catch (e) { closed = true; }
      };
      try {
        const out = await aiRun(req, body || {}, (step) => write({ type: 'step', step }));
        write({ type: 'result', data: out });
      } catch (e) {
        write({ type: 'error', msg: (e && e.message) || 'AI 找片暂时不可用' });
      }
      try { res.end(); } catch (e) { /* 已断开 */ }
      return undefined;
    },

    // AI 找片结果里的资源站条目有时只带 siteId（列表没暴露磁力），点「取磁力」时现取一次
    'POST /api/v3/ai-find/magnet': async (req, u, body) => {
      const siteId = String((body && body.siteId) || '').trim();
      const title = String((body && body.title) || '').trim();
      if (!siteId) return { ok: false, msg: '这条资源没有磁力编号' };
      const rm = await withTimeout(SITE.resMagnet(siteId, { timeoutMs: 6500 }), 9000, null);
      let magnet = (rm && rm.ok && rm.magnet) || '';
      if (!magnet) {
        const d = await withTimeout(SITE.btDetail(siteId), 9000, null);
        magnet = (d && d.ok && d.magnet) || '';
      }
      if (!magnet) return { ok: false, msg: '这条资源暂时取不到磁力，稍等几秒再点一次' };
      return { ok: true, magnet, title };
    },

    // ---------- TV 电视直播：频道表 + 同源代理 ----------
    'GET /api/v3/live/channels': async () => LIVE_TV.list(),

    'GET /api/v3/live/epg': async (req, u) => LIVE_TV.epg(String(u.searchParams.get('ch') || '')),

    'GET /api/v3/live/proxy': async (req, u, body, res) => LIVE_TV.proxy(req, u, res),

    // ---------- 为你推荐 ----------
    'GET /api/v3/recommend': async (req) => {
      const items = visibleItems(req);
      const uid = myUid(req);
      let starMap = {};
      try { if (favs && typeof favs.map === 'function') starMap = favs.map(uid); } catch (e) { starMap = {}; }
      const profile = profileOf(req);
      const watched = new Set();
      if (profile) for (const k of profile.items.keys()) watched.add(k);
      const rows = [];
      for (const it of items) {
        if (!it || !it.name || /\.(srt|ass|nfo|jpg|png)$/i.test(it.name)) continue;
        const meta = metaOf(SCRAPE, it.name);
        const key = WATCH.keyOf(it.name);
        const seen = watched.has(key);
        let score = 0;
        const why = [];
        if (seen) score -= 20;
        if (profile && profile.dirWeights && profile.dirWeights[it.dir]) {
          score += Math.min(12, profile.dirWeights[it.dir] * 2);
          why.push('你常看' + it.dir);
        }
        const rate = Number(meta.rate) || 0;
        if (rate) { score += rate * 2; why.push('豆瓣 ' + rate); }
        const year = Number(meta.year) || yearOfName(it.name);
        if (year >= 2024) { score += 2; why.push('新片'); }
        if (Number(it.time) > 0) score += Math.min(3, Math.max(0, (Date.now() - Number(it.time)) / (30 * 86400000)));
        if (!why.length) why.push(it.dir || '影视库');
        rows.push({ ...it, star: !!starMap[String(it.id)], score, rate: rate || '', year: year || '', types: (meta.types || []).slice(0, 3), intro: String(meta.intro || '').slice(0, 100), reason: uniq(why).join(' · '), watched: seen });
      }
      rows.sort((a, b) => b.score - a.score || (Number(b.time) || 0) - (Number(a.time) || 0));
      return {
        ok: true,
        uid,
        name: (() => { const u = me(req); return u ? (u.nickname || u.name) : (owner(req) ? '本机' : ''); })(),
        items: rows.slice(0, 12),
        watchedCount: watched.size,
        msg: watched.size ? '按你最近的观看口味排的；看过的会往后放' : '还没什么观看记录，先按库里评分和新入库排',
      };
    },

    // ---------- 备份恢复 ----------
    'GET /api/v3/backup': async (req) => {
      if (!owner(req)) return { ok: false, msg: '需要超级管理员权限' };
      let st = { count: 0, bytes: 0, files: 0, latest: null, keep: 0 };
      let list = [];
      try { st = BACKUP.stats(); } catch (e) {}
      try { list = BACKUP.listDetailed(); } catch (e) {}
      const privateFile = PRIVATE && PRIVATE.FILE ? PRIVATE.FILE : path.join(PATHS.DIRS.db, 'private-library.json');
      let privateBytes = 0;
      try { privateBytes = require('fs').statSync(privateFile).size; } catch (e) { privateBytes = 0; }
      return {
        ok: true,
        stats: { ...st, bytesText: fmtSize(st.bytes) },
        snapshots: list.slice(0, 20).map((x) => ({ name: x.name, bytes: x.bytes, bytesText: fmtSize(x.bytes), files: x.files })),
        privateFile: { exists: privateBytes > 0, bytes: privateBytes, included: true },
        note: '快照会自动带上私人片库文件；恢复时也会一起恢复。账号密码和 115 登录态不跟着回滚。',
      };
    },

    'POST /api/v3/backup/action': async (req, u, body) => {
      if (!owner(req)) return { ok: false, msg: '需要超级管理员权限' };
      const action = String((body && body.action) || 'create');
      try {
        if (action === 'create') {
          const r = BACKUP.create();
          try { audit(ipOf(req), 'backup', '手动创建快照：' + r.name, actorOf(req)); } catch (e) {}
          return { ok: true, msg: '已创建快照 ' + r.name, result: r };
        }
        if (action === 'restore') {
          const name = String((body && body.name) || '');
          if (!name) return { ok: false, msg: '缺少要恢复的快照名' };
          const r = BACKUP.restore(name);
          try { PRIVATE.load(); } catch (e) {}
          try { audit(ipOf(req), 'backup', '恢复快照：' + name, actorOf(req)); } catch (e) {}
          return { ok: true, msg: '已恢复到 ' + name + '；恢复前的那一版也自动留了安全快照', result: r };
        }
        return { ok: false, msg: '不认识的动作' };
      } catch (e) {
        return { ok: false, msg: '备份操作失败：' + e.message };
      }
    },
  };
};
