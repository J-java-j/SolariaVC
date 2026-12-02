// Who the portal's server lets use the features that went live from 2026-11-29 (Johnson's live-site-2026-12-01
// branch): the sign-up link and its requests, Delete for inactive accounts, and the Owner's terminal panel. Runs the
// real request handler against the Auth and Firestore emulators (firebase.test.json), with fictional accounts.
//
// The terminal is a stand-in on https://terminal.example.test, answered inside this process. It redeems tickets
// and checks people with the same code the private verifier runs (hosted-terminal.js), and applies the rule Johnson's
// notes give the real Terminal: its admin pages are the Owner's alone. What the real Terminal does is not tested here.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test, { after, before } from 'node:test';
import { getFirestore } from 'firebase-admin/firestore';
import { staffServer } from './api.js';
import { hostedTerminal } from './hosted-terminal.js';
import { connectEmulator, provision } from './provider.js';
import { fixturePassword, passwordSignIn } from './fixtures.js';

const TERMINAL = 'https://terminal.example.test';
process.env.TEAM_TERMINAL_ORIGIN = TERMINAL;
delete process.env.TEAM_TERMINAL_HANDOFF;

const provider = connectEmulator(true);
const db = getFirestore(provider.auth.app, 'team-staging-test');
provider.db = db;
const verifier = hostedTerminal(provider.auth, db);   // the private verifier's side of the same code
const local = globalThis.fetch;
const terminalSessions = new Map();
const terminalCalls = [];
let terminalMode = 'auto';
// How the stand-in answers: 'normal', 'down' (no answer at all), 'password' (it takes the hand-off but then asks
// for its own admin password, as when the verifier names nobody) or 'refuse' (403 on its admin figures).
let terminalBehaviour = 'normal';
// The mail provider, used only while a test sets provider.mail: 'ok' captures each message in `sent`, 'fail' refuses.
let mailBehaviour = 'ok';
const sent = [];
let server, base;
const people = {};
const id = email => createHash('sha256').update(email).digest('hex');
const unique = randomBytes(4).toString('hex');
const address = name => `of-${name}-${unique}@example.test`;

// The stand-in terminal. Everything else goes out as usual (the emulators are on 127.0.0.1).
async function terminal(url, init = {}) {
  terminalCalls.push((init.method || 'GET') + ' ' + url.pathname);
  if (terminalBehaviour === 'down') throw new TypeError('fetch failed');
  if (url.pathname.startsWith('/api/admin/') && terminalBehaviour !== 'normal') {
    return new Response('', { status: terminalBehaviour === 'password' ? 401 : 403 });
  }
  if (url.pathname === '/team/session' && init.method === 'POST') {
    assert.equal(init.headers.Origin, provider.portalOrigin);
    const ticket = new URLSearchParams(init.body).get('ticket');
    let grant;
    try { grant = await verifier.exchange(ticket); } catch (err) { return new Response('', { status: err.status === 403 ? 403 : 401 }); }
    const cookie = randomBytes(32).toString('base64url');
    terminalSessions.set(cookie, grant.handle);
    return new Response(null, { status: 303, headers: [['Location', grant.entry], ['Set-Cookie', '__Host-solaria_terminal_portal=' + cookie + '; Path=/; Secure; HttpOnly']] });
  }
  if (url.pathname === '/api/admin/state' || url.pathname === '/api/admin/mode') {
    const handle = terminalSessions.get(/solaria_terminal_portal=([A-Za-z0-9_-]{43})/.exec(init.headers.Cookie || '')?.[1]);
    if (!handle) return new Response('', { status: 401 });
    let who;
    try { who = await verifier.check(handle, 'terminal-admin'); } catch (err) { return new Response('', { status: err.status || 503 }); }
    if (who.role !== 'owner') return new Response('', { status: 403 });
    if (url.pathname === '/api/admin/mode') {
      const { mode } = JSON.parse(init.body);
      if (!['auto', 'fast', 'eco', 'paused'].includes(mode)) return new Response('', { status: 400 });
      terminalMode = mode;
    }
    return Response.json({ sso: true, on: [{ name: 'Riley Example', role: 'board-admin', email: 'not-passed-through@example.test' }],
      budget: { spent_today: 120, allowance: 2000, uncapped: false, month_left: 40000, mode: terminalMode, factor: 1 },
      watching: 3, key_error: null, internal: 'not passed through' });
  }
  return new Response('', { status: 404 });
}

