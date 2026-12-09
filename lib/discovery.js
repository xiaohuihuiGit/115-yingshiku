'use strict';
// 局域网自发现：同一网段里的设备（手机 App、办公室电脑、脚本）不用知道 IP 就能找到这台机器。
//
// 做法很朴素，不依赖任何第三方包：
//   1. 服务在本机 UDP 端口（默认 7790）上等着「谁在」的问询，收到 {hub:'who'} 就回一份自己的地址清单；
//   2. 每隔一段时间往广播地址发一条同样的清单，愿意听的设备不用问也能知道；
//   3. tools/find-hub.js 是配套的「找一找」小工具，发问询 → 列出所有回应。
//
// 为什么不用 mDNS / SSDP：这两个都要额外依赖或占系统端口（SSDP 固定 1900，Windows 上常被其它服务占着），
// 这个项目是要能整个文件夹拷走的便携版，能少一个依赖就少一个。自定义 UDP 足够好用，也方便排查。
//
// 注意：Windows 防火墙会拦入站 UDP，和拦 TCP 7788 是同一类问题。放行过一次就不用再管。

const dgram = require('dgram');
const os = require('os');

const UDP_PORT = Number(process.env.DISCOVERY_PORT || 7790);
const PROBE_TAG = 'hub.discover.v1';

let sock = null;
let announceTimer = null;
let lastProbeAt = 0;
let probes = 0;
let bound = false;
let lastErr = '';

// 本机可用的 IPv4：给回应里带上，客户端自己和这些地址试连
function localIps() {
  const out = [];
  const nets = os.networkInterfaces();
  Object.values(nets).forEach((list) => {
    (list || []).forEach((n) => {
      if (n.family !== 'IPv4' || n.internal) return;
      // 169.254.x 是没拿到 DHCP 的链路本地地址，别人连不上，不要往外报
      if (/^169\.254\./.test(n.address)) return;
      out.push(n.address);
    });
  });
  return Array.from(new Set(out));
}

function payload(extra = {}) {
  const ips = localIps();
  const httpPort = Number(process.env.PORT || 7788);
  const httpsPort = Number(process.env.HTTPS_PORT || 7789);
  return {
    hub: PROBE_TAG,
    name: os.hostname(),
    ips,
    httpPort,
    httpsPort,
    // 客户端优先试 https（有证书才写），再退回 http
    urls: ips.map((ip) => `http://${ip}:${httpPort}`),
    secureUrls: ips.map((ip) => `https://${ip}:${httpsPort}`),
    at: Date.now(),
    ...extra,
  };
}

// 广播地址：/24 常用网段的定向广播 + 全 0 广播（全 0 在部分交换机上会被丢，所以两个都发）
function broadcastTargets() {
  const targets = new Set(['255.255.255.255']);
  localIps().forEach((ip) => {
    const p = ip.split('.');
    if (p.length === 4) targets.add(`${p[0]}.${p[1]}.${p[2]}.255`);
  });
  return Array.from(targets);
}

function announce() {
  if (!sock || !bound) return;
  const msg = Buffer.from(JSON.stringify(payload({ type: 'announce' })));
  broadcastTargets().forEach((t) => {
    try {
      sock.send(msg, 0, msg.length, UDP_PORT, t, () => {});
    } catch (e) { /* 某个网段不通很正常，忽略 */ }
  });
}

function start() {
  if (sock) return { ok: true, port: UDP_PORT, already: true };
  try {
    sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', (e) => {
      lastErr = e.code + ' ' + e.message;
      bound = false;
      console.log('[discovery] UDP 监听失败：' + lastErr + '（只影响「自动找机器」，不影响正常访问）');
    });
    sock.on('message', (buf, rinfo) => {
      let m = null;
      try { m = JSON.parse(String(buf)); } catch (e) { return; }
      // 只回答自己人的问询，别人的 UDP 噪音一律不理
      if (!m || m.hub !== PROBE_TAG || m.type !== 'who') return;
      probes++;
      lastProbeAt = Date.now();
      const reply = Buffer.from(JSON.stringify(payload({ type: 'here', to: rinfo.address })));
      // 直接回给问询方（单播），比广播回去可靠
      sock.send(reply, 0, reply.length, rinfo.port, rinfo.address, () => {});
    });
    sock.on('listening', () => {
      bound = true;
      try { sock.setBroadcast(true); } catch (e) {}
      console.log('  自发现：UDP ' + UDP_PORT + ' 已在监听（tools\\find-hub.js 可用来找这台机器）');
      announce();
      if (announceTimer) clearInterval(announceTimer);
      announceTimer = setInterval(announce, 60 * 1000);
      if (announceTimer.unref) announceTimer.unref();
    });
    sock.bind(UDP_PORT, '0.0.0.0');
    return { ok: true, port: UDP_PORT };
  } catch (e) {
    lastErr = e.message;
    console.log('[discovery] 启动失败：' + e.message);
    return { ok: false, err: e.message };
  }
}

function stop() {
  if (announceTimer) { clearInterval(announceTimer); announceTimer = null; }
  if (sock) { try { sock.close(); } catch (e) {} sock = null; }
  bound = false;
}

function status() {
  return { port: UDP_PORT, listening: bound, probes, lastProbeAt, err: lastErr, ips: localIps() };
}

module.exports = { start, stop, status, payload, localIps, UDP_PORT, PROBE_TAG };
