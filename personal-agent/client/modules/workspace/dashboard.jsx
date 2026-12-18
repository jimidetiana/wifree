import { ArrowRight, Bot, Cable, CalendarClock, Clock3, MessageCircle, Plus, Radio, Workflow } from 'lucide-react';
import { PersonalShortcuts } from '../personal/index.js';
import { Button, EmptyState, IconButton, Mark, RowButton, Status, dateLabel } from '../core/index.js';

function WorkflowArt() {
  return (
    <div className="workflow-art" aria-hidden="true">
      <div className="art-grid" />
      <span className="art-wire wire-a" /><span className="art-wire wire-b" />
      <span className="art-wire wire-c" /><span className="art-wire wire-d" />
      <span className="art-pin pin-a" /><span className="art-pin pin-b" /><span className="art-pin pin-c" />
      <span className="art-node node-api"><Cable size={22} /></span>
      <span className="art-node node-agent"><Bot size={34} /></span>
      <span className="art-node node-schedule"><CalendarClock size={21} /></span>
      <span className="art-node node-notify"><Radio size={17} /></span>
    </div>
  );
}

export function Dashboard({ state, navigate, edit, openRun }) {
  const upcoming = state.schedules.filter((task) => task.enabled && task.nextAt != null)
    .sort((a, b) => a.nextAt - b.nextAt).slice(0, 4);
  const stats = [
    { label: 'API 连接', value: state.providers.length, icon: Cable, tone: 'green', route: 'connections' },
    { label: '自定义 Agent', value: state.agents.length, icon: Bot, tone: 'lavender', route: 'agents' },
    { label: '已启用任务', value: state.schedules.filter((task) => task.enabled).length, icon: CalendarClock, tone: 'peach', route: 'schedules' },
  ];

  return (
    <div className="overview">
      <section className="hero">
        <WorkflowArt />
        <div className="hero-content">
          <h1>本地 AI 工作台</h1>
          <p>接入你的模型，创建 Agent，让重复工作按计划运行。</p>
          <div className="hero-actions">
            <Button icon={MessageCircle} variant="accent" onClick={() => navigate('chat')}>开始对话</Button>
            <Button icon={Plus} variant="hero" onClick={() => edit('provider')}>接入 API</Button>
            <Button icon={ArrowRight} variant="hero" onClick={() => edit('agent')}>创建 Agent</Button>
          </div>
        </div>
      </section>

      <div className="stats">
        {stats.map(({ label, value, icon, tone, route }) => (
          <button className="stat-card" key={route} onClick={() => navigate(route)}>
            <Mark icon={icon} tone={tone} />
            <span className="stat-value"><span>{label}</span><strong>{value}</strong></span>
            <ArrowRight size={17} className="stat-arrow" />
          </button>
        ))}
      </div>

      <section className="personal-overview" aria-labelledby="personal-heading">
        <h2 id="personal-heading">个人管理</h2>
        <PersonalShortcuts counts={state.personalCounts} />
      </section>

      <div className="dashboard-panels">
        <section className="panel">
          <div className="panel-heading">
            <div><h2>最近运行</h2><p>查看 Agent 的执行状态和结果。</p></div>
            {state.runs.length > 0 && <Workflow aria-hidden="true" size={21} className="panel-icon" />}
          </div>
          {state.runs.length ? (
            <div className="activity-list">
              {state.runs.slice(0, 6).map((run) => (
                <RowButton key={run.id} onClick={() => openRun(run.id)}>
                  <Mark icon={run.source === 'manual' ? Bot : CalendarClock} tone="neutral" size={17} className="mark-small" />
                  <span className="row-text"><strong>{run.scheduleName || run.agentName}</strong><small>{dateLabel(run.createdAt)} · {run.source === 'manual' ? '手动运行' : '定时任务'}</small></span>
                  <Status value={run.status} />
                </RowButton>
              ))}
            </div>
          ) : (
            <EmptyState compact icon={Workflow} title="还没有运行记录" description="执行一次 Agent 后，结果会显示在这里。">
              <Button variant="quiet" icon={ArrowRight} onClick={() => navigate('agents')}>查看 Agent</Button>
            </EmptyState>
          )}
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div><h2>即将运行</h2><p>按本机时间显示执行计划。</p></div>
            {upcoming.length > 0 && <IconButton icon={ArrowRight} label="查看定时任务" onClick={() => navigate('schedules')} />}
          </div>
          {upcoming.length ? (
            <div className="activity-list">
              {upcoming.map((task) => (
                <RowButton key={task.id} onClick={() => edit('schedule', task)}>
                  <Mark icon={CalendarClock} tone="peach" size={17} className="mark-small" />
                  <span className="row-text"><strong>{task.name}</strong><small>{dateLabel(task.nextAt)}</small></span>
                </RowButton>
              ))}
            </div>
          ) : (
            <EmptyState compact icon={Clock3} title="暂无待运行任务" description="创建定时任务，让 Agent 自动执行。">
              <Button variant="quiet" icon={Plus} onClick={() => edit('schedule')}>创建任务</Button>
            </EmptyState>
          )}
        </section>
      </div>
    </div>
  );
}
