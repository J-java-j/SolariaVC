// The features live since 2026-11-29 (Johnson's live-site-2026-12-01 branch), as people use them in Chrome, on top of
// the Settings and email-code work: the dashboards' Terminal Admin entry and the Owner's terminal panel, the sign-up
// link with the Owner's approval, Delete for inactive accounts, the updated-portal notice and the homepage's Log in.
//
// Needs the local Auth emulator on 9099 (the page signs in there in development) and a Firestore emulator for the
// portal's session database, which the sign-up link and the panel need. From staff-service, with Java 21 or newer:
//   npx firebase emulators:exec --only firestore --project demo-solaria-staff --config firebase.test.json "node --test owner-features-browser.test.js"
// It runs its own API and Vite, makes its own fictional accounts and deletes them, captures every email in memory, and
// blocks any request that would leave this computer, except the site's public web fonts when OWNER_FEATURES_SCREENSHOTS
// names a folder to save the screens in. The terminal is a stand-in (see owner-features.test.js).
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { createServer as listenProbe } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getFirestore } from 'firebase-admin/firestore';
import { chromium } from 'playwright-core';
import { build, createServer as createVite, loadConfigFromFile, preview } from 'vite';
import { staffServer } from './api.js';
import { hostedTerminal } from './hosted-terminal.js';
import { connectEmulator, provision } from './provider.js';

const TERMINAL = 'https://terminal.example.test';
process.env.TEAM_TERMINAL_ORIGIN = TERMINAL;
delete process.env.TEAM_TERMINAL_HANDOFF;
const screenshots = process.env.OWNER_FEATURES_SCREENSHOTS;
const provider = connectEmulator();
const db = getFirestore(provider.auth.app, 'team-staging-test');
provider.db = db;
const verifier = hostedTerminal(provider.auth, db);
const fonts = new Set(['fonts.googleapis.com', 'fonts.gstatic.com', 'api.fontshare.com', 'cdn.fontshare.com']);
const phone = { width: 390, height: 844 }, desktop = { width: 1280, height: 900 };
const mail = [];
const inbox = email => mail.filter(message => message.to[0] === email);
const terminalSessions = new Map();
const terminalAsks = [];
let terminalMode = 'auto';
let root, site, staff, api, vite, browser, cache;
const made = [];
const people = {};

const button = (page, name) => page.getByRole('button', { name, exact: true });
const link = (page, name) => page.getByRole('link', { name, exact: true });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const field = (page, name) => page.getByLabel(name, { exact: true });

async function terminal(url, init = {}) {
  terminalAsks.push((init.method || 'GET') + ' ' + url.pathname);
  if (url.pathname === '/team/session' && init.method === 'POST') {
    let grant;
    try { grant = await verifier.exchange(new URLSearchParams(init.body).get('ticket')); } catch (err) { return new Response('', { status: err.status === 403 ? 403 : 401 }); }
    const cookie = randomBytes(32).toString('base64url');
    terminalSessions.set(cookie, grant.handle);
    return new Response(null, { status: 303, headers: [['Location', grant.entry], ['Set-Cookie', '__Host-solaria_terminal_portal=' + cookie + '; Path=/; Secure']] });
  }
  const handle = terminalSessions.get(/solaria_terminal_portal=([A-Za-z0-9_-]{43})/.exec(init.headers?.Cookie || '')?.[1]);
  if (!handle) return new Response('', { status: 401 });
  const who = await verifier.check(handle, 'terminal-admin').catch(() => null);
  if (who?.role !== 'owner') return new Response('', { status: 403 });
  if (url.pathname === '/api/admin/mode') terminalMode = JSON.parse(init.body).mode;
  return Response.json({ sso: true, on: [{ name: 'Riley Example', role: 'board-admin' }, { name: 'Avery Example', role: 'staff' }],
    budget: { spent_today: 120, allowance: 2000, uncapped: false, month_left: 40000, mode: terminalMode, factor: 1 }, watching: 3, key_error: null });
}

