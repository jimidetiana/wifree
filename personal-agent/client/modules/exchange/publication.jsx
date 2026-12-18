import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { publicationIdPattern } from '@wifree/shared/personal.js';
import { api } from '../core/index.js';
import { Badge, Button, dateLabel, Field, Modal, Notice } from '../core/index.js';

const statuses = {
  active: { label: '可领取', tone: 'green' },
  locked: { label: '已锁定', tone: 'blue' },
  missing: { label: '后台未找到', tone: 'neutral' },
};

export function PublicationStatusDialog({ publicationId = '', onClose }) {
  const [id, setId] = useState(publicationId);
  const [lookup, setLookup] = useState(() => publicationId ? { id: publicationId } : null);
  const [response, setResponse] = useState(null);
  const busy = Boolean(lookup && !response);
  const current = lookup?.id === id ? response : null;
  const data = current?.data;

  useEffect(() => {
    if (!lookup) return;
    const controller = new AbortController();
    async function load() {
      try {
        const data = await api('publications/' + lookup.id, { signal: controller.signal });
        if (!controller.signal.aborted) setResponse({ data });
      } catch (error) {
        if (!controller.signal.aborted) setResponse({ error: error.message });
      }
    }
    void load();
    return () => controller.abort();
  }, [lookup]);

  function submit(event) {
    event.preventDefault();
    if (busy || !publicationIdPattern.test(id)) return;
    setResponse(null);
    setLookup({ id });
  }

  return (
    <Modal title="查询发布状态" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-body fields">
          <Field label="发布 ID">
            <input autoFocus required spellCheck={false} autoComplete="off"
              pattern={publicationIdPattern.source} title="64 位十六进制发布 ID" value={id} disabled={busy}
              onChange={(event) => setId(event.target.value.trim().toLowerCase())} />
          </Field>
          <Notice message={current?.error} />
          {data && (
            <dl className="item-data publication-status" aria-live="polite">
              <div><dt>后台状态</dt><dd><Badge {...statuses[data.status]} /></dd></div>
              {data.exists && <div><dt>到期时间</dt><dd>{dateLabel(data.expiresAt)}</dd></div>}
              {data.lockedUntil != null && <div><dt>锁定至</dt><dd>{dateLabel(data.lockedUntil)}</dd></div>}
            </dl>
          )}
        </div>
        <div className="dialog-footer">
          <Button variant="quiet" onClick={onClose}>关闭</Button>
          <Button type="submit" icon={Search} busy={busy} disabled={busy}>查询</Button>
        </div>
      </form>
    </Modal>
  );
}
