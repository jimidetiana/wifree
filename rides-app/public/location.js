export function phoneIssue() {
  if (!window.isSecureContext) return '手机定位需要 HTTPS 或 localhost。当前连接可选择模拟位置。';
  if (!navigator.geolocation) return '浏览器不支持定位，请换用支持定位的浏览器或选择模拟位置。';
  return '';
}

// 每次开启独立绑定一套传感器与取消信号。旧回调不能重新唤醒共享。
export function watchLocation(simulated, signal, report, onError) {
  if (simulated) {
    let angle = Math.random() * 2 * Math.PI;
    const offset = Math.random() * 0.004;
    function move() {
      angle += 0.025 + Math.random() * 0.03;
      report({ crs: 'wgs84', lat: 30.252 + Math.sin(angle) * (0.003 + offset),
        lng: 120.152 + Math.cos(angle) * (0.006 + offset), accuracyMeters: 8, capturedAt: Date.now(), simulated: true });
    }
    const timer = setInterval(move, 5000);
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
    move();
    return;
  }
  const issue = phoneIssue();
  if (issue) return onError(issue);
  const errors = ['定位失败', '定位权限被拒绝，请在浏览器设置中允许定位', '设备暂时无法定位', '定位超时，请移至开阔处重试'];
  try {
    let latest = 0;
    function fix({ coords, timestamp }) {
      if (signal.aborted || timestamp <= latest) return;
      latest = timestamp;
      report({ lat: coords.latitude, lng: coords.longitude, accuracyMeters: coords.accuracy,
        capturedAt: Math.trunc(timestamp), crs: 'wgs84', simulated: false });
    }
    function error(err) {
      if (!signal.aborted) onError((errors[err.code] || errors[0]) + '。也可改用模拟位置。');
    }
    const options = { enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 };
    const id = navigator.geolocation.watchPosition(fix, error, options);
    // 静止时 watchPosition 可能不回调，只用设备重新获取的新点续租。
    const refresh = setInterval(() => {
      if (latest && Date.now() - latest >= 12_000) {
        navigator.geolocation.getCurrentPosition(fix, error, { ...options, timeout: 10_000 });
      }
    }, 12_000);
    signal.addEventListener('abort', () => {
      clearInterval(refresh);
      navigator.geolocation.clearWatch(id);
    }, { once: true });
  } catch { onError('无法调用手机定位，请检查权限或选择模拟位置。'); }
}