async function freePort() {
  const probe = listenProbe().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function account(name, role, password = true) {
  const email = name.toLowerCase().replace(/\W+/g, '-') + '-' + randomUUID().slice(0, 8) + '@example.test';
  const created = await provision(provider, { email, displayName: name, ...(password ? { password: 'Fictional-' + email } : {}) }, role);
  made.push(created.uid);
  return { ...created, email, name, password: 'Fictional-' + email };
}

before(async () => {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:9180', 'run under the Firestore emulator (see the top of this file)');
  root = fileURLToPath(new URL('../', import.meta.url));
  process.chdir(root);   // Tailwind resolves its content globs from the website root.
  const local = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(String(input));
    if (url.href === 'https://api.resend.com/emails') {
      const message = JSON.parse(options.body);
      assert.match(message.to[0], /@example\.test$/);
      mail.push(message);
      return Response.json({ id: 'captured' });
    }
    if (url.origin === TERMINAL) return terminal(url, options);
    assert.equal(url.hostname, '127.0.0.1');
    return local(input, options);
  };
  provider.mail = { sender: 'Solaria Team <team@example.test>', key: 'captured-locally' };
  // The API reads the portal's address when it starts (the sign-up link is made with it), so Vite's comes first.
  const apiPort = await freePort();
  const { config } = await loadConfigFromFile({ command: 'serve', mode: 'development' }, join(root, 'vite.config.ts'));
  for (const [path, rule] of Object.entries(config.server.proxy)) {
    if (!path.includes('/staff/')) continue;
    if (typeof rule === 'string') config.server.proxy[path] = 'http://127.0.0.1:' + apiPort;
    else rule.target = 'http://127.0.0.1:' + apiPort;
  }
  cache = await mkdtemp(join(tmpdir(), 'solaria-owner-features-'));
  vite = await createVite({ ...config, root, configFile: false, cacheDir: cache, logLevel: 'error',
    server: { ...config.server, host: '127.0.0.1', port: 0, hmr: false, watch: null } });
  await vite.listen();
  site = 'http://127.0.0.1:' + vite.httpServer.address().port;
  staff = site + '/staff';
  provider.portalOrigin = site;
  api = staffServer(provider).listen(apiPort, '127.0.0.1');
  await once(api, 'listening');
  people.owner = await account('Olive Owner', 'owner');
  people.admin = await account('Blake Board', 'board-admin');
  people.staff = await account('Sam Staff', 'staff');
  browser = await chromium.launch({ channel: 'chrome' });
  if (screenshots) await mkdir(screenshots, { recursive: true });
});

after(async () => {
  await browser?.close();
  await vite?.close();
  api?.close();
  for (const uid of made) await provider.auth.deleteUser(uid).catch(() => {});
  for (const message of mail) {
    const found = await provider.auth.getUserByEmail(message.to[0]).catch(() => null);
    if (found) await provider.auth.deleteUser(found.uid);
  }
  await db.terminate();
  if (cache) await rm(cache, { recursive: true, force: true });
});

async function open(t, viewport = desktop, url = staff) {
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
  t.after(() => context.close());
  await context.route('**/*', route => {
    const { hostname } = new URL(route.request().url());
    return hostname === '127.0.0.1' || (screenshots && fonts.has(hostname)) ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  if (url) await page.goto(url);
  return page;
}

async function signIn(page, who, title) {
  await field(page, 'Email').fill(who.email);
  await field(page, 'Password').fill(who.password);
  await button(page, 'Sign in').click();
  await heading(page, title).waitFor();
}

// Small controls are noted, not failed: the live pages' own text buttons are smaller than this branch's 42 px rule.
async function shot(t, page, name) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ' scrolls sideways');
  const small = [];
  for (const control of await page.locator('main input:visible, main button:visible, main a:visible, main select:visible').all()) {
    const box = await control.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= page.viewportSize().width + 0.5, name + ': control cut off');
    if (box.height < 42) small.push((await control.innerText().catch(() => '')).trim() || await control.getAttribute('aria-label'));
  }
  if (small.length) t.diagnostic(name + ' @' + page.viewportSize().width + ': under 42 px tall: ' + JSON.stringify([...new Set(small)]));
  if (!screenshots) return;
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(screenshots, name + '-' + page.viewportSize().width + '.png'), fullPage: true, animations: 'disabled', caret: 'initial' });
}

