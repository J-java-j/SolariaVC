import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { once } from 'node:events';
import { staffServer } from './api.js';
import { connectEmulator } from './provider.js';
import { seed, fixturePassword, passwordSignIn } from './fixtures.js';
import { invite as deliverInvite } from './invitations.js';

const provider = connectEmulator(true);
const server = staffServer(provider);
let base;
const sessions = {};

async function api(method, path, token, fields) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(base + path, { method, headers, body: JSON.stringify(fields) });
  return { status: response.status, data: await response.json() };
}

async function signIn(email, password) {
  const response = await passwordSignIn(provider.identity, email, password);
  assert.equal(response.status, 200);
  return (await response.json()).idToken;
}

before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  await seed(provider);
  await seed(provider);
  for (const role of ['staff', 'board-admin', 'owner']) {
    sessions[role] = await signIn(role + '@example.test', fixturePassword);
  }
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
});

test('provider signs in each role and the API returns its own profile', async () => {
  for (const [role, token] of Object.entries(sessions)) {
    const { status, data } = await api('GET', '/me', token);
    assert.equal(status, 200);
    assert.equal(data.uid, 'seed-' + role);
    assert.equal(data.role, role);
    assert.equal(data.active, true);
  }
  assert.equal((await api('GET', '/me')).status, 401);
  assert.equal((await api('GET', '/me', 'invalid')).status, 401);
  assert.equal((await passwordSignIn(provider.identity, 'owner@example.test', 'Wrong-password')).ok, false);
});

test('a Firebase login without a portal role grants no portal access', async () => {
  await provider.auth.createUser({ email: 'outside@example.test', password: fixturePassword });
  const token = await signIn('outside@example.test', fixturePassword);
  assert.equal((await api('GET', '/me', token)).status, 403);
  assert.equal((await api('GET', '/accounts', token)).status, 403);
});

test('browser session exchange, launch decisions and cookie mutation checks', async () => {
  const headers = { Origin: provider.portalOrigin, Authorization: 'Bearer ' + sessions.staff, 'X-Team-Request': '1' };
  assert.equal((await fetch(base + '/session', { method: 'POST', headers: { ...headers, Origin: 'https://unrelated.example' } })).status, 403);
  const exchange = await fetch(base + '/session', { method: 'POST', headers });
  assert.equal(exchange.status, 200);
  const setCookie = exchange.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  const Cookie = setCookie.split(';')[0];
  assert.equal((await fetch(base + '/me', { headers: { Cookie } })).status, 200);
  assert.equal((await fetch(base + '/session', { method: 'DELETE', headers: { Cookie } })).status, 403);
  assert.equal((await fetch(base + '/staff/launch/terminal-admin', { headers: { Cookie } })).status, 403);
  assert.equal((await fetch(base + '/staff/launch/unknown', { headers: { Cookie } })).status, 404);
  const loggedOut = await fetch(base + '/session', { method: 'DELETE', headers: { Cookie, Origin: provider.portalOrigin, 'X-Team-Request': '1' } });
  assert.match(loggedOut.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await fetch(base + '/guard/sign-team', { redirect: 'manual' })).status, 401);
});

const staffInput = { email: 'invite@example.test', displayName: 'Taylor Ellis', role: 'staff' };
test('Staff cannot list, create, or edit accounts', async () => {
  assert.equal((await api('GET', '/accounts', sessions.staff)).status, 403);
  assert.equal((await api('POST', '/accounts', sessions.staff, staffInput)).status, 403);
  assert.equal((await api('PATCH', '/accounts/seed-staff', sessions.staff, { active: false })).status, 403);
});

test('Board Admin roster and management are limited to Staff, even when changing a target role', async () => {
  const board = sessions['board-admin'];
  const other = await api('POST', '/accounts', sessions.owner, { ...staffInput, email: 'second@example.test', role: 'board-admin' });
  assert.equal(other.status, 201);
  const roster = await api('GET', '/accounts', board);
  assert.equal(roster.status, 200);
  assert.deepEqual(roster.data.accounts.map(user => user.role), ['staff']);
  for (const target of [other.data.uid, 'seed-board-admin', 'seed-owner']) {
    for (const patch of [{ active: false }, { role: 'staff' }, { displayName: 'New name' }]) {
      assert.equal((await api('PATCH', '/accounts/' + target, board, patch)).status, 403);
    }
  }
  for (const role of ['board-admin', 'owner']) {
    assert.equal((await api('POST', '/accounts', board, { ...staffInput, role })).status, 403);
    assert.equal((await api('PATCH', '/accounts/seed-staff', board, { role })).status, 403);
  }
  assert.equal((await api('PATCH', '/accounts/seed-owner', sessions.owner, { active: false })).status, 403);
  assert.equal((await api('POST', '/accounts', sessions.owner, { ...staffInput, role: 'owner' })).status, 403);
  const ownerRoster = await api('GET', '/accounts', sessions.owner);
  assert.deepEqual(new Set(ownerRoster.data.accounts.map(row => row.role)), new Set(['staff', 'board-admin']));
});

