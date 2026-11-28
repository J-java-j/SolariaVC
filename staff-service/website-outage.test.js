import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';

test('a Firestore outage fails closed without terminating the website or leaking provider details', { timeout: 20000 }, async t => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['--unhandled-rejections=strict', 'fixtures/outage-website.mjs'], {
    cwd: new URL('./', import.meta.url),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(port),
      TEAM_PORTAL_ENABLED: 'true', TEAM_AUTH_MODE: 'staging', TEAM_TERMINAL_ORIGIN: 'https://terminal.example.test' },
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
  while (!log.includes('server listening')) {
    assert.equal(child.exitCode, null, 'server exited during startup');
    await setTimeout(25);
  }
  const headers = { Cookie: '__Host-solaria_team=' + 'x'.repeat(43) };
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
  assert.doesNotMatch(log, /fictional-private-dependency-detail|x{43}/);
});