async function call(method, path, { cookie, token, same = true, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (same) Object.assign(headers, { 'X-Team-Request': '1', Origin: provider.portalOrigin });
  if (cookie) headers.Cookie = 'solaria_team_local=' + cookie;
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await local(base + path, { method, headers, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* HTML or empty */ }
  return { status: response.status, data, response };
}

async function person(name, role) {
  const email = address(name);
  const account = await provision(provider, { email, displayName: 'Fictional ' + name, password: fixturePassword }, role);
  const token = (await (await passwordSignIn(provider.identity, email, fixturePassword)).json()).idToken;
  const opened = await call('POST', '/session', { token });
  assert.equal(opened.status, 200);
  const cookie = /solaria_team_local=([^;]+)/.exec(opened.response.headers.get('set-cookie'))[1];
  return { uid: account.uid, email, token, cookie };
}

before(async () => {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:9180');
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === TERMINAL) return terminal(url, init);
    if (url.href === 'https://api.resend.com/emails') {
      if (mailBehaviour === 'fail') return Response.json({ message: 'fictional mail outage' }, { status: 500 });
      sent.push(JSON.parse(init.body));
      return Response.json({ id: 'captured' });
    }
    assert.equal(url.hostname, '127.0.0.1', 'nothing leaves this computer');
    return local(input, init);
  };
  server = staffServer(provider).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  for (const [name, role] of [['owner', 'owner'], ['admin', 'board-admin'], ['staff', 'staff']]) people[name] = await person(name, role);
});

after(async () => {
  globalThis.fetch = local;
  await new Promise(resolve => server.close(resolve));
  await db.terminate();
});

test('only the Owner sees and changes the sign-up link, and only with the portal session from its own page', async () => {
  const { owner, admin, staff } = people;
  assert.equal((await call('GET', '/join-link')).status, 401);
  assert.equal((await call('GET', '/join-link', { cookie: admin.cookie })).status, 403);
  assert.equal((await call('GET', '/join-link', { cookie: staff.cookie })).status, 403);
  assert.equal((await call('GET', '/join-link', { token: owner.token })).status, 401, 'a bearer token is not the portal session');
  assert.equal((await call('POST', '/join-link', { cookie: admin.cookie, body: { action: 'new' } })).status, 403);
  assert.equal((await call('POST', '/join-link', { cookie: owner.cookie, same: false, body: { action: 'new' } })).status, 403, 'another site cannot make one');
  assert.equal((await call('POST', '/join-link', { cookie: owner.cookie, body: { action: 'maybe' } })).status, 400);
  const off = await call('POST', '/join-link', { cookie: owner.cookie, body: { action: 'off' } });
  assert.equal(off.status, 200);
  assert.equal(off.data.active, false);
  const made = await call('POST', '/join-link', { cookie: owner.cookie, body: { action: 'new' } });
  assert.equal(made.status, 200);
  assert.equal(made.data.active, true);
  assert.match(made.data.url, new RegExp('^' + provider.portalOrigin.replace(/[.]/g, '\\.') + '/staff\\?join=[A-Za-z0-9_-]{22}$'));
  const seen = await call('GET', '/join-link', { cookie: owner.cookie });
  assert.equal(seen.status, 200);
  assert.equal(seen.data.url, made.data.url);
});

test('the public form needs the working link, makes no account, and lists only new addresses', async () => {
  const { owner } = people;
  const token = new URL((await call('POST', '/join-link', { cookie: owner.cookie, body: { action: 'new' } })).data.url).searchParams.get('join');
  assert.equal((await call('POST', '/join/check', { body: { token: 'not-the-link' } })).status, 404);
  assert.equal((await call('POST', '/join/check', { body: { token } })).status, 204);
  assert.equal((await call('POST', '/join/check', { same: false, body: { token } })).status, 403);
  assert.equal((await call('GET', '/join/check')).status, 405);
  const email = address('joiner');
  assert.equal((await call('POST', '/join', { body: { token, displayName: 'Jordan Joiner', email, role: 'owner' } })).status, 400, 'no role can be asked for');
  assert.equal((await call('POST', '/join', { body: { token, displayName: 'Outside', email: 'person@elsewhere.test' } })).status, 400, 'only addresses this portal may invite');
  assert.equal((await call('POST', '/join', { body: { token, displayName: 'Jordan Joiner', email } })).status, 202);
  assert.equal((await call('POST', '/join', { body: { token, displayName: 'Jordan Again', email } })).status, 202, 'asking twice is one request');
  assert.equal((await call('POST', '/join', { body: { token, displayName: 'Already Here', email: people.staff.email } })).status, 202, 'same answer for an existing account');
  await assert.rejects(provider.auth.getUserByEmail(email), { code: 'auth/user-not-found' });
  const waiting = (await call('GET', '/join-link', { cookie: owner.cookie })).data.waiting;
  assert.deepEqual(waiting.filter(row => row.email === email).map(row => [row.id, row.displayName]), [[id(email), 'Jordan Joiner']]);
  assert.equal(waiting.some(row => row.email === people.staff.email), false);
  // a new link ends the old one at once
  await call('POST', '/join-link', { cookie: owner.cookie, body: { action: 'new' } });
  assert.equal((await call('POST', '/join/check', { body: { token } })).status, 404);
  assert.equal((await call('POST', '/join', { body: { token, displayName: 'Late', email: address('late') } })).status, 404);
});

