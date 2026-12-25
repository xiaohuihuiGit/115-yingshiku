'use strict';
/*
 * AI 找片的口语意图解析：
 * - 先按标点/转折词拆小句，分清「想看什么」和「不要什么」；
 * - 认「像《功夫》这类」「跟《流浪地球》差不多」这种拿一部片当参照的说法；
 * - 把“武打片 / 打戏多 / 刺激一点”这类描述归到类型、氛围，不再把整句口语当片名；
 * - 否定句里的《功夫》只排除这一部，不会把“武打片”整个类型一起排除。
 */
function createParser({ spokenCore, TYPE_WORDS, REGION_WORDS, MOODS, FORM_LABEL }) {
  const ALL_WORDS = [];
  for (const [, words] of TYPE_WORDS) ALL_WORDS.push(...words);
  for (const [, words] of REGION_WORDS) ALL_WORDS.push(...words);
  for (const [, words] of MOODS) ALL_WORDS.push(...words);
  const FORM_WORDS = ['电视剧', '连续剧', '动画片', '电影', '影片', '动漫', '番剧', '卡通', '作品', '片子', '剧集', '剧'];
  const BUILD_FILLERS = [
    '那个叫什么来着', '那个叫啥来着', '那个叫什么', '那个叫啥', '叫什么来着',
    '我现在想看', '我现在想找', '我现在想', '我想看', '我想找', '我要看', '我要找', '想看', '想找', '要看', '要找',
    '帮我看看', '帮我找一下', '帮我找', '帮我查一下', '帮我查', '帮我', '帮忙',
    '给我找一下', '给我找', '给我推荐', '给我来点', '给我来', '给我', '你帮我', '你帮忙',
    '可不可以', '能不能', '有没有什么', '有没有', '有什么', '有啥', '来几部', '来点', '找几部', '找点',
    '看几部', '看个', '看部', '找部', '找些', '弄点', '推荐一下', '推荐', '看看', '看下', '找找',
    '几部电影', '几部剧', '几部', '几集', '高分', '口碑好', '评分高', '好评', '以上', '左右', '最好看', '最好', '好看',
    '忘了', '忘记', '想不起来', '记不清',
    '找一下', '找下', '搜一下', '搜下', '查一下', '查下', '请问', '麻烦你', '麻烦', '问一下', '问下',
    '我想问一下', '我想问下', '我想问', '其实', '对了', '还有就是', '还有', '另外', '然后', '所以', '话说',
    '但是', '不过', '可是', '只是', '而且', '就是', '相当于', '这类', '这类的', '那种', '那种的', '这种',
    '一点的', '一点', '类似的', '类似', '差不多的', '差不多', '一样的', '一样', '适合',
  ];
  const SPOKEN_SINGLES = ['吗', '呢', '呀', '啊', '吧', '嘛', '啦', '咯', '呗', '哦', '噢', '嗯', '呃', '唔', '诶', '哎', '唉', '嘿', '喂'];
  const FILLER_TOKEN_RE = /^(?:的|了|呢|吗|嘛|呀|啊|吧|哦|噢|嗯|呃|唔|看的|那个|这个|那些|这些|那种|这种|这类|那类|那一类|这一类|一点|一点的|点的|什么|啥|我|你|帮|一下|看看|看下|找找|找一下|找下|搜一下|搜下|查一下|查下|来点|来几部|有没有|有什么|有啥|就是|其实|然后|但是|不过|可是|只是|而且|另外|还有|所以|话说|对了|那个叫什么|那个叫啥|叫什么来着|电影|电视剧|连续剧|剧集|影片|片子|作品|片名|适合|好看|高分|以上|左右|最好|最好看|推荐|想|要|看|找|去|来|个|部|点)$/;
  const DESCRIPTOR_WORDS = [...ALL_WORDS, ...FORM_WORDS];
  const MARTIAL_RE = /武打|功夫片|功夫电影|功夫剧|武侠|打戏|格斗|搏击|肉搏/;
  const MARTIAL_SEED_RE = /^(?:功夫|叶问|黄飞鸿|霍元甲|少林|咏春|太极|一代宗师|精武门|杀破狼|导火线|怒火重案|龙虎门|功夫之王|功夫熊猫)/;

  function stripWords(text, words) {
    let out = String(text || '');
    const list = [...new Set(words.filter(Boolean))].sort((a, b) => b.length - a.length);
    for (const w of list) out = out.split(w).join(' ');
    return out;
  }

  function hasDescriptor(text) {
    const s = String(text || '');
    return DESCRIPTOR_WORDS.some((w) => w && s.includes(w));
  }

  function splitClauses(raw) {
    const chunks = String(raw || '').split(/[，,。.!！？?；;\n]+|(?=但是|不过|可是|只是|而是|另外|然后)/)
      .map((x) => x.trim()).filter(Boolean);
    const out = [];
    for (const c of chunks) {
      // 口语里常见的「想看武打片不要动画」没有标点，也拆成两段；但“我想看不要和陌生人说话”这种
      // 片名本身以“不要”开头的短句不硬拆。
      let rest = c;
      let guard = 0;
      while (guard++ < 4) {
        const m = rest.match(/(?:但是|不过|可是)?(?:我)?(?:不要|不想看|不是要看|不是想看|别太|别给我|别看|排除|除了)/);
        if (!m || m.index === 0) break;
        const before = rest.slice(0, m.index).trim();
        if (!before || !hasDescriptor(before)) break;
        out.push(before);
        rest = rest.slice(m.index).replace(/^(?:但是|不过|可是)/, '').trim();
      }
      if (rest) out.push(rest);
    }
    return out;
  }

  function seedIsDescriptor(seed) {
    const s = String(seed || '').replace(/^[《<「『“"]+|[》>」』”"]+$/g, '').replace(/的$/, '').trim();
    if (!s) return true;
    if (s === '功夫') return false; // 周星驰的《功夫》是片名，不是“功夫片”
    return ALL_WORDS.some((w) => w === s) || /^(?:科幻|喜剧|恐怖|动作|悬疑|爱情|犯罪|动画|纪录|家庭|冒险|奇幻|战争|剧情|武打|武侠|港片|港剧|日剧|美剧|韩剧|国产片|动画片|动作片|科幻片|喜剧片|恐怖片|悬疑片|爱情片|犯罪片|冒险片|奇幻片|战争片|剧情片|纪录片)(?:片|剧|电影|电视剧)?$/.test(s);
  }

  function extractSimilar(text) {
    const patterns = [
      /(?:相当于|像|类似|跟|和|同)\s*[《<「『“"]?\s*([^，,。.!！？?、；;：:\s《<「『“"》>」』”"]{1,10}?)\s*[》>」』”"]?\s*(?:这类的|这类|这种的|这种|那一类的|那一类|那种的|那种|这样的|这样|那样的|那样|一样的|一样|差不多的|差不多|类似的|类似|同类型的|同类型|同款)(?:的)?/,
      /(?:像|类似|同款)\s*[《<「『“"]?\s*([^，,。.!！？?、；;：:\s《<「『“"》>」』”"]{1,10})\s*[》>」』”"]?\s*的?(?=(?:电影|影片|电视剧|剧集|剧|片|动漫|番剧))/,
      /(?:类似|同款)\s*[《<「『“"]?\s*([^，,。.!！？?、；;：:\s《<「『“"》>」』”"]{1,10})\s*[》>」』”"]?(?=$|[，,。.!！？?])/,
      /(?:来点|来几部|想看|想找|找|要|^|[，,\s])([\u4e00-\u9fa5A-Za-z0-9·]{1,10}?)(?:那样的|那样|那种的|那种|这类的|这类|这样的|这样)(?:的)?/,
    ];
    let seed = '';
    let desc = '';
    let out = String(text || '');
    for (let i = 0; i < patterns.length; i++) {
      if (i === 2) {
        // “类似爱情”可能只是片名，只有带找片语气或句子较长时才当“X的相似片”
        const compact = out.replace(/[\s，,。.!！？?、]/g, '');
        if (compact.length <= 6 && !/想看|想找|电影|影片|电视剧|剧|片|有没有|推荐/.test(out)) break;
      }
      const m = out.match(patterns[i]);
      if (!m) continue;
      let s = String(m[1] || '').trim().replace(/^[《<「『“"]+|[》>」』”"]+$/g, '').replace(/的$/, '').trim();
      s = s.replace(/^(?:来点|来几部|想看|想找|找|要)/, '').trim();
      if (!s) continue;
      if (seedIsDescriptor(s)) desc = s;
      else seed = s;
      out = out.replace(m[0], ' ');
      break;
    }
    return { seed, desc, text: out };
  }

  function classifyExclusion(rawObj, intent) {
    let obj = String(rawObj || '').trim().replace(/^[，,。.!！？?\s]+|[，,。.!！？?\s]+$/g, '');
    if (!obj) return;
    obj = obj.replace(/^(?:看|要|找|看那种|那种|这类的)/, '').trim();
    const cleanObj = obj.replace(/[的啊呀吧呢嘛了]+$/g, '').trim();
    if (!cleanObj) return;

    // “像功夫这类，但不要功夫”里的“功夫”是那一部片，不是把动作类型全排掉
    if (intent.similarTo && normLite(cleanObj).includes(normLite(intent.similarTo))) {
      intent.excludeTitles.push(intent.similarTo);
      return;
    }
    if (cleanObj === '功夫') {
      intent.excludeTitles.push('功夫');
      return;
    }

    let typeHit = false;
    let moodHit = false;
    for (const [name, words] of TYPE_WORDS) {
      if (words.some((w) => cleanObj.includes(w))) {
        if (name === '动作' && cleanObj === '功夫') continue;
        intent.excludeTypes.push(name);
        typeHit = true;
      }
    }
    for (const [name, words] of REGION_WORDS) {
      if (words.some((w) => cleanObj.includes(w))) intent.excludeRegions.push(name);
    }
    for (const [name, words] of MOODS) {
      if (words.some((w) => cleanObj.includes(w))) {
        intent.excludeMoods.push(name);
        moodHit = true;
      }
    }
    if (MARTIAL_RE.test(cleanObj)) {
      typeHit = true;
      intent.excludeTypes.push('动作');
    }

    const looksLikeAdjective = /^(?:太|很|挺|有点|特别|过于|那么|这么)/.test(cleanObj);
    const looksLikeGenreWord = /(?:片|剧|电影|电视剧|动漫|番剧)$/.test(cleanObj);
    const looksLikeSentence = /那个|这个|什么|怎么|哪些|其他|都行|一点|这种|那种|之类|要看|想看|不是/.test(cleanObj);
    if (!typeHit && !moodHit && !looksLikeAdjective && !looksLikeGenreWord && !looksLikeSentence && cleanObj.length <= 12) {
      intent.excludeTitles.push(cleanObj);
    }
  }

  function normLite(s) {
    return String(s || '').toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】《》<>“”"'‘’「」『』!！?？]/g, '');
  }

  function parseQuery(rawInput) {
    const raw0 = String(rawInput || '').trim().slice(0, 120);
    const raw = spokenCore(raw0) || raw0;
    const kinds = {
      raw: raw0, quoted: /[《》]/.test(raw), types: [], regions: [], moods: [], tags: [],
      similarTo: '', excludeTitles: [], excludeTypes: [], excludeRegions: [], excludeMoods: [],
      yearMin: 0, yearMax: 0, ratingMin: 0,
    };
    const yearAsTitle = /^\s*[《“"「]?\s*(?:19|20)\d{2}\s*[》”"」]?\s*(?:电影|影片|电视剧|剧集|动画片|动漫|番剧|卡通|剧|片)?\s*$/.test(raw);

    // 1) 角色描述型（同旧逻辑，不能被口语清理破坏书名号里的剧名）
    const bookM = raw.match(/《([^》]{1,24})》/);
    const quotes = [...raw.matchAll(/[“"「『‘']([^”"」』’']{1,12})[”"」』’']/g)].map((m) => m[1].trim()).filter(Boolean);
    const rawForm = /电视剧|连续剧|剧集|电视版|美剧|日剧|韩剧|港剧|台剧|国产剧|泰剧/.test(raw) ? 'tv'
      : (/动画片|动漫|番剧|卡通/.test(raw) && !/电影/.test(raw) ? 'anime' : (/电影|影片|院线片/.test(raw) ? 'movie' : ''));
    if (bookM && /里面|其中|有个|那部|叫什么|叫啥|名字|是谁|哪部/.test(raw)) {
      let clue = quotes[0] || '';
      if (!clue) {
        const mm = raw.match(/(?:有个叫?|里面有个|其中有个|一个叫|其中叫)([\u4e00-\u9fa5A-Za-z0-9]{1,8}?)(?:的|那一|那部|，|,|$|你)/);
        if (mm) clue = mm[1].trim();
      }
      if (clue) {
        return {
          ...kinds, kind: 'character', seriesTitle: bookM[1].trim(), clue,
          askName: /叫什么|叫啥|名字|是哪|哪部|是谁|是什么/.test(raw),
          title: bookM[1].trim(), personHint: '', form: rawForm,
          descriptive: false,
        };
      }
    }
    const looseClue = raw.match(/^(.{1,18}?)(?:里面|其中)(?:有个叫?|有一个叫?|有个饰演?|有个人叫)([\u4e00-\u9fa5A-Za-z0-9·]{1,10}?)(?:的)?(?:那部|那一部|那个|的人)?(?:叫什么|叫啥|名字|是哪部|是哪|是谁|是什么)?$/);
    if (looseClue && looseClue[1].trim() && looseClue[2].trim()) {
      return {
        ...kinds, kind: 'character', seriesTitle: looseClue[1].trim(), clue: looseClue[2].trim(),
        askName: /叫什么|叫啥|名字|是哪|哪部|是谁|是什么/.test(raw),
        title: looseClue[1].trim(), personHint: '', form: rawForm,
        descriptive: false,
      };
    }
    const actClue = raw.match(/^(?:那个|有一个|一个)?(?:演|饰演|扮演)([\u4e00-\u9fa5A-Za-z·]{2,10}?)的?(?:那部|那个)?(?:电视剧|电影|剧|片)?(?:叫什么|是谁|演员)?$/);
    if (actClue && actClue[1]) {
      return {
        ...kinds, kind: 'character', seriesTitle: '', clue: actClue[1].trim(),
        askName: /叫什么|是谁|演员/.test(raw), title: actClue[1].trim(), personHint: '', form: rawForm,
        descriptive: false,
      };
    }

    // 2) 分句：分清正向描述和“不要/不是要看/别太……”的否定小句
    const positiveClauses = [];
    const negativeTexts = [];
    for (const c0 of splitClauses(raw)) {
      let c = c0.replace(/^(?:但是|不过|可是|只是|而且|另外|然后|所以|还有|还有就是)\s*/, '').trim();
      if (!c) continue;
      if (/^(?:有没有|有什么|有啥)/.test(c)) { positiveClauses.push(c); continue; }
      // “别太烧脑的喜剧”= 不要烧脑，但还是要喜剧；把后面真正的类型留下
      const soft = c.match(/^(?:我)?(?:别|不要|不想|不能|不太想|不要太|别太)\s*(?:太|很)?\s*([^，,。！!？?]{1,10}?)\s*的\s*(.+)$/);
      if (soft && hasDescriptor(soft[2])) {
        negativeTexts.push(soft[1]);
        positiveClauses.push(soft[2]);
        continue;
      }
      const neg = c.match(/^(?:我)?(?:不是|并不|不太|不要|不想|不看|不喜欢|不爱|别|不用|无需|排除|除了|除去|去掉)\s*(?:要看|想看|看|要|需要|给我推|推荐|找)?\s*(.*)$/);
      if (neg) { negativeTexts.push(neg[1] || c); continue; }
      positiveClauses.push(c);
    }
    const positiveRaw = positiveClauses.join('，');
    let positive = positiveRaw ? (spokenCore(positiveRaw) || positiveRaw) : '';

    // 3) 先从正向描述里抽“像 X 那样 / 相当于 X 这类 / 类似 X 的电影”
    const sim = extractSimilar(positive);
    positive = sim.text.trim();
    if (sim.seed) kinds.similarTo = sim.seed;

    // 4) 正向描述词 → 类型 / 地区 / 氛围 / 形式 / 年份
    const descText = [positive, sim.desc].filter(Boolean).join(' ');
    const s = descText.toLowerCase();
    for (const [name, words] of TYPE_WORDS) if (words.some((w) => s.includes(w))) kinds.types.push(name);
    for (const [name, words] of REGION_WORDS) if (words.some((w) => s.includes(w))) kinds.regions.push(name);
    for (const [name, words] of MOODS) if (words.some((w) => s.includes(w))) kinds.moods.push(name);
    if (MARTIAL_RE.test(descText) || (kinds.similarTo && MARTIAL_SEED_RE.test(kinds.similarTo))) kinds.tags.push('武侠');

    const ys = [];
    if (!yearAsTitle) for (const m of descText.matchAll(/(19|20)\d{2}/g)) {
      const before = descText[m.index - 1] || '';
      const after = descText[m.index + m[0].length] || '';
      const tail = descText.slice(m.index + m[0].length);
      if (after === '年') { ys.push(Number(m[0])); continue; }
      if (/[\u4e00-\u9fa5]/.test(before)) continue;
      if (!before && !after) continue;
      if (!before && /^\s*(?:以后|之后|后|起|以来|前|之前|科幻|悬疑|喜剧|动作|爱情|恐怖|剧情|战争|犯罪|动画|纪录|电影|电视剧|剧|片)/.test(tail)) { ys.push(Number(m[0])); continue; }
      if (!after || after === ' ') ys.push(Number(m[0]));
    }
    if (ys.length) {
      const decade = descText.match(/((?:19|20)\d0)\s*年代/);
      const y = Math.min(...ys);
      kinds.yearMin = y; kinds.yearMax = decade && Number(decade[1]) === y ? y + 9 : y;
      if (/以后|之后|年后|起|以来/.test(descText)) kinds.yearMax = 0;
    } else if (/90\s*年代|九十年代/.test(descText)) { kinds.yearMin = 1990; kinds.yearMax = 1999; }
    else if (/80\s*年代|八十年代/.test(descText)) { kinds.yearMin = 1980; kinds.yearMax = 1989; }
    else if (/老片|经典老片/.test(descText)) kinds.yearMax = 2005;
    else if (/新片|最近|今年|这两年|近期/.test(descText)) kinds.yearMin = 2024;
    const rm = descText.match(/(\d(?:\.\d)?)\s*分(?:以上|以上?的)?/);
    if (rm) kinds.ratingMin = Math.min(10, Math.max(0, Number(rm[1]) || 0));
    else if (/高分|口碑好|评分高|好评/.test(descText)) kinds.ratingMin = 8;

    let form = '';
    if (/电视剧|连续剧|剧集|电视版|美剧|日剧|韩剧|港剧|台剧|国产剧|泰剧|(?:武打|武侠|动作|科幻|喜剧|恐怖|悬疑|爱情|犯罪|刑侦|古装)剧/.test(descText)) form = 'tv';
    else if (/动画片|动漫|番剧|卡通/.test(descText) && !/电影/.test(descText)) form = 'anime';
    if (/电影|影片|院线片|大银幕/.test(descText) && form !== 'tv') form = 'movie';
    if (!form && /(?:武打|动作|科幻|喜剧|恐怖|悬疑|爱情|犯罪|冒险|奇幻|战争|剧情|文艺|纪录|港产)片/.test(descText)) form = 'movie';
    if (!form && /港片|港产片/.test(descText)) form = 'movie';

    // 5) 拆演员/片名（保持旧的「成龙的警察故事」逻辑）
    let body = positive.replace(/^\s*(?:我|俺|本人)?\s*(?:想|要|希望|想找)?\s*(?:看|找|搜|要)\s*(?:一下|点|部|个)?\s*/, '');
    body = body.replace(/^\s*(?:帮我|给我|帮忙|请)?\s*(?:找|搜|推荐|来)\s*(?:一下|点|部|个)?\s*/, '');
    if (!body) body = positive;
    let personHint = '';
    let rest = body;
    const dm = body.match(/^([\u4e00-\u9fa5A-Za-z·]{2,12})的(.+)$/);
    const dmName = dm ? dm[1] : '';
    const dmBad = /^(?:适合|全家|一家|小孩|儿童|高分|好看|最新|今年|最近|国产|港|日|韩|美|动画|科幻|悬疑|恐怖|喜剧|动作|爱情|犯罪|剧情|战争|纪录)/.test(dmName)
      || /适合|看的|看好|必看|爱看|喜欢|想看|热门|经典|高分|最新|老片|新片|系列|合集|片单|刚才|上面|这种|那类|这类|前面的|轻松|刺激|烧脑|治愈|感动|一点|点的|那种|这样|那样/.test(dmName)
      || (dmName.length > 4 && !/[·A-Za-z]/.test(dmName));
    if (dm && !dmBad) {
      personHint = dmName.trim();
      rest = dm[2];
    } else if (!personHint) {
      const pq = body.match(/^([\u4e00-\u9fa5A-Za-z·]{2,4})\s*[《<「『“"]([^》>」』”"]{1,24})[》>」』”"]/);
      if (pq && pq[1].trim() && pq[2].trim()) {
        personHint = pq[1].trim();
        rest = pq[2].trim();
      }
    }
    const rawRest = rest.replace(/[《》<>「」『』“”"‘’']/g, ' ');
    const cleanBits = (x) => String(x || '').replace(/[，。！？、,.!?：:；;]/g, ' ').replace(/\s+/g, ' ').trim()
      .split(' ').filter((t) => t && !/^(?:的|看的|看的?片|片|看|一下|它)$/.test(t) && (t.length >= 2 || /^\d{3,4}$/.test(t))).join(' ').trim();
    let restBase = rawRest;
    for (const w of FORM_WORDS) restBase = restBase.split(w).join(' ');
    for (const w of BUILD_FILLERS) restBase = restBase.split(w).join(' ');
    const workHint = personHint ? cleanBits(restBase) : '';

    // 6) 片名：书名号内容先保护，去掉类型/地区/氛围/年份/口语壳后，只剩像片名的部分才保留
    const quotedBits = [];
    let titleSource = (personHint ? rest : positive).replace(/《([^》]{1,30})》/g, (m, t) => {
      quotedBits.push(String(t || '').trim());
      return ' \u0001' + (quotedBits.length - 1) + '\u0001 ';
    });
    let title = titleSource;
    for (const [, words] of TYPE_WORDS) title = stripWords(title, words);
    for (const [, words] of REGION_WORDS) title = stripWords(title, words);
    for (const [, words] of MOODS) title = stripWords(title, words);
    for (const w of FORM_WORDS) title = title.split(w).join(' ');
    if (!yearAsTitle) {
      title = title.replace(/(?:19|20)\d{2}\s*年\s*(?:以后|之后|后|起|以来|前|之前)?/g, ' ');
      title = title.replace(/(^|\s)(?:19|20)\d{2}(?:\s*(?:以后|之后|后|起|以来|前|之前))?(?=\s|$)/g, ' ');
    }
    title = title.replace(/\d+(?:\.\d+)?\s*分(?:以上|以下的?|左右|的)?/g, ' ');
    const compactRaw = raw0.replace(/[\s，,。.!！？?、：:；;]/g, '');
    const aggressive = /想看|我要看|想找|帮我|推荐|有没有|适合|类似|相当于|这类|这种|那种|但是|不过|不要|不是要看|一点|别太|那个叫什么|叫啥|忘了/.test(raw0);
    if (aggressive) {
      title = stripWords(title, BUILD_FILLERS);
      title = stripWords(title, SPOKEN_SINGLES);
    }
    const bits = [];
    for (let tok of title.split(/[\s，,。.!！？?、：:；;~～…]+/)) {
      tok = String(tok || '').replace(/^[\-—~～]+|[\-—~～]+$/g, '').trim();
      if (!tok) continue;
      const qm = tok.match(/^\u0001(\d+)\u0001$/);
      if (qm) {
        const txt = cleanBits(quotedBits[Number(qm[1])] || '');
        if (txt) bits.push(txt);
        continue;
      }
      if (/^\u0001\d+\u0001$/.test(tok)) continue;
      if (!(tok.length >= 2 || /^\d{3,4}$/.test(tok))) continue;
      if (FILLER_TOKEN_RE.test(tok)) continue;
      if (/^(?:19|20)\d{2}$/.test(tok) && !yearAsTitle) continue;
      bits.push(tok);
    }
    if (quotedBits.length && !bits.length) {
      const q = cleanBits(quotedBits[0]);
      if (q) bits.push(q);
    }
    title = bits.join(' ').replace(/\s+/g, ' ').trim();
    // 口语残渣兜底：整句都是“就是/相当于/但是/不是要看”这类词，绝不能拿去当片名
    if (!quotedBits.length && /(?:就是|相当于|这类|但是|不是要看|一点的)/.test(title)) title = '';

    // 7) 否定约束：放进排除项，不参与正向类型
    for (const nt of negativeTexts) classifyExclusion(nt, kinds);

    // 正向明确说了的类型，不从排除项里再删一遍（如“不要太吓人的恐怖片”）
    kinds.types = [...new Set(kinds.types)];
    kinds.regions = [...new Set(kinds.regions)];
    kinds.moods = [...new Set(kinds.moods)];
    kinds.tags = [...new Set(kinds.tags)];
    kinds.excludeTitles = [...new Set(kinds.excludeTitles.filter(Boolean))];
    kinds.excludeTypes = [...new Set(kinds.excludeTypes.filter((t) => !kinds.types.includes(t)))];
    kinds.excludeRegions = [...new Set(kinds.excludeRegions.filter((t) => !kinds.regions.includes(t)))];
    kinds.excludeMoods = [...new Set(kinds.excludeMoods.filter((m) => !kinds.moods.includes(m)))];
    // 去重时如果片名本身也叫“功夫”，只留片名，不够成排除条件
    if (kinds.excludeTitles.some((t) => t === kinds.similarTo)) {
      // 保留：用户明确说“不要 X”，即便 X 是参照片也真的不推它
    }
    const descriptive = !title && !personHint && !!(kinds.similarTo || kinds.types.length || kinds.regions.length || kinds.moods.length || kinds.tags.length || form
      || kinds.yearMin || kinds.yearMax || kinds.ratingMin || kinds.excludeTitles.length || kinds.excludeTypes.length || kinds.excludeRegions.length || kinds.excludeMoods.length);
    return {
      ...kinds,
      kind: personHint ? 'person' : 'search',
      personHint,
      workHint,
      form,
      title,
      seriesTitle: '',
      clue: '',
      askName: false,
      descriptive,
    };
  }

  function describeIntent(intent) {
    const it = intent || {};
    const bits = [];
    if (it.similarTo) bits.push(`像《${it.similarTo}》那样`);
    const types = Array.isArray(it.types) ? it.types : [];
    const tags = Array.isArray(it.tags) ? it.tags : [];
    const hasMartialTag = tags.includes('武侠');
    if (hasMartialTag && !types.includes('动画')) bits.push('武打/打斗多');
    else if (types.length) bits.push(types.join('/'));
    const regions = Array.isArray(it.regions) ? it.regions : [];
    if (regions.length) bits.push(regions.join('/'));
    const moods = Array.isArray(it.moods) ? it.moods : [];
    if (moods.length) bits.push(moods.join('、'));
    if (it.form && FORM_LABEL[it.form] && !(hasMartialTag && it.form === 'movie')) bits.push(FORM_LABEL[it.form]);
    if (it.yearMin || it.yearMax) {
      bits.push(it.yearMin && it.yearMax && it.yearMin === it.yearMax ? `${it.yearMin} 年` : (it.yearMin ? `${it.yearMin} 年以后` : `${it.yearMax} 年以前`));
    }
    if (it.ratingMin) bits.push(`${it.ratingMin} 分以上`);
    const exTitles = Array.isArray(it.excludeTitles) ? it.excludeTitles : [];
    if (exTitles.length) bits.push(`不要《${exTitles.join('》《')}》`);
    const exTypes = Array.isArray(it.excludeTypes) ? it.excludeTypes : [];
    if (exTypes.length) bits.push(`不要${exTypes.join('/')}`);
    const exMoods = Array.isArray(it.excludeMoods) ? it.excludeMoods : [];
    if (exMoods.length) bits.push(`不要${exMoods.join('、')}`);
    return bits.join(' · ');
  }

  return { parseQuery, describeIntent };
}

module.exports = { createParser };