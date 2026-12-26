// App 内返回栈：手势/返回键先关弹窗 → 停扫码 → 回上一级（二级详情）→ 回首页（对话）→ 才退出。
// 人是主体、页签只是功能面：非首页页签返回一律回首页，不在页签之间链式回退。
export function backAction({ dialogOpen = false, scanOpen = false, detailOpen = false, page = 'chat' } = {}) {
  if (dialogOpen) return 'close-dialog';
  if (scanOpen) return 'stop-scan';
  if (detailOpen) return 'close-detail';
  if (page !== 'chat') return 'go-home';
  return 'exit';
}

// history 陷阱条目：深度>0 时保证历史里多一条，系统返回先触发 popstate 被我们接住；
// 深度归零（已在首页且无弹窗/详情）时主动撤掉陷阱，下一次返回正常退出 App。
export function createHistoryTrap({ push, back, onPop, getDepth, handleBack }) {
  let active = false;
  let suppress = 0;
  function sync() {
    if (getDepth() > 0 && !active) {
      push();
      active = true;
    } else if (getDepth() === 0 && active) {
      active = false;
      suppress += 1;
      back();
    }
  }
  onPop(() => {
    if (suppress > 0) { suppress -= 1; return; }
    active = false;
    handleBack();
    sync();
  });
  return { sync, isActive: () => active };
}