test('only the Owner approves or declines; approval invites the person with the chosen role', async () => {
  const { owner, admin, staff } = people;
  const token = new URL((await call('POST', '/join-link', { cookie: owner.cookie, body: { action: 'new' } })).data.url).searchParams.get('join');
  const yes = address('approved'), no = address('declined');
  for (const [email, name] of [[yes, 'Avery Approved'], [no, 'Dana Declined']]) {
    assert.equal((await call('POST', '/join', { body: { token, displayName: name, email } })).status, 202);
  }
  for (const who of [admin, staff]) {
    assert.equal((await call('POST', '/join-requests/' + id(yes), { cookie: who.cookie, body: { action: 'approve', role: 'staff' } })).status, 403);
  }
  assert.equal((await call('POST', '/join-requests/' + id(yes), { cookie: owner.cookie, same: false, body: { action: 'approve' } })).status, 403);
  assert.equal((await call('POST', '/join-requests/' + id(yes), { cookie: owner.cookie, body: { action: 'approve', role: 'owner' } })).status, 400);
  assert.equal((await call('GET', '/join-requests/' + id(yes), { cookie: owner.cookie })).status, 405);
  const approved = await call('POST', '/join-requests/' + id(yes), { cookie: owner.cookie, body: { action: 'approve', role: 'board-admin' } });
  assert.equal(approved.status, 200);
  const user = await provider.auth.getUserByEmail(yes);
  assert.equal(user.customClaims.role, 'board-admin');
  assert.equal(user.disabled, false);
  assert.equal(user.providerData.some(p => p.providerId === 'password'), false, 'no password until the person sets one');
  const codes = (await (await local(provider.base + '/emulator/v1/projects/' + provider.projectId + '/oobCodes')).json()).oobCodes;
  assert.ok(codes.some(code => code.email === yes && code.requestType === 'PASSWORD_RESET'), 'the invitation went to the emulator outbox');
  assert.equal(approved.data.waiting.some(row => row.email === yes), false);
  const declined = await call('POST', '/join-requests/' + id(no), { cookie: owner.cookie, body: { action: 'decline' } });
  assert.equal(declined.status, 200);
  assert.equal(declined.data.waiting.some(row => row.email === no), false);
  await assert.rejects(provider.auth.getUserByEmail(no), { code: 'auth/user-not-found' });
  assert.equal((await call('POST', '/join-requests/' + id(no), { cookie: owner.cookie, body: { action: 'decline' } })).status, 404);
  assert.equal((await call('POST', '/join-link', { cookie: owner.cookie, body: { action: 'off' } })).data.active, false);
  assert.equal((await call('POST', '/join/check', { body: { token } })).status, 404, 'turned off, the link opens nothing');
});

