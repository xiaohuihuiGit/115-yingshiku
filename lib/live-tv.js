'use strict';
/*
 * 电视直播：频道表、同源代理与节目单。
 *
 * 设计取舍：
 *  - 频道表是本地白名单，不让前端传任意 URL，避免把服务端当 SSRF 跳板。
 *  - 所有上游请求都走 /api/v3/live/proxy，同源代理解决 CORS、HTTP/HTTPS 混合和 CSP。
 *  - 只代理频道表里出现过的域名（含已知 CDN 跳转域名），不改 115 播放链路。
 *  - 公开直播源会失效，所以每个频道尽量留备用源；播放失败时前端会自动换下一条。
 */
const { Readable } = require('stream');
const net = require('net');
const dns = require('dns').promises;
const zlib = require('zlib');

const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const UA_APTV = 'AptvPlayer-UA';
const GSLB = 'http://63.141.230.178:82/gslb/zbdq5.m3u8?id=';
const CCTV_HQ_BASE = 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/';
function cctvHq(n) {
  return { url: CCTV_HQ_BASE + 'G_CCTV-' + n + '-HQ/G_CCTV-' + n + '-HQ.m3u8', quality: '1080P' };
}
function provHq(token) {
  return { url: CCTV_HQ_BASE + 'G_' + token + '-HQ/G_' + token + '-HQ.m3u8', quality: '1080P' };
}

