// Entering, re-entering and replacing an emailed code, as a person does it in Chrome. Needs only the
// local Auth emulator on 9099: it runs its own API and Vite, captures every email in memory, and blocks
// any request that would leave this computer, except the site's public web fonts when
// CODE_FLOW_SCREENSHOTS names a folder to save the screens in.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer as createVite, loadConfigFromFile } from 'vite';
import { staffServer } from './api.js';
import destinations from './destinations.json' with { type: 'json' };
import { outbox } from './invitations.js';
import { connectEmulator, provision } from './provider.js';

const screenshots = process.env.CODE_FLOW_SCREENSHOTS;
const provider = connectEmulator();
const mail = [];
const inbox = email => mail.filter(message => message.to[0] === email);
const codeIn = message => /<code\b[^>]*>([^<]+)<\/code>/.exec(message.html)[1];
const helper = 'Check that you pasted the full code. If it expired, request a new one. If you already set your password, sign in.';
const neutral = 'If this address is eligible, you’ll receive an email shortly. Open the link or paste the code below.';
const fonts = new Set(['fonts.googleapis.com', 'fonts.gstatic.com', 'api.fontshare.com', 'cdn.fontshare.com']);
const phone = { width: 390, height: 844 }, desktop = { width: 1280, height: 800 };
let staff, api, vite, browser, cache;

const button = (page, name) => page.getByRole('button', { name, exact: true });
const link = (page, name) => page.getByRole('link', { name, exact: true });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const field = (page, name) => page.getByLabel(name, { exact: true });
const codeField = page => field(page, 'Code from your email');

before(async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  process.chdir(root); // Tailwind resolves its content globs from the website root.
  const local = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url) === 'https://api.resend.com/emails') {
      const message = JSON.parse(options.body);
      assert.match(message.to[0], /@example\.test$/);
      mail.push(message);
      return Response.json({ id: 'captured' });
    }
    assert.equal(new URL(url).hostname, '127.0.0.1');
    return local(url, options);
  };
  provider.mail = { sender: 'Solaria Team <team@example.test>', key: 'captured-locally' };
  api = staffServer(provider).listen(0, '127.0.0.1');
  await once(api, 'listening');
  const { config } = await loadConfigFromFile({ command: 'serve', mode: 'development' }, join(root, 'vite.config.ts'));
  const target = 'http://127.0.0.1:' + api.address().port;
  for (const [path, rule] of Object.entries(config.server.proxy)) {
    if (!path.includes('/staff/')) continue;
    if (typeof rule === 'string') config.server.proxy[path] = target;
    else rule.target = target;
  }
  cache = await mkdtemp(join(tmpdir(), 'solaria-code-flow-'));
  vite = await createVite({ ...config, root, configFile: false, cacheDir: cache, logLevel: 'error',
    server: { ...config.server, host: '127.0.0.1', port: 0, hmr: false, watch: null } });
  await vite.listen();
  provider.portalOrigin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  staff = provider.portalOrigin + '/staff';
  browser = await chromium.launch({ channel: 'chrome' });
  if (screenshots) await mkdir(screenshots, { recursive: true });
});

after(async () => {
  await browser?.close();
  await vite?.close();
  api?.close();
  if (cache) await rm(cache, { recursive: true, force: true });
});

async function open(t, path = '', viewport = desktop) {
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
  t.after(() => context.close());
  await context.route('**/*', route => {
    const { hostname } = new URL(route.request().url());
    return hostname === '127.0.0.1' || (screenshots && fonts.has(hostname)) ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  if (path !== null) await page.goto(staff + path);
  return page;
}

async function member(t, kind, { role = 'staff' } = {}) {
  const email = kind + '-' + randomUUID() + '@example.test';
  const account = await provision(provider, { email, displayName: 'Fictional Member', ...(kind === 'pending' ? {} : { password: randomUUID() }) },
    role, kind === 'pending');
  t.after(() => provider.auth.deleteUser(account.uid));
  return { email, uid: account.uid };
}

async function shot(page, name) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ' scrolls sideways');
  for (const control of await page.locator('main input, main button, main a').all()) {
    const box = await control.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= page.viewportSize().width && box.height >= 42, name + ': small or cut-off control');
  }
  if (!screenshots) return;
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(screenshots, name + '-' + page.viewportSize().width + '.png'), animations: 'disabled', caret: 'initial' });
}

