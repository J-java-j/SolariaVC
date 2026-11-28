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
const website = { TEAM_PORTAL_ENABLED: 'true', TEAM_AUTH_MODE: 'staging', TEAM_TERMINAL_ORIGIN: 'https://terminal.example.test' };

async function serve(t, script, env, nodeOptions = []) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, [...nodeOptions, script], {
    cwd: new URL('./', import.meta.url),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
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
  return { base, running: () => child.exitCode === null && child.signalCode === null, log: () => log };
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
  assert.doesNotMatch(log(), /fictional-private-dependency-detail|x{43}/);
});

test('a Google client that leaves its failed setup unhandled does not stop the website', { timeout: 20000 }, async t => {
  // Node's default mode, as the website runs in production.
  const server = await serve(t, 'fixtures/outage-website.mjs', { ...website, OUTAGE_KIND: 'stray' });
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
  const strays = server.log().split('\n').filter(line => line.includes('had no handler')).map(line => JSON.parse(line));
  assert.equal(strays.length, 2, server.log());
  assert.equal(strays[0].severity, 'ERROR');
  assert.ok(strays[0].at.some(frame => frame.includes('outage-provider.mjs')), 'the log says where it came from');
  assert.doesNotMatch(server.log(), /fictional-private-dependency-detail|x{43}/);
});

test('the verifier keeps answering after the same kind of failure', { timeout: 20000 }, async t => {
  const server = await serve(t, 'fixtures/outage-verifier.mjs', {
    TEAM_FIREBASE_PROJECT: 'demo-outage', TEAM_FIREBASE_TENANT: 'demo-outage-tenant',
    TEAM_TERMINAL_CALLER: 'terminal@example.test', TEAM_VERIFIER_ORIGIN: 'https://verifier.example.test',
  });
  const check = () => fetch(server.base + '/guard/terminal', { headers: { Authorization: 'Bearer fictional', 'X-Terminal-Session': handle } });
  assert.equal((await check()).status, 503);
  await setTimeout(100);
  assert.ok(server.running(), 'the verifier stopped:\n' + server.log());
  assert.equal((await check()).status, 204);
  assert.match(server.log(), /had no handler/);
  assert.doesNotMatch(server.log(), /fictional-private-dependency-detail|x{43}/);
});
