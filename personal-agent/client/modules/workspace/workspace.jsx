import { useEffect, useRef, useState } from 'react';
import { Award, Bot, Cable, CalendarClock, ChevronRight, ClipboardList, Copy, HandHelping, Package, Pencil, Plus, RotateCcw, Search, Send, Terminal } from 'lucide-react';
import { exchangeCommand } from '@wifree/shared/exchange.js';
import { personalModules, personalPublications, publicationMessage } from '@wifree/shared/personal.js';
import { api } from '../core/index.js';
import { useAction } from '../core/index.js';
import { PersonalEditor } from '../personal/index.js';
import { AgentMark, Button, EmptyState, IconButton, Modal, Notice, PageHeader, Status, dateLabel, timingLabel } from '../core/index.js';
import { renderMarkdown } from './markdown.js';

const draftIcons = { needs: ClipboardList, services: HandHelping, products: Package, skills: Award };

export function ChatPage({ agents, providers, schedules, agent, edit, refresh, flash, navigate, openPublication, exchangeEnabled }) {
  return (
    <div className="chat-page">
      <PageHeader title="今天想做点什么？" description="我是你的伙伴和助理。说一件事，我们一起办；办不了的，我帮你发进池子找人。">
        {agent && <>
          <select className="chat-agent-select" aria-label="选择对话 Agent" value={agent.id} onChange={(event) => navigate('chat/' + event.target.value)}>
            {agents.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
          </select>
          <Button variant="quiet" icon={Pencil} onClick={() => edit('agent', agent)}>编辑个人 AI</Button>
        </>}
      </PageHeader>
      {agent ? <AgentWorkspace key={agent.id} agent={agent}
        provider={providers.find((item) => item.id === agent.providerId)}
        schedules={schedules.filter((item) => item.agentId === agent.id)}
        edit={edit} refresh={refresh} flash={flash} openPublication={openPublication} exchangeEnabled={exchangeEnabled} />
        : <section className="panel">
          <EmptyState icon={Bot} title="还没有个人 AI" description="创建个人 AI 并连接模型后即可开始对话。">
            <Button icon={Plus} onClick={() => edit('agent')}>新建个人 AI</Button>
          </EmptyState>
        </section>}
    </div>
  );
}

function AgentWorkspace({ agent, provider, schedules, edit, refresh, flash, openPublication, exchangeEnabled }) {
  const [runs, setRuns] = useState([]);
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [review, setReview] = useState(null);
  const { busy: drafting, feedback: draftFeedback, perform: performDraft } = useAction();
  const scrollArea = useRef(null);
  const historyVersion = useRef(0);
  const manual = runs.filter((run) => run.source === 'manual');
  const publishedDrafts = new Set(manual.filter(({ chatAction }) => chatAction?.published && chatAction.draft)
    .map(({ chatAction }) => chatAction.draft.id));
  const latest = manual.at(-1);
  const running = latest?.status === 'running';
  const isExchange = (message) => exchangeEnabled && exchangeCommand(message);
  const canSend = (message) => Boolean(provider || isExchange(message));
  const lastCompleted = manual.findLast((run) => run.status === 'succeeded' && !isExchange(run.prompt));
  const canDraft = Boolean(provider && lastCompleted && !sending && !running);

  useEffect(() => {
    const controller = new AbortController();
    let done = false;
    async function poll() {
      const version = ++historyVersion.current;
      try {
        const result = await api('agents/' + agent.id + '/runs', { signal: controller.signal });
        if (!done && version === historyVersion.current) setRuns(result);
      } catch (failure) {
        if (!done && failure.name !== 'AbortError') setError(failure.message);
      }
    }
    void poll();
    const timer = setInterval(poll, 1800);
    return () => {
      done = true;
      clearInterval(timer);
      controller.abort();
    };
  }, [agent.id]);

  useEffect(() => {
    if (scrollArea.current) scrollArea.current.scrollTop = scrollArea.current.scrollHeight;
  }, [latest?.id, latest?.status]);

  async function send(message, clearComposer = false) {
    if (!message.trim() || !canSend(message) || running || sending) return;
    setError('');
    setSending(true);
    try {
      const run = await api('agents/' + agent.id + '/run', { method: 'POST', body: { prompt: message, chat: true } });
      historyVersion.current += 1;
      setRuns((current) => current.some(({ id }) => id === run.id) ? current : [...current, run]);
      if (clearComposer) setPrompt((current) => current === message ? '' : current);
      void refresh();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setSending(false);
    }
  }

  function draftItem(kind) {
    if (!canDraft || drafting) return;
    void performDraft(kind, async () => {
      const draft = await api('agents/' + agent.id + '/drafts/' + kind, {
        method: 'POST', body: { throughRunId: lastCompleted.id },
      });
      setReview({ kind, draft });
    });
  }

  return (
    <>
      <div className="chat-workspace">
        <section className="panel chat-panel">
          <div className="panel-heading chat-heading">
            <div className="chat-identity"><AgentMark small /><div><h2>{agent.name}</h2><p>{provider ? provider.model || provider.name : '待配置模型'}</p></div></div>
            {running && <Status value="running" />}
          </div>
          <div className="chat-scroll" ref={scrollArea} aria-live="polite">
            {manual.length ? manual.map((run) => (
              <div className="chat-turn" key={run.id}>
                <div className="user-message">{run.prompt}</div>
                <div className="agent-message">
                  <AgentMark small />
                  <div>
                    <div className="message-byline"><strong>{agent.name}</strong><time>{dateLabel(run.createdAt)}</time></div>
                    {run.status === 'running' ? <p className="muted">{isExchange(run.prompt) ? '正在处理对接请求…' : '正在等待模型响应…'}</p>
                      : run.error ? <Notice message={run.error} /> : <div className="text-output">{renderMarkdown(run.output)}</div>}
                    {run.id === latest?.id && run.status === 'failed' && canSend(run.prompt) && (
                      <Button className="chat-turn-action" icon={RotateCcw} variant="secondary" disabled={sending}
                        onClick={() => void send(run.prompt)}>重试</Button>
                    )}
                    {run.id === latest?.id && run.chatAction?.choices && (
                      <div className="chat-choices" role="group" aria-label="已登记条目">
                        {run.chatAction.choices.map(({ id, title, category }, index) => (
                          <Button key={id} variant="secondary" disabled={!provider || sending}
                            onClick={() => void send(String(index + 1))}>
                            {index + 1}. {title}{category && ' · ' + category}
                          </Button>
                        ))}
                      </div>
                    )}
                    {run.id === latest?.id && run.chatAction?.selectedId && !run.chatAction.published && (
                      <Button className="chat-turn-action" icon={Send} variant="secondary" disabled={!provider || sending}
                        onClick={() => void send('确认发布')}>确认发布</Button>
                    )}
                    {run.chatAction?.publicationId && (
                      <Button className="chat-turn-action" icon={Search} variant="secondary"
                        onClick={() => openPublication(run.chatAction.publicationId)}>查询状态</Button>
                    )}
                    {run.chatAction?.draft && !publishedDrafts.has(run.chatAction.draft.id) && (
                      <Button className="chat-turn-action" icon={draftIcons[run.chatAction.kind]} variant="secondary"
                        onClick={() => setReview(run.chatAction)}>
                        查看{personalModules[run.chatAction.kind].singular}草稿
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            )) : (
              <EmptyState compact icon={Bot} title="开始对话" description={provider
                ? '可以直接说「帮我发布服务」或「帮我上架商品」。'
                : exchangeEnabled ? '输入「查找发布」开始对接。' : '为这个 Agent 选择一个 API 连接。'}>
                {!provider && <Button variant="secondary" icon={Cable} onClick={() => edit('agent', agent)}>选择 API 连接</Button>}
              </EmptyState>
            )}
          </div>
          <form className="composer" onSubmit={(event) => {
            event.preventDefault();
            void send(prompt, true);
          }}>
            <Notice {...draftFeedback} />
            <Notice message={error} />
            <div className="chat-tools" role="group" aria-label="从对话生成草稿">
              {Object.entries(personalPublications).map(([kind, { action }]) => (
                <Button icon={draftIcons[kind]} variant="secondary" key={kind} busy={drafting === kind}
                  disabled={!canDraft || Boolean(drafting)} onClick={() => draftItem(kind)}>
                  {drafting === kind ? '正在生成…' : action}
                </Button>
              ))}
            </div>
            <div className="composer-box">
              <textarea
                aria-label="发送给 Agent 的消息" placeholder={provider ? '给 Agent 发消息…' : exchangeEnabled ? '输入对接指令…' : '配置 API 连接后可发送消息'}
                rows="2" value={prompt} disabled={!provider && !exchangeEnabled} maxLength={40000} onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                    event.preventDefault();
                    event.currentTarget.form.requestSubmit();
                  }
                }}
              />
              <Button type="submit" icon={Send} busy={sending} disabled={!canSend(prompt) || !prompt.trim() || running}>发送</Button>
            </div>
          </form>
        </section>
        <details className="workspace-context form-disclosure">
          <summary>模型与任务</summary>
          {agent.description && <p className="muted">{agent.description}</p>}
          <div className="workspace-side">
          <section className="panel side-panel">
            <div className="side-heading"><Cable size={17} /><h2>API 连接</h2></div>
            <p>{provider?.name || '未选择连接'}</p>
            {provider?.model && <code>{provider.model}</code>}
          </section>
          {agent.systemPrompt && (
            <section className="panel side-panel">
              <div className="side-heading"><Terminal size={17} /><h2>系统提示词</h2></div>
              <p className="prompt-preview">{agent.systemPrompt}</p>
            </section>
          )}
          <section className="panel side-panel">
            <div className="side-heading"><CalendarClock size={17} /><h2>定时任务</h2></div>
            {schedules.length ? schedules.map((schedule) => (
              <button type="button" key={schedule.id} className="side-row" onClick={() => edit('schedule', schedule)}>
                <span><strong>{schedule.name}</strong><small>{timingLabel(schedule.timing)}</small></span><ChevronRight size={16} />
              </button>
            )) : <p>暂无关联任务</p>}
            <Button variant="quiet" icon={CalendarClock} onClick={() => edit('schedule', null, agent.id)}>新建任务</Button>
          </section>
          </div>
        </details>
      </div>
      {review && <PersonalEditor kind={review.kind} publicationDraft={review.draft} key={review.draft.id}
        onClose={() => setReview(null)} onSaved={(result) => {
          setReview(null);
          void refresh();
          flash(publicationMessage(review.kind, result));
          openPublication(result.publicationId);
        }} />}
    </>
  );
}

