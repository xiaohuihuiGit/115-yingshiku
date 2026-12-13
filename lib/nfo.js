'use strict';
// 生成 Emby / Jellyfin 能识别的 NFO。
// 只读刮削缓存，不发网络请求；STRM 虚拟目录按需调用，避免为了一部片再打豆瓣。
const SCRAPE = require('./scrape');

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function arr(v) {
  return Array.isArray(v) ? v.filter((x) => x != null && String(x).trim() !== '') : [];
}

function head() {
  return '<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n';
}

function common(d, parsed) {
  const title = d.title || (parsed && parsed.title) || '';
  const year = d.year || (parsed && parsed.year) || '';
  const out = [];
  out.push(`  <title>${esc(title)}</title>`);
  out.push(`  <originaltitle>${esc(title)}</originaltitle>`);
  out.push(`  <sorttitle>${esc(title)}</sorttitle>`);
  out.push(`  <year>${esc(year)}</year>`);
  if (d.intro) {
    out.push(`  <plot>${esc(d.intro)}</plot>`);
    out.push(`  <outline>${esc(d.intro)}</outline>`);
  }
  if (d.rate) out.push(`  <rating>${esc(d.rate)}</rating>`);
  if (d.region) out.push(`  <country>${esc(d.region)}</country>`);
  for (const g of arr(d.types)) out.push(`  <genre>${esc(g)}</genre>`);
  for (const p of arr(d.directors)) out.push(`  <director>${esc(p)}</director>`);
  for (const a of arr(d.actors)) out.push(`  <actor><name>${esc(a)}</name></actor>`);
  out.push('  <poster>poster.jpg</poster>');
  return out;
}

function movie(data, parsed) {
  const d = data || {};
  return head() + '<movie>\n' + common(d, parsed).join('\n') + '\n</movie>\n';
}

function tvshow(data, parsed) {
  const d = data || {};
  return head() + '<tvshow>\n' + common(d, parsed).join('\n') + '\n  <season>1</season>\n</tvshow>\n';
}

function episode(data, parsed, opt) {
  const d = data || {};
  const o = opt || {};
  const season = Number(o.season) || 1;
  const ep = Number(o.episode) || 1;
  const title = o.title || (d.title || (parsed && parsed.title) || '') + ' 第' + ep + '集';
  return head() + '<episodedetails>\n' +
    common(d, parsed).join('\n') + '\n' +
    `  <season>${season}</season>\n  <episode>${ep}</episode>\n  <title>${esc(title)}</title>\n` +
    '</episodedetails>\n';
}

function get(rawTitle) {
  try { return SCRAPE.get(rawTitle) || null; } catch (e) { return null; }
}

function hasData(rawTitle) {
  return !!get(rawTitle);
}

// series=true 时输出 tvshow.nfo；否则输出电影 nfo。
function build(rawTitle, series) {
  const data = get(rawTitle);
  if (!data) return '';
  const parsed = { title: data.title || rawTitle, year: data.year || '' };
  return series ? tvshow(data, parsed) : movie(data, parsed);
}

module.exports = { esc, movie, tvshow, episode, build, get, hasData };
