export async function api(path, { method = 'GET', body, signal } = {}) {
  let response;
  try {
    response = await fetch('/api/' + path, {
      method,
      signal,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error('无法连接到本地服务，请确认 Agent Desk 正在运行。');
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || '请求失败，请重试。');
  return payload;
}

export function save(resource, body, id) {
  return api(resource + (id ? '/' + id : ''), { method: id ? 'PUT' : 'POST', body });
}
