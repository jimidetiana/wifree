import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeftRight, Download, Eye, Hammer, Play, RefreshCw, Send, Trash2, Upload,
} from 'lucide-react';
import { api } from '../core/index.js';
import { Badge, Button, EmptyState, Field, Notice, SectionTabs, dateLabel } from '../core/index.js';

// 「开发」面板：让本机模型生成单文件 HTML 页面。
// 页面只在 sandbox="allow-scripts" 的 iframe 中运行：脚本可执行，但拿不到本页数据、不能发请求。
// 发布只是本机标记，不会公网暴露；要对外提供时由用户导出 HTML 自行托管。
const safetyNotes = [
  '生成的代码只在下方沙箱中运行，无法读取个人数据、Cookie 或本页内容，也不能发起网络请求。',
  '「发布」只是本机标记，不会自动公网暴露；导出 HTML 后才由你自行决定如何托管。',
];

export function DevPagePanel({ providers = [], tabs = [], navigate, refresh, flash }) {
  const [projects, setProjects] = useState([]);
  const [detail, setDetail] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState(null);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [revision, setRevision] = useState('');
  const [providerId, setProviderId] = useState('');
  const [confirming, setConfirming] = useState(false);
  const retry = useRef(null);
  const generation = useRef(0);

  const loadProjects = useCallback(async () => {
    const list = await api('dev-pages');
    setProjects(list);
    return list;
  }, []);

  const openProject = useCallback(async (id) => {
    const project = await api('dev-pages/' + id);
    setDetail(project);
    setSelectedId(id);
    setConfirming(false);
    setRevision('');
    return project;
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const list = await loadProjects();
        if (active && list.length) await openProject(list[0].id);
        if (active) setError('');
      } catch (failure) {
        if (active) setError(failure.message);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [loadProjects, openProject]);

  useEffect(() => {
    if (!providerId && providers.length) setProviderId(providers[0].id);
  }, [providerId, providers]);

  async function run(kind, action, message) {
    setBusy(kind);
    setError('');
    setFeedback(null);
    retry.current = () => run(kind, action, message);
    try {
      const result = await action();
      if (message) flash(message);
      return result;
    } catch (failure) {
      setError(failure.message);
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function generate(event) {
    event?.preventDefault();
    if (!prompt.trim()) return;
    const number = ++generation.current;
    const created = await run('generate', () => api('dev-pages/generate', {
      method: 'POST', body: { prompt, name, providerId: providerId || undefined },
    }), '页面已生成。');
    if (!created || number !== generation.current) return;
    setDetail(created);
    setSelectedId(created.id);
    setPrompt('');
    setName('');
    setRevision('');
    setConfirming(false);
    await loadProjects().catch(() => {});
    void refresh();
  }

  async function revise(event) {
    event?.preventDefault();
    if (!detail || !revision.trim()) return;
    const updated = await run('revise', () => api('dev-pages/' + detail.id + '/revise', {
      method: 'POST', body: { prompt: revision, providerId: providerId || undefined },
    }), '已生成新版本。');
    if (!updated) return;
    setDetail(updated);
    setRevision('');
    await loadProjects().catch(() => {});
  }

  async function rollback(version) {
    if (!detail) return;
    const updated = await run('rollback', () => api('dev-pages/' + detail.id + '/rollback', {
      method: 'POST', body: { version },
    }), '已回滚到 v' + version + '（复制为新版本，历史保留）。');
    if (updated) { setDetail(updated); await loadProjects().catch(() => {}); }
  }

  async function publish(version) {
    if (!detail) return;
    const updated = await run('publish', () => api('dev-pages/' + detail.id + '/publish', {
      method: 'POST', body: version == null ? {} : { version },
    }), '已标记为发布版本（仅本机记录，不会自动公网暴露）。');
    if (updated) { setDetail(updated); await loadProjects().catch(() => {}); }
  }

  async function unpublish() {
    if (!detail) return;
    const updated = await run('unpublish', () => api('dev-pages/' + detail.id + '/unpublish', {
      method: 'POST', body: {},
    }), '已取消发布标记。');
    if (updated) { setDetail(updated); await loadProjects().catch(() => {}); }
  }

  async function exportHtml(version) {
    if (!detail) return;
    const result = await run('export', () => api(
      'dev-pages/' + detail.id + '/export' + (version == null ? '' : '?version=' + version),
    ));
    if (!result) return;
    const url = URL.createObjectURL(new Blob([result.html], { type: 'text/html;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = result.filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    flash('已导出 ' + result.filename + '。');
  }

  async function remove() {
    if (!detail) return;
    const id = detail.id;
    const removed = await run('delete', () => api('dev-pages/' + id, { method: 'DELETE' }), '项目已删除。');
    if (removed == null) return;
    setConfirming(false);
    setDetail(null);
    setSelectedId(null);
    try {
      const list = await loadProjects();
      if (list.length) await openProject(list[0].id);
    } catch (failure) { setError(failure.message); }
    void refresh();
  }

  const hasProviders = providers.length > 0;

  return (
    <>
      <div className="section-switcher">
        <SectionTabs section="personal" label="我的条目分类" active="dev" tabs={tabs} />
        <div className="page-actions">
          <Button icon={RefreshCw} variant="quiet" busy={busy === 'refresh'} onClick={() => void run('refresh', async () => {
            const list = await loadProjects();
            if (detail) await openProject(detail.id);
            else if (list.length) await openProject(list[0].id);
          })}>刷新</Button>
        </div>
      </div>

      <section className="panel dev-panel">
        <div className="panel-heading">
          <div>
            <h2><Hammer size={18} /> AI 开发</h2>
            <p>用本机模型生成单文件网页，可反复修改、回滚、导出。所有项目只保存在本机。</p>
          </div>
        </div>
        <div className="dev-safety">
          {safetyNotes.map((note) => <p key={note} title={note}><Eye size={15} aria-hidden="true" />{note}</p>)}
        </div>

        {!hasProviders && (
          <div className="panel-note">
            <Notice message="还没有配置模型连接，无法生成页面。请先到「设置 · 模型连接」添加一个 API 连接。" />
            {navigate && <Button variant="secondary" onClick={() => navigate('settings/connections')}>去设置模型连接</Button>}
          </div>
        )}

        {hasProviders && (
          <form className="dev-generate" onSubmit={generate}>
            <div className="dev-generate-fields">
              <Field label="项目名称（可选）">
                <input maxLength={60} value={name} placeholder="例如 番茄钟" onChange={(event) => setName(event.target.value)} />
              </Field>
              {providers.length > 1 && (
                <Field label="模型连接">
                  <select value={providerId} onChange={(event) => setProviderId(event.target.value)}>
                    {providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
                  </select>
                </Field>
              )}
            </div>
            <Field label="要实现什么" hint="描述页面用途和交互。模型只会输出单个自包含 HTML 文件。">
              <textarea rows={3} maxLength={4000} value={prompt} placeholder="例如：做一个番茄钟，25 分钟倒计时，可开始/暂停/重置，深色主题。"
                onChange={(event) => setPrompt(event.target.value)} />
            </Field>
            <div className="dev-actions">
              <Button type="submit" icon={Play} busy={busy === 'generate'} disabled={!prompt.trim()}>
                {busy === 'generate' ? '正在生成…' : '生成页面'}
              </Button>
              {busy === 'generate' && <span className="muted" role="status">正在请求模型生成，通常需要几十秒。</span>}
            </div>
          </form>
        )}

        {error && (
          <div className="panel-note dev-feedback">
            <Notice message={error} />
            {retry.current && <Button icon={RefreshCw} variant="secondary" busy={Boolean(busy)} onClick={() => void retry.current()}>重试</Button>}
          </div>
        )}
        {feedback?.message && <div className="panel-note"><Notice {...feedback} /></div>}

        {loading && <p className="muted">正在加载项目…</p>}
        {!loading && !projects.length && (
          <EmptyState icon={Hammer} title="还没有开发项目" description={hasProviders ? '在上方输入需求，生成第一个页面。' : '先在设置中配置模型连接。'} />
        )}

        {projects.length > 0 && (
          <div className="dev-layout">
            <div className="dev-projects" aria-label="项目列表">
              {projects.map((project) => (
                <button type="button" key={project.id} className={'dev-project' + (project.id === selectedId ? ' active' : '')}
                  aria-current={project.id === selectedId ? 'true' : undefined}
                  onClick={() => void run('open', () => openProject(project.id))}>
                  <span className="dev-project-name">{project.name}</span>
                  <small>{project.versionCount} 个版本 · {dateLabel(project.updatedAt)}</small>
                  {project.publishedVersion != null && <Badge label={'已发布 v' + project.publishedVersion} tone="green" />}
                </button>
              ))}
            </div>

            {detail && (
              <div className="dev-detail">
                <div className="dev-detail-heading">
                  <div>
                    <h3>{detail.name}</h3>
                    <p className="muted">当前 v{detail.currentVersion} · 共 {detail.versions.length} 个版本
                      {detail.publishedVersion != null && ' · 已标记发布 v' + detail.publishedVersion}</p>
                  </div>
                  <div className="dev-actions">
                    {detail.publishedVersion == null
                      ? <Button icon={Upload} variant="secondary" busy={busy === 'publish'} onClick={() => void publish(detail.currentVersion)}>发布当前版本</Button>
                      : <Button icon={ArrowLeftRight} variant="quiet" busy={busy === 'unpublish'} onClick={() => void unpublish()}>取消发布</Button>}
                    <Button icon={Download} variant="secondary" busy={busy === 'export'} onClick={() => void exportHtml(detail.currentVersion)}>导出 HTML</Button>
                    {confirming ? (
                      <>
                        <Button icon={Trash2} className="personal-delete" busy={busy === 'delete'} onClick={() => void remove()}>确认删除</Button>
                        <Button variant="quiet" onClick={() => setConfirming(false)}>取消</Button>
                      </>
                    ) : <Button icon={Trash2} variant="quiet" className="personal-delete" onClick={() => setConfirming(true)}>删除项目</Button>}
                  </div>
                </div>
                {confirming && <Notice message={"删除后项目和所有版本都无法恢复，确定删除「" + detail.name + "」？"} />}

                <iframe className="dev-preview" title={detail.name + ' 预览'} sandbox="allow-scripts"
                  srcDoc={detail.previewHtml} />
                <p className="dev-note">预览运行在 sandbox="allow-scripts" 的独立环境中，已注入 CSP：不能加载外部资源，也不能发请求。</p>

                <form className="dev-revise" onSubmit={revise}>
                  <Field label="继续修改" hint="会带上当前版本代码重新生成；每次修改保存为一个新版本。">
                    <textarea rows={2} maxLength={4000} value={revision} placeholder="例如：把按钮改成圆角，并加一个重置快捷键"
                      onChange={(event) => setRevision(event.target.value)} />
                  </Field>
                  <Button type="submit" icon={Send} busy={busy === 'revise'} disabled={!revision.trim()}>
                    {busy === 'revise' ? '正在修改…' : '生成新版本'}
                  </Button>
                </form>

                <div className="dev-versions">
                  <h4>版本</h4>
                  <ul>
                    {[...detail.versions].reverse().map((version) => (
                      <li key={version.version} className={version.version === detail.currentVersion ? 'current' : undefined}>
                        <span className="dev-version-label">v{version.version}
                          {version.version === detail.currentVersion && <Badge label="当前" tone="blue" />}
                          {version.version === detail.publishedVersion && <Badge label="已发布" tone="green" />}
                        </span>
                        <span className="muted">{dateLabel(version.createdAt)} · {Math.max(1, Math.ceil(version.bytes / 1024))} KB</span>
                        <span className="dev-version-actions">
                          <Button icon={ArrowLeftRight} variant="quiet" disabled={version.version === detail.currentVersion || Boolean(busy)}
                            onClick={() => void rollback(version.version)}>回滚到此版本</Button>
                          <Button icon={Download} variant="quiet" busy={busy === 'export'} onClick={() => void exportHtml(version.version)}>导出</Button>
                          <Button icon={Upload} variant="quiet" disabled={version.version === detail.publishedVersion || Boolean(busy)}
                            onClick={() => void publish(version.version)}>发布此版本</Button>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </>
  );
}
