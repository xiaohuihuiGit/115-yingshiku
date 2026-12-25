'use strict';
/*
 * AI 找片「入库完成」通知：
 * - 用户从 AI 找片点「立即入库观看」后，下载/归档完成时往同一条对话追加一条可播放消息；
 * - 老对话打开时，用当前片库对账，静默补上「已经入库」的消息；
 * - 只写对应账号自己的对话文件，不跨账号写。
 */
const MAX_TITLE = 120;

function normTitle(s) {
  let x = String(s || '').trim();
  x = x.replace(/\.(mkv|mp4|ts|iso|avi|mov|rmvb|m2ts)$/i, '');
  x = x.replace(/[\(\[【（]\s*(?:19|20)\d{2}\s*[\)\]】）]/g, ' ');
  x = x.replace(/\b(?:4K|2160p|1080p|720p|480p|REMUX|BluRay|WEB-DL|HDR|DV|HEVC|x265|x264|AAC|DTS|HD|BD|iso)\b/gi, ' ');
  x = x.replace(/\bS\d{1,2}(?:E\d{1,3})?\b/gi, ' ');
  x = x.replace(/全\s*\d+\s*集|第[一二三四五六七八九十\d]+季|Season\s*\d+/gi, ' ');
  return x.toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】《》<>“”"'‘’「」『』!！?？]/g, '');
}

function scoreTitle(name, want) {
  const k = normTitle(name);
  if (!k || !want) return 0;
  if (k === want) return 100;
  if (want.length >= 2 && k.startsWith(want)) return 80;
  if (k.length >= 2 && want.startsWith(k)) return 60;
  if (want.length >= 2 && k.includes(want)) return 40;
  return 0;
}

function matchLibraryItem(items, title) {
  const want = normTitle(title);
  if (!want) return null;
  let best = null;
  for (const it of items || []) {
    if (!it || !it.name) continue;
    const score = scoreTitle(it.name, want);
    if (!score) continue;
    if (!best || score > best.score || (score === best.score && Number(it.time || 0) > Number(best.it.time || 0))) {
      best = { it, score };
    }
  }
  return best ? best.it : null;
}

// 这一轮回答里明确指向「库里没有、可以立刻入库」的片名
function pendingTitles(result) {
  if (!result || typeof result !== 'object') return [];
  const out = [];
  const add = (s) => {
    const t = String(s || '').trim().slice(0, MAX_TITLE);
    if (t && !out.includes(t)) out.push(t);
  };
  if (result.miss && result.miss.title) add(result.miss.title);
  if (Array.isArray(result.actions)) {
    result.actions.forEach((a) => { if (a && a.type === 'now' && a.title) add(a.title); });
  }
  return out;
}

function noticeItem(it, metaFn, rec) {
  const id = String((it && it.id) || (rec && rec.fid) || '');
  const name = String((it && it.name) || (rec && (rec.finalName || rec.title)) || '');
  const dir = String((it && it.dir) || (rec && rec.dir) || '');
  let meta = {};
  try { meta = (metaFn && metaFn(name)) || {}; } catch (e) { meta = {}; }
  const yearMatch = name.match(/(19|20)\d{2}/);
  return {
    id,
    name,
    dir,
    year: Number(meta.year) || Number(it && it.year) || (yearMatch ? Number(yearMatch[0]) : ''),
    rate: meta.rate || (it && it.rate) || '',
    types: Array.isArray(meta.types) ? meta.types.slice(0, 4) : (Array.isArray(it && it.types) ? it.types.slice(0, 4) : []),
    region: meta.region || (it && it.region) || '',
    reason: '已经入库，点一下直接播放',
  };
}

