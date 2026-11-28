// The contact form's limit must follow the address Cloud Run saw, not one the caller wrote.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
let server, base;

before(async () => {
  const port = await new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
  // RESEND_API_KEY is set to empty so a local .env can never supply one: a post that passes the limit
  // then fails at delivery (502) without sending anything.
  server = spawn(process.execPath, ['server/index.js'], { cwd: root, stdio: 'ignore', env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'production', PORT: String(port), RESEND_API_KEY: '',
  } });
  base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/healthz')).ok) return; } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error('the server did not start');
});
after(() => server?.kill());

const post = (forwardedFor) => fetch(base + '/api/contact', {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': forwardedFor },
  body: JSON.stringify({ name: 'Fictional Sender', email: 'sender@example.test', message: 'A fictional test message.', kind: 'other' }),
}).then((response) => response.status);

test('changing the first X-Forwarded-For entry does not escape the contact limit', async () => {
  // Cloud Run appends the address it received the request from; the caller controls everything before it.
  const statuses = [];
  for (let i = 0; i < 7; i++) statuses.push(await post(`198.51.100.${i}, 203.0.113.7`));
  assert.deepEqual(statuses, [502, 502, 502, 502, 502, 429, 429]);
  assert.equal(await post('198.51.100.9, 203.0.113.8'), 502, 'another client keeps its own limit');
});
