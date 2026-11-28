// The 10-second sign-in memory on hosted portal reads (hosted-terminal.js), through the real request
// handler with an in-memory session store and a stand-in account service. No emulator or cloud project.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { staffServer } from './api.js';

process.env.TEAM_TERMINAL_ORIGIN = 'https://terminal.example.test';
const hash = value => createHash('sha256').update(value).digest('hex');
const rows = new Map();
const table = name => rows.get(name) ?? rows.set(name, new Map()).get(name);
const db = { collection: name => ({ doc: id => ({
  get: async () => ({ data: () => table(name).get(id) }),
  create: async value => { if (table(name).has(id)) throw new Error('exists'); table(name).set(id, value); },
  delete: async () => { table(name).delete(id); },
}) }) };
const accounts = new Map();
let reads = 0;
const auth = {
  async getUser(uid) {
    reads++;
    if (!accounts.has(uid)) throw Object.assign(new Error('no user'), { code: 'auth/user-not-found' });
    return structuredClone(accounts.get(uid));
  },
  async listUsers() { return { users: [...accounts.values()].map(account => structuredClone(account)) }; },
};
const person = (uid, role) => accounts.set(uid, { uid, email: uid + '@example.test', displayName: uid, disabled: false,
  providerData: [], customClaims: { role }, tokensValidAfterTime: new Date(Date.now() - 3600_000).toUTCString() });

let server, base, cookie;
before(async () => {
  server = staffServer({ auth, db, portalOrigin: 'https://portal.example.test', projectId: 'demo-memory', accepts: () => true }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => server.close());
beforeEach(() => {
  rows.clear(); accounts.clear(); reads = 0;
  person('admin', 'board-admin');
  person('staffer', 'staff');
  cookie = randomBytes(32).toString('base64url');
  table('teamBrowserSessions').set(hash(cookie), {
    uid: 'admin', authTime: Math.floor(Date.now() / 1000) - 60, expires: { toMillis: () => Date.now() + 3600_000 } });
});
const get = path => fetch(base + path, { headers: { Cookie: '__Host-solaria_team=' + cookie } });

test('page reads within 10 seconds reuse one sign-in check', async () => {
  assert.equal((await get('/me')).status, 200);
  assert.equal((await get('/me')).status, 200);
  assert.equal(reads, 1);
});

test('a demoted Board Admin loses the account list on the next request', async () => {
  assert.equal((await get('/me')).status, 200);
  const list = await get('/accounts');
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).accounts.map(account => account.uid), ['staffer']);
  accounts.get('admin').customClaims.role = 'staff';
  assert.equal((await get('/accounts')).status, 403);
});

test('a deactivated Board Admin loses the account list on the next request', async () => {
  assert.equal((await get('/me')).status, 200);
  accounts.get('admin').disabled = true;
  assert.equal((await get('/accounts')).status, 403);
});
