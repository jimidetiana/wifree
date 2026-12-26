export function routes(desk) {
  const rides = desk.rides;
  const trip = /^\/api\/rides\/trips\/([\w-]+)$/;
  return [
    ['GET', /^\/api\/rides\/settings$/, () => rides.settings()],
    ['PUT', /^\/api\/rides\/settings$/, (_, body) => rides.saveSettings(body)],
    ['GET', /^\/api\/rides\/rules$/, () => rides.rules()],
    ['GET', /^\/api\/rides\/trips$/, () => rides.list()],
    ['GET', /^\/api\/rides\/trips\/role\/(driver|passenger)$/, (role) => rides.list(role)],
    ['POST', /^\/api\/rides\/trips$/, (_, body) => rides.saveDraft(body), 201],
    ['GET', trip, (id) => rides.detail(id)],
    ['PUT', trip, (id, body) => rides.saveDraft(body, id)],
    ['DELETE', trip, (id) => rides.remove(id)],
    ['PATCH', trip, (id, body) => rides.transition(id, body.status)],
    ['GET', /^\/api\/rides\/trips\/([\w-]+)\/preview$/, (id) => rides.preview(id)],
    ['POST', /^\/api\/rides\/trips\/([\w-]+)\/publish$/, (id, body) => rides.publish(id, body)],
    ['POST', /^\/api\/rides\/trips\/([\w-]+)\/location-room$/, (id, body) => rides.room(id, body)],
    ['POST', /^\/api\/rides\/search$/, (_, body) => rides.search(body)],
    ['POST', /^\/api\/rides\/invites$/, (_, body) => rides.invite(body)],
    ['POST', /^\/api\/rides\/requests\/search$/, (_, body) => rides.searchRequests(body)],
    ['POST', /^\/api\/rides\/requests\/invites$/, (_, body) => rides.inviteRequest(body)],
    ['GET', /^\/api\/rides\/qualification$/, () => rides.qualification()],
    ['PUT', /^\/api\/rides\/qualification$/, (_, body) => rides.saveQualification(body)],
    ['POST', /^\/api\/rides\/qualification\/review$/, (_, body) => rides.reviewQualification(body)],
    ['POST', /^\/api\/rides\/qualification\/recognize$/, (_, body) => rides.recognizeQualification(body)],
  ];
}
