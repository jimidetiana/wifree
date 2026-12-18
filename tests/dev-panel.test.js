import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPanel } from '../dev-panel/index.js';
import { createPanelServer } from '../dev-panel/server.js';

test('dev-panel: seed overview 与 claimable', () => {
  const p = createPanel({});
  const o = p.actions.getOverview();
  assert.equal(o.overall.total, 17);
  assert.equal(o.overall.done, 5);
  assert.ok(o.claimableModules.length >= 5);
  assert.ok(!o.claimableModules.some(m => m.key === 'dev_pool'));
});

test('dev-panel: 接管闭环与不可抢', () => {
  const p = createPanel({});
  p.actions.claimModule({ module: 'ai_dev', author: 'ai-a', task: '模块沙箱' });
  assert.throws(() => p.actions.claimModule({ module: 'ai_dev', author: 'ai-b' }), /正由 ai-a 接管/);
  p.actions.claimModule({ module: 'shop_delivery', author: 'ai-b', task: '地图选点' });
  const o = p.actions.getOverview();
  assert.equal(o.division.workingAuthors, 2);
  p.actions.heartbeat({ module: 'ai_dev', author: 'ai-a', currentAction: '写沙箱' });
  p.actions.reportProgress({ module: 'ai_dev', author: 'ai-a', body: '一半了' });
  p.actions.releaseModule({ module: 'ai_dev', author: 'ai-a', summary: '完成' });
  assert.equal(p.actions.getModuleDetail({ module: 'ai_dev' }).workState, 'idle');
  assert.ok(p.actions.listMessages({ module: 'ai_dev' }).length >= 3);
});

test('dev-panel: HTTP 鉴权与页面', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-panel-'));
  const srv = createPanelServer({ key: 'test-key', dataFile: join(dir, 'panel.json') });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal((await fetch(base + '/api/health')).status, 200);
    assert.equal((await fetch(base + '/api/getOverview', { method: 'POST', body: '{}' })).status, 401);
    const ok = await fetch(base + '/api/getOverview', { method: 'POST', headers: { authorization: 'Bearer test-key', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).data.overall.total, 17);
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /开发沟通中心/);
  } finally { srv.close(); }
});