test('Terminal Admin: the Owner alone has an entry; Board Admins and staff have neither the link nor the panel', { timeout: 120000 }, async t => {
  for (const viewport of [desktop, phone]) {
    for (const [who, title] of [['admin', 'Board Admin dashboard'], ['staff', 'Staff dashboard']]) {
      const page = await open(t, viewport);
      const asked = [];
      page.on('request', request => asked.push(new URL(request.url()).pathname));
      await signIn(page, people[who], title);
      await page.waitForLoadState('networkidle');
      assert.equal(await page.locator('.portal-user-name small').textContent(), who === 'admin' ? 'Board Admin' : 'Staff');
      assert.equal(await link(page, 'Terminal Admin').count(), 0);
      assert.equal(await page.locator('a[href*="launch/terminal-admin"]').count(), 0);
      assert.equal(await page.locator('.portal-terminal-admin').count(), 0);
      assert.deepEqual(await page.locator('.portal-admin-grid > *').allInnerTexts(), who === 'admin' ? ['Manage Staff'] : []);
      assert.equal(asked.some(path => path.includes('/terminal-admin') || path.includes('/join-link')), false, 'the page asks for neither');
      await shot(t, page, who + '-dashboard');
    }
    const owner = await open(t, viewport);
    await signIn(owner, people.owner, 'Owner dashboard');
    const panel = owner.locator('.portal-terminal-admin');
    await panel.getByText('Riley Example').waitFor();
    assert.equal(await link(owner, 'Terminal Admin').count(), 0, 'the panel takes the card\'s place');
    assert.equal(await panel.getByRole('link', { name: 'Open its admin page' }).getAttribute('href'), '/staff/launch/terminal-admin');
    await panel.getByText('120 of 2,000 Unusual Whales requests today · 40,000 left this month.').waitFor();
    assert.deepEqual(await owner.locator('.portal-admin-grid > *').allInnerTexts(), ['Manage Staff', 'Manage Board Admins']);
    if (viewport === desktop) {
      await owner.getByRole('radio', { name: 'Eco' }).click();
      await owner.waitForFunction(() => document.querySelector('[role=radio][aria-checked=true]')?.textContent === 'Eco');
      assert.equal(terminalMode, 'eco');
      await owner.getByText('Panels refresh at least three times slower than usual.').waitFor();
      await owner.getByRole('radio', { name: 'Auto' }).click();
      await owner.waitForFunction(() => document.querySelector('[role=radio][aria-checked=true]')?.textContent === 'Auto');
    }
    await shot(t, owner, 'owner-dashboard');
  }
  assert.ok(terminalAsks.length > 0 && terminalAsks.every(ask => /^(POST \/team\/session|GET \/api\/admin\/state|POST \/api\/admin\/mode)$/.test(ask)));
});