const focused = locator => locator.evaluate(element => element === document.activeElement);

async function paste(page, code) {
  await codeField(page).fill(code);
  await button(page, 'Continue').click();
}

async function unusable(page) {
  await heading(page, 'This code can’t be used').waitFor();
  await page.getByRole('alert').filter({ hasText: helper }).waitFor();
  for (const name of ['Re-enter code', 'Request a new code', 'Back to sign in']) await link(page, name).waitFor();
}

// Checks the wording for this kind of account, sets a password, and signs in with it.
async function finish(page, kind, email, { signedIn = 'Staff dashboard', title } = {}) {
  await heading(page, title ?? (kind === 'pending' ? 'Set your password' : 'Reset your password')).waitFor();
  const password = 'Chosen-' + randomUUID();
  await field(page, 'New password').fill(password);
  await field(page, 'Confirm password').fill(password + 'x');
  await button(page, 'Set password').click();
  await page.getByRole('alert').filter({ hasText: 'Passwords don’t match' }).waitFor();
  await field(page, 'Confirm password').fill(password);
  await button(page, 'Set password').click();
  await heading(page, kind === 'pending' || title ? 'Your password is ready' : 'Password updated').waitFor();
  await button(page, 'Sign in').click();
  await field(page, 'Email').fill(email);
  await field(page, 'Password').fill(password);
  await button(page, 'Sign in').click();
  if (signedIn) await heading(page, signedIn).waitFor();
}

