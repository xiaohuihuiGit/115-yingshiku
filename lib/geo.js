'use strict';
/*
 * 轻量 IP 归属地解析（仅用于账号日志的「登录地点」展示）
 *
 * 说明：
 * - 只解析公网 IP；局域网 / Tailscale / CGNAT 直接标「内网/局域网」，不对外查询。
 * - 用的是 ipapi.co 的免费 JSON 接口，不需要 key；查询结果会缓存 12 小时，
 *   避免每次打开日志页都把同一个 IP 再打一遍。
 * - IP 库只能到国家 / 省 / 市（少数能到区），到不了街道门牌。
 *   要精确到「东葛路」这种地址，只能由手机浏览器授权 GPS，不能靠 IP 猜。
 */
const https = require('https');

const CACHE = new Map();          // ip -> { at, geo }
const FAIL = new Map();           // ip -> at
const TTL = 12 * 60 * 60 * 1000;  // 成功缓存 12 小时
const FAIL_TTL = 60 * 60 * 1000;  // 失败 1 小时后重试
const MAX_AGE = 12 * 60 * 60 * 1000;

const PROVINCE = {
  Beijing: '北京', Tianjin: '天津', Shanghai: '上海', Chongqing: '重庆',
  Hebei: '河北', Shanxi: '山西', Liaoning: '辽宁', Jilin: '吉林',
  Heilongjiang: '黑龙江', Jiangsu: '江苏', Zhejiang: '浙江', Anhui: '安徽',
  Fujian: '福建', Jiangxi: '江西', Shandong: '山东', Henan: '河南',
  Hubei: '湖北', Hunan: '湖南', Guangdong: '广东', Guangxi: '广西',
  Hainan: '海南', Sichuan: '四川', Guizhou: '贵州', Yunnan: '云南',
  Tibet: '西藏', Shaanxi: '陕西', Gansu: '甘肃', Qinghai: '青海',
  Ningxia: '宁夏', Xinjiang: '新疆', 'Inner Mongolia': '内蒙古',
  'Hong Kong': '香港', Macau: '澳门', Taiwan: '台湾',
};
const CITY = {
  Beijing: '北京', Shanghai: '上海', Tianjin: '天津', Chongqing: '重庆',
  Nanning: '南宁', Liuzhou: '柳州', Guilin: '桂林', Beihai: '北海',
  Hechi: '河池', Yulin: '玉林', Qinzhou: '钦州', Fangchenggang: '防城港',
  Baise: '百色', Wuzhou: '梧州', Guigang: '贵港', Chongzuo: '崇左',
  Laibin: '来宾', Hezhou: '贺州',
  Guangzhou: '广州', Shenzhen: '深圳', Zhuhai: '珠海', Dongguan: '东莞',
  Foshan: '佛山', Zhongshan: '中山', Huizhou: '惠州', Shantou: '汕头',
  Kunming: '昆明', Qujing: '曲靖', Yuxi: '玉溪', Dali: '大理',
  Chengdu: '成都', Mianyang: '绵阳', Hangzhou: '杭州', Ningbo: '宁波',
  Wenzhou: '温州', Nanjing: '南京', Suzhou: '苏州', Wuxi: '无锡',
  Wuhan: '武汉', Changsha: '长沙', Zhengzhou: '郑州', Jinan: '济南',
  Qingdao: '青岛', Xiamen: '厦门', Fuzhou: '福州', Nanchang: '南昌',
  Hefei: '合肥', "Xi'an": '西安', Shenyang: '沈阳', Dalian: '大连',
  Harbin: '哈尔滨', Changchun: '长春', Shijiazhuang: '石家庄',
  Taiyuan: '太原', Guiyang: '贵阳', Haikou: '海口', Lanzhou: '兰州',
  Xining: '西宁', Yinchuan: '银川', Urumqi: '乌鲁木齐', Lhasa: '拉萨',
  Hohhot: '呼和浩特', 'New York': '纽约', 'Los Angeles': '洛杉矶',
  Tokyo: '东京', Singapore: '新加坡',
};
const ISP = [
  [/China Mobile/i, '中国移动'],
  [/China Unicom/i, '中国联通'],
  [/China Telecom/i, '中国电信'],
  [/China Cable|cncatv/i, '中国广电'],
  [/Tencent/i, '腾讯云'],
  [/Alibaba|Aliyun/i, '阿里云'],
  [/Amazon|AWS/i, 'AWS'],
  [/Google/i, 'Google'],
  [/Microsoft/i, '微软'],
];

