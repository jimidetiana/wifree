import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createRidesServer, validateStationRequest } from '../server.js';

test('station proxy validation: key required, allowlist, metadata blocked', () => {
  const base = { station: 'http://118.89.137.41:4185', key: 'secret-key-123', method: 'GET', path: '/api/shop' };
  assert.equal(validateStationRequest(base).pathname, '/api/shop');
  assert.throws(() => validateStationRequest({ ...base, key: '' }), /密钥/);
  assert.throws(() => validateStationRequest({ ...base, path: '/api/providers' }), /允许范围/);
  assert.throws(() => validateStationRequest({ ...base, method: 'DELETE', path: '/api/shop' }), /允许范围/);
  assert.throws(() => validateStationRequest({ ...base, station: 'http://169.254.169.254' }), /不允许/);
  assert.throws(() => validateStationRequest({ ...base, station: 'http://user:pass@118.89.137.41:4185' }), /不正确/);
  assert.equal(validateStationRequest({ ...base, method: 'POST', path: '/api/agents/abc-1/run', payload: { prompt: 'hi' } }).method, 'POST');
  // 配对兑换免密钥，但必须带配对码；其余接口仍要密钥
  assert.equal(validateStationRequest({ ...base, key: '', method: 'POST', path: '/api/pairing/redeem', payload: { code: 'ABC123' } }).key, '');
  assert.throws(() => validateStationRequest({ ...base, key: '', method: 'POST', path: '/api/pairing/redeem', payload: {} }), /配对码/);
});

test('station proxy forwards with bearer key and returns upstream json', async () => {
  let seenAuth = '';
  const upstream = http.createServer((req, res) => {
    seenAuth = req.headers.authorization || '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ enabled: true, name: '真店铺' }));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const app = createRidesServer({ env: {} });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${app.address().port}/api/station-proxy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        station: `http://127.0.0.1:${upstream.address().port}`,
        key: 'secret-key-123', method: 'GET', path: '/api/shop',
      }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).name, '真店铺');
    assert.equal(seenAuth, 'Bearer secret-key-123');
    const noKey = await fetch(`http://127.0.0.1:${app.address().port}/api/station-proxy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ station: 'http://127.0.0.1:4185', key: '', method: 'GET', path: '/api/shop' }),
    });
    assert.equal(noKey.status, 401);
  } finally {
    app.close(); upstream.close();
  }
});
