'use strict';
// 极简插件加载器：plugins/*.js 导出 { name, setup(api) }，由管理员在设置里启用。
// 插件只能拿到下面这几个稳定的钩子，不直接改 server.js；出错了只停这个插件，不影响主站。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'plugins');
const CONFIG = path.join(__dirname, '..', 'data', 'config', 'plugins.json');
const HOOKS = ['settle', 'search', 'subtitle'];
let loaded = new Map();
let handlers = new Map(HOOKS.map((k) => [k, []]));
let errors = [];

function readConfig() {
  try {
    const o = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
    return { enabled: Array.isArray(o.enabled) ? o.enabled.filter((x) => typeof x === 'string') : [] };
  } catch (e) { return { enabled: [] }; }
}
function saveConfig(patch) {
  const cur = readConfig();
  const next = { enabled: Array.isArray(patch && patch.enabled) ? patch.enabled.filter((x) => typeof x === 'string') : cur.enabled };
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(next, null, 2), 'utf8');
  return next;
}
function validName(n) { return /^[a-z0-9][a-z0-9_-]{0,40}$/i.test(String(n || '')); }
function pluginFile(n) { return path.join(ROOT, n + '.js'); }
function available() {
  try {
    return fs.readdirSync(ROOT).filter((f) => f.endsWith('.js') && validName(f.slice(0, -3))).map((f) => f.slice(0, -3));
  } catch (e) { return []; }
}
function unload() {
  loaded = new Map();
  handlers = new Map(HOOKS.map((k) => [k, []]));
  errors = [];
}
function load() {
  unload();
  const list = readConfig().enabled.filter((n) => available().includes(n));
  for (const name of list) {
    try {
      const file = pluginFile(name);
      delete require.cache[require.resolve(file)];
      const mod = require(file);
      if (!mod || typeof mod.setup !== 'function') throw new Error('没有导出 setup(api)');
      const api = {
        name,
        on: (hook, fn) => { if (HOOKS.includes(hook) && typeof fn === 'function') handlers.get(hook).push({ name, fn }); },
        log: (...a) => console.log('[插件 ' + name + ']', ...a),
        config: readConfig,
      };
      mod.setup(api);
      loaded.set(name, { name: mod.name || name, hooks: HOOKS.filter((h) => handlers.get(h).some((x) => x.name === name)) });
    } catch (e) {
      errors.push({ name, msg: e.message });
      console.log('[插件] ' + name + ' 加载失败：' + e.message);
    }
  }
  return status();
}
function status() {
  return { ok: true, available: available(), enabled: [...loaded.keys()], errors: errors.slice(0, 20), loaded: [...loaded.values()] };
}
async function emit(hook, payload) {
  if (!HOOKS.includes(hook)) return;
  for (const h of handlers.get(hook) || []) {
    try { await h.fn(payload); } catch (e) { console.log('[插件 ' + h.name + '] ' + hook + ' 失败：' + e.message); }
  }
}
function setEnabled(enabled) {
  saveConfig({ enabled });
  return load();
}

module.exports = { load, status, emit, setEnabled, available, HOOKS };
