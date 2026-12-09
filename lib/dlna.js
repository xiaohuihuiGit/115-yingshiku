'use strict';
// DLNA（UPnP AVTransport）投屏：找局域网里的电视/盒子，把播放地址推过去，让电视自己拉流。
// 为什么用 DLNA 而不是 Google Cast：国内电视/盒子基本都支持 DLNA，Cast 需要 gstatic 的
// cast_sender.js（国内加载不出来），国产浏览器也大多不支持。
const dgram = require('dgram');
const http = require('http');

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
// 两种都发：MediaRenderer 精确一点，ssdp:all 能捞到那些不认精确 ST 的国产盒子
function searchMsg(st) {
  return Buffer.from('M-SEARCH * HTTP/1.1\r\n'
    + `HOST: ${SSDP_ADDR}:${SSDP_PORT}\r\n`
    + 'MAN: "ssdp:discover"\r\n'
    + 'MX: 2\r\n'
    + `ST: ${st}\r\n`
    + '\r\n');
}
const SEARCH_STS = ['urn:schemas-upnp-org:device:MediaRenderer:1', 'ssdp:all'];

function httpGet(url, timeout = 4000) {
  return new Promise((resolve) => {
    try {
      const req = http.get(url, { timeout, headers: { 'User-Agent': '115-yingshiku/1.0' } }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { buf += c; if (buf.length > 512 * 1024) req.destroy(); });
        res.on('end', () => resolve(buf));
      });
      req.on('timeout', () => { req.destroy(); resolve(''); });
      req.on('error', () => resolve(''));
    } catch (e) { resolve(''); }
  });
}

// 从设备描述 XML 里抠出 AVTransport 服务的 controlURL
function parseDescribe(xml) {
  const name = (xml.match(/<friendlyName>([\s\S]*?)<\/friendlyName>/i) || [])[1] || '';
  const model = (xml.match(/<modelName>([\s\S]*?)<\/modelName>/i) || [])[1] || '';
  const blocks = xml.split(/<service>/i).slice(1);
  for (const b of blocks) {
    if (!/AVTransport:1/i.test(b)) continue;
    const ctrl = (b.match(/<controlURL>([\s\S]*?)<\/controlURL>/i) || [])[1] || '';
    if (ctrl) return { friendlyName: name.trim(), model: model.trim(), controlPath: ctrl.trim() };
  }
  return null;
}

function urlJoin(base, p) {
  try { return new URL(p, base).href; } catch (e) { return ''; }
}

// 局域网广播找设备：发两遍 M-SEARCH，收集 timeout 毫秒，再逐个解析设备描述
async function discover(timeout = 3000) {
  const locations = new Set();
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  await new Promise((resolve) => {
    const finish = () => { try { sock.close(); } catch (e) { /* 忽略 */ } resolve(); };
    const timer = setTimeout(finish, timeout);
    try {
      sock.on('message', (msg) => {
        const txt = msg.toString('utf8');
        if (!/^HTTP\/1\.1 200/i.test(txt)) return;
        const m = txt.match(/LOCATION:\s*(\S+)/i);
        if (m) locations.add(m[1].trim());
      });
      sock.on('error', () => { clearTimeout(timer); finish(); });
      sock.bind(() => {
        try { sock.setBroadcast(true); sock.setMulticastTTL(2); } catch (e) { /* 忽略 */ }
        const fire = () => SEARCH_STS.forEach((st) => {
          const buf = searchMsg(st);
          try { sock.send(buf, 0, buf.length, SSDP_PORT, SSDP_ADDR); } catch (e) { /* 忽略 */ }
        });
        fire();
        setTimeout(fire, 800);
      });
    } catch (e) { clearTimeout(timer); finish(); }
  });

  const list = [];
  for (const loc of locations) {
    const xml = await httpGet(loc);
    const info = parseDescribe(xml);
    if (!info || !info.controlPath) continue;
    let ip = '';
    try { ip = new URL(loc).hostname; } catch (e) { ip = ''; }
    list.push({
      id: urlJoin(loc, info.controlPath),
      name: info.friendlyName || '电视',
      model: info.model || '',
      ip,
      location: loc,
      controlUrl: urlJoin(loc, info.controlPath),
    });
  }
  return list;
}

