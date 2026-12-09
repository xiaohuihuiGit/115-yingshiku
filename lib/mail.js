'use strict';
// 极简 SMTP 客户端（只用来发「有新注册待审批」的提醒）
// 支持 465 直连 SSL、587 STARTTLS；AUTH LOGIN。
const net = require('net');
const tls = require('tls');
const JF = require('./json-safe');

const FILE = require('./paths').p('config', 'mail.json');
let cfg = { host: '', port: 465, secure: true, user: '', pass: '', to: '' };
let BROKEN = false;
function valid(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function load() {
  try {
    const o = JF.read(FILE, valid);
    if (o) cfg = { ...cfg, ...o };
  } catch (e) {
    BROKEN = true;
    console.log('[mail] 邮件配置损坏，已保留原文件并拒绝覆盖：' + e.message);
  }
  return cfg;
}
function save(patch) {
  if (BROKEN) return cfg;
  cfg = { ...cfg, ...(patch || {}) };
  try { JF.write(FILE, cfg, valid); } catch (e) { console.log('[mail] 保存失败：' + e.message); }
  return cfg;
}
const ready = () => !!(cfg.host && cfg.user && cfg.pass && cfg.to);
const broken = () => BROKEN;
function publicCfg() {
  return { host: cfg.host, port: cfg.port, secure: cfg.secure, user: cfg.user, to: cfg.to, passSet: !!cfg.pass };
}

function conn(host, port, secure) {
  return new Promise((resolve, reject) => {
    const s = secure
      ? tls.connect({ host, port, servername: host }, () => resolve(s))
      : net.connect({ host, port }, () => resolve(s));
    s.setTimeout(15000, () => { s.destroy(); reject(new Error('SMTP 连接超时')); });
    s.once('error', reject);
  });
}

// 把 socket 包装成「读一行/写一行」
function wrap(sock) {
  let buf = '';
  const waiters = [];
  const tryFlush = () => {
    while (waiters.length) {
      const m = buf.match(/^([\s\S]*?)\r?\n/);
      if (!m) break;
      buf = buf.slice(m[0].length);
      waiters.shift()(m[1]);
    }
  };
  sock.on('data', (d) => { buf += d.toString('utf8'); tryFlush(); });
  sock.once('close', () => { while (waiters.length) waiters.shift()(''); });
  const line = () => new Promise((r) => { waiters.push(r); tryFlush(); });
  const write = (s) => sock.write(s + '\r\n');
  // 读一条完整响应（可能多行 250-xxx）
  const reply = async () => {
    let all = [];
    for (;;) {
      const l = await line();
      if (l === '') return all.join('\n');
      all.push(l);
      if (l.length >= 4 && l[3] === ' ') return all.join('\n');
    }
  };
  return { line, write, reply };
}

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
function fixFrom(user, name) {
  return `=?UTF-8?B?${b64(name)}?= <${user}>`;
}

async function send({ to, subject, text }) {
  if (!ready()) throw new Error('还没配置发信邮箱');
  const secure = cfg.secure !== false && Number(cfg.port) === 465;
  let sock = await conn(cfg.host, Number(cfg.port) || 465, secure);
  let w = wrap(sock);
  const expect = async (code) => {
    const r = await w.reply();
    if (!r.startsWith(code)) throw new Error('SMTP: ' + r.split('\n')[0]);
    return r;
  };
  try {
    await expect('220');
    w.write('EHLO 115-yingshiku'); await expect('250');
    if (!secure) {
      w.write('STARTTLS'); await expect('220');
      sock = tls.connect({ socket: sock, servername: cfg.host });
      await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
      w = wrap(sock);
      w.write('EHLO 115-yingshiku'); await expect('250');
    }
    w.write('AUTH LOGIN'); await expect('334');
    w.write(b64(cfg.user)); await expect('334');
    w.write(b64(cfg.pass)); await expect('235');
    w.write(`MAIL FROM:<${cfg.user}>`); await expect('250');
    w.write(`RCPT TO:<${to || cfg.to}>`); await expect('250');
    w.write('DATA'); await expect('354');
    const body = [
      `From: ${fixFrom(cfg.user, '115 影视库助手')}`,
      `To: <${to || cfg.to}>`,
      `Subject: =?UTF-8?B?${b64(subject)}?=`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64(text).replace(/.{1,76}/g, (m) => m + '\r\n'),
      '.',
    ].join('\r\n');
    w.write(body); await expect('250');
    try { w.write('QUIT'); } catch (e) { /* QUIT 失败不影响已经投递的邮件 */ }
    return { ok: true };
  } finally {
    try { sock.end(); } catch (e) { /* 忽略 */ }
  }
}

module.exports = { load, save, ready, broken, publicCfg, send };