test('Delete is for inactive accounts, by whoever may deactivate them, and ends their sessions', async () => {
  const { owner, admin, staff } = people;
  const leaving = await person('leaving', 'staff');
  const board = await person('board', 'board-admin');
  await db.collection('teamRecoveryMail').doc(leaving.uid).set({ requestedAt: new Date() });
  assert.equal((await call('DELETE', '/accounts/' + leaving.uid, { cookie: admin.cookie })).status, 409, 'an active account is deactivated first');
  assert.equal((await call('PATCH', '/accounts/' + leaving.uid, { cookie: admin.cookie, body: { active: false } })).status, 200);
  assert.equal((await call('DELETE', '/accounts/' + leaving.uid, { cookie: staff.cookie })).status, 403);
  assert.equal((await call('DELETE', '/accounts/' + leaving.uid, { cookie: admin.cookie, same: false })).status, 403, 'not from another site');
  assert.equal((await call('DELETE', '/accounts/' + leaving.uid, { cookie: admin.cookie })).status, 200);
  await assert.rejects(provider.auth.getUser(leaving.uid), { code: 'auth/user-not-found' });
  assert.equal((await db.collection('teamRecoveryMail').doc(leaving.uid).get()).exists, false);
  assert.equal((await db.collection('teamBrowserSessions').where('uid', '==', leaving.uid).get()).size, 0);
  assert.equal((await call('GET', '/me', { cookie: leaving.cookie })).status, 401, 'their old session is no sign-in');
  assert.equal((await call('DELETE', '/accounts/' + leaving.uid, { cookie: admin.cookie })).status, 404);
  // Board Admins: the Owner's alone
  assert.equal((await call('PATCH', '/accounts/' + board.uid, { cookie: owner.cookie, body: { active: false } })).status, 200);
  assert.equal((await call('DELETE', '/accounts/' + board.uid, { cookie: admin.cookie })).status, 403);
  assert.equal((await call('DELETE', '/accounts/' + board.uid, { cookie: owner.cookie })).status, 200);
  // and nobody deletes the Owner
  assert.equal((await call('DELETE', '/accounts/' + owner.uid, { cookie: owner.cookie })).status, 403);
  assert.equal((await call('DELETE', '/accounts/' + owner.uid, { cookie: admin.cookie })).status, 403);
});

test('the terminal panel is the Owner\'s alone; Board Admins can still be sent to the Terminal Admin entry', async () => {
  const { owner, admin, staff } = people;
  for (const who of [admin, staff]) {
    assert.equal((await call('GET', '/terminal-admin', { cookie: who.cookie })).status, 403);
    assert.equal((await call('POST', '/terminal-admin/mode', { cookie: who.cookie, body: { mode: 'eco' } })).status, 403);
  }
  assert.equal((await call('GET', '/terminal-admin')).status, 401);
  assert.equal(terminalCalls.length, 0, 'nobody but the Owner reached the terminal');
  const figures = await call('GET', '/terminal-admin', { cookie: owner.cookie });
  assert.equal(figures.status, 200);
  assert.deepEqual(figures.data, { on: [{ name: 'Riley Example', role: 'board-admin' }],
    budget: { spentToday: 120, allowance: 2000, uncapped: false, monthLeft: 40000, mode: 'auto', factor: 1 }, watching: 3, keyError: null });
  assert.equal((await call('POST', '/terminal-admin/mode', { cookie: owner.cookie, same: false, body: { mode: 'eco' } })).status, 403);
  assert.equal((await call('POST', '/terminal-admin/mode', { cookie: owner.cookie, body: { mode: 'turbo' } })).status, 400);
  const changed = await call('POST', '/terminal-admin/mode', { cookie: owner.cookie, body: { mode: 'eco' } });
  assert.equal(changed.status, 200);
  assert.equal(changed.data.budget.mode, 'eco');
  process.env.TEAM_TERMINAL_HANDOFF = 'off';
  try { assert.equal((await call('GET', '/terminal-admin', { cookie: owner.cookie })).status, 404, 'no relay while the hand-off is off'); }
  finally { delete process.env.TEAM_TERMINAL_HANDOFF; }

  // The website's own launch rule (destinations.json) is unchanged by the live-site branch: it still hands Board
  // Admins a Terminal Admin ticket. Johnson's notes put the Owner-only rule in the Terminal itself.
  const entry = who => call('GET', '/staff/launch/terminal-admin', { cookie: who.cookie, same: false });
  assert.equal((await entry(staff)).status, 403);
  for (const who of [admin, owner]) {
    const launched = await entry(who);
    assert.equal(launched.status, 200);
    assert.match(launched.data, new RegExp('action="' + TERMINAL + '/team/session"'));
  }
});