// 发一条 AVTransport 指令
function soap(controlUrl, service, action, body) {
  const xml = '<?xml version="1.0" encoding="utf-8"?>'
    + '<s:Envelope s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/" xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>'
    + `<u:${action} xmlns:u="urn:schemas-upnp-org:service:${service}:1">${body}</u:${action}>`
    + '</s:Body></s:Envelope>';
  return new Promise((resolve) => {
    let target;
    try { target = new URL(controlUrl); } catch (e) { return resolve({ ok: false, msg: '控制地址不合法' }); }
    const req = http.request({
      hostname: target.hostname,
      port: target.port || 80,
      path: target.pathname + target.search,
      method: 'POST',
      timeout: 8000,
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: `"urn:schemas-upnp-org:service:${service}:1#${action}"`,
        'Content-Length': Buffer.byteLength(xml),
        'User-Agent': '115-yingshiku/1.0',
      },
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: buf }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, msg: '电视响应超时' }); });
    req.on('error', (e) => resolve({ ok: false, msg: e.message }));
    req.write(xml);
    req.end();
  });
}

function didl(title, url, mime) {
  const t = String(title || '视频').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
  return '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">'
    + `<item id="1" parentID="0" restricted="1"><dc:title>${t}</dc:title>`
    + '<upnp:class>object.item.videoItem</upnp:class>'
    + `<res protocolInfo="http-get:*:${mime || 'video/mp4'}:*">${String(url).replace(/&/g, '&amp;')}</res>`
    + '</item></DIDL-Lite>';
}

// 推一个视频地址到电视并开始播放
async function play(device, url, title, mime) {
  if (!device || !device.controlUrl) return { ok: false, msg: '设备不可用' };
  const meta = didl(title, url, mime);
  const r1 = await soap(device.controlUrl, 'AVTransport', 'SetAVTransportURI',
    `<InstanceID>0</InstanceID><CurrentURI>${String(url).replace(/&/g, '&amp;')}</CurrentURI><CurrentURIMetaData>${meta.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</CurrentURIMetaData>`);
  if (!r1.ok) {
    // 有些电视不认 metadata，去掉再试一次
    const r1b = await soap(device.controlUrl, 'AVTransport', 'SetAVTransportURI',
      `<InstanceID>0</InstanceID><CurrentURI>${String(url).replace(/&/g, '&amp;')}</CurrentURI><CurrentURIMetaData></CurrentURIMetaData>`);
    if (!r1b.ok) return { ok: false, msg: '电视拒绝了播放地址（' + (r1.status || r1.msg || '未知') + '）' };
  }
  await soap(device.controlUrl, 'AVTransport', 'Play', '<InstanceID>0</InstanceID><Speed>1</Speed>');
  return { ok: true };
}

async function control(device, action, arg) {
  if (!device || !device.controlUrl) return { ok: false, msg: '设备不可用' };
  if (action === 'pause') return soap(device.controlUrl, 'AVTransport', 'Pause', '<InstanceID>0</InstanceID>');
  if (action === 'resume') return soap(device.controlUrl, 'AVTransport', 'Play', '<InstanceID>0</InstanceID><Speed>1</Speed>');
  if (action === 'stop') return soap(device.controlUrl, 'AVTransport', 'Stop', '<InstanceID>0</InstanceID>');
  if (action === 'seek') {
    const s = Math.max(0, Math.floor(Number(arg) || 0));
    const hh = String(Math.floor(s / 3600)).padStart(2, '0');
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return soap(device.controlUrl, 'AVTransport', 'Seek', `<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>${hh}:${mm}:${ss}</Target>`);
  }
  return { ok: false, msg: '不支持的指令' };
}

module.exports = { discover, play, control };
