import assert from 'node:assert/strict';
import test from 'node:test';
import { backAction, createHistoryTrap } from '../public/backstack.js';

test('返回优先级：弹窗 > 扫码 > 二级详情 > 非首页页签 > 首页退出', () => {
  assert.equal(backAction({ dialogOpen: true, detailOpen: true, page: 'mine' }), 'close-dialog');
  assert.equal(backAction({ scanOpen: true, detailOpen: true, page: 'mine' }), 'stop-scan');
  assert.equal(backAction({ detailOpen: true, page: 'mine' }), 'close-detail');
  assert.equal(backAction({ page: 'rides' }), 'go-home');
  assert.equal(backAction({ page: 'mine' }), 'go-home');
  assert.equal(backAction({ page: 'chat' }), 'exit');
  assert.equal(backAction(), 'exit');
});

test('陷阱条目：进二级压一条，返回逐级消费，回首页后撤陷阱可退出', () => {
  let depth = 0;
  let pushes = 0;
  let backs = 0;
  let popHandler;
  const trap = createHistoryTrap({
    push: () => { pushes += 1; },
    back: () => { backs += 1; popHandler(); },
    onPop: handler => { popHandler = handler; },
    getDepth: () => depth,
    handleBack: () => { depth -= 1; },
  });
  trap.sync();
  assert.equal(pushes, 0, '首页不压陷阱，返回直接退出');
  depth = 2; // 我的 → 设置详情
  trap.sync(); trap.sync();
  assert.equal(pushes, 1, '深度变化只压一条');
  popHandler(); // 手势返回：详情 → 我的
  assert.equal(depth, 1);
  assert.equal(pushes, 2, '仍有深度，重新压陷阱');
  popHandler(); // 我的 → 首页
  assert.equal(depth, 0);
  assert.equal(pushes, 2, '回首页不再压，下一次返回退出');
  assert.equal(trap.isActive(), false);
});

test('界面内主动回首页会撤掉陷阱且不误触发返回处理', () => {
  let depth = 1;
  let handled = 0;
  let popHandler;
  const trap = createHistoryTrap({
    push: () => {},
    back: () => popHandler(),
    onPop: handler => { popHandler = handler; },
    getDepth: () => depth,
    handleBack: () => { handled += 1; },
  });
  trap.sync();
  depth = 0; // 点对话页签回首页
  trap.sync();
  assert.equal(handled, 0);
  assert.equal(trap.isActive(), false);
});
