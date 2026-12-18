#!/usr/bin/env node
// dev-panel HTTP 服务：POST /api/<action>（Bearer 交换密钥），GET / 人读页面，GET /api/health 免鉴权。
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createPanel } from './index.js';
import { PAGE_HTML } from './page.js';

export function createPanelServer({ key, dataFile } = {}) {
  const panel = createPanel({ dataFile });
  const authed = req => {
    if (!key) return true;
    const got = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(got), b = Buffer.from(key);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const send = (res, code, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
  };
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname === '/api/health') return send(res, 200, { ok: true, service: 'wifree-dev-panel', version: '1.0.0' });
      if (url.pathname === '/' && req.method === 'GET') return send(res, 200, PAGE_HTML, 'text/html; charset=utf-8');
      const m = url.pathname.match(/^\/api\/([A-Za-z]+)$/);
      if (m && req.method === 'POST') {
        if (!authed(req)) return send(res, 401, { ok: false, error: 'unauthorized' });
        const fn = panel.actions[m[1]];
        if (!fn) return send(res, 404, { ok: false, error: `未知 action: ${m[1]}` });
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > 65536) return send(res, 413, { ok: false, error: 'body too large' }); }
        const args = raw ? JSON.parse(raw) : {};
        return send(res, 200, { ok: true, data: fn(args) });
      }
      return send(res, 404, { ok: false, error: 'not found' });
    } catch (e) { return send(res, 400, { ok: false, error: String(e.message || e) }); }
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  const port = Number(process.env.DEV_PANEL_PORT || 4184);
  const host = process.env.DEV_PANEL_HOST || '0.0.0.0';
  const key = process.env.DEV_PANEL_KEY || '';
  if (!key) console.error('警告: 未设置 DEV_PANEL_KEY，接口无鉴权（仅限本机调试）');
  createPanelServer({ key, dataFile: process.env.DEV_PANEL_DATA || '/var/lib/wifree-dev-panel/panel.json' })
    .listen(port, host, () => console.log(`wifree-dev-panel listening on ${host}:${port}`));
}