test('sign-up link: a request waits for the Owner, who approves it as a Board Admin or declines it', { timeout: 180000 }, async t => {
  const owner = await open(t, desktop, staff + '?section=staff');
  await signIn(owner, people.owner, 'Manage Staff');
  const box = owner.locator('.portal-join');
  await heading(owner, 'Sign-up link').waitFor();
  await box.getByText('Nobody is waiting.').waitFor();
  if (await box.getByRole('button', { name: 'Turn off' }).count()) {
    await box.getByRole('button', { name: 'Turn off' }).click();
    await box.getByText('The sign-up link is off.').waitFor();
  }
  await box.getByRole('button', { name: 'Create a sign-up link' }).click();
  await box.getByText('Sign-up link made.').waitFor();
  const url = await owner.getByRole('textbox', { name: 'Sign-up link' }).inputValue();
  assert.match(url, new RegExp('^' + staff.replace(/[.?]/g, '\\$&') + '\\?join=[A-Za-z0-9_-]{22}$'));
  await shot(t, owner, 'owner-sign-up-link');

  const joiners = [['Jordan Joiner', 'jordan-' + randomUUID().slice(0, 8) + '@example.test'], ['Dana Decline', 'dana-' + randomUUID().slice(0, 8) + '@example.test']];
  for (const [index, [name, email]] of joiners.entries()) {
    const visitor = await open(t, index ? desktop : phone, url);
    await heading(visitor, 'Join the Solaria Team Portal').waitFor();
    await field(visitor, 'Your name').fill(name);
    await field(visitor, 'Email').fill(email);
    if (!index) await shot(t, visitor, 'join-form');
    await button(visitor, 'Ask to join').click();
    await visitor.getByText('Thanks. Your request is with the Owner.', { exact: false }).waitFor();
    if (!index) await shot(t, visitor, 'join-sent');
    await assert.rejects(provider.auth.getUserByEmail(email), { code: 'auth/user-not-found' });
  }
  assert.equal(mail.length, 0, 'asking to join sends no email');
  const stranger = await open(t, phone, staff + '?join=not-a-working-link');
  await stranger.getByText('This sign-up link is no longer active.', { exact: false }).waitFor();

  // The Owner's dashboard counts who is waiting; Manage Staff lists them.
  await owner.goto(staff);
  await owner.locator('.portal-waiting').filter({ hasText: '2 waiting' }).waitFor();
  await owner.goto(staff + '?section=staff');
  await heading(owner, 'Waiting for your approval (2)').waitFor();
  await shot(t, owner, 'owner-waiting');
  const [[yesName, yesEmail], [noName, noEmail]] = joiners;
  await field(owner, 'Add ' + yesName + ' as').selectOption('board-admin');
  await owner.locator('.portal-join-waiting li').filter({ hasText: yesEmail }).getByRole('button', { name: 'Approve' }).click();
  await box.getByText(yesName + ' approved. The invitation went to ' + yesEmail + '.').waitFor();
  assert.equal((await provider.auth.getUserByEmail(yesEmail)).customClaims.role, 'board-admin');
  await owner.locator('.portal-join-waiting li').filter({ hasText: noEmail }).getByRole('button', { name: 'Decline' }).click();
  await box.getByText('Declined ' + noEmail + '.').waitFor();
  await box.getByText('Nobody is waiting.').waitFor();
  await assert.rejects(provider.auth.getUserByEmail(noEmail), { code: 'auth/user-not-found' });
  assert.deepEqual(mail.map(message => message.to[0]), [yesEmail], 'one invitation, to the approved person only');
  await owner.goto(staff + '?section=board-admins');
  await heading(owner, 'Manage Board Admins').first().waitFor();
  await owner.locator('.portal-table').getByText(yesEmail).first().waitFor();

  // The approved person sets a password from the invitation and signs in as a Board Admin.
  const invited = await open(t, phone, null);
  await invited.goto(/href="([^"]+)"/.exec(inbox(yesEmail)[0].html)[1].replaceAll('&amp;', '&'));
  await heading(invited, 'Set your password').waitFor();
  const password = 'Chosen-' + randomUUID();
  await field(invited, 'New password').fill(password);
  await field(invited, 'Confirm password').fill(password);
  await button(invited, 'Set password').click();
  await heading(invited, 'Your password is ready').waitFor();
  await button(invited, 'Sign in').click();
  await signIn(invited, { email: yesEmail, password }, 'Board Admin dashboard');
  await invited.goto(staff + '?section=staff');
  await heading(invited, 'Manage Staff').first().waitFor();
  assert.equal(await invited.locator('.portal-join').count(), 0, 'the link is the Owner\'s alone');

  // Turned off, the link opens nothing.
  await owner.goto(staff + '?section=staff');
  await box.getByRole('button', { name: 'Turn off' }).click();
  await box.getByText('The sign-up link is off.').waitFor();
  const late = await open(t, desktop, url);
  await late.getByText('This sign-up link is no longer active.', { exact: false }).waitFor();
});

test('Delete appears only on inactive accounts, asks first, and signs the person out everywhere', { timeout: 120000 }, async t => {
  const leaving = await account('Casey Leaving', 'staff');
  const theirs = await open(t, phone);
  await signIn(theirs, leaving, 'Staff dashboard');
  const admin = await open(t, desktop, staff + '?section=staff');
  await signIn(admin, people.admin, 'Manage Staff');
  assert.equal(await button(admin, 'Delete Casey Leaving').count(), 0, 'no Delete on an active account');
  await button(admin, 'Deactivate Casey Leaving').click();
  await admin.getByRole('dialog').getByRole('button', { name: 'Deactivate', exact: true }).click();
  await button(admin, 'Delete Casey Leaving').click();
  const dialog = admin.getByRole('dialog');
  await dialog.getByRole('heading', { name: 'Delete account?' }).waitFor();
  await dialog.getByText('This can’t be undone.', { exact: false }).waitFor();
  assert.ok(await dialog.getByRole('button', { name: 'Cancel' }).evaluate(element => element === document.activeElement), 'opens on Cancel');
  await shot(t, admin, 'delete-dialog');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.ok(await provider.auth.getUser(leaving.uid));
  await button(admin, 'Delete Casey Leaving').click();
  await admin.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await admin.getByText('Account deleted.').waitFor();
  assert.equal(await button(admin, 'Reactivate Casey Leaving').count(), 0);
  await assert.rejects(provider.auth.getUser(leaving.uid), { code: 'auth/user-not-found' });
  await theirs.reload();
  await button(theirs, 'Sign in').waitFor();
});