for (const kind of ['pending', 'active']) {
  test(kind + ': a partial paste is corrected with the original code, and no other email is sent', async t => {
    const { email } = await member(t, kind);
    const page = await open(t, '', kind === 'pending' ? phone : desktop);
    if (kind === 'pending') await link(page, 'Have a code from your email?').click();
    else {
      await link(page, 'Forgot password?').click();
      await heading(page, 'Reset your password').waitFor();
      await field(page, 'Email').fill(email);
      await button(page, 'Send reset email').click();
      await heading(page, 'Check your email').waitFor();
    }
    assert.equal(inbox(email).length, 1);
    const code = codeIn(inbox(email)[0]);

    // Too short to be a code: said beside the field, before anything is checked.
    await paste(page, code.slice(0, 10));
    await page.getByRole('alert').filter({ hasText: 'That isn’t a full code.' }).waitFor();
    assert.ok(await focused(codeField(page)));
    assert.equal(await codeField(page).getAttribute('aria-invalid'), 'true');
    await shot(page, 'partial-paste');
    await codeField(page).fill('');
    await button(page, 'Continue').click();
    await page.getByRole('alert').filter({ hasText: 'Paste the code from your email.' }).waitFor();

    // Long enough to check, but missing its end.
    await paste(page, code.slice(0, 40));
    await unusable(page);
    await shot(page, 'unusable-code');
    const pages = page.context().pages().length;
    await link(page, 'Re-enter code').focus();
    await page.keyboard.press('Enter');
    await heading(page, 'Enter your code').waitFor();
    assert.equal(page.context().pages().length, pages, 'stays in the same tab');
    assert.equal(await codeField(page).inputValue(), '');
    assert.ok(await focused(codeField(page)), 'ready to paste');
    await shot(page, 'reenter-code');

    // Typed with the keyboard alone, with the spaces a wrapped code can pick up when copied.
    await page.keyboard.insertText(' ' + code.slice(0, 20) + ' ' + code.slice(20) + '\t');
    await page.keyboard.press('Enter');
    await finish(page, kind, email);
    assert.equal(inbox(email).length, 1, 'the original email is the only one');
  });

  test(kind + ': a replacement is sent only on request, and its code works on the confirmation screen', async t => {
    const { email } = await member(t, kind);
    const before = inbox(email).length, all = mail.length;
    const page = await open(t, '?launch=terminal', kind === 'pending' ? desktop : phone);
    await link(page, 'Have a code from your email?').click();
    await paste(page, 'fictional-code-that-never-existed');
    await unusable(page);
    await shot(page, 'unusable-code');
    const popup = page.waitForEvent('popup');
    await link(page, 'Request a new code').click();
    const request = await popup;
    request.setDefaultTimeout(10000);
    await heading(request, 'Request a new code').waitFor();
    assert.equal(request.url(), staff + '?recover=code&launch=terminal');
    await heading(page, 'This code can’t be used').waitFor();
    assert.equal(await field(request, 'Email').inputValue(), '', 'no address was given, so none is guessed');
    assert.equal(mail.length, all, 'opening the form sends nothing');
    assert.equal(await request.evaluate(() => window.opener), null, 'the new tab lets go of the first');
    await shot(request, 'request-new-code');

    await field(request, 'Email').fill(email);
    await shot(request, 'request-new-code-filled');
    await button(request, 'Send code').click();
    await heading(request, 'Check your email').waitFor();
    assert.equal(await request.getByRole('status').innerText(), neutral);
    assert.ok(await focused(codeField(request)), 'ready to paste after reading the email');
    assert.equal(inbox(email).length, before + 1, 'one email');
    assert.equal(mail.length, all + 1);
    assert.equal(inbox(email).at(-1).subject, kind === 'pending' ? 'Your Solaria Team Portal invitation' : 'Reset your Solaria Team Portal password');
    await shot(request, 'check-your-email');

    // A phone can drop the page while its owner reads the email. Reloading keeps the code field.
    await request.reload();
    await heading(request, 'Check your email').waitFor();
    assert.ok(!request.url().includes('@') && !request.url().includes('%40'), 'the address is never in the URL');
    await paste(request, codeIn(inbox(email).at(-1)));
    await request.route('**/staff/launch/terminal', async route => {
      const response = await route.fetch({ maxRedirects: 0 });
      const right = response.status() === 303 && response.headers().location === destinations.terminal.href;
      await route.fulfill({ contentType: 'text/plain', body: right ? 'Terminal launch reached' : 'Wrong destination' });
    });
    await finish(request, kind, email, { signedIn: null });
    await request.getByText('Terminal launch reached', { exact: true }).waitFor();
    assert.equal(inbox(email).length, before + 1);
  });

  test(kind + ': both links in the email open the right page, whatever the URL says', async t => {
    for (const way of ['direct link', 'code page link', 'older reset link', 'local outbox link']) {
      const { email } = await member(t, kind);
      if (kind === 'active') {
        const asked = await open(t, '?recover=1');
        await field(asked, 'Email').fill(email);
        await button(asked, 'Send reset email').click();
        await heading(asked, 'Check your email').waitFor();
      }
      const message = inbox(email).at(-1);
      // Mail opens outside the portal, so start from a blank tab.
      const page = await open(t, null);
      if (way === 'older reset link') {
        // Reset emails used to carry purpose=reset. It is still accepted, but no longer decides anything.
        await page.goto(staff + '?purpose=reset#invite=' + codeIn(message));
      } else if (way === 'local outbox link') {
        await page.setContent(await outbox(provider, 'owner'));
        await page.locator('p').filter({ hasText: email }).first().getByRole('link').click();
      } else {
        await page.setContent(message.html);
        if (screenshots && way === 'direct link') for (const size of [desktop, phone]) {
          await page.setViewportSize(size);
          await shot(page, 'email-' + kind);
        }
        await link(page, way === 'direct link' ? (kind === 'pending' ? 'Set your password' : 'Reset your password') : 'open the code entry page').click();
        if (way === 'code page link') await paste(page, codeIn(message));
      }
      await finish(page, kind, email);
    }
  });
}