test('Board Admin invites and edits Staff; recipient sets own password once in emulator', async () => {
  const board = sessions['board-admin'];
  const added = await api('POST', '/accounts', board, staffInput);
  assert.equal(added.status, 201);
  const uid = added.data.uid;
  assert.deepEqual(added.data, { uid, ...staffInput, active: true });
  assert.equal((await api('POST', '/accounts', board, staffInput)).status, 409);
  assert.equal((await api('POST', '/accounts/' + uid + '/invite', sessions.staff)).status, 403);
  assert.equal((await api('POST', '/accounts/seed-owner/invite', board)).status, 403);
  assert.equal((await api('POST', '/accounts/' + uid + '/invite', board)).status, 200);
  assert.equal((await passwordSignIn(provider.identity, staffInput.email, fixturePassword)).ok, false);
  const outbox = await fetch(provider.base + '/emulator/v1/projects/' + provider.projectId + '/oobCodes');
  const { oobCodes } = await outbox.json();
  const invite = oobCodes.filter(item => item.email === staffInput.email && item.requestType === 'PASSWORD_RESET').at(-1);
  assert.ok(invite);
  assert.equal(new URL(invite.oobLink).origin, provider.base);
  const password = 'Chosen-by-Taylor-123';
  const redeem = () => fetch(provider.identity + '/accounts:resetPassword?key=local-demo', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ oobCode: invite.oobCode, newPassword: password })
  });
  assert.equal((await redeem()).status, 200);
  assert.equal((await redeem()).ok, false);
  const token = await signIn(staffInput.email, password);
  assert.equal((await api('POST', '/accounts/' + uid + '/invite', board)).status, 400);
  const path = '/accounts/' + uid;
  assert.equal((await api('PATCH', path, board, { displayName: 'Taylor Reed' })).status, 200);
  assert.equal((await api('GET', '/me', token)).data.displayName, 'Taylor Reed');
  assert.equal((await api('PATCH', path, board, { active: false })).status, 200);
  assert.equal((await api('GET', '/me', token)).status, 403);
  assert.equal((await passwordSignIn(provider.identity, staffInput.email, password)).ok, false);
  assert.equal((await api('PATCH', path, board, { active: true })).status, 200);
  assert.equal((await api('GET', '/me', await signIn(staffInput.email, password))).data.uid, uid);
});

test('staging invitation message links to the portal password form', async t => {
  const email = 'recipient@example.test';
  let mail;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.resend.com/emails');
    mail = JSON.parse(options.body);
    return new Response('{}');
  });
  await deliverInvite({ auth: { generatePasswordResetLink: async () => 'https://auth.example.test/?oobCode=fictional-mail-fixture' },
    portalOrigin: 'https://team.example.test', mail: { sender: 'sender@example.test', key: 'fixture' } }, email);
  assert.deepEqual(mail.to, [email]);
  assert.match(mail.html, /href="https:\/\/team\.example\.test\/staff#invite=fictional-mail-fixture"/);
  assert.ok(mail.text.includes('https://team.example.test/staff#invite=fictional-mail-fixture'));
});

test('Owner demotion and deactivation take effect on the next request with the same Board Admin token', async () => {
  const token = sessions['board-admin'];
  const before = (await api('GET', '/me', token)).data;
  const path = '/accounts/' + before.uid;
  assert.equal((await api('GET', '/accounts', token)).status, 200);
  const demoted = await api('PATCH', path, sessions.owner, { role: 'staff', displayName: 'Riley Morgan' });
  assert.equal(demoted.status, 200);
  assert.equal((await api('GET', '/accounts', token)).status, 403);
  assert.equal((await api('POST', '/accounts', token, staffInput)).status, 403);
  const me = await api('GET', '/me', token);
  assert.deepEqual(me.data, { ...before, role: 'staff', displayName: 'Riley Morgan' });
  assert.equal((await api('PATCH', path, sessions.owner, { role: 'board-admin' })).status, 200);
  assert.equal((await api('GET', '/accounts', token)).status, 200);
  assert.equal((await api('PATCH', path, sessions.owner, { active: false })).status, 200);
  assert.equal((await api('GET', '/accounts', token)).status, 403);
  assert.equal((await api('GET', '/me', token)).status, 403);
  assert.equal((await passwordSignIn(provider.identity, before.email, fixturePassword)).ok, false);
  assert.equal((await api('PATCH', path, sessions.owner, { active: true })).status, 200);
  const restored = await signIn(before.email, fixturePassword);
  assert.equal((await api('GET', '/me', restored)).data.uid, before.uid);
  assert.equal((await api('GET', '/accounts', restored)).status, 200);
});

