'use strict';
// 对外 API / MCP：给脚本、Home Assistant、其他 Agent 用。
// 所有 /api/v1 请求都要 Bearer token；token 在 data/config/api-token.txt，首次启动自动生成。
const TOKEN = require('../api-token');
const S = require('../search');

module.exports = function apiV1Routes(ctx) {
  const { loadLive, version, PRIVATE } = ctx;

  function auth(req) {
    return TOKEN.verify(req);
  }
  function noAuth() { return { ok: false, msg: '需要 Bearer token（data/config/api-token.txt）' }; }

  // 对外 API / MCP 也是给别人看的出口：私人影片无论在主库还是回收站，都不能出现在这里。
  function publicItems() {
    const c = loadLive() || { items: [] };
    const rows = c.items || [];
    if (!PRIVATE || typeof PRIVATE.itemById !== 'function') return rows;
    return rows.filter((x) => !(x && x.private) && !PRIVATE.itemById(String(x.id || '')));
  }

  function library(limit) {
    return publicItems().slice(0, Math.max(1, Math.min(500, Number(limit) || 200))).map((x) => ({
      id: x.id, name: x.name, dir: x.dir, year: x.year || '', size: x.size || 0,
      episodes: x.episodes || 0, state: x.state || '',
    }));
  }

  async function status() {
    const c = loadLive() || { items: [] };
    return { ok: true, name: '115影视库助手', version: version || '', libraryCount: publicItems().length, at: c.at || 0 };
  }

  const tools = [
    {
      name: 'library_status',
      description: '查看 115 影视库服务状态和条目数量',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'library_list',
      description: '列出影视库条目（最多 200 条）',
      inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
    },
    {
      name: 'search',
      description: '搜索影视资源，返回磁力/网盘候选',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  ];

  async function callTool(name, args) {
    if (name === 'library_status') return status();
    if (name === 'library_list') return { ok: true, items: library(args && args.limit) };
    if (name === 'search') {
      const q = String((args && args.query) || '').trim();
      if (!q) return { ok: false, msg: '缺少 query' };
      const r = await S.search(q, { withTpb: true });
      return { ok: true, items: (r.items || []).slice(0, 50), notes: r.notes || [] };
    }
    return { ok: false, msg: '不认识的工具：' + name };
  }

  function rpc(id, result) { return { jsonrpc: '2.0', id: id == null ? null : id, result }; }
  function rpcErr(id, code, message) { return { jsonrpc: '2.0', id: id == null ? null : id, error: { code, message } }; }

  return {
    'GET /api/v1/status': async (req) => {
      if (!auth(req)) return noAuth();
      return status();
    },
    'GET /api/v1/library': async (req, u) => {
      if (!auth(req)) return noAuth();
      return { ok: true, items: library(u.searchParams.get('limit')) };
    },
    'POST /api/v1/search': async (req, u, body) => {
      if (!auth(req)) return noAuth();
      const q = String((body && (body.q || body.query)) || '').trim();
      if (!q) return { ok: false, msg: '缺少 q' };
      return S.search(q, { withTpb: true });
    },
    'POST /api/v1/mcp': async (req, u, body) => {
      if (!auth(req)) return rpcErr(body && body.id, -32001, '未授权');
      const b = body || {};
      const method = String(b.method || '');
      if (method === 'initialize') {
        return rpc(b.id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: '115hub', version: String(version || '') },
        });
      }
      if (method === 'tools/list') return rpc(b.id, { tools });
      if (method === 'tools/call') {
        const p = b.params || {};
        try {
          const out = await callTool(String(p.name || ''), p.arguments || {});
          return rpc(b.id, { content: [{ type: 'text', text: JSON.stringify(out) }] });
        } catch (e) {
          return rpcErr(b.id, -32000, (e && e.message) || '工具执行失败');
        }
      }
      return rpcErr(b.id, -32601, 'Method not found');
    },
  };
};
