// What people see when Team Login's backend fails. Runs the real request handler with a stand-in for
// the hosted provider, so no emulator or cloud project is involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { staffServer } from './api.js';

const origin = 'https://team.example.test';

async function serve(t, auth) {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  const server = staffServer({ auth, projectId: 'demo-errors', portalOrigin: origin }).listen(0, '127.0.0.1');
  t.after(() => { console.error = original; server.close(); });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, path) => {
    const response = await fetch(base + path, { method,
      headers: { Authorization: 'Bearer fictional-token', 'X-Team-Request': '1', Origin: origin } });
    return { status: response.status, body: await response.json() };
  };
  return { call, errors };
}

test('a backend failure on the hosted service is not described as a local service', async t => {
  const { call, errors } = await serve(t, {
    verifyIdToken: async () => ({ uid: 'fictional-uid', auth_time: Math.floor(Date.now() / 1000) }),
    getUser: async () => { throw new Error('backend unavailable'); },
  });
  const { status, body } = await call('GET', '/me');
  assert.equal(status, 503);
  assert.doesNotMatch(body.error, /local/i);
  assert.match(body.error, /Team Login is unavailable/);
  assert.ok(errors.some(line => line.includes('backend unavailable')), 'the cause reaches the server log');
});

test('a sign-in token from another tenant is reported as a configuration problem', async t => {
  const { call, errors } = await serve(t, {
    verifyIdToken: async () => { throw Object.assign(new Error('Mismatching tenant ID'), { code: 'auth/mismatching-tenant-id' }); },
  });
  const { status, body } = await call('POST', '/session');
  assert.equal(status, 503);
  assert.doesNotMatch(body.error, /local/i);
  assert.match(body.error, /set up incorrectly/);
  assert.ok(errors.some(line => line.includes('TEAM_FIREBASE_TENANT')), 'the log names the setting to check');
});