function noticeResult(title, item, opts) {
  const o = opts || {};
  const it = item || {};
  const want = String(title || it.name || '').trim();
  const actual = String(it.name || want);
  const kind = o.kind || 'download';
  const answerTitle = o.title || (kind === 'exists' ? `《${want || actual}》库里已经有了` : `《${want || actual}》已经入库好了`);
  let answerText = o.text || '';
  if (!answerText) {
    if (kind === 'exists') answerText = `库里本来就有这一版：已入库为《${actual}》，点下面直接播放。`;
    else if (want && actual && want !== actual) answerText = `下载和归档都完成了，已入库为《${actual}》，点下面直接播放。`;
    else answerText = `下载和归档都完成了，现在可以直接播放《${actual}》。`;
  }
  return {
    ok: true,
    updateKind: 'download',
    answer: { title: answerTitle, text: answerText },
    items: it.id || it.name ? [it] : [],
    steps: [],
    shortlist: [],
    miss: null,
    actions: [],
  };
}

// rec: library.json 里的下载记录（带 aiUid / aiCid / aiTurnId / aiTitle）
// opts: { title, item, kind, force }
// deps: { chat, metaOf, liveItems }
function notify(rec, opts, deps) {
  if (!rec || !rec.aiCid) return { ok: false, skipped: true, msg: '不是 AI 找片发起的下载' };
  const o = opts || {};
  if (rec.aiNotifiedAt && !o.force) return { ok: true, skipped: true, added: false };
  const chat = deps && deps.chat;
  if (!chat || typeof chat.appendUpdate !== 'function') return { ok: false, msg: '缺少对话存储' };
  const uid = String(rec.aiUid || 'guest');
  const title = String(o.title || rec.aiTitle || rec.title || '').trim().slice(0, MAX_TITLE);
  let base = o.item || null;
  if (!base && typeof deps.liveItems === 'function') {
    try {
      const rows = deps.liveItems() || [];
      base = rows.find((x) => x && String(x.id || '') === String(rec.fid || '')) || null;
    } catch (e) { base = null; }
  }
  if (!base) base = { id: String(rec.fid || ''), name: String(rec.finalName || rec.title || ''), dir: String(rec.dir || '') };
  const item = noticeItem(base, deps.metaOf, rec);
  if (!item.id || !item.name) return { ok: false, msg: '入库条目缺少播放编号' };
  const result = noticeResult(title, item, { kind: o.kind || 'download' });
  const r = chat.appendUpdate(uid, rec.aiCid, {
    key: 'dl:' + String(rec.id || rec.hash || item.id),
    forTurnId: rec.aiTurnId || '',
    title,
    result,
  });
  return { ok: !!(r && r.ok), added: !!(r && r.added), update: r && r.update, conversation: r && r.conversation };
}

// 打开老对话时对账当前片库；找到当时「库里没有」但现在已入库的条目，就补一条通知。
function reconcile(conv, uid, items, deps) {
  if (!conv || !Array.isArray(conv.turns)) return conv;
  const chat = deps && deps.chat;
  if (!chat || typeof chat.appendUpdate !== 'function' || typeof chat.hasUpdate !== 'function') return conv;
  let cur = conv;
  const base = conv.turns.filter((t) => t && t.kind !== 'update' && t.id && t.result);
  for (const t of base) {
    const titles = pendingTitles(t.result);
    for (const title of titles) {
      if (chat.hasUpdate(cur, { forTurnId: t.id, title })) continue;
      const hit = matchLibraryItem(items, title);
      if (!hit) continue;
      const result = noticeResult(title, noticeItem(hit, deps.metaOf), {
        kind: 'exists',
        title: `《${title}》已经入库好了`,
        text: `《${title}》现在已经在你的片库里了${hit.name && hit.name !== title ? `（${hit.name}）` : ''}，点下面直接播放。`,
      });
      const r = chat.appendUpdate(uid, cur.id, {
        key: 'lib:' + t.id + ':' + normTitle(title),
        forTurnId: t.id,
        title,
        result,
      });
      if (r && r.ok && r.conversation) cur = r.conversation;
    }
  }
  return cur;
}

module.exports = {
  normTitle,
  matchLibraryItem,
  pendingTitles,
  noticeItem,
  noticeResult,
  notify,
  reconcile,
};