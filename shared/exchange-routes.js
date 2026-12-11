const contact = /^\/api\/exchange\/contacts\/([a-f0-9-]{36})$/;
const accept = /^\/api\/exchange\/contacts\/([a-f0-9-]{36})\/accept$/;
const messages = /^\/api\/exchange\/contacts\/([a-f0-9-]{36})\/messages$/;
const createdStatus = (result) => result.created ? 201 : 200;

export function exchangeRoutes(serviceFor, authorize) {
  const route = (method, pattern, action, status) => [
    method, pattern, (id, body, { actor, query }) => action(serviceFor(actor), id, body, query), status, authorize,
  ];
  return [
    route('GET', /^\/api\/exchange$/, (service) => service.session()),
    route('GET', /^\/api\/exchange\/publications$/, (service, _, _body, query) => service.publications(query)),
    route('GET', /^\/api\/exchange\/contacts$/, (service) => service.contacts()),
    route('POST', /^\/api\/exchange\/contacts$/, (service, _, body) => service.invite(body), createdStatus),
    route('GET', contact, (service, id) => service.contact(id)),
    route('POST', accept, (service, id) => service.accept(id)),
    route('GET', messages, (service, id, _, query) => service.messages(id, query)),
    route('POST', messages, (service, id, body) => service.send(id, body), createdStatus),
  ];
}
