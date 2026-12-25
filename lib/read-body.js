'use strict';
// 请求体读取：按 Buffer 拼接后一次性 UTF-8 解码（分块可能切断多字节汉字，不能逐块拼字符串）。
// 超过 1MB 抛 statusCode=413，由路由层返回 413 JSON，不再静默当成空 body 继续执行。
const MAX_BODY_BYTES = 1e6;
const BODY_TIMEOUT_MS = 30 * 1000;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let done = false;
    let timer = null;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      if (timer) { clearTimeout(timer); timer = null; }
      fn(v);
    };
    timer = setTimeout(() => {
      try { req.destroy(); } catch (e) { /* 已经断了 */ }
      finish(resolve, {});
    }, BODY_TIMEOUT_MS);
    req.on('data', (c) => {
      if (done) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
      bytes += buf.length;
      if (bytes > MAX_BODY_BYTES) {
        const err = new Error('请求内容太大了（超过 1MB）');
        err.statusCode = 413;
        err.code = 'BODY_TOO_LARGE';
        finish(reject, err);
        try {
          if (typeof req.resume === 'function') req.resume();
          else req.destroy();
        } catch (e) { /* 已经断了 */ }
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (done) return;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        finish(resolve, JSON.parse(text || '{}'));
      } catch (e) { finish(resolve, {}); }
    });
    req.on('aborted', () => finish(resolve, {}));
    req.on('close', () => finish(resolve, {}));
    req.on('error', () => finish(resolve, {}));
  });
}

module.exports = { readBody, MAX_BODY_BYTES, BODY_TIMEOUT_MS };