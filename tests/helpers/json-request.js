import { Readable } from 'node:stream';

export function jsonRequest(server) {
  const [handle] = server.listeners('request');
  return async (target, { method = 'GET', headers, body } = {}) => {
    const url = new URL(target);
    const requestHeaders = new Headers(headers);
    if (!requestHeaders.has('host')) requestHeaders.set('host', url.host);
    const request = Object.assign(Readable.from(body == null ? [] : [Buffer.from(body)]), {
      url: url.pathname + url.search,
      method,
      headers: Object.fromEntries(requestHeaders),
      socket: { localPort: Number(url.port || 80) },
    });
    let result;
    await handle(request, {
      writeHead(status, headers) {
        this.headersSent = true;
        this.status = status;
        this.headers = headers;
      },
      end(body) {
        result = new Response(body, { status: this.status, headers: this.headers });
      },
    });
    return result;
  };
}