test('an address typed earlier is offered again, can be changed, and is forgotten at sign-in', async t => {
  const { email } = await member(t, 'active');
  const page = await open(t, '?recover=1', phone);
  await field(page, 'Email').fill(email);
  await button(page, 'Send reset email').click();
  await heading(page, 'Check your email').waitFor();
  const sent = inbox(email).length;
  await button(page, 'Change email or send again').click();
  await heading(page, 'Reset your password').waitFor();
  assert.equal(await field(page, 'Email').inputValue(), email);
  assert.equal(inbox(email).length, sent, 'going back sends nothing');
  await button(page, 'Send reset email').click();
  await heading(page, 'Check your email').waitFor();
  await paste(page, 'fictional-code-that-never-existed');
  await unusable(page);
  const popup = page.waitForEvent('popup');
  await link(page, 'Request a new code').click();
  const request = await popup;
  await heading(request, 'Request a new code').waitFor();
  assert.equal(await field(request, 'Email').inputValue(), email);
  assert.equal(request.url(), staff + '?recover=code');
  assert.equal(inbox(email).length, sent + 1);
  const other = 'absent-' + randomUUID() + '@example.test';
  await field(request, 'Email').fill(other);
  await button(request, 'Send code').click();
  await heading(request, 'Check your email').waitFor();
  assert.equal(inbox(other).length + inbox(email).length, sent + 1, 'the edited address is the one used');
  await link(request, 'Back to sign in').click();
  await heading(request, 'Team sign-in').waitFor();
  assert.equal(await request.evaluate(() => sessionStorage.length), 0);
  await request.goto(staff + '?recover=code');
  assert.equal(await field(request, 'Email').inputValue(), '');
});

test('unknown and ineligible addresses see the same confirmation and get no email', async t => {
  const inactive = await member(t, 'active');
  await provider.auth.updateUser(inactive.uid, { disabled: true });
  const noRole = 'norole-' + randomUUID() + '@example.test';
  const outsider = await provider.auth.createUser({ email: noRole, password: randomUUID() });
  t.after(() => provider.auth.deleteUser(outsider.uid));
  const eligible = await member(t, 'active');
  const unknown = 'absent-' + randomUUID() + '@example.test';
  const screens = new Map();
  for (const email of [eligible.email, unknown, inactive.email, noRole]) {
    const page = await open(t, '?recover=code', phone);
    const count = inbox(email).length;
    await field(page, 'Email').fill(email);
    await button(page, 'Send code').click();
    await heading(page, 'Check your email').waitFor();
    screens.set(email, await page.locator('main').innerText());
    assert.equal(inbox(email).length - count, email === eligible.email ? 1 : 0);
  }
  assert.equal(new Set(screens.values()).size, 1, 'identical for everyone');
  await assert.rejects(provider.auth.getUserByEmail(unknown), { code: 'auth/user-not-found' });
});

test('used and expired codes, sign-in after success, and an unavailable purpose check', async t => {
  const { email } = await member(t, 'pending');
  const direct = staff + '?launch=terminal-admin#invite=' + codeIn(inbox(email)[0]);

  // The server can't say what the code is for: neutral wording, and the code still works.
  const neutralPage = await open(t);
  await neutralPage.route('**/staff/local-api/code', route => route.fulfill({ status: 503, json: { error: 'Unavailable' } }));
  await neutralPage.goto(staff + '?purpose=reset#invite=' + codeIn(inbox(email)[0]));
  await heading(neutralPage, 'Choose a new password').waitFor();
  await shot(neutralPage, 'choose-a-new-password');
  await finish(neutralPage, 'pending', email, { title: 'Choose a new password' });

  // Really used: the same link again.
  const used = await open(t, '', phone);
  await used.goto(direct);
  await unusable(used);
  await link(used, 'Back to sign in').focus();
  await used.keyboard.press('Enter');
  await heading(used, 'Team sign-in').waitFor();
  assert.equal(used.url(), staff + '?launch=terminal-admin');

  // Simulated expiry: the emulator's codes don't age, so this returns Firebase's expired-code answer.
  const expired = await open(t);
  await expired.route('**/accounts:resetPassword?*', route => route.fulfill({ status: 400,
    headers: { 'Access-Control-Allow-Origin': '*' }, json: { error: { message: 'EXPIRED_OOB_CODE' } } }));
  await expired.goto(direct);
  await unusable(expired);

  // Not the code's fault: say so, and let the person try again without leaving.
  const offline = await open(t);
  const fresh = await member(t, 'pending');
  let connected = false;
  await offline.route('**/accounts:resetPassword?*', route => connected ? route.continue() : route.abort());
  await offline.goto(staff + '#invite=' + codeIn(inbox(fresh.email)[0]));
  await heading(offline, 'Your code couldn’t be checked').waitFor();
  await offline.getByRole('alert').filter({ hasText: 'Check your connection' }).waitFor();
  connected = true;
  await button(offline, 'Try again').click();
  await finish(offline, 'pending', fresh.email);
});