// 频道表：name 是给人看的，short 是频道墙上的大字，group 分央视/卫视/家乡。
// 这些地址在 2026-12-13 实测过「清单 + 首个分片」可拉取；公开源仍可能临时失效。
const CHANNELS = [
  // 2026-12-13 实测：101.35.240.114 已整站 404，不能再放第一条；
  // 央视统一优先走 cmsrict 的 G_CCTV-*-HQ（实测 1920x1080），36.110 作为 720/1080 备用。
  { id: 'cctv1', name: 'CCTV-1 综合', short: 'CCTV 1', group: '央视', urls: [cctvHq(1), 'http://36.110.54.118:866/hls/1/index.m3u8'] },
  { id: 'cctv2', name: 'CCTV-2 财经', short: 'CCTV 2', group: '央视', urls: [cctvHq(2), 'http://36.110.54.118:866/hls/2/index.m3u8'] },
  { id: 'cctv3', name: 'CCTV-3 综艺', short: 'CCTV 3', group: '央视', urls: [cctvHq(3), 'http://36.110.54.118:866/hls/3/index.m3u8'] },
  { id: 'cctv4', name: 'CCTV-4 中文国际', short: 'CCTV 4', group: '央视', urls: [cctvHq(4), 'http://36.110.54.118:866/hls/4/index.m3u8'] },
  { id: 'cctv5', name: 'CCTV-5 体育', short: 'CCTV 5', group: '央视', urls: [cctvHq(5), { url: GSLB + 'cctv5hd', quality: '1080P' }, 'http://36.110.54.118:866/hls/5/index.m3u8'] },
  { id: 'cctv5p', name: 'CCTV-5+ 体育赛事', short: 'CCTV 5+', group: '央视', urls: [{ url: CCTV_HQ_BASE + 'G_CCTV-5PLUS/G_CCTV-5PLUS.m3u8', quality: '1080P' }, { url: GSLB + 'cctv5p', quality: '1080P' }, 'http://36.110.54.118:866/hls/5p/index.m3u8'] },
  { id: 'cctv6', name: 'CCTV-6 电影', short: 'CCTV 6', group: '央视', urls: [cctvHq(6), 'http://36.110.54.118:866/hls/6/index.m3u8'] },
  { id: 'cctv7', name: 'CCTV-7 国防军事', short: 'CCTV 7', group: '央视', urls: [cctvHq(7), 'http://36.110.54.118:866/hls/7/index.m3u8'] },
  { id: 'cctv8', name: 'CCTV-8 电视剧', short: 'CCTV 8', group: '央视', urls: [cctvHq(8), 'http://36.110.54.118:866/hls/8/index.m3u8'] },
  { id: 'cctv9', name: 'CCTV-9 纪录', short: 'CCTV 9', group: '央视', urls: [cctvHq(9), 'http://36.110.54.118:866/hls/9/index.m3u8'] },
  { id: 'cctv10', name: 'CCTV-10 科教', short: 'CCTV 10', group: '央视', urls: [cctvHq(10), 'http://36.110.54.118:866/hls/10/index.m3u8'] },
  { id: 'cctv11', name: 'CCTV-11 戏曲', short: 'CCTV 11', group: '央视', urls: [cctvHq(11), 'http://36.110.54.118:866/hls/11/index.m3u8'] },
  { id: 'cctv12', name: 'CCTV-12 社会与法', short: 'CCTV 12', group: '央视', urls: [cctvHq(12), 'http://36.110.54.118:866/hls/12/index.m3u8', 'http://124.165.251.82:85/tsfile/live/0012_1.m3u8?key=txiptv&playlive=1&authid=0'] },
  { id: 'cctv13', name: 'CCTV-13 新闻', short: 'CCTV 13', group: '央视', urls: [cctvHq(13), 'http://36.110.54.118:866/hls/13/index.m3u8', 'http://ali-m-l.cztv.com/channels/lantian/channel21/1080p.m3u8'] },
  { id: 'cctv14', name: 'CCTV-14 少儿', short: 'CCTV 14', group: '央视', urls: [cctvHq(14), 'http://36.110.54.118:866/hls/14/index.m3u8'] },
  { id: 'cctv15', name: 'CCTV-15 音乐', short: 'CCTV 15', group: '央视', urls: [cctvHq(15), 'http://36.110.54.118:866/hls/15/index.m3u8', 'http://120.76.248.139/live/bfgd/4200000133.m3u8'] },
  { id: 'cctv17', name: 'CCTV-17 农业农村', short: 'CCTV 17', group: '央视', urls: [cctvHq(17), 'http://36.110.54.118:866/hls/17/index.m3u8', 'http://120.76.248.139/live/bfgd/4200000204.m3u8'] },

  { id: 'laibin', name: '来宾综合', short: '来宾', group: '家乡', urls: ['http://zb.gxlbamc.com:1935/live/lbzh.stream/playlist.m3u8'] },

  { id: 'hunan', name: '湖南卫视', short: '湖南', group: '卫视', urls: [provHq('HUNAN'), 'http://192.151.150.154/live/hnwshd.m3u8', 'http://hlsal-ldvt.qing.mgtv.com/nn_live/nn_x64/Y2RuZXhfaWQ9YWxfaGxzX2xkdnQmZT02OTE0NjA0JnY9MSZpZD1ITldTWkdTVCZzPTcwN2RiYTc2YzJjNmJmMTQ4MmUyZGYzOWU2NWM3YWFi/HNWSZGST.m3u8'] },
  { id: 'zhejiang', name: '浙江卫视', short: '浙江', group: '卫视', urls: [provHq('ZHEJIANG'), 'https://ali-m-l.cztv.com/channels/lantian/channel001/1080p.m3u8'] },
  { id: 'dongfang', name: '东方卫视', short: '东方', group: '卫视', urls: [provHq('DONGFANG'), 'http://bp-resource-dfl.bestv.cn/155/3/video.m3u8'] },
  { id: 'dongnan', name: '东南卫视', short: '东南', group: '卫视', urls: ['http://live.zohi.tv/video/s10001-fztv-3/index.m3u8'] },
  { id: 'beijing', name: '北京卫视', short: '北京', group: '卫视', urls: [provHq('BEIJING'), 'http://192.151.150.154/live/bjwshd.m3u8', 'http://120.76.248.139/live/bfgd/4200000083.m3u8'] },
  { id: 'guangdong', name: '广东卫视', short: '广东', group: '卫视', urls: [provHq('GUANGDONG'), { url: GSLB + 'gdwshd', quality: '1080P' }, 'http://192.151.150.154/live/gdwshd.m3u8', 'http://120.76.248.139/live/bfgd/4200000092.m3u8'] },
  { id: 'guangxi', name: '广西卫视', short: '广西', group: '卫视', urls: [provHq('GUANGXI'), 'http://192.151.150.154/live/gxwshd.m3u8', 'http://120.76.248.139/live/bfgd/4200000116.m3u8'] },
  { id: 'shenzhen', name: '深圳卫视', short: '深圳', group: '卫视', urls: [provHq('SHENZHEN'), { url: GSLB + 'szwshd', quality: '1080P' }, 'http://192.151.150.154/live/szwshd.m3u8', 'http://120.76.248.139/live/bfgd/4200000100.m3u8'] },
  { id: 'hubei', name: '湖北卫视', short: '湖北', group: '卫视', urls: [provHq('HUBEI'), 'http://192.151.150.154/live/hbwshd.m3u8', 'http://120.76.248.139/live/bfgd/4200000102.m3u8'] },
  { id: 'shandong', name: '山东卫视', short: '山东', group: '卫视', urls: [provHq('SHANDONG'), { url: GSLB + 'sdwshd', quality: '1080P' }, 'http://192.151.150.154/live/sdws.m3u8', 'http://120.76.248.139/live/bfgd/4200000099.m3u8'] },
  { id: 'hainan', name: '海南卫视', short: '海南', group: '卫视', urls: [provHq('HAINAN'), 'http://120.76.248.139/live/bfgd/4200000473.m3u8'] },
  { id: 'hebei', name: '河北卫视', short: '河北', group: '卫视', urls: [provHq('HEBEI'), 'https://event.pull.hebtv.com/live/live101.m3u8', 'http://120.76.248.139/live/bfgd/4200000108.m3u8'] },
  { id: 'yunnan', name: '云南卫视', short: '云南', group: '卫视', urls: [provHq('YUNNAN'), 'http://192.151.150.154/live/ynwshd.m3u8', 'http://120.76.248.139/live/bfgd/4200000482.m3u8'] },
  { id: 'ningxia', name: '宁夏卫视', short: '宁夏', group: '卫视', urls: [{ url: GSLB + 'nxws', quality: '720P' }, { url: CCTV_HQ_BASE + 'G_NINGXIA/G_NINGXIA.m3u8', quality: '576P' }] },
  { id: 'qinghai', name: '青海卫视', short: '青海', group: '卫视', urls: [{ url: 'http://192.151.150.154/live/qhws.m3u8', quality: '1080P' }, 'http://120.76.248.139/live/bfgd/4200000111.m3u8'] },
  { id: 'shanxi', name: '山西卫视', short: '山西', group: '卫视', urls: [provHq('SHANXI'), 'http://m3u8.channel.wsrtv.com.cn/cms/videos/nmip-media/channellive/channel7/playlist.m3u8'] },
  { id: 'heilongjiang', name: '黑龙江卫视', short: '黑龙江', group: '卫视', urls: [provHq('HEILONGJIANG'), 'https://idclive.hljtv.com:4430/live/hljws_own.m3u8'] },
  { id: 'neimenggu', name: '内蒙古卫视', short: '内蒙古', group: '卫视', urls: ['http://play1-qk.nmtv.cn/live/1769652018126032.m3u8'] },
  { id: 'jilin', name: '吉林卫视', short: '吉林', group: '卫视', urls: [provHq('JILIN'), 'http://221.7.175.154:8445/tsfile/live/1014_1.m3u8?key=txiptv&playlive=1&authid=0'] },
  { id: 'jiangxi', name: '江西卫视', short: '江西', group: '卫视', urls: [provHq('JIANGXI'), 'http://192.151.150.154/live/jxwshd.m3u8', 'http://112.27.5.218:9901/tsfile/live/faacts/0138_1.m3u8?key=txiptv&playlive=1&authid=0'] },
  { id: 'gansu', name: '甘肃卫视', short: '甘肃', group: '卫视', urls: [{ url: 'http://218.13.170.98:9901/tsfile/live/0141_1.m3u8', quality: '1080P' }, { url: GSLB + 'gswshd', quality: '720P' }] },
  { id: 'xizang', name: '西藏卫视', short: '西藏', group: '卫视', urls: ['https://live.vtibet.cn/live/ZYWS20261016.stream.m3u8', 'http://120.76.248.139/live/bfgd/4200000121.m3u8'] },
  { id: 'yanbian', name: '延边卫视', short: '延边', group: '卫视', urls: ['https://srs.iyb983.cn/video/CYS/index.m3u8'] },
];

