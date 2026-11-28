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
  return { base, call, errors };
}

test('a backend failure on the hosted service is not described as a local service', async t => {
  const { call, errors } = await serve(t, {
    verifyIdToken: async () => ({ uid: 'fictional-uid', auth_time: Math.floor(Date.now() / 1000) }),
    getUser: async () => { throw Object.assign(new Error('backend unavailable for fictional-uid'), { code: 'app/network-error' }); },
  });
  const { status, body } = await call('GET', '/me');
  assert.equal(status, 503);
  assert.doesNotMatch(body.error, /local/i);
  assert.match(body.error, /Team Login is unavailable/);
  assert.ok(errors.includes('Staff provider request failed: AUTH_NETWORK_ERROR'), 'the dependency failure is logged with its code');
  assert.ok(!errors.some(line => line.includes('fictional-uid')), 'but not with its message');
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

test('a shortcut that fails opens a page that says so, not raw JSON', async t => {
  const { base, errors } = await serve(t, {
    verifySessionCookie: async () => { throw new Error('backend unavailable'); },
  });
  for (const [path, status, text] of [
    ['/staff/launch/website', 503, 'Team Login is unavailable right now'],
    ['/staff/launch/no-such-shortcut', 404, 'Unknown shortcut'],
  ]) {
    const response = await fetch(base + path, { headers: { Cookie: '__Host-solaria_team=fictional' }, redirect: 'manual' });
    const body = await response.text();
    assert.equal(response.status, status, path);
    assert.match(response.headers.get('content-type'), /^text\/html/, path);
    assert.ok(body.includes('<h1>') && body.includes(text) && body.includes('href="/staff"'), path + ': ' + body);
  }
  assert.ok(errors.some(line => line.includes('Staff provider request failed')));
});

test('provider-controlled codes, names, stack frames and messages never reach the recovery log', async t => {
  let failure;
  const { call, errors } = await serve(t, {
    verifyIdToken: async () => { throw failure; },
  });
  for (const code of ['fictional-private-code', 'invalid code', 987654, null]) {
    failure = Object.assign(new Error('fictional-private-message'), {
      code, name: 'fictional-private-name', stack: 'Error\n    at fictional-private-frame',
    });
    const { status, body } = await call('GET', '/me');
    assert.equal(status, 503);
    assert.doesNotMatch(body.error, /fictional-private/);
  }
  assert.deepEqual(errors, Array(4).fill('Staff provider request failed: STAFF_PROVIDER_FAILURE'));
});
