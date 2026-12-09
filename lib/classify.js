'use strict';
// 识别与分类：从资源名推断片名、年份、画质、类型，决定入库目录

const ANIME_HINT = /动画|動畫|动漫|動漫|anime|国漫|国创|剧场版|劇場版|OVA/i;
const ANIME_TITLES = /凡人修仙传|完美世界|斗罗大陆|吞噬星空|仙逆|剑来|诛仙|一人之下|星辰变|少年歌行|枕刀歌|山河剑心|眷思量|画江湖|不良人|牧神记|武动乾坤|遮天|神印王座|沧元图|大主宰|绝世唐门|灵笼|时光代理人|雾山五行|罗小黑|雄狮少年|白蛇|哪吒|姜子牙|杨戬|深海|长安三万里|熊出没|喜羊羊|猪猪侠|小黄人|宫崎骏|吉卜力/i;

const SERIES_RE = /S\d{1,2}\s*E\d{1,3}|S\d{1,2}(?![0-9])|第\s*\d{1,4}\s*[集话話期]|EP?\s*\d{1,4}|全\s*\d{1,4}\s*[集话話]|\d{1,3}\s*[集话話]\s*全|更新至|第[一二三四五六七八九十]{1,2}季|全集|完结|打包|合集/i;

// 真人版：即使片名撞了动画库，也要归到剧集
const LIVE_ACTION = /真人版|真人剧|真人电影|电视剧|网剧|国产剧|美剧|日剧|韩剧/i;

const CJK = /[\u4e00-\u9fa5\u3040-\u30ff]/;

// 技术/标签词：整段命中就丢弃
const TECH_SEG = /^(2160p|1080p|1080i|720p|480p|4k|uhd|hdr|hdr10|dv|dovi|bluray|blu-ray|bdrip|brrip|web-dl|webrip|web|hdtv|remux|repack|proper|imax|x264|x265|h264|h265|hevc|avc|aac|ac3|dts|dts-hd|truehd|atmos|ddp?5\.1|dd5\.1|10bit|8bit|hdr10\+|ddp|flac|mkv|mp4|chs|cht|eng|chs-eng|v2|v3|max|amzn|itunes|nf|dsnp|hmax|complete|internal|limited|extended|uncut|remastered|hevc-10bit)$/i;

// 中文标签词（不是片名）
const LABEL_CN = /^(国英多音轨|国英双语|国粤双语|国语|粤语|中字|简繁|简繁英|简繁英双语|双语|中英|中英字幕|中文字幕|特效字幕|内封|内嵌|外挂|无字|原盘|高码版|高清|超清|蓝光|加长版|导演剪辑版|杜比视界|双版本|满屏版|完整版|未删减|珍藏版|收藏版|修复版|重制版|合集|全\d+集|国语中字|无字片源|多音轨|多字幕|日英|英语|日语|中文|国配|台配|港配|中配|国日双语|国日英多音轨|字幕组)$/;

// 站点/发布组水印
const SITE_WORD = /(6v电影|6vhao|6v\.com|电影天堂|高清影视之家|高清剧集网|高清电影网|BT之家|飘花电影|飘花|电影港|yy4480|达达兔|新视觉|btbtt|片源网|人人影视|人人视频|字幕组发布|地址发布页|发布页|收藏不迷路|收藏不|最新地址|最新网址|永久地址|永久网址|防走失|防屏蔽|请收藏|请记住|www\.[a-z0-9.\-]+\.[a-z]{2,})/gi;

function stripExt(s) {
  return String(s || '').replace(/\.(mkv|mp4|avi|ts|iso|rmvb|mov|wmv|flv|m2ts|torrent)$/i, '');
}

function isJunk(seg) {
  const t = seg.trim();
  if (!t) return true;
  if (TECH_SEG.test(t)) return true;
  if (LABEL_CN.test(t)) return true;
  // 纯符号（不含任何文字）
  if (!/[A-Za-z0-9\u4e00-\u9fa5\u3040-\u30ff]/.test(t)) return true;
  if (/^\d+(\.\d+)?$/.test(t)) return true;
  // 压制组：全大写英文/数字且长度<12
  if (/^[A-Z0-9@\-]{1,12}$/.test(t)) return true;
  return false;
}