export function RunDialog({ id, onClose }) {
  const [run, setRun] = useState(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function load() {
      try {
        const result = await api('runs/' + id, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setRun(result);
        if (result.status === 'running') timer = setTimeout(load, 1500);
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure.message);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(run.output);
      setCopied(true);
    } catch {
      setError('无法复制，仍可以选中文本。');
    }
  }

  return (
    <Modal title={run?.scheduleName || run?.agentName || '运行详情'} description={run && dateLabel(run.createdAt)} onClose={onClose} wide>
      <div className="dialog-body run-details">
        <Notice message={error} />
        {run ? (
          <>
            <div className="run-detail-heading"><Status value={run.status} /><span>{run.source === 'manual' ? '手动运行' : '定时任务'}</span></div>
            <h3>指令</h3><div className="text-output output-box">{run.prompt}</div>
            <div className="output-heading"><h3>执行结果</h3>{run.output && <IconButton icon={Copy} label={copied ? '已复制' : '复制结果'} onClick={copy} />}</div>
            {run.error ? <Notice message={run.error} />
              : <div className="text-output output-box">{run.output != null ? renderMarkdown(run.output) : '正在等待模型响应…'}</div>}
          </>
        ) : !error && <p className="muted">正在读取运行记录…</p>}
      </div>
    </Modal>
  );
}
