export const securityHeaders = Object.freeze({
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
});

export function replyJson(response, status, payload, headers) {
  response.writeHead(status, { ...headers, ...securityHeaders, 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

export function logJson(logger, fields) {
  logger(JSON.stringify(fields));
}

export class DeadlineError extends Error {}

export async function withDeadline(timeoutMs, run) {
  const controller = new AbortController();
  let timer;
  try {
    const deadline = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new DeadlineError('Deadline exceeded.');
        reject(error);
        controller.abort(error);
      }, timeoutMs);
    });
    return await Promise.race([deadline, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}