// 提取主片名
function cleanTitle(raw) {
  let s = stripExt(raw);

  // 收集方括号/书名号里的内容，同时移除它们
  const bracket = [];
  s = s.replace(/[\[【（(]([^\]】）)]*)[\]】）)]/g, (m, inner) => {
    bracket.push(inner);
    return ' ';
  });

  // 去广告/站点
  s = s.replace(SITE_WORD, ' ');
  s = s.replace(/\(?(?:www\.[a-z0-9\-.]+\.[a-z]{2,})\)?/gi, ' ');
  s = s.replace(/@[A-Za-z0-9_]{2,20}/g, ' ');

  // 分段
  const segs = s.split(/[.\-_/|~+]+|\s+/).map((x) => x.trim()).filter(Boolean);

  const hasCJK = (x) => CJK.test(x);
  let title = '';
  const firstCJK = segs.findIndex((x) => hasCJK(x) && !isJunk(x));

  if (firstCJK >= 0) {
    // 合并连续的中文段（保留「特别篇」「重返天南」这类副标题），遇到英文段就停
    const parts = [];
    for (let i = firstCJK; i < segs.length; i++) {
      if (isJunk(segs[i]) || !hasCJK(segs[i])) break;
      parts.push(segs[i]);
      if (parts.join(' ').length > 40) break;
    }
    title = parts.join(' ');
  } else {
    // 纯英文：合并连续英文段，遇到技术词/年份停
    const parts = [];
    for (let i = 0; i < segs.length; i++) {
      if (isJunk(segs[i]) || /^(19|20)\d{2}$/.test(segs[i])) break;
      if (!/[A-Za-z]{2,}/.test(segs[i])) { if (parts.length) break; else continue; }
      parts.push(segs[i]);
      if (parts.join(' ').length > 40) break;
    }
    title = parts.join(' ');
  }

  // 仍为空：从括号内容里找最长的中文串（排除集数区间/特典/格式）
  if (!title) {
    const bad = /\d+\s*[-~]\s*\d+|特典|映像|Fin\b|\bMKV\b|\bMP4\b|\bTV\b|国漫|日漫|合集|字幕组/i;
    const cands = bracket
      .filter((b) => CJK.test(b) && !isJunk(b) && !bad.test(b))
      .sort((a, b) => b.length - a.length);
    title = cands[0] || '';
  }

  // 4) 兜底
  if (!title) title = stripExt(raw).slice(0, 40);

  // 不再剥年份：片名里的数字（唐探1900、流浪地球2）要保留，年份单独解析
  title = title.replace(/\s{2,}/g, ' ').replace(/^[\s\-_.·]+|[\s\-_.·]+$/g, '').trim();
  return title;
}

// 找上映年份：必须被分隔符包围，排除 2160p 这类画质数字；多个候选取最后一个
function findYear(s) {
  const re = /(?:^|[\s._\-\[【(（])((?:19|20)\d{2})(?=[\s._\-\]】)）]|$)/g;
  const cands = [];
  let m;
  while ((m = re.exec(String(s)))) {
    const y = Number(m[1]);
    if (y >= 1900 && y <= 2035) cands.push(y);
  }
  return cands.length ? cands[cands.length - 1] : null;
}

// 识别季号
function seasonOf(raw) {
  const s = String(raw);
  let m = s.match(/\bS(\d{1,2})(?:E\d{1,3})?\b/i);
  if (m) return Number(m[1]);
  m = s.match(/第\s*([一二三四五六七八九十\d]{1,2})\s*季/);
  if (m) {
    const cn = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
    return cn[m[1]] || Number(m[1]) || null;
  }
  if (/第一季|全\s*\d{1,3}\s*集/i.test(s) && !/第\s*[二三四五六七八九十]\s*季/.test(s)) return 1;
  return null;
}

function parse(raw) {
  const rawStr = String(raw || '');
  const year = findYear(rawStr);

  let resolution = '其他';
  if (/2160p|4K|UHD/i.test(rawStr)) resolution = '4K';
  if (/BDMV|原盘|\.iso\b/i.test(rawStr)) resolution = '原盘';
  else if (/1080p|1080i/i.test(rawStr) && resolution === '其他') resolution = '1080P';
  else if (/720p/i.test(rawStr) && resolution === '其他') resolution = '720P';
  // HDR / 杜比视界基本只在 4K 上出现
  else if (/HDR|DoVi|Dolby\s*Vision|杜比视界/i.test(rawStr) && resolution === '其他') resolution = '4K';

  const isSeries = SERIES_RE.test(rawStr);
  const isLive = LIVE_ACTION.test(rawStr);
  const isAnime = !isLive && (ANIME_HINT.test(rawStr) || ANIME_TITLES.test(rawStr));
  const season = seasonOf(rawStr);

  const title = cleanTitle(rawStr);

  return { raw: rawStr, title, year, resolution, isSeries, isAnime, season };
}

function decide(p) {
  let dir, reason;
  if (p.resolution === '原盘') {
    dir = '4K原盘电影';
    reason = 'ISO/BDMV 原盘';
  } else if (p.isSeries) {
    if (p.isAnime) { dir = '动画'; reason = '含集数 + 动画特征'; }
    else { dir = '剧集'; reason = '含集数标记'; }
  } else if (p.isAnime) {
    dir = '动画'; reason = '动画特征';
  } else {
    dir = '电影'; reason = '单片、无集数';
  }
  return { dir, reason };
}

// 生成规范文件名：片名 (年份) [S01] [4K]
function buildName(p) {
  let n = String(p.title || '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s{2,}/g, ' ').trim();
  n = n.replace(/[.·]+$/g, '').trim();
  if (p.year) n += ` (${p.year})`;
  if (p.season) n += ` S${String(p.season).padStart(2, '0')}`;
  if (p.resolution === '4K') n += ' 4K';
  else if (p.resolution === '1080P') n += ' 1080P';
  else if (p.resolution === '720P') n += ' 720P';
  else if (p.resolution === '原盘') n += ' 原盘';
  return n.trim().slice(0, 120);
}

module.exports = { parse, decide, buildName, cleanTitle, seasonOf };
