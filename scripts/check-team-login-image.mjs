// Smoke-test a built website image before it is pushed or given traffic:
//   node scripts/check-team-login-image.mjs IMAGE
//
// The image runs with no network at all (Docker's "none" network), production-mode settings and
// fictional mail values, so nothing it does can reach Google Cloud, an account or a mailbox. Every
// request below is signed out. The checks are the routes Terminal depends on: if /staff served the
// old launcher, or the staff API were off, every Terminal visit would end on a page with no sign-in.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const image = process.argv[2];
if (!image || process.argv.length > 3) {
  console.error('Usage: node scripts/check-team-login-image.mjs IMAGE');
  process.exit(2);
}

const tenant = 'team-login-prod-drkt6';
const settings = {
  TEAM_AUTH_MODE: 'production',
  TEAM_FIREBASE_PROJECT: 'gen-lang-client-0188652481',
  TEAM_FIREBASE_TENANT: tenant,
  TEAM_SESSION_DATABASE: 'team-login-prod',
  TEAM_PORTAL_ORIGIN: 'https://solariavc.com',
  TEAM_TERMINAL_ORIGIN: 'https://terminal.solariavc.com',
  TEAM_INVITE_EMAILS: '*',
  TEAM_MAIL_FROM: 'image-check@example.test',
  TEAM_RESEND_API_KEY: 'image-check-placeholder',
};

// Runs inside the container, against the server on its own loopback.
const probe = `
import { readFile } from 'node:fs/promises';
const base = 'http://127.0.0.1:8080', tenant = ${JSON.stringify(tenant)}, results = [];
const check = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail });
async function get(path, headers = {}) {
  try {
    const r = await fetch(base + path, { headers, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    return { status: r.status, type: r.headers.get('content-type') || '', location: r.headers.get('location'), build: r.headers.get('x-portal-build'), body: await r.text() };
  } catch (e) {
    return { status: 0, type: '', location: null, body: 'no answer (' + (e.cause?.code || e.name) + ')' };
  }
}
let up = false;
for (let i = 0; i < 150 && !up; i++) {
  try { await fetch(base + '/robots.txt'); up = true; } catch { await new Promise(r => setTimeout(r, 200)); }
}
if (!up) {
  console.log(JSON.stringify({ error: 'The server did not start.', log: await readFile('/tmp/server.log', 'utf8').catch(() => '') }));
  process.exit(0);
}
const staff = await get('/staff');
const entry = /src="\\/assets\\/(staff-[A-Za-z0-9_-]+\\.js)"/.exec(staff.body)?.[1];
check('/staff answers 200 with the staff page', staff.status === 200 && entry, 'status ' + staff.status);
const chunk = entry && /ConnectedPortal-[A-Za-z0-9_-]+\\.js/.exec((await get('/assets/' + entry)).body)?.[0];
check('/staff loads Team Login, not the old launcher', chunk, chunk || 'no portal chunk in ' + entry);
const portal = chunk ? (await get('/assets/' + chunk)).body : '';
check('the portal bundle holds the sign-in form', portal.includes('"Sign in"') && portal.includes('Forgot password?') && portal.includes('Have a code from your email?'));
check('the portal bundle signs in to tenant ' + tenant, portal.includes(JSON.stringify(tenant)));
const me = await get('/staff/local-api/me');
let error;
try { error = JSON.parse(me.body).error; } catch {}
check('signed-out GET /staff/local-api/me answers 401 JSON', me.status === 401 && me.type.startsWith('application/json') && error,
  'status ' + me.status + ', ' + me.type);
check('API answers name this image\\'s portal page, for the update notice', me.build === entry, String(me.build));
// The Owner's sign-up link and terminal panel (2026-11-29): the website passes them to the staff API, which needs
// join.js and terminal-admin.js in the image to load at all.
for (const path of ['/staff/local-api/join-link', '/staff/local-api/terminal-admin']) {
  const answer = await get(path);
  let refusal;
  try { refusal = JSON.parse(answer.body).error; } catch {}
  check('signed-out GET ' + path + ' reaches the staff API (401 JSON)', answer.status === 401 && refusal, 'status ' + answer.status);
}
check('the verifier\\'s identity module is in the image',
  await import('file:///app/staff-service/identity.js').then(m => typeof m.identityHeaders === 'function', () => false));
for (const id of ['terminal', 'terminal-admin']) {
  const launch = await get('/staff/launch/' + id);
  check('signed-out /staff/launch/' + id + ' goes to Team Login', launch.status === 303 && launch.location === '/staff?launch=' + id,
    'status ' + launch.status + (launch.location ? ' to ' + launch.location : ''));
}
const internal = await get('/guard/terminal');
check('the internal guard is not public', internal.status === 404, 'status ' + internal.status);
// There is no network here, so the real Firestore client cannot load credentials. A signed-in
// request must still get a plain 503, and the server must survive the stray copy of that failure
// the unpatched generated client would otherwise rethrow.
const outage = await get('/staff/local-api/me', { Cookie: '__Host-solaria_team=' + 'x'.repeat(43) });
check('a signed-in request without Firestore answers a plain 503', outage.status === 503
  && outage.body.includes('Team Login is unavailable') && !/credential|google/i.test(outage.body), 'status ' + outage.status + ', ' + outage.body.slice(0, 80));
await new Promise(r => setTimeout(r, 1000));
const serverLog = await readFile('/tmp/server.log', 'utf8');
check('the packaged Firestore client reported its fixed initialization diagnostic',
  serverLog.split('\\n').some(line => line.trim() === 'FIRESTORE_CLIENT_INIT_FAILED'));
const home = await get('/');
check('the home page answers 200, after that failure too', home.status === 200 && home.body.includes('id="root"'), 'status ' + home.status);
const sign = await get('/sign');
check('the Solaria Sign page answers 200', sign.status === 200 && sign.type.startsWith('text/html'), 'status ' + sign.status);
const missing = await get('/no-such-page');
check('an unknown address answers 404', missing.status === 404, 'status ' + missing.status);
console.log(JSON.stringify({ results }));
`;