function sourceUrl(x) { return typeof x === 'string' ? x : String((x && x.url) || ''); }
function sourceQuality(x) { return typeof x === 'string' ? '' : String((x && x.quality) || ''); }
for (const ch of CHANNELS) {
  ch.urls = ch.urls.map((x) => ({ url: sourceUrl(x), quality: sourceQuality(x) }));
  // 1080P 永远排在前面；同一频道内不再让 720P 抢在 1080P 前。
  ch.urls.sort((a, b) => (b.quality === '1080P' ? 1 : 0) - (a.quality === '1080P' ? 1 : 0));
}

const ALLOW_HOSTS = new Set();for (const ch of CHANNELS) {
  for (const raw of ch.urls) {
    try { ALLOW_HOSTS.add(new URL(sourceUrl(raw)).hostname.toLowerCase()); } catch (e) {}
  }
}
// 上游 302 之后的常见 CDN；只放明确需要的域名。
[
  'hlsztemgsplive.miguvideo.com',
  'liveali-tpsdr.cctv.cn',
  'httplive.slave.bfgd.com.cn',
  'bp-resource-dfl.bestv.cn',
  'live.zohi.tv',
  'hlsal-ldvt.qing.mgtv.com',
  'ali-m-l.cztv.com',
  // 192.151.150.154 的频道会 302 到这些边缘节点。
  '69.30.254.58', '208.110.86.66', '198.204.229.234', '198.204.240.250',
  '173.208.212.130', '173.208.234.146', '69.197.135.170', '204.12.234.154',
  '173.208.188.114', '192.187.126.162', '69.30.251.138', '74.91.16.250',
  '69.30.196.146',
].forEach((h) => ALLOW_HOSTS.add(h));

