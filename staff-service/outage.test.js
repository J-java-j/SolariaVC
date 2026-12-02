// A Firestore outage, through the real website and verifier entry points with stand-in providers
// (fixtures/outage-*.mjs). Each runs as a child process, so a crash fails the test. No Google project,
// credentials or network are used. Needs the website built (`npm run build` at the root) and
// Node 22.15 or later. From staff-service: npm run test:outage
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';

const handle = 'x'.repeat(43);
const headers = { Cookie: '__Host-solaria_team=' + handle };
const verifier = {
  TEAM_FIREBASE_PROJECT: 'demo-outage', TEAM_FIREBASE_TENANT: 'demo-outage-tenant',
  TEAM_TERMINAL_CALLER: 'terminal@example.test', TEAM_VERIFIER_ORIGIN: 'https://verifier.example.test',
};
const website = { TEAM_PORTAL_ENABLED: 'true', TEAM_AUTH_MODE: 'staging', TEAM_TERMINAL_ORIGIN: 'https://terminal.example.test' };

async function serve(t, script, env, nodeOptions = []) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, [...nodeOptions, script], {
    cwd: new URL('./', import.meta.url),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log += data; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const ended = once(child, 'exit');
      child.kill();
      await ended;
    }
  });
  const base = 'http://127.0.0.1:' + port;
  for (;;) {
    assert.equal(child.exitCode, null, 'exited during startup:\n' + log);
    try { await fetch(base + '/'); break; } catch { await setTimeout(25); }
  }
  return { base, child, running: () => child.exitCode === null && child.signalCode === null, log: () => log };
}

test('a Firestore outage fails closed without terminating the website or leaking provider details', { timeout: 20000 }, async t => {
  // Strict mode: the website's own code must leave no failure unhandled.
  const { base, log } = await serve(t, 'fixtures/outage-website.mjs', website, ['--unhandled-rejections=strict']);
  for (const [path, type] of [['/staff/local-api/me', 'application/json'], ['/staff/launch/terminal', 'text/html']]) {
    const response = await fetch(base + path, { headers, redirect: 'manual' });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('location'), null);
    assert.ok(response.headers.get('content-type').startsWith(type));
    const body = await response.text();
    assert.match(body, /Team Login is unavailable/);
    assert.doesNotMatch(body, /fictional-private|UNAVAILABLE|x{43}/);
  }
  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /id="root"/);
  const healthy = await fetch(base + '/staff/local-api/me', { headers });
  assert.equal(healthy.status, 200);
  assert.equal((await healthy.json()).uid, 'fictional-staff');
  // The hosted website has its own list of staff API routes. A code check from another site reaches the API and is refused.
  const codeCheck = await fetch(base + '/staff/local-api/code', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://other.example.test' }, body: '{}' });
  assert.deepEqual([codeCheck.status, await codeCheck.json()], [403, { error: 'Access denied.' }]);
  // So do the sign-up link's and the Owner panel's routes (live since 2026-11-29); an unknown one is the website's 404.
  for (const path of ['/join', '/join/check', '/join-link', '/join-requests/' + 'a'.repeat(64), '/terminal-admin/mode']) {
    const refused = await fetch(base + '/staff/local-api' + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://other.example.test' }, body: '{}' });
    assert.deepEqual([path, refused.status, await refused.json()], [path, 403, { error: 'Access denied.' }]);
  }
  assert.equal((await fetch(base + '/staff/local-api/join-requests/not-an-id', { method: 'POST' })).status, 404);
  // Every API answer names the portal page this build serves, so an open tab from an older build can offer a reload.
  const built = /\/assets\/(staff-[A-Za-z0-9_-]+\.js)/.exec(await (await fetch(base + '/staff')).text())?.[1];
  assert.ok(built);
  assert.equal(healthy.headers.get('x-portal-build'), built);
  assert.doesNotMatch(log(), /fictional-private-dependency-detail|x{43}/);
});

test('failed initialization in either installed Firestore client leaves the website serving', { timeout: 20000 }, async t => {
  // Even strict rejection handling must survive the detached SDK observer.
  const server = await serve(t, 'fixtures/outage-website.mjs', { ...website, OUTAGE_KIND: 'sdk' }, ['--unhandled-rejections=strict']);
  for (let round = 1; round <= 2; round++) {
    const response = await fetch(server.base + '/staff/local-api/me', { headers });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /Team Login is unavailable/);
    await setTimeout(100);
    assert.ok(server.running(), 'the website stopped after failure ' + round + ':\n' + server.log());
  }
  const home = await fetch(server.base + '/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /id="root"/);
  const healthy = await fetch(server.base + '/staff/local-api/me', { headers });
  assert.equal(healthy.status, 200);
  assert.equal((await healthy.json()).uid, 'fictional-staff');
  const diagnostics = server.log().split(/\r?\n/).filter(line => line === 'FIRESTORE_CLIENT_INIT_FAILED');
  assert.equal(diagnostics.length, 2, server.log());
  assert.doesNotMatch(server.log(), /fictional-private|x{43}/);
});

test('the verifier keeps answering after the same kind of failure', { timeout: 20000 }, async t => {
  const server = await serve(t, 'fixtures/outage-verifier.mjs', verifier, ['--unhandled-rejections=strict']);
  const check = () => fetch(server.base + '/guard/terminal', { headers: { Authorization: 'Bearer fictional', 'X-Terminal-Session': handle } });
  const failed = await check();
  assert.equal(failed.status, 503);
  assert.equal(await failed.text(), '');
  await setTimeout(100);
  assert.ok(server.running(), 'the verifier stopped:\n' + server.log());
  assert.equal((await check()).status, 204);
  assert.match(server.log(), /^FIRESTORE_CLIENT_INIT_FAILED$/m);
  assert.doesNotMatch(server.log(), /fictional-private|x{43}/);
});

for (const [name, script, env] of [
  ['website', 'fixtures/outage-website.mjs', website],
  ['verifier', 'fixtures/outage-verifier.mjs', verifier],
]) {
  test(name + ' terminates on an unrelated unhandled rejection', { timeout: 20000 }, async t => {
    const { child, log } = await serve(t, script, env);
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
    child.send('reject-unrelated');
    const [code, signal] = await exited;
    assert.equal(code, 1);
    assert.equal(signal, null);
    assert.match(log(), /TypeError: fictional unrelated application failure/);
  });
}
