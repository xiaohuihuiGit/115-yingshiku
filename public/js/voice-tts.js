'use strict';
/*
 * 小语音的统一发声：优先用服务端自然音色（/api/tts，微软 Edge 朗读同源），
 * 外网不通、被限流或浏览器拦截时，自动退回系统语音，保证「一定有声音」。
 * 页面只需要 window.VOICE_TTS.speak(text, {onstart,onend}) / stop()。
 */
(function () {
  if (window.VOICE_TTS) return;
  let audio = null;
  let seq = 0;
  let timer = null;
  let lastMode = '';

  function voiceKey() {
    try {
      const v = String(localStorage.getItem('wb-voice') || '').toLowerCase();
      return /^(xiaoxiao|xiaoyi|yunxi)$/.test(v) ? v : 'xiaoxiao';
    } catch (e) { return 'xiaoxiao'; }
  }

  function pickSystemVoice() {
    try {
      const vs = window.speechSynthesis.getVoices() || [];
      return vs.find((v) => /Xiaoxiao|Yunxi|Xiaoyi|Natural/i.test(v.name) && /^zh/i.test(v.lang))
        || vs.find((v) => /Yaoyao|Huihui|Kangkang/i.test(v.name) && /^zh/i.test(v.lang))
        || vs.find((v) => /^zh[-_]?CN/i.test(v.lang))
        || vs.find((v) => /^zh/i.test(v.lang))
        || null;
    } catch (e) { return null; }
  }

  function cleanupAudio() {
    if (audio) {
      try { audio.pause(); } catch (e) { /* 忽略 */ }
      try { audio.removeAttribute('src'); audio.load(); } catch (e) { /* 忽略 */ }
      try { if (audio.parentNode) audio.parentNode.removeChild(audio); } catch (e) { /* 忽略 */ }
      audio = null;
    }
  }

  function stop() {
    seq++;
    if (timer) { clearTimeout(timer); timer = null; }
    cleanupAudio();
    try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch (e) { /* 忽略 */ }
  }

  function fallback(text, opts, my) {
    if (my !== seq) return;
    lastMode = 'system';
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
      if (opts && opts.onend) opts.onend();
      return;
    }
    try {
      const u = new SpeechSynthesisUtterance(String(text || '').slice(0, 300));
      u.lang = 'zh-CN'; u.rate = 1.05; u.pitch = 1; u.volume = 1;
      const v = pickSystemVoice();
      if (v) u.voice = v;
      u.onstart = () => { if (my === seq && opts && opts.onstart) opts.onstart(); };
      u.onend = () => { if (my === seq && opts && opts.onend) opts.onend(); };
      u.onerror = () => { if (my === seq && opts && opts.onend) opts.onend(); };
      window.speechSynthesis.speak(u);
    } catch (e) {
      if (opts && opts.onend) opts.onend();
    }
  }

  function speak(text, opts) {
    opts = opts || {};
    const s = String(text || '').trim();
    if (!s) return;
    stop();
    const my = seq;                    // stop() 已经加一，这次请求用新的序号
    lastMode = 'server';
    // 带一个一次性参数，绕开浏览器以前缓存过的半截音频；服务端仍然按句子缓存，
    // 同一句话不会重复请求微软，只有浏览器这一次重新取完整文件。
    const url = '/api/tts?voice=' + encodeURIComponent(voiceKey())
      + '&_=' + Date.now().toString(36) + '-' + my
      + '&text=' + encodeURIComponent(s.slice(0, 300));
    const a = new Audio();
    audio = a;
    a.preload = 'auto';
    a.volume = 1;
    a.style.display = 'none';
    try { document.body.appendChild(a); } catch (e) { /* 忽略 */ }
    let started = false;
    let settled = false;
    let endTimer = null;

    const armEnd = () => {
      if (endTimer || settled || !isFinite(a.duration) || a.duration <= 0) return;
      endTimer = setTimeout(() => { if (!settled) done(true); }, Math.ceil((a.duration + 1.5) * 1000));
    };
    const markStart = () => {
      if (started || settled || my !== seq) return;
      started = true;
      if (timer) { clearTimeout(timer); timer = null; }
      armEnd();
      if (opts.onstart) opts.onstart();
    };
    const done = (ok) => {
      if (settled || my !== seq) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (endTimer) { clearTimeout(endTimer); endTimer = null; }
      if (started) {
        if (opts.onend) opts.onend();
        cleanupAudio();
      } else if (!ok) {
        cleanupAudio();
        fallback(s, opts, my);
      } else {
        cleanupAudio();
      }
    };

    a.onplay = markStart;
    a.onplaying = markStart;
    a.onloadedmetadata = armEnd;
    a.ondurationchange = armEnd;
    a.ontimeupdate = () => {
      if (!started && a.currentTime > 0.03) markStart();
      if (a.ended) done(true);
    };
    a.onended = () => done(true);
    a.onerror = () => done(false);
    a.src = url;
    try {
      const p = a.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => { if (my === seq && !started && !settled) done(false); });
      }
    } catch (e) {
      done(false);
    }

    // 外网慢或接口被限流时不要一直干等：7 秒还没开口就退回系统语音
    timer = setTimeout(() => {
      if (my !== seq || started || settled) return;
      try { a.pause(); } catch (e) { /* 忽略 */ }
      done(false);
    }, 7000);
  }

  window.VOICE_TTS = { speak: speak, stop: stop, voice: voiceKey, mode: function () { return lastMode; } };
})();
