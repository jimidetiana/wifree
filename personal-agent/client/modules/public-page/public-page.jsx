// 对外主页管理 + 访客对话框（主人侧）：可见性开关、slug、agent 档位与预算、
// 四角色消息、接管/交还、草稿确认发送、关闭/拉黑。公开页本身服务端渲染在 /public/<slug>。
import { useCallback, useEffect, useState } from 'react';
import { Ban, Globe, RefreshCw, Send, ShieldCheck, X } from 'lucide-react';
import { api } from '../core/index.js';
import { Badge, Button, EmptyState, Field, Notice, Switch } from '../core/index.js';

const roleLabels = {
  owner: '主人', owner_agent: '主人 agent', visitor: '访客', visitor_agent: '访客 agent',
};
const modeLabels = { auto: '全自动（预算内直发）', semi: '半自动（草稿待确认）', 'notify-only': '只提醒不发言' };
const statusLabels = { open: '进行中', closed: '已关闭', blocked: '已拉黑' };

export function PublicPagePanel({ flash }) {
  const [settings, setSettings] = useState(null);
  const [conversations, setConversations] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [reply, setReply] = useState('');
  const [draftEdit, setDraftEdit] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [nextSettings, list] = await Promise.all([
        api('public-page/settings'), api('public-page/conversations'),
      ]);
      setSettings(nextSettings);
      setConversations(list);
      setSelectedId((current) => current ?? list[0]?.id ?? null);
      setError('');
    } catch (failure) { setError(failure.message); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const selected = conversations.find((entry) => entry.id === selectedId) ?? null;
  useEffect(() => { setDraftEdit(selected?.draft ?? ''); }, [selected?.id, selected?.draft]);

  async function act(action, message) {
    setBusy(true);
    try {
      await action();
      await load();
      if (message) flash(message);
    } catch (failure) { flash(failure.message, true); } finally { setBusy(false); }
  }

  if (error) return <section className="panel personal-feedback"><Notice message={error} /></section>;
  if (!settings) {
    return <section className="panel personal-feedback"><p className="muted" role="status">正在加载…</p></section>;
  }

  const setVisibility = (key) => (checked) => setSettings({
    ...settings, visibility: { ...settings.visibility, [key]: checked },
  });
  const setAgent = (key, value) => setSettings({
    ...settings, agent: { ...settings.agent, [key]: value },
  });
  const number = (value) => (value === '' ? '' : Number(value));
  const conversationAction = (suffix, body) => () => api(
    `public-page/conversations/${selected.id}/${suffix}`, { method: 'POST', body },
  );

  return (
    <>
      <section className="panel public-page-settings">
        <div className="panel-heading">
          <div>
            <h2>对外主页</h2>
            <p>默认关闭，手动开启后才公开。访客看到的是脱敏公开层：联系方式原文不会出现，地区只公布到区/县级。</p>
          </div>
          <Globe size={20} />
        </div>
        <div className="public-page-form">
          <span className="public-page-switch">
            <Switch label="开启对外主页" checked={Boolean(settings.enabled)}
              onChange={(checked) => setSettings({ ...settings, enabled: checked })} />
            开启对外主页{settings.enabled ? '' : '（当前关闭，公开页不可访问）'}
          </span>
          <Field label="主页地址（slug）" hint="小写字母、数字或连字符；开启前须设置，改名后旧链接失效">
            <div className="public-page-slug">
              <span>/public/</span>
              <input value={settings.slug} maxLength={32} placeholder="例如 lao-zhang"
                onChange={(event) => setSettings({ ...settings, slug: event.target.value })} />
              {settings.enabled && settings.slug
                ? <a href={'/public/' + settings.slug} target="_blank" rel="noreferrer">打开公开页</a>
                : null}
            </div>
          </Field>
          <div className="public-page-switches">
            {[['profile', '公开介绍'], ['shop', '公开店铺入口'], ['items', '公开能力/需求/商品摘要']].map(([key, label]) => (
              <span key={key} className="public-page-switch">
                <Switch label={label} checked={settings.visibility[key]} onChange={setVisibility(key)} />{label}
              </span>
            ))}
          </div>
          <Field label="agent 默认档位" hint="默认半自动：agent 生成草稿，你确认后才发送">
            <select value={settings.agent.mode} onChange={(event) => setAgent('mode', event.target.value)}>
              {Object.entries(modeLabels).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </Field>
          <div className="public-page-limits">
            <Field label="轮次上限">
              <input type="number" min="0" value={settings.agent.maxRounds}
                onChange={(event) => setAgent('maxRounds', number(event.target.value))} />
            </Field>
            <Field label="单条长度上限（字符）">
              <input type="number" min="20" value={settings.agent.maxMessageChars}
                onChange={(event) => setAgent('maxMessageChars', number(event.target.value))} />
            </Field>
            <Field label="单对话总预算（字符）">
              <input type="number" min="0" value={settings.agent.budgetChars}
                onChange={(event) => setAgent('budgetChars', number(event.target.value))} />
            </Field>
            <Field label="访客令牌有效期（小时）">
              <input type="number" min="1" value={settings.agent.tokenTtlHours}
                onChange={(event) => setAgent('tokenTtlHours', number(event.target.value))} />
            </Field>
          </div>
          <Button busy={busy} onClick={() => act(
            async () => setSettings(await api('public-page/settings', { method: 'PUT', body: settings })),
            '对外主页设置已保存。',
          )}>保存设置</Button>
        </div>
      </section>

      <section className="panel public-chat-panel">
        <div className="panel-heading">
          <div><h2>访客对话</h2><p>双方主人与双方 agent 同框，消息标注发者；你插话后 agent 自动退到旁观。</p></div>
          <Button variant="quiet" icon={RefreshCw} onClick={() => void load()}>刷新</Button>
        </div>
        {conversations.length === 0 ? (
          <EmptyState icon={Globe} title="还没有访客对话"
            description="把公开页链接发出去，访客点「联系」即可发起对话。" />
        ) : (
          <div className="public-chat-layout">
            <div className="public-chat-list">
              {conversations.map((entry) => (
                <button key={entry.id} type="button"
                  className={'public-chat-item' + (entry.id === selectedId ? ' active' : '')}
                  onClick={() => setSelectedId(entry.id)}>
                  <strong>{entry.visitorName}</strong>
                  <span>{entry.item?.title ?? '一般咨询'} · {statusLabels[entry.status]}</span>
                  {entry.agentNotice && <small>{entry.agentNotice}</small>}
                </button>
              ))}
            </div>
            {selected && (
              <div className="public-chat-detail">
                <div className="public-chat-head">
                  <div>
                    <strong>{selected.visitorName}</strong>
                    <span className="muted"> {selected.item?.title ?? '一般咨询'} · {statusLabels[selected.status]}</span>
                  </div>
                  <Badge label={selected.ownerTakeover ? '主人接管中，agent 旁观' : modeLabels[selected.mode]} />
                </div>
                <p className="muted">
                  agent 状态：{selected.agentStatus} · 轮次 {selected.agentRounds} · 已用字符 {selected.agentCharsUsed}
                  {selected.agentNotice ? ' · ' + selected.agentNotice : ''}
                </p>
                <div className="public-chat-messages">
                  {selected.messages.map((message) => (
                    <div key={message.id} className={'public-chat-message ' + message.role}>
                      <div className="public-chat-who">{roleLabels[message.role]} · {message.purpose}</div>
                      <div>{message.content}</div>
                    </div>
                  ))}
                </div>
                {selected.draft && (
                  <div className="public-chat-draft">
                    <strong><ShieldCheck size={15} /> agent 草稿（确认后才发送）</strong>
                    <textarea rows={3} value={draftEdit} onChange={(event) => setDraftEdit(event.target.value)} />
                    <div className="public-chat-actions">
                      <Button busy={busy} icon={Send} onClick={() => act(
                        conversationAction('draft/send', { message: draftEdit }), '草稿已发送。',
                      )}>确认发送</Button>
                      <Button variant="quiet" busy={busy} onClick={() => act(
                        conversationAction('draft/discard', {}), '草稿已拒绝。',
                      )}>拒绝草稿</Button>
                    </div>
                  </div>
                )}
                <div className="public-chat-actions">
                  <select value={selected.mode} aria-label="本对话档位"
                    onChange={(event) => act(conversationAction('mode', { mode: event.target.value }), '档位已切换。')}>
                    {Object.entries(modeLabels).map(([value, label]) => (
                      <option key={value} value={value}>{label}</option>
                    ))}
                  </select>
                  {selected.ownerTakeover ? (
                    <Button variant="quiet" busy={busy} onClick={() => act(
                      conversationAction('takeover', { ownerTakeover: false }), '已交还 agent。',
                    )}>交还 agent</Button>
                  ) : (
                    <Button variant="quiet" busy={busy} onClick={() => act(
                      conversationAction('takeover', { ownerTakeover: true }), '已接管，agent 旁观。',
                    )}>接管</Button>
                  )}
                  <Button variant="quiet" busy={busy} icon={X} onClick={() => act(
                    conversationAction('close', {}), '对话已关闭。',
                  )}>关闭</Button>
                  <Button variant="quiet" busy={busy} icon={Ban} onClick={() => act(
                    conversationAction('block', {}), '已拉黑该访客。',
                  )}>拉黑</Button>
                  <Button variant="quiet" busy={busy} onClick={() => act(
                    conversationAction('revoke-token', {}), '访客令牌已撤销。',
                  )}>撤销令牌</Button>
                </div>
                <div className="public-chat-reply">
                  <textarea rows={3} value={reply} placeholder="以主人身份回复（发送后 agent 退旁观）"
                    onChange={(event) => setReply(event.target.value)} />
                  <Button busy={busy} icon={Send} disabled={!reply.trim()} onClick={() => act(async () => {
                    await conversationAction('messages', { message: reply, purpose: 'info' })();
                    setReply('');
                  }, '已发送，你已接管本对话。')}>发送</Button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </>
  );
}