test('a terminal that is down, asks for its own password or refuses gets its own answer on the panel, not "Team Login is unavailable"', async () => {
  const { owner } = people;
  const logged = [];
  const error = console.error;
  console.error = (...args) => { logged.push(args.join(' ')); };
  try {
    for (const [behaviour, status, message] of [
      ['down', 503, "The terminal isn't answering. Try again in a minute."],
      ['password', 503, "The terminal didn't take the portal's sign-in for its admin figures. Open its admin page instead."],
      ['refuse', 403, 'Access denied.'],
    ]) {
      terminalBehaviour = behaviour;
      const answer = await call('GET', '/terminal-admin', { cookie: owner.cookie });
      assert.deepEqual([behaviour, answer.status, answer.data], [behaviour, status, { error: message }]);
    }
  } finally {
    terminalBehaviour = 'normal';
    console.error = error;
  }
  assert.deepEqual(logged.filter(line => /STAFF_PROVIDER_FAILURE/.test(line)), [], 'a terminal answer is not a Team Login failure');
  assert.equal((await call('GET', '/terminal-admin', { cookie: owner.cookie })).status, 200, 'and it recovers');
});

test('sign-up requests: duplicates, two approvals at once, and an approval whose email fails stay consistent', async () => {
  const { owner } = people;
  const token = new URL((await call('POST', '/join-link', { cookie: owner.cookie, body: { action: 'new' } })).data.url).searchParams.get('join');
  const waiting = async email => (await call('GET', '/join-link', { cookie: owner.cookie })).data.waiting.filter(row => row.email === email).length;
  const accounts = async email => (await provider.auth.listUsers(1000)).users.filter(user => user.email === email).length;

  // The same person sending the form twice at once is one request.
  const twice = address('twice');
  const answers = await Promise.all([1, 2].map(() => call('POST', '/join', { body: { token, displayName: 'Toni Twice', email: twice } })));
  assert.deepEqual(answers.map(answer => answer.status), [202, 202]);
  assert.equal(await waiting(twice), 1);
  // Two approvals at once (two tabs): one account, the other finds nothing waiting.
  const both = await Promise.all([1, 2].map(() => call('POST', '/join-requests/' + id(twice), { cookie: owner.cookie, body: { action: 'approve', role: 'staff' } })));
  assert.deepEqual(both.map(answer => answer.status).sort(), [200, 404]);
  assert.equal(await accounts(twice), 1);
  assert.equal(await waiting(twice), 0);

  // The invitation email fails: the account exists with the chosen role, the request is cleared, nothing doubles.
  const undelivered = address('undelivered');
  assert.equal((await call('POST', '/join', { body: { token, displayName: 'Uma Undelivered', email: undelivered } })).status, 202);
  provider.mail = { sender: 'Solaria Team <team@example.test>', key: 'captured-locally' };
  mailBehaviour = 'fail';
  try {
    const first = await call('POST', '/join-requests/' + id(undelivered), { cookie: owner.cookie, body: { action: 'approve', role: 'board-admin' } });
    assert.deepEqual([first.status, first.data], [502, { error: 'Account created. Use Resend invitation to retry delivery.' }]);
    const user = await provider.auth.getUserByEmail(undelivered);
    assert.equal(user.customClaims.role, 'board-admin');
    assert.equal(await waiting(undelivered), 0, 'the person has an account now, so the request is cleared');
    assert.equal((await call('POST', '/join-requests/' + id(undelivered), { cookie: owner.cookie, body: { action: 'approve' } })).status, 404);
    assert.equal((await call('POST', '/join', { body: { token, displayName: 'Uma Again', email: undelivered } })).status, 202);
    assert.equal(await waiting(undelivered), 0, 'asking again with an account makes no request');
    const listed = (await call('GET', '/accounts', { cookie: owner.cookie })).data.accounts.find(account => account.email === undelivered);
    assert.deepEqual([listed.role, listed.active, listed.awaitingSetup], ['board-admin', true, true]);
    // Resend while mail is still down says so, and changes nothing.
    const retry = await call('POST', '/accounts/' + user.uid + '/invite', { cookie: owner.cookie });
    assert.deepEqual([retry.status, retry.data], [502, { error: 'The invitation email could not be sent. Try Resend invitation again in a few minutes.' }]);
    // Mail back: Resend delivers one invitation to that person, and still one account.
    mailBehaviour = 'ok';
    const resent = await call('POST', '/accounts/' + user.uid + '/invite', { cookie: owner.cookie });
    assert.deepEqual([resent.status, resent.data], [200, { sent: true }]);
    assert.deepEqual(sent.map(message => message.to[0]), [undelivered]);
    assert.equal(await accounts(undelivered), 1);
  } finally {
    delete provider.mail;
    mailBehaviour = 'ok';
  }
});