function isPrivate(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (!s) return true;
  if (s === '::1' || s === '127.0.0.1' || s.startsWith('127.')) return true;
  if (s.startsWith('10.') || s.startsWith('192.168.') || s.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(s)) return true;
  // 100.64.0.0/10 是运营商 NAT，Tailscale 也常用；100.64-127.x
  if (/^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(s)) return true;
  if (s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80')) return true;
  return false;
}

function zhName(name, dict) {
  const s = String(name || '').trim();
  if (!s) return '';
  if (/[\u4e00-\u9fa5]/.test(s)) return s;
  return dict[s] || s;
}

function ispName(org) {
  const s = String(org || '');
  for (const [re, name] of ISP) if (re.test(s)) return name;
  return '';
}

function buildGeo(data) {
  const country = data.country_code === 'CN' ? '中国' : zhName(data.country_name || data.country, { China: '中国' });
  const region = zhName(data.region, PROVINCE);
  const city = zhName(data.city, CITY);
  const parts = [country, region, city].filter(Boolean);
  // 省市同名时别写成「北京 北京」；区县接口偶尔给 district，有就加上
  const uniq = [];
  parts.forEach((x) => { if (!uniq.includes(x)) uniq.push(x); });
  const district = zhName(data.district || '', {});
  if (district && !uniq.includes(district)) uniq.push(district);
  const isp = ispName(data.org);
  return uniq.join(' ') + (isp ? ' · ' + isp : '');
}

function cached(ip) {
  if (isPrivate(ip)) return '内网/局域网';
  const c = CACHE.get(String(ip || ''));
  if (!c) return '';
  if (Date.now() - c.at > MAX_AGE) { CACHE.delete(String(ip || '')); return ''; }
  return c.geo || '';
}

function getJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': '115-hub/1.0' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('bad json')); }
      });
    });
    req.setTimeout(timeoutMs || 2500, () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

async function lookup(ip) {
  const s = String(ip || '').trim();
  if (isPrivate(s)) return '内网/局域网';
  const c = CACHE.get(s);
  if (c && Date.now() - c.at < TTL) return c.geo;
  const f = FAIL.get(s);
  if (f && Date.now() - f < FAIL_TTL) return 'IP 归属地暂未解析';
  try {
    const data = await getJson('https://ipapi.co/' + encodeURIComponent(s) + '/json/', 2500);
    if (!data || data.error || !data.country_code) throw new Error(data && data.reason ? String(data.reason) : 'no data');
    const geo = buildGeo(data);
    CACHE.set(s, { at: Date.now(), geo });
    FAIL.delete(s);
    return geo;
  } catch (e) {
    FAIL.set(s, Date.now());
    console.log('[geo] 解析失败', s, e.message);
    return 'IP 归属地暂未解析';
  }
}

async function enrichRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const ips = [];
  list.forEach((r) => {
    if (!r || !r.ip) return;
    // 旧版本可能把未翻译的 Hechi / China Unicom 写进日志；读的时候重新解析一次
    if (r.geo && /[A-Za-z]/.test(r.geo)) r.geo = '';
    if (r.geo) return;
    if (isPrivate(r.ip)) { r.geo = '内网/局域网'; return; }
    if (!CACHE.has(String(r.ip))) ips.push(String(r.ip));
  });
  const uniq = [...new Set(ips)].slice(0, 8);
  await Promise.all(uniq.map((ip) => lookup(ip).catch(() => '')));
  list.forEach((r) => {
    if (r && !r.geo && r.ip) r.geo = cached(r.ip) || 'IP 归属地暂未解析';
  });
  return list;
}

module.exports = { isPrivate, cached, lookup, enrichRows };
