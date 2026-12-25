// 需求协商线程视图：同一条需求下多分支一口价报价/比价/确认/成交（不还价；旧 counter 消息仅兼容显示）。
// 消息本体只在双方个人端，这里渲染本地副本；池中只有 conversation 信号。
import { useEffect, useState } from 'react';
import { Handshake } from 'lucide-react';
import { formatCents } from '@wifree/shared/personal.js';
import { api } from '../core/index.js';
import { Badge, Button, dateLabel, EmptyState, Notice } from '../core/index.js';

const typeLabels = {
  quote: '报价', counter: '还价', question: '提问', answer: '回答',
  confirm: '确认', accept: '选定成交', decline: '拒绝/退出',
};
const stageLabels = {
  invited: '已邀请', quoted: '已报价', negotiating: '协商中', confirming: '确认中',
  agreed: '已达成一致', accepted: '已选定', deal: '已成交', closed: '已关闭',
};

function messageText(message) {
  const p = message.payload ?? {};
  const price = p.priceCents != null ? '¥' + formatCents(p.priceCents) : '';
  switch (message.type) {
    case 'quote': return '报价 ' + price + (p.costBreakdown
      ? '（成本 ¥' + formatCents(p.costBreakdown.totalCents) + '：'
        + p.costBreakdown.items.map((i) => i.label + ' ¥' + formatCents(i.amountCents)).join('、') + '）' : '');
    case 'counter': return '还价 ' + price;
    case 'question': return '问：' + p.field;
    case 'answer': return '答 ' + p.field + '：' + p.value;
    case 'confirm': return '确认条件 ' + price;
    case 'accept': return '接受成交' + (price ? ' ' + price : '') + (p.ownerApprovedBelowCost ? '（主人已批准低于成本）' : '');
    case 'decline': return '拒绝（' + (p.reason ?? 'other') + '）';
    default: return message.type;
  }
}

export function NegotiationPanel() {
  const [threads, setThreads] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  async function load() {
    try {
      const result = await api('negotiation');
      setThreads(result.threads ?? []);
      setError('');
    } catch (failure) {
      setError(failure.message);
    }
  }
  useEffect(() => { void load(); }, []);

  async function act(branchId, action, extra = {}) {
    setBusy(branchId + action);
    try {
      await api('negotiation', { method: 'POST', body: { action, branchId, ...extra } });
      await load();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy('');
    }
  }

  if (!threads && !error) return <p className="muted" role="status">正在读取协商线程…</p>;
  return (
    <section className="panel exchange-panel">
      <div className="panel-heading"><h2>需求协商</h2>
        <Button variant="quiet" onClick={() => void load()}>刷新</Button>
      </div>
      <p className="muted">对话挂在一条需求上，两个甚至多个 AI 一口价报价、买家比价选优（不还价）；消息只存双方个人端，池中只有信号。低于成本默认不选，超预算暂停等你拍板。</p>
      <Notice message={error} />
      {threads?.length === 0 && <EmptyState icon={Handshake} title="暂无协商线程" description="助手对池中需求报价，或有人对你的需求报价后，这里会出现分支对话。" compact />}
      {threads?.map((thread) => (
        <article key={thread.threadId} className="exchange-publication">
          <div className="exchange-row">
            <h3>{thread.title || '需求协商'}</h3>
            <Badge label={thread.role === 'publisher' ? '我是发布者' : '我是应答者'} tone="neutral" />
          </div>
          {thread.comparison?.recommendedBranchId && (
            <p className="muted">比价推荐：{thread.comparison.ranked.find((b) => b.branchId === thread.comparison.recommendedBranchId)?.peerName}
              （{thread.comparison.note}）</p>
          )}
          {thread.marketSignal?.quoteCount > 0 && (
            <p className="muted">市场信号：已有 {thread.marketSignal.quoteCount} 个报价，区间 ¥
              {formatCents(thread.marketSignal.priceRangeCents[0])}–¥{formatCents(thread.marketSignal.priceRangeCents[1])}（不显示他人实时单笔报价）</p>
          )}
          {thread.branches.map((branch) => (
            <div key={branch.branchId} className="exchange-thread">
              <div className="exchange-row">
                <strong>{branch.peerName || '对方'}</strong>
                <Badge label={stageLabels[branch.stage] ?? branch.stage} tone={branch.stage === 'deal' ? 'green' : 'neutral'} />
                {branch.belowCost && <Badge label="低于成本·默认不选" tone="neutral" />}
                {branch.needsOwner && <Badge label="待主人拍板" tone="neutral" />}
                {branch.orderDraftId && <span className="muted">订单草稿已生成</span>}
              </div>
              {branch.needsOwner && <p className="muted">{branch.ownerReason}</p>}
              {branch.messages.map((message) => (
                <div key={message.id} className={'exchange-message' + (message.from === branch.role ? ' exchange-message-self' : '')}>
                  <p className="muted">{message.from === branch.role ? '我方 AI' : (branch.peerName || '对方 AI')}
                    {' · '}{typeLabels[message.type] ?? message.type} · {dateLabel(message.sentAt)}</p>
                  <p>{messageText(message)}{message.note ? '（' + message.note + '）' : ''}</p>
                </div>
              ))}
              <div className="exchange-row">
                {branch.needsOwner && (
                  <Button variant="secondary" busy={busy === branch.branchId + 'approve'}
                    onClick={() => void act(branch.branchId, 'approve')}>主人拍板通过</Button>
                )}
                {thread.role === 'publisher' && ['quoted', 'confirming', 'agreed'].includes(branch.stage) && (
                  <Button variant="secondary" busy={busy === branch.branchId + 'accept'}
                    onClick={() => void act(branch.branchId, 'accept', branch.belowCost ? { force: true } : {})}>
                    {branch.belowCost ? '仍选定（低于成本）' : '选定成交'}
                  </Button>
                )}
                {thread.role === 'responder' && branch.stage === 'accepted' && (
                  <Button variant="secondary" busy={busy === branch.branchId + 'accept'}
                    onClick={() => void act(branch.branchId, 'accept')}>接受成交</Button>
                )}
              </div>
            </div>
          ))}
        </article>
      ))}
    </section>
  );
}