test('an invitation delivery failure preserves the pending account for a retry', async t => {
  const email = 'pending-retry@example.test';
  const failure = t.mock.method(provider.auth, 'generatePasswordResetLink', async () => {
    throw new Error('fictional-private-mail-detail');
  });
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(line));
  const result = await api('POST', '/accounts', sessions.owner, { email, displayName: 'Retry Person', role: 'staff' });
  assert.equal(result.status, 502);
  assert.deepEqual(result.data, { error: 'Account created. Use Resend invitation to retry delivery.' });
  const account = await provider.auth.getUserByEmail(email);
  t.after(() => provider.auth.deleteUser(account.uid));
  const roster = await api('GET', '/accounts', sessions.owner);
  assert.equal(roster.data.accounts.find(row => row.uid === account.uid).awaitingSetup, true);
  failure.mock.restore();
  assert.equal((await api('POST', '/accounts/' + account.uid + '/invite', sessions.owner)).status, 200);
  assert.equal((await provider.auth.getUserByEmail(email)).uid, account.uid);
  assert.doesNotMatch(logs.join(' '), /Retry Person|pending-retry@|fictional-private-mail-detail/);
  assert.deepEqual(logs.map(line => JSON.parse(line).action), ['created', 'invitation resent']);
});

test('each account change is logged with who made it and what changed', async t => {
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  t.after(() => { console.log = original; });
  const created = await api('POST', '/accounts', sessions.owner, { email: 'audit-' + Date.now() + '@example.test', displayName: 'Audit Person', role: 'staff' });
  assert.equal(created.status, 201);
  t.after(() => provider.auth.deleteUser(created.data.uid));
  const path = '/accounts/' + created.data.uid;
  assert.equal((await api('PATCH', path, sessions.owner, { role: 'board-admin' })).status, 200);
  assert.equal((await api('POST', path + '/invite', sessions.owner)).status, 200);
  assert.equal((await api('PATCH', path, sessions.owner, { active: false })).status, 200);
  const boardAdmin = await signIn('board-admin@example.test', fixturePassword);
  assert.equal((await api('PATCH', path, boardAdmin, { active: true })).status, 403);
  const changes = lines.map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(entry => entry?.event === 'team-account-change');
  assert.deepEqual(changes.map(entry => entry.action), ['created', 'updated', 'invitation resent', 'updated'], 'a refused change is not logged');
  const [made, promoted, resent, deactivated] = changes;
  assert.equal(made.severity, 'NOTICE');
  assert.deepEqual(made.actor, { uid: 'seed-owner', role: 'owner' });
  assert.deepEqual(made.target, { uid: created.data.uid });
  assert.deepEqual(made.after, { role: 'staff', active: true });
  assert.doesNotMatch(JSON.stringify(changes), /@example\.test|Audit Person/);
  assert.deepEqual([promoted.before, promoted.after], [{ role: 'staff' }, { role: 'board-admin' }]);
  assert.equal(resent.target.uid, created.data.uid);
  assert.deepEqual([deactivated.before, deactivated.after], [{ active: true }, { active: false }]);
});

test('a working emailed code reveals only whether it activates an account or resets its password', async t => {
  const origin = { Origin: provider.portalOrigin, 'X-Team-Request': '1', 'Content-Type': 'application/json' };
  const check = (body, headers = origin) => fetch(base + '/code', { method: 'POST', headers, body: JSON.stringify(body) })
    .then(async response => ({ status: response.status, data: await response.json() }));
  const email = 'purpose-' + Date.now() + '@example.test';
  const user = await provider.auth.createUser({ email });
  t.after(() => provider.auth.deleteUser(user.uid));
  const issue = async () => new URL(await provider.auth.generatePasswordResetLink(email)).searchParams.get('oobCode');
  const [first, later] = [await issue(), await issue()];
  const redeem = code => fetch(provider.identity + '/accounts:resetPassword?key=local-demo', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ oobCode: code, newPassword: fixturePassword }) });
  for (let i = 0; i < 2; i++) assert.deepEqual(await check({ code: first }), { status: 200, data: { purpose: 'activation' } });
  assert.equal((await redeem(first)).ok, true, 'checking did not use the code');
  // The account decides: an earlier invitation's spare code is a reset once the account is active.
  assert.deepEqual(await check({ code: later }), { status: 200, data: { purpose: 'reset' } });
  for (const code of [first, later.slice(0, 30)]) {
    assert.deepEqual(await check({ code }), { status: 400, data: { error: 'This code can’t be used.' } });
  }
  for (const body of [{}, { code: 'short' }, { code: later, email }, { code: later, purpose: 'activation' }]) {
    assert.deepEqual(await check(body), { status: 400, data: { error: 'Enter your code.' } });
  }
  for (const headers of [{ ...origin, Origin: 'https://other.example.test' }, { ...origin, 'X-Team-Request': '0' }]) {
    assert.equal((await check({ code: later }, headers)).status, 403);
  }
  assert.deepEqual((await provider.auth.getUser(user.uid)).customClaims ?? {}, {}, 'a code check grants nothing');
});

test('invalid edits cannot change identity or partially update the account', async () => {
  for (const fields of [{ active: 'false' }, { uid: 'replaced' }, { displayName: ' ', active: false }, { role: 'owner' }]) {
    assert.ok((await api('PATCH', '/accounts/seed-staff', sessions.owner, fields)).status >= 400);
  }
  assert.equal((await api('GET', '/me', sessions.staff)).data.active, true);
});
