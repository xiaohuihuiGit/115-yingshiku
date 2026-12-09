#!/usr/bin/env node
'use strict';
// 局域网「找一找」：在任意一台同网段的电脑 / 装了 Node 的设备上运行，
// 就能知道这台机器现在的地址（不用记 IP，也不用猜端口）。
//   用法：node tools\find-hub.js
//   可选：node tools\find-hub.js 192.168.0.255   （只问这个广播地址）

const dgram = require('dgram');
const os = require('os');

const { PROBE_TAG, UDP_PORT } = require('../lib/discovery');

const WAIT_MS = Number(process.env.FIND_WAIT_MS || 3000);

function targets() {
  const arg = process.argv[2];
  if (arg) return [arg];
  const out = new Set(['255.255.255.255']);
  Object.values(os.networkInterfaces()).forEach((list) => {
    (list || []).forEach((n) => {
      if (n.family !== 'IPv4' || n.internal || /^169\.254\./.test(n.address)) return;
      const p = n.address.split('.');
      if (p.length === 4) out.add(`${p[0]}.${p[1]}.${p[2]}.255`);
    });
  });
  return Array.from(out);
}

const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
const found = new Map();

sock.on('message', (buf) => {
  let m = null;
  try { m = JSON.parse(String(buf)); } catch (e) { return; }
  if (!m || m.hub !== PROBE_TAG || m.type !== 'here') return;
  // 同一台机器可能多个网卡都回一遍，按 hostname 去重
  const key = m.name + '|' + (m.ips || []).join(',');
  if (!found.has(key)) {
    found.set(key, m);
    console.log(`\n找到一台：${m.name}`);
    console.log('  http ：' + (m.urls || []).join('   '));
    if (m.secureUrls && m.secureUrls.length) console.log('  https：' + m.secureUrls.join('   '));
    console.log(`  端口 ：http ${m.httpPort} / https ${m.httpsPort}`);
  }
});

sock.on('error', (e) => { console.log('UDP 出错：' + e.message); process.exit(1); });

sock.bind(0, '0.0.0.0', () => {
  try { sock.setBroadcast(true); } catch (e) {}
  const msg = Buffer.from(JSON.stringify({ hub: PROBE_TAG, type: 'who', at: Date.now() }));
  const list = targets();
  console.log('正在问这几个广播地址：' + list.join('、'));
  list.forEach((t) => { try { sock.send(msg, 0, msg.length, UDP_PORT, t, () => {}); } catch (e) {} });
  setTimeout(() => {
    if (!found.size) {
      console.log('\n没找到。常见的三个原因：');
      console.log('  1) 不在同一个网段（比如一台连 Wi-Fi、一台插网线到另一个路由器）');
      console.log('  2) 路由器开了「AP 隔离 / 客户端隔离」，设备之间互相看不见');
      console.log('  3) 这台机器的 Windows 防火墙拦了入站 UDP ' + UDP_PORT);
    } else {
      console.log(`\n共 ${found.size} 台。以上地址直接粘进浏览器就能用。`);
    }
    sock.close();
    process.exit(found.size ? 0 : 2);
  }, WAIT_MS);
});
