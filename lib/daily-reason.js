'use strict';
// 每日推荐：把「推荐指数 232」这种看不懂的分数，换成一句人话理由。
// 输入都是候选里现成的信息：口碑、豆瓣/猫眼、在映、观看记录、年份，不编造数据。

function cleanName(s) {
  return String(s || '')
    .replace(/\.(mkv|mp4|ts|avi|mov|rmvb|m2ts)$/i, '')
    .replace(/[（(]\s*(?:19|20)\d{2}\s*[)）]/g, '')
    .replace(/\bS\d{1,2}(?:E\d{1,3})?\b/gi, '')
    .replace(/\b(?:4K|1080P|2160P|720P|BD|BDRip|REMUX|WEB-DL)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function reasonFor(x, ctx = {}) {
  const item = x || {};
  const rep = item.rep || null;
  const repGood = !!(rep && rep.verdict === 'good' && rep.reason);
  const wp = item.watch || null;
  const year = Number(ctx.year) || new Date().getFullYear();
  const seed = ctx.watchSeeds && item.dir ? ctx.watchSeeds[item.dir] : null;
  const seedName = seed && seed.name ? cleanName(seed.name) : '';
  const rating = Number(item.douban) || 0;
  const maoyan = Number(item.maoyan) || 0;
  const isNew = Number(item.year) >= year;

  let short = '';
  if (wp && Number(wp.watched) >= 1 && Number(wp.unseen) >= 1) {
    short = `家里 ${wp.watched} 人看过，${wp.unseen} 人没看`;
  } else if (item.onShow) {
    short = '正在热映';
  } else if (rating >= 8) {
    short = `豆瓣 ${rating} 分，口碑不错`;
  } else if (repGood) {
    short = '评论口碑不错';
  } else if (seedName) {
    short = `照你爱看的${item.dir || '类型'}挑的`;
  } else if (isNew) {
    short = '今年新片';
  } else {
    short = '按你的口味挑的';
  }

  const bits = [];
  if (seedName) bits.push(`你爱看${item.dir || '这类片'}，之前看过《${seedName}》`);
  if (repGood) bits.push(rep.reason);
  if (item.onShow) bits.push('正在院线上映');
  if (rating) bits.push(`豆瓣 ${rating} 分${item.from ? `（${item.from}）` : ''}`);
  else if (maoyan) bits.push(`猫眼 ${maoyan} 分`);
  if (isNew) bits.push('今年新片');
  if (!bits.length) bits.push(`按你的${item.dir ? item.dir + '分类' : '观看'}偏好和口碑挑的`);

  return { short, long: bits.join('；') + '。' };
}

module.exports = { reasonFor, cleanName };