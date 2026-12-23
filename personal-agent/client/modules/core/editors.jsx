import { useRef, useState } from 'react';
import { Bell, ChevronDown, FlaskConical, Save, Send, Trash2 } from 'lucide-react';
import { openAiReasoningEfforts, providerTimeout } from '../../../shared/providers.js';
import { api, save } from './api.js';
import { Button, Field, Modal, Notice, Switch, days, formats } from './ui.jsx';

const compatiblePresets = {
  OpenAI: { endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
  DeepSeek: { endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat' },
  Ollama: { endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: '' },
  'LM Studio': { endpoint: 'http://127.0.0.1:1234/v1/chat/completions', model: '' },
  OpenRouter: { endpoint: 'https://openrouter.ai/api/v1/chat/completions', model: '' },
};

const providerDefaults = {
  openai: compatiblePresets.OpenAI,
  anthropic: { endpoint: 'https://api.anthropic.com/v1/messages', model: '' },
  gemini: { endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/{{model}}:generateContent', model: '' },
  custom: { endpoint: '', model: '' },
};

const defaultBody = JSON.stringify({ model: '{{model}}', prompt: '{{prompt}}' }, null, 2);
const reasoningLabels = { none: '关闭思考', low: '低', medium: '中', high: '高' };

export function useAction() {
  const [busy, setBusy] = useState(null);
  const [feedback, setFeedback] = useState(null);
  async function perform(kind, action) {
    setBusy(kind);
    setFeedback(null);
    try {
      await action();
    } catch (error) {
      setFeedback({ message: error.message });
    } finally {
      setBusy(null);
    }
  }
  return { busy, feedback, setFeedback, perform };
}

export function EditorFooter({ onClose, busy, children, label, icon = Save }) {
  return (
    <div className="dialog-footer">
      <div className="footer-secondary">{children}</div>
      <Button variant="quiet" onClick={onClose}>取消</Button>
      <Button type="submit" icon={icon} busy={busy === 'save'} disabled={Boolean(busy)}>{label}</Button>
    </div>
  );
}

export function ProviderEditor({ item, onClose, onSaved }) {
  const [draft, setDraft] = useState(() => ({
    format: 'openai',
    name: '',
    method: 'POST',
    timeoutSeconds: providerTimeout.defaultSeconds,
    reasoningEffort: '',
    ...providerDefaults.openai,
    ...item,
    body: item?.format === 'custom' ? item.body : defaultBody,
    responsePath: item?.responsePath || '',
    headers: item && Object.keys(item.headers).length ? JSON.stringify(item.headers, null, 2) : '',
    apiKey: '',
    clearKey: false,
  }));
  const form = useRef(null);
  const { busy, feedback, setFeedback, perform } = useAction();
  const custom = draft.format === 'custom';

  function update(fields) {
    setFeedback(null);
    setDraft((current) => ({ ...current, ...fields }));
  }

  function choosePreset(name) {
    if (compatiblePresets[name]) update({ ...compatiblePresets[name], name: draft.name || name, apiKey: '', clearKey: false, reasoningEffort: '' });
  }

  function submit(event) {
    event.preventDefault();
    void perform('save', async () => onSaved(await save('providers', draft, item?.id)));
  }

  function test() {
    if (!form.current.reportValidity()) return;
    void perform('test', async () => {
      const result = await api('providers/test', { method: 'POST', body: draft });
      setFeedback({ success: true, message: '连接成功 · ' + result.output });
    });
  }

  let retainsKey = false;
  try {
    retainsKey = Boolean(item?.hasKey) && item.format === draft.format
      && new URL(item.endpoint).origin === new URL(draft.endpoint).origin;
  } catch {
    retainsKey = false;
  }

  return (
    <Modal title={item ? '编辑 API 连接' : '添加 API 连接'} description="API 密钥保存在本机，发起请求时发送给对应的服务。" onClose={onClose} wide>
      <form ref={form} onSubmit={submit}>
        <div className="dialog-body fields">
          <div className="field">
            <span className="field-label" id="format-label">接口格式</span>
            <div className="format-grid" role="group" aria-labelledby="format-label">
              {Object.entries(formats).map(([format, { name, icon: Icon }]) => (
                <button
                  type="button" key={format} className={'format-option' + (draft.format === format ? ' selected' : '')}
                  aria-pressed={draft.format === format} onClick={() => {
                    if (draft.format !== format) update({
                      format, ...providerDefaults[format], apiKey: '', clearKey: false, headers: '', method: 'POST', reasoningEffort: '',
                    });
                  }}
                ><Icon size={18} />{name}</button>
              ))}
            </div>
          </div>
          <div className={draft.format === 'openai' ? 'field-grid preset-grid' : 'field-grid'}>
            <Field label="连接名称">
              <input required autoFocus maxLength={80} placeholder="例如 我的 DeepSeek" value={draft.name} onChange={(event) => update({ name: event.target.value })} />
            </Field>
            {draft.format === 'openai' && (
              <Field label="服务预设">
                <select value={Object.keys(compatiblePresets).find((name) => compatiblePresets[name].endpoint === draft.endpoint) ?? ''} onChange={(event) => choosePreset(event.target.value)}>
                  <option value="">自定义地址</option>
                  {Object.keys(compatiblePresets).map((name) => <option key={name}>{name}</option>)}
                </select>
              </Field>
            )}
            {draft.format !== 'openai' && (
              <Field label={'模型 ID' + (custom ? '（可选）' : '')}>
                <input required={!custom} maxLength={180} placeholder="服务提供的模型标识" value={draft.model} onChange={(event) => update({ model: event.target.value })} />
              </Field>
            )}
          </div>
          <Field label="API 地址" hint={custom ? '可在路径或查询参数使用模板变量。' : '填写完整请求端点。'}>
            <input required maxLength={3500} placeholder="https://api.example.com/v1/chat/completions" spellCheck={false} value={draft.endpoint} onChange={(event) => update({ endpoint: event.target.value })} />
          </Field>
          <div className={draft.format === 'openai' ? 'field-grid' : 'fields'}>
            {draft.format === 'openai' && (
              <Field label="模型 ID">
                <input required maxLength={180} placeholder="例如 deepseek-chat" value={draft.model} onChange={(event) => update({ model: event.target.value })} />
              </Field>
            )}
            <Field label="API 密钥（可选）">
              <input type="password" autoComplete="new-password" maxLength={8000}
                placeholder={retainsKey ? '已保存，留空保留' : '填入服务提供的密钥'}
                value={draft.apiKey} disabled={draft.clearKey} onChange={(event) => update({ apiKey: event.target.value })} />
            </Field>
          </div>
          {retainsKey && (
            <label className="checkbox-label"><input type="checkbox" checked={draft.clearKey} onChange={(event) => update({ clearKey: event.target.checked, apiKey: '' })} />清除已保存的密钥</label>
          )}
          <div className="field-grid">
            <Field label="请求超时（秒）">
              <input required type="number" min={providerTimeout.minSeconds} max={providerTimeout.maxSeconds}
                value={draft.timeoutSeconds} onChange={({ target }) => update({ timeoutSeconds: target.value ? target.valueAsNumber : '' })} />
            </Field>
            {draft.format === 'openai' && (
              <Field label="推理强度" hint="接口支持 reasoning_effort 时可调整。">
                <select value={draft.reasoningEffort} onChange={(event) => update({ reasoningEffort: event.target.value })}>
                  <option value="">服务默认</option>
                  {openAiReasoningEfforts.map((effort) => <option key={effort} value={effort}>{reasoningLabels[effort]}</option>)}
                </select>
              </Field>
            )}
          </div>
          {custom && (
            <>
              <div className="field-grid">
                <Field label="HTTP 方法">
                  <select value={draft.method} onChange={(event) => update({ method: event.target.value })}>
                    {['POST', 'GET', 'PUT', 'PATCH', 'DELETE'].map((method) => <option key={method}>{method}</option>)}
                  </select>
                </Field>
                <Field label="响应路径（可选）">
                  <input maxLength={250} value={draft.responsePath} placeholder="例如 data.text" onChange={(event) => update({ responsePath: event.target.value })} />
                </Field>
              </div>
              {draft.method !== 'GET' && (
                <Field label="JSON 请求体" hint="把变量写在引号内，例如 {{prompt}} 或 {{messages}}。">
                  <textarea className="code-input" rows={5} maxLength={60000} spellCheck={false} value={draft.body} onChange={(event) => update({ body: event.target.value })} />
                </Field>
              )}
            </>
          )}
          <details className="disclosure" open={draft.headers ? true : undefined}>
            <summary>自定义请求头 <ChevronDown size={16} /></summary>
            <Field label="请求头 JSON" hint={custom ? '可使用 {{apiKey}}、{{model}}、{{prompt}}、{{system}}、{{messages}} 和 {{temperature}}。' : '以 JSON 对象填写需要附加或覆盖的请求头。'}>
              <textarea rows={3} className="code-input" maxLength={16000} spellCheck={false}
                placeholder={'{"X-API-Key": "{{apiKey}}"}'} value={draft.headers} onChange={(event) => update({ headers: event.target.value })} />
            </Field>
          </details>
          <Notice {...feedback} />
        </div>
        <EditorFooter onClose={onClose} busy={busy} label="保存连接">
          <Button variant="secondary" icon={FlaskConical} busy={busy === 'test'} disabled={Boolean(busy)} onClick={test}>测试连接</Button>
        </EditorFooter>
      </form>
    </Modal>
  );
}

export function AgentEditor({ item, providers, onClose, onSaved }) {
  const [draft, setDraft] = useState({
    name: '', description: '', systemPrompt: '', temperature: null, providerId: providers[0]?.id ?? '', ...item,
  });
  const { busy, feedback, perform } = useAction();
  const update = (field, value) => setDraft((current) => ({ ...current, [field]: value }));
  return (
    <Modal title={item ? '编辑 Agent' : '新建 Agent'} description="选择连接，并用系统提示词设定角色和输出方式。" onClose={onClose}>
      <form onSubmit={(event) => {
        event.preventDefault();
        void perform('save', async () => onSaved(await save('agents', draft, item?.id)));
      }}>
        <div className="dialog-body fields">
          <Field label="Agent 名称">
            <input required autoFocus maxLength={80} value={draft.name} placeholder="例如 每日简报助手" onChange={(event) => update('name', event.target.value)} />
          </Field>
          <Field label="简介（可选）">
            <input maxLength={280} value={draft.description} placeholder="它可以帮你做什么？" onChange={(event) => update('description', event.target.value)} />
          </Field>
          <Field label="API 连接" hint={!providers.length ? '你可以先保存 Agent，再从 API 接入页添加连接。' : undefined}>
            <select value={draft.providerId || ''} onChange={(event) => update('providerId', event.target.value)}>
              <option value="">稍后选择</option>
              {providers.map((provider) => <option value={provider.id} key={provider.id}>{provider.name}{provider.model && ' · ' + provider.model}</option>)}
            </select>
          </Field>
          <Field label="补充设定（可选）" hint="工作站已内置个人 AI 助手默认提示词（角色、池子、店铺、隐私规则），这里写的内容会叠加在它之后。">
            <textarea rows={5} maxLength={30000} value={draft.systemPrompt} placeholder="例如：称呼我为老板；回复尽量短。"
              onChange={(event) => update('systemPrompt', event.target.value)} />
          </Field>
          <details className="disclosure">
            <summary>生成参数 <ChevronDown size={16} /></summary>
            <Field label="温度（可选）" hint="留空时使用模型的默认设置。">
              <input type="number" min="0" max="1" step="0.01" placeholder="模型默认" value={draft.temperature ?? ''}
                onChange={(event) => update('temperature', event.target.value === '' ? null : Number(event.target.value))} />
            </Field>
          </details>
          <Notice {...feedback} />
        </div>
        <EditorFooter onClose={onClose} busy={busy} label="保存 Agent" />
      </form>
    </Modal>
  );
}

function localDateValue(timestamp) {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  return new Date(timestamp - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function ScheduleEditor({ item, selectedAgentId, agents, onClose, onSaved }) {
  const suggested = agents.find((agent) => agent.id === selectedAgentId)
    || agents.find((agent) => agent.providerId)
    || agents[0];
  const [draft, setDraft] = useState({
    name: '', prompt: '', agentId: suggested?.id || '', enabled: Boolean(suggested?.providerId), notify: true,
    ...item,
  });
  const [timing, setTiming] = useState({ type: 'daily', at: null, minutes: 60, day: 1, time: '09:00', ...item?.timing });
  const { busy, feedback, perform } = useAction();
  const update = (field, value) => setDraft((current) => ({ ...current, [field]: value }));
  const updateTiming = (field, value) => setTiming((current) => ({ ...current, [field]: value }));
  return (
    <Modal title={item ? '编辑定时任务' : '新建定时任务'} description="任务会在本机服务运行时自动执行。" onClose={onClose}>
      <form onSubmit={(event) => {
        event.preventDefault();
        void perform('save', async () => onSaved(await save('schedules', { ...draft, timing }, item?.id)));
      }}>
        <div className="dialog-body fields">
          <Field label="任务名称">
            <input required autoFocus maxLength={80} value={draft.name} placeholder="例如 每日工作回顾" onChange={(event) => update('name', event.target.value)} />
          </Field>
          <Field label="执行 Agent">
            <select required value={draft.agentId || ''} onChange={(event) => update('agentId', event.target.value)}>
              <option value="">选择 Agent</option>
              {agents.map((agent) => <option value={agent.id} key={agent.id}>{agent.name}{!agent.providerId && '（待连接 API）'}</option>)}
            </select>
          </Field>
          <Field label="任务指令">
            <textarea required rows={3} maxLength={40000} value={draft.prompt} placeholder="填写每次运行时发给 Agent 的指令。" onChange={(event) => update('prompt', event.target.value)} />
          </Field>
          <div className="field-grid">
            <Field label="执行频率">
              <select value={timing.type} onChange={(event) => updateTiming('type', event.target.value)}>
                <option value="once">仅一次</option><option value="daily">每天</option>
                <option value="weekly">每周</option><option value="interval">固定间隔</option>
              </select>
            </Field>
            {timing.type === 'once' && (
              <Field label="运行日期和时间"><input required type="datetime-local" value={localDateValue(timing.at)}
                onChange={(event) => updateTiming('at', event.target.value ? new Date(event.target.value).getTime() : null)} /></Field>
            )}
            {timing.type === 'interval' && (
              <Field label="间隔分钟数"><input required type="number" min="1" max="10080" value={timing.minutes}
                onChange={(event) => updateTiming('minutes', event.target.value === '' ? '' : Number(event.target.value))} /></Field>
            )}
            {(timing.type === 'daily' || timing.type === 'weekly') && (
              <Field label="运行时间"><input required type="time" value={timing.time}
                onChange={(event) => updateTiming('time', event.target.value)} /></Field>
            )}
            {timing.type === 'weekly' && <Field label="星期几"><select value={timing.day}
              onChange={(event) => updateTiming('day', Number(event.target.value))}>
              {days.map((day, index) => <option key={day} value={index}>{day}</option>)}
            </select></Field>}
          </div>
          <div className="setting-row">
            <div><strong>启用计划</strong><p>按设定频率自动运行。</p></div>
            <Switch label="启用计划" checked={draft.enabled} onChange={(value) => update('enabled', value)} />
          </div>
          <div className="setting-row">
            <div><strong>运行后通知</strong><p>完成或失败时，把结果发送到消息中心和已启用的推送渠道。</p></div>
            <Switch label="运行后通知" checked={draft.notify} onChange={(value) => update('notify', value)} />
          </div>
          <Notice {...feedback} />
        </div>
        <EditorFooter onClose={onClose} busy={busy} label="保存任务" />
      </form>
    </Modal>
  );
}

const webhookChannels = {
  generic: { name: '通用 Webhook', placeholder: 'https://example.com/webhook', hint: '以 JSON 发送 title、message、runId 和 status。' },
  wecom: { name: '企业微信', placeholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…', hint: '填写群机器人的 Webhook 地址。' },
  feishu: { name: '飞书', placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/…', hint: '填写接收文本消息的机器人 Webhook 地址。' },
  telegram: { name: 'Telegram', placeholder: 'https://api.telegram.org/bot…/sendMessage', hint: '填写机器人的 sendMessage 地址，以及目标会话的 Chat ID。' },
};

export function NotificationEditor({ settings, desktop, changeDesktop, onClose, onSaved }) {
  const [draft, setDraft] = useState({ url: '', clearUrl: false, ...settings });
  const { busy, feedback, setFeedback, perform } = useAction();
  const update = (field, value) => setDraft((current) => ({ ...current, [field]: value }));
  const channel = webhookChannels[draft.channel];
  const retainsUrl = settings.hasUrl && settings.channel === draft.channel;
  const changed = draft.enabled !== settings.enabled || draft.channel !== settings.channel
    || draft.chatId !== settings.chatId || Boolean(draft.url.trim()) || draft.clearUrl;
  return (
    <Modal title="通知设置" description="配置定时结果的接收方式。" onClose={onClose}>
      <form onSubmit={(event) => {
        event.preventDefault();
        void perform('save', async () => {
          await api('settings/notifications', { method: 'PUT', body: draft });
          await onSaved();
        });
      }}>
        <div className="dialog-body fields">
          <div className="setting-row">
            <div><strong>浏览器通知</strong><p>工作台页面打开时，显示系统通知。</p></div>
            <Switch label="浏览器通知" checked={desktop} onChange={(value) => void perform('desktop', () => changeDesktop(value))} />
          </div>
          <div className="setting-row">
            <div><strong>Webhook 推送</strong><p>本地服务运行时，即使关闭网页也能收到消息。</p></div>
            <Switch label="Webhook 推送" checked={draft.enabled} onChange={(value) => update('enabled', value)} />
          </div>
          <Field label="推送渠道">
            <select value={draft.channel} onChange={(event) => setDraft((current) => ({
              ...current, channel: event.target.value, url: '', clearUrl: false,
              chatId: settings.channel === event.target.value ? settings.chatId : '',
            }))}>
              {Object.entries(webhookChannels).map(([key, option]) => <option key={key} value={key}>{option.name}</option>)}
            </select>
          </Field>
          <Field label="Webhook 地址" hint={channel.hint}>
            <input type="password" autoComplete="new-password" maxLength={5000} value={draft.url}
              disabled={draft.clearUrl} required={draft.enabled && !retainsUrl}
              placeholder={retainsUrl ? '已保存，留空保留' : channel.placeholder} onChange={(event) => update('url', event.target.value)} />
          </Field>
          {retainsUrl && (
            <label className="checkbox-label"><input type="checkbox" checked={draft.clearUrl} disabled={draft.enabled}
              onChange={(event) => setDraft((current) => ({ ...current, clearUrl: event.target.checked, url: '' }))} />清除已保存的地址</label>
          )}
          {draft.channel === 'telegram' && <Field label="Chat ID">
            <input required={draft.enabled} maxLength={180} value={draft.chatId} onChange={(event) => update('chatId', event.target.value)} />
          </Field>}
          <Notice {...feedback} />
        </div>
        <EditorFooter onClose={onClose} busy={busy} label="保存设置">
          <Button icon={Send} variant="secondary" busy={busy === 'test'} disabled={!settings.enabled || changed || Boolean(busy)}
            onClick={() => void perform('test', async () => {
              await api('settings/notifications/test', { method: 'POST', body: {} });
              setFeedback({ success: true, message: '测试消息已发送。' });
            })}>测试推送</Button>
        </EditorFooter>
      </form>
    </Modal>
  );
}

const deletion = {
  provider: { resource: 'providers', label: 'API 连接', impact: '使用此连接的 Agent 将解除关联，对应的定时任务会停用。' },
  agent: { resource: 'agents', label: 'Agent', impact: '关联任务会停用，已完成的运行记录仍可查看。' },
  schedule: { resource: 'schedules', label: '定时任务', impact: '删除后将取消后续执行。' },
};

export function DeleteEditor({ kind, item, onClose, onSaved, definition = deletion[kind] }) {
  const { busy, feedback, perform } = useAction();
  const { resource, label, impact = '' } = definition;
  return (
    <Modal title={'删除' + label} onClose={onClose}>
      <div className="dialog-body fields">
        <p className="confirm-text">确定删除「{item.name ?? item.title}」？{impact}</p>
        <Notice {...feedback} />
      </div>
      <div className="dialog-footer">
        <Button variant="quiet" onClick={onClose}>取消</Button>
        <Button icon={Trash2} variant="danger" busy={busy === 'delete'} onClick={() => void perform('delete', async () => {
          await api(resource + '/' + item.id, { method: 'DELETE' });
          await onSaved();
        })}>确认删除</Button>
      </div>
    </Modal>
  );
}
