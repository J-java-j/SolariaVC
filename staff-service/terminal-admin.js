import { createHash } from 'node:crypto';
import { HttpError } from './http-error.js';

// The terminal's admin figures for the portal's Owner dashboard: who is on it, the day's data use, the refresh mode.
// This server asks the terminal for the Owner the way the Owner's browser would. It mints a one-time ticket bound to
// their portal session, hands it over at the terminal's own /team/session, and then asks the terminal's two admin
// endpoints with the cookie it was given. No service credential is used and nothing in the terminal knows this is a
// server: its verifier checks the Owner afresh on every request made here, exactly as for a browser.
export const MODES = ['auto', 'fast', 'eco', 'paused'];
const ROLES = ['staff', 'board-admin', 'owner'];
const WAIT_MS = 9_000;        // each request; the terminal itself waits up to 4 s on the verifier, which can start cold
const KEEP_MAX = 50;          // handles kept, one a portal session; the Owner has a handful at most
const COOKIE = /^(?:__Host-)?solaria_terminal_portal=[A-Za-z0-9_-]{43}$/;

// An HttpError, so the portal's API answers with this status and message (it shows only its own errors' text).
const problem = (status, message) => new HttpError(status, message);
const quiet = () => problem(503, "The terminal isn't answering. Try again in a minute.");
const elsewhere = () => problem(503, "The terminal didn't take the portal's sign-in for its admin figures. Open its admin page instead.");
const digest = session => createHash('sha256').update(session).digest('hex');
const count = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

// Only what the panel draws leaves this server, each field checked: the terminal's answer is not passed through.
function shape(state) {
  const budget = state?.budget;
  if (state?.sso !== true || !budget || typeof budget !== 'object') throw quiet();
  return {
    on: (Array.isArray(state.on) ? state.on : []).slice(0, 200)
      .filter(person => person && typeof person === 'object' && ROLES.includes(person.role))
      .map(person => ({ name: typeof person.name === 'string' ? person.name.slice(0, 120) : '', role: person.role })),
    budget: {
      spentToday: count(budget.spent_today), allowance: count(budget.allowance), uncapped: budget.uncapped === true,
      monthLeft: count(budget.month_left), mode: MODES.includes(budget.mode) ? budget.mode : null, factor: count(budget.factor),
    },
    watching: count(state.watching) ?? 0,
    keyError: typeof state.key_error === 'string' ? state.key_error.slice(0, 300) : null,
  };
}

// origin: the terminal's, fixed. portalOrigin: this portal's, which the terminal's hand-off insists on.
// ticket(session): a one-time ticket for that portal session's admin entry (hosted-terminal.js).
export function terminalAdmin({ origin, portalOrigin, ticket, ask = (...args) => fetch(...args), wait = WAIT_MS }) {
  const kept = new Map();       // a portal session's digest -> the cookie the terminal gave for it
  const arriving = new Map();   // hand-offs under way, so looks that arrive together share one

  async function handOver(session) {
    const granted = await ticket(session);
    let res;
    try {
      res = await ask(origin + '/team/session', {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(wait),
        headers: { Origin: portalOrigin, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'ticket=' + granted,
      });
      await res.arrayBuffer();
    } catch { throw quiet(); }
    if (res.status === 403) throw problem(403, 'Access denied.');
    const cookie = res.status === 303 && res.headers.getSetCookie().map(line => line.split(';')[0].trim()).find(pair => COOKIE.test(pair));
    if (!cookie) throw quiet();
    return cookie;
  }

  // The terminal's cookie for this portal session, and whether it was handed over just now.
  async function handle(session) {
    const id = digest(session);
    if (kept.has(id)) return { cookie: kept.get(id), fresh: false };
    if (!arriving.has(id)) {
      arriving.set(id, handOver(session).then(cookie => {
        if (kept.size >= KEEP_MAX) kept.clear();
        kept.set(id, cookie);
        return cookie;
      }).finally(() => arriving.delete(id)));
    }
    return { cookie: await arriving.get(id), fresh: true };
  }

  async function asked(session, path, init = {}) {
    for (let again = false; ; again = true) {
      const { cookie, fresh } = await handle(session);
      let res, body;
      try {
        res = await ask(origin + path, { ...init, redirect: 'manual', signal: AbortSignal.timeout(wait),
          headers: { ...init.headers, Cookie: cookie, 'X-Terminal': '1' } });
        body = await res.text();
      } catch { throw quiet(); }
      if (res.status === 401) {
        if (kept.get(digest(session)) === cookie) kept.delete(digest(session));
        // A kept handle can have ended on the terminal's side: one new hand-off, never a loop. A handle refused
        // straight after its hand-off is the terminal asking for its own admin password (the verifier named nobody).
        if (fresh || again) throw elsewhere();
        continue;
      }
      if (res.status === 403) throw problem(403, 'Access denied.');
      if (res.status === 404) throw elsewhere();
      if (res.status === 400) throw problem(400, 'The terminal refused that refresh mode.');
      if (res.status !== 200) throw quiet();
      try { body = JSON.parse(body); } catch { throw quiet(); }
      return shape(body);
    }
  }

  return {
    state: session => asked(session, '/api/admin/state'),
    async mode(session, mode) {
      if (!MODES.includes(mode)) throw problem(400, 'Choose auto, fast, eco or paused.');
      return asked(session, '/api/admin/mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) });
    },
    forget(session) { if (typeof session === 'string') kept.delete(digest(session)); },
    get size() { return kept.size; },
  };
}
