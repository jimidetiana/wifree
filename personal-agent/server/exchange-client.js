import { tokenPattern } from '@wifree/shared/credentials.js';
import { field, httpUrl, InputError } from '@wifree/shared/validation.js';

function querySuffix(query) {
  return query?.size ? '?' + query.toString() : '';
}

export function createExchangeClient({ url, key, token, name }, request = fetch) {
  const base = httpUrl(url, '共享需求后台地址');
  if (base.search) throw new InputError('共享需求后台地址不能包含查询参数。');
  if (!tokenPattern.test(key) || !tokenPattern.test(token)) throw new InputError('共享需求后台凭据格式无效。');
  base.pathname = base.pathname.replace(/\/?$/, '/');
  const credentials = {
    Authorization: 'Bearer ' + token,
    'X-Agent-Desk-Exchange-Key': key,
    'X-Agent-Desk-Client-Name': encodeURIComponent(field(name, '客户端名称', 60)),
  };

  async function call(path, { method = 'GET', body, headers = {} } = {}) {
    let response;
    try {
      response = await request(new URL('api/' + path, base), {
        method, signal: AbortSignal.timeout(5000), redirect: 'error',
        headers: { ...credentials, ...headers, ...(body == null ? {} : { 'Content-Type': 'application/json' }) },
        body: body == null ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new InputError('无法连接到共享需求后台。', 503);
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new InputError(payload?.error || '共享需求后台请求失败。', response.status);
    if (payload == null) throw new InputError('共享需求后台响应无效。', 502);
    return payload;
  }
  const post = (path, body) => call(path, { method: 'POST', body });
  const taskPath = (id) => 'tasks/' + encodeURIComponent(id);
  const contactPath = (id) => 'exchange/contacts/' + encodeURIComponent(id);

  return {
    tasks: {
      health: () => call('tasks/health'),
      submit: (input, publication) => publication
        ? post('exchange/publications', { input, publication })
        : post('tasks', input),
      find: (id, token) => call(taskPath(id), token ? { headers: { 'Lock-Token': token } } : undefined),
      list: (query) => call('tasks' + querySuffix(query)),
      lock: (id, body) => post(taskPath(id) + '/lock', body),
      unlock: (id, token) => call(taskPath(id) + '/lock', {
        method: 'DELETE', headers: token == null ? {} : { 'Lock-Token': token },
      }),
      publicationStatus: (id) => call('exchange/publications/' + encodeURIComponent(id) + '/status'),
    },
    session: () => call('exchange'),
    publications: (query) => call('exchange/publications' + querySuffix(query)),
    contacts: () => call('exchange/contacts'),
    invite: (body) => post('exchange/contacts', body),
    contact: (id) => call(contactPath(id)),
    accept: (id) => post(contactPath(id) + '/accept', {}),
    messages: (id, query) => call(contactPath(id) + '/messages' + querySuffix(query)),
    send: (id, body) => post(contactPath(id) + '/messages', body),
  };
}
