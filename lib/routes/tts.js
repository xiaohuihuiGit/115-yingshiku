'use strict';
/*
 * 小语音的自然音色：走微软 Edge 朗读同一条在线语音链路。
 * 只在服务端合成，浏览器拿 MP3 播放；同一句话缓存到 data/cache/tts，
 * 第二次问同一句不再请求外网。外网不通/被限流时返回错误，前端自动退回系统语音。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EdgeTTS } = require('../tts/edge-tts');

const VOICES = {
  xiaoxiao: { id: 'zh-CN-XiaoxiaoNeural', rate: '+4%' },
  xiaoyi: { id: 'zh-CN-XiaoyiNeural', rate: '+6%' },
  yunxi: { id: 'zh-CN-YunxiNeural', rate: '+2%' },
};

module.exports = function ttsRoutes(ctx) {
  const PATHS = (ctx && ctx.PATHS) || require('../paths');
  const DIR = PATHS.p('cache', 'tts');
  try { if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true }); } catch (e) { /* 忽略 */ }

  const inflight = new Map();
  const rate = new Map();       // ip -> { at, n }

  function limited(ip) {
    const now = Date.now();
    let r = rate.get(ip);
    if (!r || now - r.at > 60000) { r = { at: now, n: 0 }; rate.set(ip, r); }
    r.n++;
    if (rate.size > 500) {
      for (const [k, v] of rate) if (now - v.at > 120000) rate.delete(k);
    }
    return r.n > 120;
  }

  function sendJson(res, code, obj, extra) {
    const b = Buffer.from(JSON.stringify(obj));
    res.writeHead(code, Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': b.length,
    }, extra || {}));
    res.end(b);
  }

  function serveFile(req, res, file, size) {
    // 浏览器音频元素会先发 Range 请求；只回 200 全量会让部分 Edge/Chromium
    // 在播到第一个缓冲段后停住。这里按标准回 206/416，保证小语音能完整播完。
    let start = 0;
    let end = size - 1;
    let code = 200;
    const range = String((req && req.headers && req.headers.range) || '');
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!m) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Content-Length': 0 });
        res.end();
        return;
      }
      if (m[1] === '' && m[2] === '') {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Content-Length': 0 });
        res.end();
        return;
      }
      if (m[1] === '') {
        const suffix = Number(m[2]);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Content-Length': 0 });
          res.end();
          return;
        }
        start = Math.max(0, size - suffix);
      } else {
        start = Number(m[1]);
      }
      if (m[2] !== '') end = Math.min(size - 1, Number(m[2]));
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Content-Length': 0 });
        res.end();
        return;
      }
      code = 206;
    }
    const headers = {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
    };
    if (code === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    res.writeHead(code, headers);
    if ((req && req.method === 'HEAD') || end < start) { res.end(); return; }
    fs.createReadStream(file, { start, end }).pipe(res);
  }

  async function synth(text, voiceKey) {
    const v = VOICES[voiceKey] || VOICES.xiaoxiao;
    const tts = new EdgeTTS({
      voice: v.id, lang: 'zh-CN', rate: v.rate, pitch: '+0Hz', volume: 'default',
      saveSubtitles: false, timeout: 18000,
    });
    const chunks = [];
    for await (const c of tts.streamAudio(text)) {
      if (Buffer.isBuffer(c)) chunks.push(c);
    }
    return Buffer.concat(chunks);
  }

  return {
    // GET /api/tts?text=...&voice=xiaoxiao
    'GET /api/tts': async (req, u, body, res) => {
      const ip = String((req.socket && req.socket.remoteAddress) || '');
      let text = String(u.searchParams.get('text') || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
      if (!text) { sendJson(res, 400, { ok: false, msg: '缺少要读的文字' }); return undefined; }
      if (text.length > 300) text = text.slice(0, 300);
      const voiceKey = String(u.searchParams.get('voice') || 'xiaoxiao').toLowerCase();
      const vk = VOICES[voiceKey] ? voiceKey : 'xiaoxiao';
      const key = crypto.createHash('sha1').update(vk + '\n' + text).digest('hex');
      const file = path.join(DIR, key + '.mp3');
      try {
        const st = fs.statSync(file);
        // 已经合成过的句子直接放，不占新请求额度；同一句话反复问不会被限流挡住。
        if (st.size > 128) { serveFile(req, res, file, st.size); return undefined; }
      } catch (e) { /* 没缓存，继续合成 */ }
      if (limited(ip)) {
        sendJson(res, 429, { ok: false, msg: '语音请求太频繁，稍等一下' }, { 'Retry-After': '2' });
        return undefined;
      }

      let p = inflight.get(key);
      if (!p) {
        p = synth(text, vk).then((buf) => {
          if (!buf || buf.length < 128) throw new Error('empty audio');
          try { fs.writeFileSync(file, buf); } catch (e) { /* 缓存写不进也照常返回 */ }
          return buf;
        }).finally(() => inflight.delete(key));
        inflight.set(key, p);
      }
      try {
        const buf = await p;
        // synth 已把音频写进缓存；统一走 serveFile，第一次请求也能按 Range 返回。
        if (buf && buf.length > 128 && fs.existsSync(file)) {
          serveFile(req, res, file, buf.length);
        } else {
          res.writeHead(200, {
            'Content-Type': 'audio/mpeg',
            'Cache-Control': 'no-store',
            'Accept-Ranges': 'bytes',
            'Content-Length': buf.length,
          });
          res.end(buf);
        }
      } catch (e) {
        const msg = String((e && e.message) || e);
        console.log('[tts] 合成失败:', msg.slice(0, 160));
        const code = /429|rate/i.test(msg) ? 429 : 502;
        sendJson(res, code, { ok: false, msg: code === 429 ? '语音服务忙，稍后再试' : '语音服务暂时不可用' });
      }
      return undefined;
    },
  };
};