function allowedHost(host, allowCustom) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (ALLOW_HOSTS.has(h)) return true;
  // 192.151.150.154 会轮换到同一批公共 CDN 边缘 IP，按前缀放行。
  if ([
    '69.30.', '69.197.', '173.208.', '198.204.', '208.110.', '204.12.',
    '192.187.126.', '74.91.16.', '192.151.150.',
    // 63.141.230.178 的 gslb 会 302 到同网段边缘节点。
    '63.141.', '36.110.',
  ].some((p) => h.startsWith(p))) return true;
  // 自定义家乡台允许公网地址，但绝不代理本机/内网地址。
  if (allowCustom && !privateHost(h)) return true;
  // 只放这些域名及其子域，避免把任意公网地址变成代理入口。
  return [
    'miguvideo.com', 'cctv.cn', 'bfgd.com.cn', 'bestv.cn', 'cztv.com',
    'mgtv.com', 'zohi.tv', 'wsrtv.com.cn', 'hljtv.com', 'nmtv.cn', 'iyb983.cn',
    'cmsrict.com', 'hebtv.com', 'gxlbamc.com', 'vtibet.cn',
  ].some((d) => h === d || h.endsWith('.' + d));
}

function ipv4Private(h) {
  const p = String(h || '').split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return p[0] === 0 || p[0] === 10 || p[0] === 127 ||
    (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
    (p[0] === 169 && p[1] === 254) ||
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) ||
    (p[0] === 192 && p[1] === 0 && (p[2] === 0 || p[2] === 2)) ||
    (p[0] === 198 && (p[1] === 18 || p[1] === 19)) ||
    (p[0] === 198 && p[1] === 51 && p[2] === 100) ||
    (p[0] === 203 && p[1] === 0 && p[2] === 113) ||
    p[0] >= 224;
}

function isPrivateIp(host) {
  let h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Private(mapped[1]);
  const ip = net.isIP(h);
  if (!ip) return false;
  if (ip === 4) return ipv4Private(h);
  if (h === '::1' || h === '::') return true;
  if (h.startsWith('::ffff:')) return true;
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')) return true;
  if (h.startsWith('ff')) return true;
  if (h.startsWith('2001:db8')) return true;
  return false;
}

function privateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost')) return true;
  return isPrivateIp(h);
}

// 每次请求和每次跳转都要过这一关：字面 IP 直接判，域名必须先解析，
// 只要解析结果里有一个内网/回环地址就拒绝，防止 nip.io 之类的 DNS 绕过。
async function publicTarget(host, allowCustom) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!allowedHost(h, allowCustom)) return false;
  if (net.isIP(h)) return !isPrivateIp(h);
  let rows = [];
  try { rows = await dns.lookup(h, { all: true, verbatim: true }); } catch (e) { return false; }
  return rows.length > 0 && rows.every((r) => !isPrivateIp(r.address));
}

