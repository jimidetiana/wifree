// App 配对（主人侧）：生成一次性配对二维码（网址+配对码，5 分钟单次），
// App 扫码或手动输入配对码换取长期令牌；已配对设备可逐台撤销。
import { useCallback, useEffect, useState } from 'react';
import { QrCode, RefreshCw, Trash2 } from 'lucide-react';
import { api } from '../core/index.js';
import { Button, Notice } from '../core/index.js';

export function PairingPage({ flash }) {
  const [pairing, setPairing] = useState(null);
  const [tokens, setTokens] = useState([]);
  const [stationUrl, setStationUrl] = useState(window.location.origin);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [error, setError] = useState('');

  const loadTokens = useCallback(async () => {
    try { setTokens(await api('pairing/tokens')); } catch (failure) { setError(failure.message); }
  }, []);
  useEffect(() => { void loadTokens(); }, [loadTokens]);
  useEffect(() => {
    if (!pairing) return undefined;
    const tick = () => setSecondsLeft(Math.max(0, Math.round((pairing.expiresAt - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [pairing]);

  async function generate() {
    try {
      setPairing(await api('pairing/codes', { method: 'POST', body: { stationUrl } }));
      setError('');
    } catch (failure) { flash(failure.message, true); }
  }
  async function revoke(id) {
    try {
      await api(`pairing/tokens/${id}`, { method: 'DELETE' });
      flash('该设备令牌已撤销。');
      await loadTokens();
    } catch (failure) { flash(failure.message, true); }
  }

  return (
    <section className="panel">
      <h2>App 配对</h2>
      <p>用 App 扫下面的二维码，即可把手机对应到这个工作站。配对码 5 分钟内有效、只能用一次；扫不了时可在 App 里手动输入工作站网址和配对码。</p>
      {error && <Notice message={error} />}
      <label>工作站网址（App 能访问到的地址）
        <input value={stationUrl} onChange={(e) => setStationUrl(e.target.value)} spellCheck={false} />
      </label>
      <Button icon={pairing ? RefreshCw : QrCode} onClick={generate}>
        {pairing ? '重新生成配对码' : '生成配对二维码'}
      </Button>
      {pairing && (
        <div>
          <img alt="App 配对二维码" width="240" height="240"
            src={'data:image/svg+xml;utf8,' + encodeURIComponent(pairing.qrSvg)} />
          <p>配对码：<strong>{pairing.code}</strong>
            {secondsLeft > 0 ? `（${secondsLeft} 秒后过期）` : '（已过期，请重新生成）'}</p>
          <p>工作站：{pairing.station}</p>
        </div>
      )}
      <h3>已配对设备</h3>
      {tokens.length === 0 ? <p>还没有配对设备。</p> : (
        <ul>
          {tokens.map((token) => (
            <li key={token.id}>
              {token.label} · 配对于 {new Date(token.createdAt).toLocaleString()}
              {token.revoked ? ' · 已撤销' : (
                <Button icon={Trash2} variant="quiet" onClick={() => revoke(token.id)}>撤销</Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
