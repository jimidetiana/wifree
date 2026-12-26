import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_NAV, GESTURE, addModule, centeredIndex, centerOffset, clampOffset,
  moveModule, normalizeOrder, offsetRange, pinModule, removeModule, snapOffset,
} from '../public/nav.js';

test('导航顺序持久化数据校验：未知/重复剔除，损坏回退默认', () => {
  assert.deepEqual(normalizeOrder(['video', 'pools', 'video', 'nope']), ['video', 'pools']);
  assert.deepEqual(normalizeOrder(null), DEFAULT_NAV);
  assert.deepEqual(normalizeOrder([]), DEFAULT_NAV);
  assert.deepEqual(normalizeOrder('pools'), DEFAULT_NAV);
});

test('增删/置顶/移动，至少保留一个模块', () => {
  assert.deepEqual(addModule(['pools'], 'video'), ['pools', 'video']);
  assert.deepEqual(addModule(['pools'], 'pools'), ['pools']);
  assert.deepEqual(addModule(['pools'], 'nope'), ['pools']);
  assert.deepEqual(removeModule(['pools', 'shop'], 'pools'), ['shop']);
  assert.deepEqual(removeModule(['pools'], 'pools'), ['pools']);
  assert.deepEqual(pinModule(['pools', 'shop', 'rides'], 'rides'), ['rides', 'pools', 'shop']);
  assert.deepEqual(moveModule(['pools', 'shop', 'rides'], 0, 2), ['shop', 'rides', 'pools']);
  assert.deepEqual(moveModule(['pools', 'shop'], 5, 0), ['pools', 'shop']);
});

test('偏移钳制不留白，能居中则居中，吸附取最近且居中项可判定', () => {
  const w = 64, view = 262; // 390 宽减两端固定键约 262
  assert.deepEqual(offsetRange(3, w, view), { min: -29, max: 0 });
  assert.equal(clampOffset(50, 3, w, view), 0);
  assert.equal(clampOffset(-999, 3, w, view), -29);
  assert.equal(centerOffset(0, 3, w, view), 0); // 靠边贴边不留白
  assert.equal(centerOffset(1, 3, w, view), 0);
  assert.equal(centerOffset(2, 8, w, view), view / 2 - (2 * w + w / 2));
  assert.equal(snapOffset(-30, 3, w, view), -29);
  assert.equal(snapOffset(-5, 3, w, view), 0);
  assert.equal(snapOffset(-100, 8, w, view), -128);
  assert.equal(centeredIndex(-29, 3, w, view), 2);
});

test('手势阈值与静态接线：白名单、SW 缓存、菜单与模块库', () => {
  assert.deepEqual(GESTURE, { movePx: 8, liftMs: 300, menuMs: 600 });
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /'nav\.js': 'text\/javascript/);
  const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /wifree-rides-shell-v14/);
  assert.match(sw, /'\/nav\.js\?v=14'/);
  const nav = readFileSync(new URL('../public/nav.js', import.meta.url), 'utf8');
  assert.match(nav, /wifree\.nav\.v1/);
  assert.match(nav, /navigator\.vibrate/);
  assert.match(nav, /prefers-reduced-motion/);
});