function proxyPath(raw, custom) {
  return '/api/v3/live/proxy?u=' + encodeURIComponent(raw) + (custom ? '&custom=1' : '');
}

function upstreamHeaders(target) {
  const headers = { 'User-Agent': UA_DESKTOP, Accept: '*/*' };
  // aptv 的 live.php 只认它自己的 UA，普通浏览器 UA 会直接 404。
  if (target.hostname === '101.35.240.114') {
    headers['User-Agent'] = UA_APTV;
    if (target.searchParams.get('id') === 'CCTV16') {
      headers['User-Agent'] = 'iPhone';
      headers.Referer = 'https://aptv.app/';
    }
  }
  return headers;
}

function rewritePlaylist(text, baseUrl, custom) {
  const base = new URL(baseUrl);
  return String(text || '').replace(/\r/g, '').split('\n').map((line) => {
    const s = line.trim();
    if (!s) return '';
    if (s.startsWith('#')) {
      return s.replace(/URI="([^"]+)"/g, (m, uri) => {
        try { return 'URI="' + proxyPath(new URL(uri, base).href, custom) + '"'; }
        catch (e) { return m; }
      });
    }
    try { return proxyPath(new URL(s, base).href, custom); }
    catch (e) { return s; }
  }).join('\n');
}

async function proxy(req, u, res) {
  const raw = String(u.searchParams.get('u') || '');
  const custom = u.searchParams.get('custom') === '1';
  if (!raw || raw.length > 6000) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('直播地址不正确');
  }
  let target;
  try { target = new URL(raw); }
  catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('直播地址不正确');
  }
  if (!/^https?:$/.test(target.protocol) || target.username || target.password || !allowedHost(target.hostname, custom)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(custom ? '这个直播源是内网地址或格式不对' : '直播源不在允许列表里');
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 18000);
  try {
    let current = target;
    let r = null;
    for (let hop = 0; hop < 6; hop += 1) {
      if (!(await publicTarget(current.hostname, custom))) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(custom ? '这个直播源是内网地址或格式不对' : '直播源不在允许列表里');
      }
      const headers = upstreamHeaders(current);
      if (req.headers && req.headers.range) headers.Range = String(req.headers.range);
      r = await fetch(current.href, {
        method: 'GET',
        redirect: 'manual',
        signal: ctrl.signal,
        headers,
      });
      if (![301, 302, 303, 307, 308].includes(r.status)) break;
      const loc = r.headers.get('location');
      if (!loc) break;
      let next;
      try { next = new URL(loc, current); } catch (e) { next = null; }
      if (!next || !/^https?:$/.test(next.protocol) || next.username || next.password) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('直播源跳转到了不支持的地址');
      }
      current = next;
      r = null;
    }
    clearTimeout(timer);
    if (!r) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('直播源跳转次数太多');
    }
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('直播源跳转次数太多');
    }

    const finalUrl = current.href;
    if (!(await publicTarget(current.hostname, custom))) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('直播源跳转到了未允许的地址');
    }

    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    const pathname = (() => { try { return new URL(finalUrl).pathname; } catch (e) { return ''; } })();
    const isPlaylist = /mpegurl|x-mpegurl|m3u8/.test(ct)
      || /\.m3u8?$/i.test(pathname)
      || /\.m3u8?$/i.test(target.pathname);

    if (isPlaylist) {
      const text = await r.text();
      if (!r.ok) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('直播源暂时不可用（HTTP ' + r.status + '）');
      }
      const body = rewritePlaylist(text, finalUrl, custom);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'no-store, max-age=0',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(body);
    }

    if (!r.ok || !r.body) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('直播分片暂时不可用（HTTP ' + r.status + '）');
    }

    const out = {
      'Content-Type': ct || 'application/octet-stream',
      'Cache-Control': 'no-store, max-age=0',
      'Access-Control-Allow-Origin': '*',
    };
    if (r.headers.get('content-range')) out['Content-Range'] = r.headers.get('content-range');
    if (r.headers.get('accept-ranges')) out['Accept-Ranges'] = r.headers.get('accept-ranges');
    if (r.headers.get('content-length') && !r.headers.get('content-encoding')) out['Content-Length'] = r.headers.get('content-length');
    res.writeHead(r.status === 206 ? 206 : 200, out);
    Readable.fromWeb(r.body).on('error', () => { try { res.destroy(); } catch (e) {} }).pipe(res);
  } catch (e) {
    clearTimeout(timer);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('直播源暂时连不上');
    } else {
      try { res.destroy(); } catch (err) {}
    }
  }
}

