'use strict';
// 文件夹里的视频识别规则：播放器选单、合集/国漫子目录、短片段和容量判断。
// 抽出来是为了能单独做回归测试，不依赖 server.js 启动。

const JUNK_VID_RE = /BTHDTV|DDHDTV|BPHDTV|更多(电视剧集|高清剧集|剧集打包|电影).*下载|更多剧集打包|更多无水印.*(电影|蓝光|高清)|高清剧集网官网|关注微信公众号.*(获取|观看|下载)|www\.(WHATMV|BBQDDQ)\.com/i;
const VID_NAME_RE = /\.(mp4|mkv|m4v|ts|m2ts|avi|mov|wmv|flv|webm|rmvb|mpg|mpeg|vob|3gp)$/i;

function isVideoName(n) { return VID_NAME_RE.test(String(n || '')); }
function isJunkVideo(n) { return JUNK_VID_RE.test(String(n || '')); }

// 集号：先看文件名，再看父目录（国漫常见 WORLD-27 / S01E27 / E27 这类目录名）
function epNumOf(x) {
  const n = String((x && x.n) || '');
  let m = n.match(/(?:S\d{1,2}\s*[E.]\s*|EP?\s*|第\s*)0*(\d{1,4})/i);
  if (m) return Number(m[1]);
  // 中文剧名直接贴集号：爱的多米诺01.mp4（中间没有分隔符）
  const base = n.replace(/\.[a-z0-9]{2,5}$/i, '');
  m = base.match(/(?:^|[^\d])(\d{2,3})$/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 999) return Number(m[1]);
  const p = String((x && x.parent) || '');
  if (p) {
    m = p.match(/(?:S\d{1,2}\s*[E.]\s*|EP?\s*|第\s*)0*(\d{1,4})/i);
    if (m) return Number(m[1]);
    m = p.match(/(?:^|[-_\s])(?:E|EP|WORLD|VOL|V)?[-_ ]?0*(\d{1,3})$/i);
    if (m) return Number(m[1]);
  }
  return null;
}

// 文件夹里挑出所有可播视频并按集数排序。
// 注意：不能再按 30MB 一刀切，短视频/花絮片段（十几 MB）也是用户要看的视频；
// 广告片按名字剔除，正片选择由 pickMainFile 负责。
function pickEpisodes(rows) {
  return (rows || [])
    .filter((x) => x && x.fid && isVideoName(x.n) && !isJunkVideo(x.n))
    .slice()
    .sort((a, b) => {
      const x = epNumOf(a), y = epNumOf(b);
      if (x != null && y != null) return x - y;
      if (x != null) return -1;
      if (y != null) return 1;
      return String(a.n || '').localeCompare(String(b.n || ''), 'zh', { numeric: true });
    });
}

function baseName(n) { return String(n || '').replace(/^.*[\\/]/, ''); }

// 同名视频（例如每集子目录里都叫「完美世界 1080P.mkv」）用父目录名区分，否则选集列表全是同名
function labelEpisodes(vids) {
  const list = Array.isArray(vids) ? vids : [];
  const counts = new Map();
  for (const v of list) {
    const b = baseName(v.n);
    counts.set(b, (counts.get(b) || 0) + 1);
  }
  return list.map((v) => {
    const b = baseName(v.n);
    const p = String(v.parent || '').trim();
    if (counts.get(b) > 1 && p && !b.includes(p)) return { ...v, n: p + ' · ' + b };
    return v;
  });
}

function totalSize(vids) {
  return (vids || []).reduce((a, x) => a + (Number(x && x.s) || 0), 0);
}

// 旧缓存可能只读了根目录里的一个文件（子文件夹没翻），用文件夹体积判断是否明显不完整
// 占比小于 72% 时认为缓存缺了大部分内容，需要重新递归拉一次。
function cacheIncomplete(vids, folderSize) {
  const n = (vids || []).length;
  const size = Number(folderSize) || 0;
  if (!n) return true;
  if (size <= 0) return false;
  const sum = totalSize(vids);
  if (sum <= 0) return true;
  return sum < size * 0.72;
}

module.exports = {
  JUNK_VID_RE, VID_NAME_RE, isVideoName, isJunkVideo, epNumOf, pickEpisodes, labelEpisodes, totalSize, cacheIncomplete,
};