test('an open tab offers a reload once the site serves a newer portal page', { timeout: 120000 }, async t => {
  // The notice compares this page's own built script with the one the site names, so it needs a build.
  const outDir = await mkdtemp(join(tmpdir(), 'solaria-portal-build-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const config = { root, configFile: false, logLevel: 'error', build: { outDir }, define: {
    'import.meta.env.VITE_TEAM_PORTAL_ENABLED': JSON.stringify('true'),
    'import.meta.env.VITE_TEAM_FIREBASE_API_KEY': JSON.stringify('offline-test'),
    'import.meta.env.VITE_TEAM_FIREBASE_TENANT': JSON.stringify('offline-tenant'),
  } };
  const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, join(root, 'vite.config.ts'));
  await build({ ...loaded.config, ...config, build: { ...loaded.config.build, outDir } });
  const own = /\/assets\/(staff-[A-Za-z0-9_-]+\.js)/.exec(await readFile(join(outDir, 'staff.html'), 'utf8'))[1];
  const server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 }, plugins: [{ name: 'staff-page', configurePreviewServer(previewServer) {
    previewServer.middlewares.use((req, res, next) => { if (req.url === '/staff') req.url = '/staff.html'; next(); });
  } }] });
  t.after(() => new Promise(resolve => server.httpServer.close(resolve)));
  const at = 'http://127.0.0.1:' + server.httpServer.address().port + '/staff';
  let named = own;
  const page = await open(t, phone, null);
  await page.route('**/staff/local-api/**', route => route.fulfill({ status: 401, headers: { 'X-Portal-Build': named }, json: { error: 'A valid Firebase ID token is required.' } }));
  await page.goto(at);
  await button(page, 'Sign in').waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.portal-update').count(), 0, 'no notice while the site serves this page');
  named = 'staff-NewerBuild1.js';
  await page.reload();
  await page.locator('.portal-update').filter({ hasText: 'The portal was updated.' }).waitFor();
  await shot(t, page, 'update-notice');
  named = own;
  await page.locator('.portal-update').getByRole('button', { name: 'Reload' }).click();
  await button(page, 'Sign in').waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.portal-update').count(), 0);
});

test('the homepage header links to the Team Portal at every width', { timeout: 60000 }, async t => {
  for (const viewport of [desktop, phone, { width: 340, height: 740 }]) {
    const page = await open(t, viewport, site + '/');
    const bar = page.locator('.site-header__login');
    if (viewport.width >= 360) {
      assert.equal(await bar.getAttribute('href'), '/staff');
      assert.ok(await bar.isVisible());
      assert.equal(await bar.innerText(), 'Log in');
    } else {
      assert.equal(await bar.isVisible(), false, 'left out of the bar on the narrowest phones');
    }
    if (viewport.width < 1024) {
      await button(page, 'Open menu').click();
      const inMenu = page.locator('#site-menu').getByRole('link', { name: 'Log in' });
      assert.equal(await inMenu.getAttribute('href'), '/staff');
      if (viewport === phone) await page.screenshot({ path: screenshots ? join(screenshots, 'homepage-menu-390.png') : join(tmpdir(), 'unused.png') }).catch(() => {});
      await inMenu.click();
    } else {
      if (screenshots) await page.screenshot({ path: join(screenshots, 'homepage-1280.png') });
      await bar.click();
    }
    await page.waitForURL(staff);
    await button(page, 'Sign in').waitFor();
  }
});