const EPG_URL = 'https://epg.pw/xmltv/epg_CN.xml.gz';
const EPG_TTL = 10 * 60 * 1000;
const EPG_DOCS = new Map();
const EPG_CACHE = new Map();
const HM_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit',
});
const DAY_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

function epgName(ch) {
  if (!ch) return '';
  const m = String(ch.id || '').match(/^cctv(\d+)$/i);
  if (m) return 'CCTV' + m[1];
  if (String(ch.id) === 'cctv5p') return 'CCTV5+';
  return String(ch.name || '').replace(/\s+(综合|财经|综艺|中文国际|体育|体育赛事|电影|国防军事|电视剧|纪录|科教|戏曲|社会与法|新闻|少儿|音乐|农业农村)$/,'').trim();
}

function xmlText(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ').trim();
}

function epgTime(v) {
  const m = String(v || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-])(\d{2})(\d{2}))?/);
  if (!m) return 0;
  let ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  if (m[7]) {
    const off = (Number(m[8]) * 60 + Number(m[9])) * 60000;
    ms -= (m[7] === '+' ? 1 : -1) * off;
  }
  return ms;
}

function localHM(ts) {
  try { return HM_FMT.format(new Date(ts)).replace(/^24:/, '00:'); } catch (e) { return ''; }
}

function todayPwDate() {
  try { return DAY_FMT.format(new Date()).replace(/-/g, ''); } catch (e) { return ''; }
}

async function epgDoc(day) {
  const key = day || 'latest';
  const old = EPG_DOCS.get(key);
  if (old && old.text && Date.now() - old.at < EPG_TTL) return old;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(EPG_URL + (day ? '?date=' + encodeURIComponent(day) : ''), {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA_DESKTOP, Accept: '*/*' },
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const text = (buf[0] === 0x1f && buf[1] === 0x8b) ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    const channels = new Map();
    const re = /<channel\s+id="([^"]+)"[^>]*>\s*<display-name[^>]*>([\s\S]*?)<\/display-name>/gi;
    let m;
    while ((m = re.exec(text))) {
      const name = xmlText(m[2]);
      if (name && !channels.has(name)) channels.set(name, m[1]);
    }
    const doc = { at: Date.now(), text, channels };
    EPG_DOCS.set(key, doc);
    return doc;
  } finally { clearTimeout(timer); }
}

