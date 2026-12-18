import { cloneElement, useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircle, Bot, Check, ChevronRight, CodeXml, Copy, Link2, LoaderCircle, PlugZap, Sparkles, X,
} from 'lucide-react';

export const formats = {
  openai: { name: 'OpenAI 兼容', icon: Link2, tone: 'green' },
  anthropic: { name: 'Anthropic', icon: Sparkles, tone: 'peach' },
  gemini: { name: 'Gemini', icon: Sparkles, tone: 'lavender' },
  custom: { name: '自定义 HTTP', icon: CodeXml, tone: 'blue' },
};

export const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function dateLabel(value) {
  return value == null ? '—' : dateFormat.format(value);
}

export function timingLabel(timing) {
  if (timing.type === 'daily') return '每天 ' + timing.time;
  if (timing.type === 'weekly') return '每' + days[timing.day] + ' ' + timing.time;
  if (timing.type === 'interval') return '每 ' + timing.minutes + ' 分钟';
  return '仅一次 · ' + dateLabel(timing.at);
}

export function displayAddress(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.host + decodeURI(url.pathname);
  } catch {
    return endpoint.split('?')[0];
  }
}

export function Button({ children, icon: Icon, variant = 'primary', busy = false, className = '', ...props }) {
  return (
    <button type="button" className={'button button-' + variant + ' ' + className} {...props} disabled={busy || props.disabled}>
      {busy ? <LoaderCircle className="spin" size={17} /> : Icon && <Icon size={17} />}
      {children}
    </button>
  );
}

export function IconButton({ icon: Icon, label, className = '', size = 18, children, ...props }) {
  return (
    <button type="button" className={'icon-button ' + className} aria-label={label} title={label} {...props}>
      <Icon size={size} />
      {children}
    </button>
  );
}

export function Mark({ icon: Icon, tone = 'green', size = 20, className = '' }) {
  return <span className={'mark mark-' + tone + ' ' + className} aria-hidden="true"><Icon size={size} /></span>;
}

export function ProviderMark({ format }) {
  const { icon, tone } = formats[format] ?? { icon: PlugZap, tone: 'green' };
  return <Mark icon={icon} tone={tone} />;
}

export function AgentMark({ index = 0, small = false }) {
  const tones = ['green', 'lavender', 'peach', 'blue'];
  return <Mark icon={Bot} tone={tones[index % tones.length]} size={small ? 17 : 23} className={small ? 'mark-small' : ''} />;
}

export function PageHeader({ title, description, children }) {
  return (
    <div className="page-heading">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {children && <div className="page-actions">{children}</div>}
    </div>
  );
}

export function UnreadCount({ count }) {
  return count > 0 && (
    <span className="unread-count">
      <span aria-hidden="true">{count > 99 ? '99+' : count}</span>
      <span className="sr-only">（{count} 条未读）</span>
    </span>
  );
}

export function SectionTabs({ section, label, active, tabs, unreadTab, unread }) {
  return (
    <nav className="section-tabs" aria-label={label}>
      {tabs.map(({ id, label: text }) => (
        <a key={id} href={'#' + section + '/' + id} aria-current={id === active ? 'page' : undefined}>
          {text}{id === unreadTab && <UnreadCount count={unread} />}
        </a>
      ))}
    </nav>
  );
}

export function EmptyState({ icon, title, description, children, compact = false }) {
  return (
    <div className={'empty-state' + (compact ? ' compact' : '')}>
      <Mark icon={icon} tone="neutral" size={compact ? 19 : 23} />
      <h3>{title}</h3>
      {description && <p>{description}</p>}
      {children}
    </div>
  );
}

const statusLabels = {
  running: ['运行中', 'blue'],
  succeeded: ['已完成', 'green'],
  failed: ['失败', 'red'],
  enabled: ['已启用', 'green'],
  paused: ['已停用', 'neutral'],
  delivered: ['已推送', 'green'],
  pending: ['推送中', 'blue'],
  deliveryFailed: ['推送失败', 'red'],
};

export function Badge({ label, tone }) {
  return <span className={'status status-' + tone}><span className="status-dot" />{label}</span>;
}

export function Status({ value }) {
  const [label, tone] = statusLabels[value] ?? statusLabels.paused;
  return <Badge label={label} tone={tone} />;
}

export function Field({ label, hint, children, className = '' }) {
  const id = useId();
  const hintId = id + '-hint';
  return (
    <div className={'field ' + className}>
      <label className="field-label" htmlFor={id}>{label}</label>
      {cloneElement(children, { id, 'aria-describedby': hint ? hintId : undefined })}
      {hint && <span className="field-hint" id={hintId}>{hint}</span>}
    </div>
  );
}

export function Switch({ label, checked, onChange, disabled = false }) {
  return (
    <button
      type="button" role="switch" aria-label={label} aria-checked={checked} disabled={disabled}
      className="switch" onClick={() => onChange(!checked)}
    ><span /></button>
  );
}

export function Notice({ message, success = false }) {
  if (!message) return null;
  const Icon = success ? Check : AlertCircle;
  return <div className={'notice' + (success ? ' notice-success' : '')} role={success ? 'status' : 'alert'}><Icon size={17} /><span>{message}</span></div>;
}

export function Modal({ title, description, onClose, children, wide = false }) {
  const dialog = useRef(null);
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog} className={'dialog' + (wide ? ' dialog-wide' : '')} aria-label={title}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
          if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
        }
      }}
    >
      <div className="dialog-heading">
        <div><h2>{title}</h2>{description && <p>{description}</p>}</div>
        <IconButton icon={X} label="关闭" onClick={onClose} />
      </div>
      {children}
    </dialog>
  );
}

export function RowButton({ children, ...props }) {
  return <button type="button" className="activity-row" {...props}>{children}<ChevronRight className="row-chevron" size={16} /></button>;
}

export function CopyButton({ value, label = '复制', copiedLabel = '已复制', className = '' }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    const text = String(value ?? '');
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('clipboard unavailable');
      }
    } catch {
      // 非安全上下文或权限被拒时退回旧的选中复制方式。
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    setCopied(true);
  }

  return (
    <Button variant="quiet" icon={Copy} className={'copy-button ' + className} onClick={copy}>
      {copied ? copiedLabel : label}
    </Button>
  );
}
