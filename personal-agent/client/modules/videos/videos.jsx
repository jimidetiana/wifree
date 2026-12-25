// 视频页：本地资产库为真相源，抖音等平台是分发渠道。
// 发布流水线 预览(dry-run) → 主人确认 → 发布；平台未安装/未授权如实降级提示。
// 播放量等流量指标官方 CLI 不返回，页面不留假数据位。
import { useCallback, useEffect, useState } from 'react';
import { Clapperboard, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { api, Badge, Button, dateLabel, EmptyState, Field, Modal, PageHeader } from '../core/index.js';

const videoStatusLabels = {
  draft: ['草稿', 'neutral'], ready: ['待发布', 'blue'], publishing: ['发布中', 'blue'],
  published: ['已发布', 'green'], failed: ['失败', 'red'], archived: ['已归档', 'neutral'],
};
const publicationStatusLabels = {
  draft: ['发布草稿', 'neutral'], previewed: ['已预览', 'blue'], confirmed: ['已确认', 'blue'],
  publishing: ['发布中', 'blue'], published: ['已发布', 'green'], failed: ['发布失败', 'red'],
  withdrawn: ['已下架', 'neutral'],
};
const authLabels = {
  not_installed: ['未安装 CLI', 'red'], unknown: ['已安装·授权待验证', 'blue'],
  authorized: ['已连接', 'green'], connected: ['已连接', 'green'], expired: ['授权过期', 'red'], disconnected: ['未连接', 'neutral'],
};
const installStages = {
  check: '检查本机 CLI', version: '查询官方版本', manifest: '获取校验清单', download: '下载安装包',
  checksum: '校验 SHA-256', extract: '检查并解压文件', verify: '验证 CLI 版本', replace: '写入工具目录',
};
const installPath = 'videos/platforms/douyin/install';

const emptyForm = { title: '', description: '', filePath: '', coverPath: '', tags: '' };

export function VideosPage({ flash }) {
  const [data, setData] = useState(null);
  const [platforms, setPlatforms] = useState([]);
  const [q, setQ] = useState('');
  const [tag, setTag] = useState('');
  const [form, setForm] = useState(null); // null=不显示表单；{id?} 编辑中
  const [previews, setPreviews] = useState({}); // publicationId -> preview
  const [busy, setBusy] = useState('');
  const [confirmInstall, setConfirmInstall] = useState(false);
  const [installation, setInstallation] = useState(null);
  const [douyinLogin, setDouyinLogin] = useState(null);
  const [loginNow, setLoginNow] = useState(() => Date.now());
  const douyin = platforms.find((item) => item.platform === 'douyin');
  const install = installation ?? douyin?.install;

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (q.trim()) params.set('q', q.trim());
    if (tag) params.set('tag', tag);
    const [videos, platformStates] = await Promise.all([
      api('videos' + (params.size ? '?' + params : '')),
      api('videos/platforms'),
    ]);
    setData(videos);
    setPlatforms(platformStates.platforms);
  }, [q, tag]);

  useEffect(() => {
    const timer = setTimeout(() => { load().catch((error) => flash(error.message, true)); }, 250);
    return () => clearTimeout(timer);
  }, [load, flash]);

  async function act(key, run, done) {
    setBusy(key);
    try {
      const result = await run();
      if (done) flash(done(result));
      await load();
      return result;
    } catch (error) {
      flash(error.message, true);
      await load().catch(() => {});
      return null;
    } finally {
      setBusy('');
    }
  }

  async function saveForm() {
    const body = {
      title: form.title, description: form.description, filePath: form.filePath,
      coverPath: form.coverPath, tags: form.tags,
    };
    const saved = await act('save', () => (form.id
      ? api('videos/' + form.id, { method: 'PUT', body })
      : api('videos', { method: 'POST', body })), () => '视频已保存。');
    if (saved) setForm(null);
  }

  async function startPreview(video) {
    const publication = await act('pub-' + video.id,
      () => api('videos/' + video.id + '/publications', { method: 'POST', body: { platform: 'douyin' } }));
    if (!publication) return;
    const result = await act('preview-' + publication.id,
      () => api('videos/publications/' + publication.id + '/preview', { method: 'POST', body: {} }));
    if (result) setPreviews((current) => ({ ...current, [publication.id]: result.preview }));
  }

  const beginDouyinLogin = useCallback(async () => {
    setBusy('douyin-login');
    try {
      const result = await api('videos/platforms/douyin/login/begin', { method: 'POST', body: {} });
      setLoginNow(Date.now());
      setDouyinLogin({ ...result, state: 'pending' });
    } catch (error) {
      flash(error.message, true);
    } finally {
      setBusy('');
    }
  }, [flash]);

  const updateInstall = useCallback((result) => {
    setInstallation(result);
    if (result.state === 'done') {
      // 安装器已验证 --version。无需等旧的未安装状态刷新才发起扫码。
      setPlatforms((items) => items.map((item) => item.platform !== 'douyin' ? item : {
        ...item, installed: true, version: result.version, connectionState: 'disconnected',
        hint: '抖音 CLI 已安装，请扫码登录。', install: result,
      }));
      void beginDouyinLogin();
    }
  }, [beginDouyinLogin]);

  async function installDouyin() {
    setConfirmInstall(false);
    setInstallation({ state: 'submitting', stage: 'check' });
    try {
      updateInstall(await api(installPath, { method: 'POST', body: { confirm: true } }));
    } catch (error) {
      setInstallation({ state: 'failed', reason: error.message });
    }
  }

  useEffect(() => {
    if (install?.state !== 'installing') return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    let errors = 0;
    async function poll() {
      try {
        const result = await api(installPath + '/status', { signal });
        if (signal.aborted) return;
        errors = 0;
        if (result.state === 'idle') {
          setInstallation({ state: 'failed', reason: '安装已中断，请重试。' });
          return;
        }
        updateInstall(result);
        if (result.state !== 'installing') return;
      } catch (error) {
        if (signal.aborted) return;
        // 网络短暂中断时只重查状态，不重新发起安装。
        if (++errors >= 3) {
          setInstallation({ state: 'failed', reason: '获取安装进度失败。' + error.message });
          return;
        }
      }
      timer = setTimeout(poll, 1000);
    }
    timer = setTimeout(poll, 500);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [install?.state, updateInstall]);

  const syncAfterDouyinLogin = useCallback(async () => {
    try {
      const result = await api('videos/platforms/douyin/sync', { method: 'POST', body: {} });
      flash('已连接抖音，自动同步完成：平台 ' + result.remote + ' 条，新建 ' + result.created + '，更新 ' + result.updated + '。');
    } catch (error) {
      flash('已连接抖音，但同步失败：' + error.message, true);
    }
    await load().catch(() => {});
  }, [flash, load]);

  useEffect(() => {
    if (!douyinLogin || douyinLogin.state !== 'pending') return undefined;
    const timer = setInterval(() => setLoginNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [douyinLogin?.expiresAt, douyinLogin?.state]);

  useEffect(() => {
    if (!douyinLogin?.expiresAt || douyinLogin.state !== 'pending') return;
    if (loginNow < douyinLogin.expiresAt) return;
    setDouyinLogin((current) => current ? { ...current, state: 'expired' } : current);
  }, [douyinLogin?.expiresAt, douyinLogin?.state, loginNow]);

  useEffect(() => {
    if (!douyinLogin || douyinLogin.state !== 'pending') return undefined;
    const intervalMs = Math.max(2, Number(douyinLogin.intervalSeconds) || 2) * 1000;
    let stopped = false;
    async function poll() {
      try {
        const result = await api('videos/platforms/douyin/login/status');
        if (stopped) return;
        if (result.state === 'connected') {
          setDouyinLogin(null);
          await syncAfterDouyinLogin();
        } else if (result.state === 'expired') {
          setDouyinLogin((current) => current ? { ...current, state: 'expired' } : current);
        }
      } catch (error) {
        if (!stopped) flash(error.message, true);
      }
    }
    const timer = setInterval(() => { void poll(); }, intervalMs);
    return () => { stopped = true; clearInterval(timer); };
  }, [douyinLogin, flash, syncAfterDouyinLogin]);

  const installing = install?.state === 'installing' || install?.state === 'submitting';

  return (
    <>
      <PageHeader title="视频" description="管理自己的视频：本地库是真相源，抖音等平台只是分发渠道。发布前先预览、再由你确认。">
        <Button icon={RefreshCw} variant="quiet" busy={busy === 'sync'}
          onClick={() => act('sync', () => api('videos/platforms/douyin/sync', { method: 'POST', body: {} }),
            (r) => '同步完成：平台 ' + r.remote + ' 条，新建 ' + r.created + '，更新 ' + r.updated + '。')}>
          同步抖音作品
        </Button>
        <Button icon={Plus} onClick={() => setForm({ ...emptyForm })}>登记视频</Button>
      </PageHeader>

      <section className="panel video-platform-bar">
        <strong>平台连接</strong>
        {platforms.map((item) => {
          const state = item.connectionState ?? (item.authState === 'authorized' ? 'connected' : item.authState);
          const pending = item.platform === 'douyin' && !item.installed && installing;
          const [label, tone] = pending ? ['安装中', 'blue'] : authLabels[state] ?? authLabels.unknown;
          return (
            <span key={item.platform} className="video-platform-state">
              {item.label} <Badge label={label} tone={tone} />
              {item.version && <small>{item.version}</small>}
              {state === 'connected' && item.expiresAt && <small>授权至 {dateLabel(item.expiresAt)}</small>}
              {!pending && <small className="muted">{item.hint}</small>}
              {item.platform === 'douyin' && !item.installed && (pending
                ? <span role="status"><Button busy>{installStages[install.stage] ?? '正在安装'} {install.version}</Button></span>
                : <>
                    {install?.state === 'failed' && <small className="video-error" role="alert">{install.reason}</small>}
                    <Button onClick={() => setConfirmInstall(true)}>
                      {install?.state === 'failed' ? '重试安装抖音 CLI' : '一键安装抖音 CLI'}
                    </Button>
                  </>)}
              {item.platform === 'douyin' && item.installed && (state === 'connected'
                ? <><Button variant="quiet" busy={busy === 'douyin-login'} onClick={beginDouyinLogin}>重新连接</Button>
                    <Button variant="quiet" busy={busy === 'douyin-logout'} onClick={async () => {
                      if (!window.confirm('断开抖音连接？本地视频和平台作品不会被删除。')) return;
                      await act('douyin-logout', () => api('videos/platforms/douyin/logout', { method: 'POST', body: {} }),
                        () => '已断开抖音连接。');
                    }}>断开</Button></>
                : <Button variant="secondary" busy={busy === 'douyin-login'} onClick={beginDouyinLogin}>连接抖音</Button>)}
            </span>
          );
        })}
        <small className="muted">播放量等流量数据官方 CLI 未开放，这里不展示估算值。</small>
      </section>

      {confirmInstall && (
        <Modal title="安装抖音 CLI" description="安装成功后将自动打开扫码登录窗口。" onClose={() => setConfirmInstall(false)}>
          <div className="dialog-body">
            <p>WiFree 将从抖音官方源下载 douyin-open-cli，校验 SHA-256 后安装到个人端数据目录，不修改系统 PATH。</p>
            <p>官方 CLI 含 MCS 遥测埋点，会向抖音上报使用数据。</p>
            <p>运行普通命令时，CLI 每 24 小时检查一次新版。macOS 和 Linux 会自动升级，无需再次确认。Windows 暂不支持自动升级。</p>
            <p><strong>遥测和自动更新检查均无关闭开关。</strong>取消安装仍可使用本地视频库。</p>
          </div>
          <div className="dialog-footer">
            <Button variant="quiet" onClick={() => setConfirmInstall(false)}>取消</Button>
            <Button onClick={installDouyin}>确认安装</Button>
          </div>
        </Modal>
      )}

      {douyinLogin && (
        <Modal title="连接抖音" description="用抖音 App 扫码确认授权" onClose={() => setDouyinLogin(null)}>
          <div className="dialog-body douyin-login-dialog">
            {douyinLogin.state === 'expired'
              ? <div className="douyin-login-expired">
                  <p>二维码已过期，请重新生成。</p>
                  <Button busy={busy === 'douyin-login'} onClick={beginDouyinLogin}>重新生成二维码</Button>
                </div>
              : <><img className="douyin-login-qr" src={douyinLogin.qrDataUrl} alt="抖音扫码登录二维码" />
                  <p>请用抖音 App 扫码确认。二维码剩余 {douyinLogin.expiresAt
                    ? Math.max(0, Math.ceil((douyinLogin.expiresAt - loginNow) / 1000)) + ' 秒' : '有效期'}。</p>
                  <p className="muted">扫码完成后会自动连接并同步抖音作品。</p></>}
          </div>
          <div className="dialog-footer"><Button variant="quiet" onClick={() => setDouyinLogin(null)}>关闭</Button></div>
        </Modal>
      )}

      <div className="video-toolbar">
        <label className="video-search">
          <Search size={16} />
          <input value={q} onChange={(event) => setQ(event.target.value)} placeholder="搜标题、简介或标签" />
        </label>
        <div className="video-tag-filter">
          <button type="button" className={'video-tag' + (tag === '' ? ' active' : '')} onClick={() => setTag('')}>全部标签</button>
          {(data?.tags ?? []).map((item) => (
            <button key={item} type="button" className={'video-tag' + (tag === item ? ' active' : '')}
              onClick={() => setTag(tag === item ? '' : item)}>#{item}</button>
          ))}
        </div>
      </div>

      {form && (
        <section className="panel video-form">
          <div className="panel-heading"><h2>{form.id ? '编辑视频' : '登记视频'}</h2></div>
          <div className="video-form-grid">
            <Field label="标题"><input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></Field>
            <Field label="本地文件路径" hint="文件留在你自己的目录里，这里只登记路径">
              <input value={form.filePath} onChange={(e) => setForm({ ...form, filePath: e.target.value })} placeholder="/path/to/video.mp4" />
            </Field>
            <Field label="简介"><textarea rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
            <Field label="封面路径（可空）"><input value={form.coverPath} onChange={(e) => setForm({ ...form, coverPath: e.target.value })} /></Field>
            <Field label="标签" hint="逗号或空格分隔"><input value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} placeholder="杭州, 旅行" /></Field>
          </div>
          <div className="video-form-actions">
            <Button variant="quiet" onClick={() => setForm(null)}>取消</Button>
            <Button busy={busy === 'save'} disabled={!form.title.trim()} onClick={saveForm}>保存</Button>
          </div>
        </section>
      )}

      {!data && <section className="panel"><p className="muted video-loading" role="status">正在加载…</p></section>}
      {data && data.videos.length === 0 && (
        <section className="panel">
          <EmptyState icon={Clapperboard} title="还没有视频"
            description="登记本地视频文件，或同步抖音已有作品到本地库。">
            <Button icon={Plus} onClick={() => setForm({ ...emptyForm })}>登记第一条视频</Button>
          </EmptyState>
        </section>
      )}
      <div className="video-list">
        {(data?.videos ?? []).map((video) => {
          const [statusLabel, statusTone] = videoStatusLabels[video.status] ?? videoStatusLabels.draft;
          return (
            <article key={video.id} className="panel video-card">
              <div className="video-card-head">
                <div className="row-text">
                  <strong>{video.title}</strong>
                  {video.description && <p className="muted">{video.description}</p>}
                  <small className="muted">{video.filePath || '仅平台记录（无本地文件）'}</small>
                  {video.tags.length > 0 && (
                    <div className="video-tags">{video.tags.map((item) => <span key={item} className="video-tag">#{item}</span>)}</div>
                  )}
                </div>
                <Badge label={statusLabel} tone={statusTone} />
              </div>
              {video.publications.map((publication) => {
                const [pubLabel, pubTone] = publicationStatusLabels[publication.status] ?? publicationStatusLabels.draft;
                const preview = previews[publication.id];
                return (
                  <div key={publication.id} className="video-publication">
                    <span>抖音 <Badge label={pubLabel} tone={pubTone} /></span>
                    {publication.platformVideoId && <small className="muted">作品 ID {publication.platformVideoId}</small>}
                    {publication.lastError && <small className="video-error">{publication.lastError}</small>}
                    {preview && publication.status === 'previewed' && (
                      <div className="video-preview">
                        <p>发布预览（未写入平台）：标题「{preview.title}」
                          {preview.tags.length > 0 && ' 标签 ' + preview.tags.map((t) => '#' + t).join(' ')}</p>
                        {preview.command.length > 0
                          ? <code>{preview.command.join(' ')}</code>
                          : <p className="muted">{preview.note}</p>}
                      </div>
                    )}
                    <span className="video-publication-actions">
                      {['draft', 'failed'].includes(publication.status) && (
                        <Button variant="secondary" busy={busy === 'preview-' + publication.id}
                          onClick={async () => {
                            const result = await act('preview-' + publication.id,
                              () => api('videos/publications/' + publication.id + '/preview', { method: 'POST', body: {} }));
                            if (result) setPreviews((current) => ({ ...current, [publication.id]: result.preview }));
                          }}>预览发布</Button>
                      )}
                      {publication.status === 'previewed' && (
                        <Button variant="secondary" busy={busy === 'confirm-' + publication.id}
                          onClick={() => act('confirm-' + publication.id,
                            () => api('videos/publications/' + publication.id + '/confirm', { method: 'POST', body: {} }),
                            () => '已确认，可以发布了。')}>确认发布内容</Button>
                      )}
                      {publication.status === 'confirmed' && (
                        <Button busy={busy === 'publish-' + publication.id}
                          disabled={douyin && (!douyin.installed || douyin.canPublish === false)}
                          title={douyin ? douyin.hint : undefined}
                          onClick={() => act('publish-' + publication.id,
                            () => api('videos/publications/' + publication.id + '/publish', { method: 'POST', body: {} }),
                            () => '已发布到抖音。')}>
                          {!douyin || !douyin.installed
                            ? '未装 CLI，不能发布'
                            : douyin.canPublish === false ? 'CLI 暂无发布命令' : '发布到抖音'}
                        </Button>
                      )}
                    </span>
                  </div>
                );
              })}
              <div className="video-card-actions">
                <Button variant="secondary" disabled={!video.filePath} busy={busy === 'pub-' + video.id}
                  title={video.filePath ? undefined : '没有本地文件路径，不能发布'}
                  onClick={() => startPreview(video)}>发到抖音（先预览）</Button>
                <Button variant="quiet" onClick={() => setForm({
                  id: video.id, title: video.title, description: video.description,
                  filePath: video.filePath, coverPath: video.coverPath, tags: video.tags.join(', '),
                })}>编辑</Button>
                <Button variant="quiet" icon={Trash2} busy={busy === 'del-' + video.id}
                  onClick={() => {
                    if (!window.confirm('删除本地记录「' + video.title + '」？平台上的作品不会被删除。')) return;
                    act('del-' + video.id, () => api('videos/' + video.id, { method: 'DELETE' }), () => '已删除本地记录。');
                  }}>删除</Button>
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}
