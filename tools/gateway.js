'use strict';
/*
 * 本机入口转发：给不方便直连这台电脑的设备用。
 * 在这台电脑上跑这个脚本，局域网里的手机打开 http://本机局域网IP:7788
 * 就会被转发到 HUB 指定的地址（默认本机 127.0.0.1:7788）。
 *
 * 为什么不用 netsh portproxy：portproxy 要管理员权限；这个脚本用 Node 就能跑，
 * 只要求这台电脑和目标电脑在同一个 Tailscale 网络里。
 *
 * 用法：
 *   node gateway.js
 *   换目标：set HUB=http://100.x.x.x:7788
 *   换端口：set PORT=7788
 */
const http = require('http');
const { URL } = require('url');

const TARGET = new URL(process.env.HUB || 'http://127.0.0.1:7788');
const PORT = Number(process.env.PORT) || 7788;
const HOST = process.env.HOST || '0.0.0.0';

function proxy(req, res) {
  const opt = {
    protocol: TARGET.protocol,
    hostname: TARGET.hostname,
    port: TARGET.port || (TARGET.protocol === 'https:' ? 443 : 80),
    method: req.method,
    path: req.url,
    headers: Object.assign({}, req.headers, {
      host: TARGET.host,
      'x-forwarded-for': (req.headers['x-forwarded-for'] ? req.headers['x-forwarded-for'] + ',' : '') + (req.socket.remoteAddress || ''),
      'x-forwarded-proto': 'http',
    }),
  };
  const up = (TARGET.protocol === 'https:' ? require('https') : http).request(opt, (ur) => {
    res.writeHead(ur.statusCode || 502, ur.headers);
    ur.pipe(res);
  });
  up.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('入口连不上目标电脑：' + e.message + '\n请确认两台电脑的 Tailscale 都在线、目标电脑没关机。');
  });
  req.pipe(up);
}

const srv = http.createServer(proxy);
srv.on('clientError', (e, sock) => { try { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (x) { /* 忽略 */ } });
srv.listen(PORT, HOST, () => {
  console.log('入口已启动：本机 http://127.0.0.1:' + PORT + ' → ' + TARGET.origin);
  console.log('局域网手机打开：http://' + (require('os').networkInterfaces() ? Object.values(require('os').networkInterfaces()).flat().filter((n) => n && n.family === 'IPv4' && !n.internal)[0].address : '本机IP') + ':' + PORT);
});
