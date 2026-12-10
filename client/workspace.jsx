import { useEffect, useRef, useState } from 'react';
import { Bot, Cable, CalendarClock, ChevronRight, ClipboardList, Copy, Pencil, Send, Terminal } from 'lucide-react';
import { api } from './api.js';
import { useAction } from './editors.jsx';
import { PersonalEditor } from './personal.jsx';
import { AgentMark, Button, EmptyState, IconButton, Modal, Notice, PageHeader, Status, dateLabel, timingLabel } from './ui.jsx';

export function AgentWorkspace({ agent, provider, schedules, edit, refresh, flash }) {
  const [runs, setRuns] = useState([]);
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [requirementDraft, setRequirementDraft] = useState(null);
  const { busy: drafting, feedback: draftFeedback, perform: performDraft } = useAction();
  const scrollArea = useRef(null);
  const historyVersion = useRef(0);
  const manual = runs.filter((run) => run.source === 'manual');
  const latest = manual.at(-1);
  const running = latest?.status === 'running';
  const lastCompleted = manual.findLast((run) => run.status === 'succeeded');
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

  async function submit(event) {
    event.preventDefault();
    if (!prompt.trim() || !provider || running || sending) return;
    setError('');
    setSending(true);
    try {
      const run = await api('agents/' + agent.id + '/run', { method: 'POST', body: { prompt } });
      historyVersion.current += 1;
      setRuns((current) => current.some(({ id }) => id === run.id) ? current : [...current, run]);
      setPrompt('');
      void refresh();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setSending(false);
    }
  }

  function draftRequirement() {
    if (!canDraft || drafting) return;
    void performDraft('draft', async () => {
      const draft = await api('agents/' + agent.id + '/requirements/draft', {
        method: 'POST', body: { throughRunId: lastCompleted.id },
      });
      setRequirementDraft(draft);
    });
  }

  return (
    <>
      <PageHeader title={agent.name} description={agent.description}>
        <Button variant="secondary" icon={Pencil} onClick={() => edit('agent', agent)}>编辑 Agent</Button>
      </PageHeader>
      <div className="workspace-grid">
        <section className="panel chat-panel">
          <div className="panel-heading chat-heading">
            <div className="chat-identity"><AgentMark small /><div><h2>对话</h2><p>{provider ? provider.model || provider.name : '待配置模型'}</p></div></div>
            <div className="chat-actions">
              {running && <Status value="running" />}
              <Button icon={ClipboardList} variant="secondary" busy={Boolean(drafting)} disabled={!canDraft} onClick={draftRequirement}>
                {drafting ? '正在梳理…' : '梳理需求'}
              </Button>
            </div>
          </div>
          <div className="chat-scroll" ref={scrollArea} aria-live="polite">
            {manual.length ? manual.map((run) => (
              <div className="chat-turn" key={run.id}>
                <div className="user-message">{run.prompt}</div>
                <div className="agent-message">
                  <AgentMark small />
                  <div>
                    <div className="message-byline"><strong>{agent.name}</strong><time>{dateLabel(run.createdAt)}</time></div>
                    {run.status === 'running' ? <p className="muted">正在等待模型响应…</p>
                      : run.error ? <Notice message={run.error} /> : <div className="text-output">{run.output}</div>}
                  </div>
                </div>
              </div>
            )) : (
              <EmptyState compact icon={Bot} title="开始对话" description={provider ? '与 Agent 对话后，可以将关键信息梳理成需求。' : '为这个 Agent 选择一个 API 连接。'}>
                {!provider && <Button variant="secondary" icon={Cable} onClick={() => edit('agent', agent)}>选择 API 连接</Button>}
              </EmptyState>
            )}
          </div>
          <form className="composer" onSubmit={submit}>
            <Notice {...draftFeedback} />
            <Notice message={error} />
            <div className="composer-box">
              <textarea
                aria-label="运行指令" placeholder={provider ? '输入运行指令…' : '配置 API 连接后可发送指令'}
                rows="2" value={prompt} disabled={!provider} maxLength={40000} onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                    event.preventDefault();
                    event.currentTarget.form.requestSubmit();
                  }
                }}
              />
              <Button type="submit" icon={Send} busy={sending} disabled={!provider || !prompt.trim() || running}>发送</Button>
            </div>
          </form>
        </section>
        <aside className="workspace-side">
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
        </aside>
      </div>
      {requirementDraft && <PersonalEditor kind="needs" requirementDraft={requirementDraft}
        onClose={() => setRequirementDraft(null)} onSaved={(result) => {
          setRequirementDraft(null);
          void refresh();
          flash(result.created ? '需求已保存并发布到后台。' : '需求已保存，后台已有同一版本。');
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
              : <div className="text-output output-box">{run.output ?? '正在等待模型响应…'}</div>}
          </>
        ) : !error && <p className="muted">正在读取运行记录…</p>}
      </div>
    </Modal>
  );
}
