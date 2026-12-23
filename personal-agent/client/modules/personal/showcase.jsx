import { useCallback, useEffect, useState } from 'react';
import { Download, Eye, RefreshCw, Share2 } from 'lucide-react';
import { api } from '../core/index.js';
import { Button, Field, Notice } from '../core/index.js';

export function ShowcasePanel() {
  const [contact, setContact] = useState('');
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const generate = useCallback(async (value) => {
    setBusy(true);
    try {
      const result = await api('showcase?contact=' + encodeURIComponent(value ?? ''));
      setPreview(result);
      setError('');
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    // 联系方式默认复用个人信息里的邮箱/网址，可改。
    api('profile').then((profile) => {
      const value = profile.email || profile.website || '';
      setContact(value);
      void generate(value);
    }).catch(() => void generate(''));
  }, [generate]);

  function download() {
    if (!preview) return;
    const blob = new Blob([preview.html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = preview.filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <section className="panel showcase-panel">
      <div className="panel-heading">
        <div>
          <h2>展示页</h2>
          <p>汇总我的需求、特长、服务与商品，生成单个静态 HTML 文件。不会自动公网暴露，需自行托管。</p>
        </div>
        <Button icon={Eye} variant="quiet" busy={busy} onClick={() => void generate(contact)}>生成预览</Button>
      </div>
      <div className="showcase-controls">
        <Field label="联系方式（可选）" hint="邮箱、网址或智能体地址会显示在展示页上。">
          <input maxLength={200} value={contact} placeholder="例如 you@example.com"
            onChange={(event) => setContact(event.target.value)} />
        </Field>
        <Button icon={Download} variant="secondary" disabled={!preview} onClick={download}>下载 HTML</Button>
      </div>
      {error && <div className="panel-note"><Notice message={error} /></div>}
      {preview && (
        <>
          <div className="showcase-summary">
            <span><Share2 size={15} /> 共 {Object.values(preview.counts ?? {}).reduce((total, count) => total + count, 0)} 条内容</span>
            <span>文件名：{preview.filename}</span>
            <Button icon={RefreshCw} variant="quiet" busy={busy} onClick={() => void generate(contact)}>刷新</Button>
          </div>
          <iframe className="showcase-preview" title="展示页预览" sandbox="" srcDoc={preview.html} />
        </>
      )}
      <p className="page-note">导出的文件内联全部样式、不加载外部资源；用户内容已转义。请自行决定是否托管到公网。</p>
    </section>
  );
}