const env = (values) => Object.entries(values).flatMap(([key, value]) => ['-e', key + '=' + value]);
const names = [];
function docker(args, input, timeout = 120_000) {
  const name = 'solaria-image-check-' + randomBytes(4).toString('hex');
  names.push(name);
  return spawnSync('docker', ['run', '--rm', '--name', name, '--network=none', ...args], { input, encoding: 'utf8', timeout });
}

let failed = 0;
const report = (ok, name, detail = '') => {
  if (!ok) failed++;
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail && !ok ? ' (' + detail + ')' : ''));
};

try {
  const run = docker(['-i', ...env(settings), image, 'sh', '-c',
    'node server/index.js >/tmp/server.log 2>&1 & exec node --input-type=module -'], probe);
  const line = (run.stdout || '').trim().split('\n').pop();
  let outcome;
  try { outcome = JSON.parse(line); } catch {}
  if (!outcome?.results) {
    report(false, 'the image starts and answers', outcome?.error || run.error?.message || (run.stderr || '').trim().slice(-400));
    if (outcome?.log) console.log(outcome.log.trim().slice(-2000));
  } else {
    for (const { name, ok, detail } of outcome.results) report(ok, name, detail);
  }

  // Configuration a service could still get wrong: each must stop the server before it listens.
  for (const [name, change, expected] of [
    ['refuses to start when the service names a different tenant', { TEAM_FIREBASE_TENANT: 'team-login-other' }, 'was built for Team Login tenant'],
    ['refuses to start with the staff API switched off', { TEAM_PORTAL_ENABLED: 'false' }, 'TEAM_PORTAL_ENABLED must stay true'],
  ]) {
    const refused = docker(env({ ...settings, ...change }).concat(image), undefined, 60_000);
    const output = (refused.stdout || '') + (refused.stderr || '');
    report(refused.status !== 0 && refused.status !== null && output.includes(expected), name,
      refused.status === null ? 'still running after 60 s' : 'exit ' + refused.status + ': ' + output.trim().slice(-300));
  }
} finally {
  for (const name of names) spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
}

console.log(failed ? failed + ' check(s) failed for ' + image : 'All checks passed for ' + image);
process.exit(failed ? 1 : 0);