function pwRows(doc, id) {
  const rows = [];
  const re = new RegExp('<programme\\b([^>]*\\bchannel="' + String(id).replace(/[^\dA-Za-z_-]/g, '') + '"[^>]*)>([\\s\\S]*?)</programme>', 'gi');
  let m;
  while ((m = re.exec(doc.text))) {
    const attrs = m[1], body = m[2];
    const start = epgTime((attrs.match(/\bstart="([^"]+)"/i) || [])[1]);
    const stop = epgTime((attrs.match(/\bstop="([^"]+)"/i) || [])[1]);
    const title = xmlText((body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
    const desc = xmlText((body.match(/<desc[^>]*>([\s\S]*?)<\/desc>/i) || [])[1]);
    if (!title || !start || !stop || stop <= start) continue;
    rows.push({ title, start, end: stop, desc, startText: localHM(start), endText: localHM(stop) });
  }
  rows.sort((a, b) => a.start - b.start);
  return rows;
}

async function epgPw(chId) {
  const ch = CHANNELS.find((x) => String(x.id) === String(chId));
  if (!ch) return { ok: false, msg: '没有这个频道' };
  const name = epgName(ch);
  if (!name) return { ok: false, msg: '这个频道没有节目单' };
  const hit = EPG_CACHE.get('p:' + name);
  if (hit && Date.now() - hit.at < EPG_TTL) return hit.data;
  try {
    const day = todayPwDate();
    let doc;
    try { doc = await epgDoc(day); } catch (e) { doc = null; }
    let id = doc && doc.channels.get(name);
    let rows = id ? pwRows(doc, id) : [];
    if (!rows.length) {
      try { doc = await epgDoc(''); } catch (e) { doc = null; }
      id = doc && doc.channels.get(name);
      rows = id ? pwRows(doc, id) : [];
    }
    if (!id) {
      const data = { ok: false, msg: '节目单里暂时没有这个频道' };
      EPG_CACHE.set('p:' + name, { at: Date.now(), data });
      return data;
    }
    const now = Date.now();
    let idx = rows.findIndex((x) => x.start <= now && now < x.end);
    if (idx < 0) idx = rows.findIndex((x) => x.start > now);
    const data = {
      ok: rows.length > 0,
      channel: ch.name,
      now: idx >= 0 && rows[idx].start <= now && now < rows[idx].end ? rows[idx] : null,
      next: idx >= 0 ? (rows[idx].start > now ? rows[idx] : (rows[idx + 1] || null)) : null,
      list: rows.slice(0, 80).map((x) => ({
        title: x.title, desc: x.desc, start: x.startText, end: x.endText,
      })),
    };
    if (!rows.length) data.msg = '节目单里暂时没有这个频道的节目';
    EPG_CACHE.set('p:' + name, { at: Date.now(), data });
    return data;
  } catch (e) {
    return { ok: false, msg: '节目单暂时取不到' };
  }
}

async function epgCntv(ch) {
  const slug = String(ch.id) === 'cctv5p' ? 'cctv5plus' : String(ch.id);
  const url = 'https://api.cntv.cn/epg/epglist?serviceId=channel&t=jsonp&c=' + encodeURIComponent(slug) + '&cb=tv_box3';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA_DESKTOP, Accept: '*/*' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    const a = text.indexOf('{'), b = text.lastIndexOf('}');
    if (a < 0 || b <= a) throw new Error('bad jsonp');
    const j = JSON.parse(text.slice(a, b + 1));
    if (j.errcode || !Array.isArray(j.programs) || !j.programs.length) throw new Error(j.msg || 'no programs');
    const rows = j.programs.map((x) => {
      const start = Number(x.startTime) * 1000;
      const end = Number(x.endTime) * 1000;
      return {
        title: String(x.ptitle || '').trim(), desc: '',
        start, end, startText: localHM(start), endText: localHM(end),
      };
    }).filter((x) => x.title && x.start && x.end && x.end > x.start);
    if (!rows.length) throw new Error('empty programs');
    const now = Date.now();
    let idx = rows.findIndex((x) => x.start <= now && now < x.end);
    if (idx < 0) idx = rows.findIndex((x) => x.start > now);
    const data = {
      ok: true,
      channel: ch.name,
      now: idx >= 0 && rows[idx].start <= now && now < rows[idx].end ? rows[idx] : null,
      next: idx >= 0 ? (rows[idx].start > now ? rows[idx] : (rows[idx + 1] || null)) : null,
      list: rows.slice(0, 80).map((x) => ({
        title: x.title, desc: x.desc, start: x.startText, end: x.endText,
      })),
    };
    EPG_CACHE.set('c:' + ch.id, { at: Date.now(), data });
    return data;
  } finally { clearTimeout(timer); }
}

async function epg(chId) {
  const ch = CHANNELS.find((x) => String(x.id) === String(chId));
  if (!ch) return { ok: false, msg: '没有这个频道' };
  const hit = EPG_CACHE.get('c:' + ch.id);
  if (hit && Date.now() - hit.at < EPG_TTL) return hit.data;
  try {
    return await epgCntv(ch);
  } catch (e) {
    return epgPw(chId);
  }
}

function list() {
  return {
    ok: true,
    channels: CHANNELS.map((ch) => ({
      id: ch.id,
      name: ch.name,
      short: ch.short,
      group: ch.group,
      sources: ch.urls.map((x) => proxyPath(sourceUrl(x))),
      qualities: ch.urls.map(sourceQuality),
    })),
    note: '高清优先，线路失败会自动换下一条；少数备用线路有画无声，也会自动换线。',
  };
}

module.exports = { list, proxy, epg, CHANNELS, allowedHost };
