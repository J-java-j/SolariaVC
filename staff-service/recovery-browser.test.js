// Run against the loopback staff service, Vite, and the demo Firebase Auth emulator.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { connectEmulator, provision } from './provider.js';
import { passwordSignIn } from './fixtures.js';
import destinations from './destinations.json' with { type: 'json' };
import { invite, outbox } from './invitations.js';

const base = 'http://127.0.0.1:5173/staff';
const provider = connectEmulator();
const button = (page, name) => page.getByRole('button', { name, exact: true });
const link = (page, name) => page.getByRole('link', { name, exact: true });

for (const pending of [true, false]) {
  for (const manual of [true, false]) {
    test((pending ? 'pending activation' : 'active reset') + (manual ? ' by email code' : ' from email link'), async t => {
      const email = 'journey-' + randomUUID() + '@example.test';
      const previous = 'Previous-' + randomUUID();
      const password = 'Changed-' + randomUUID();
      // A temporary Owner exercises the manual recovery path without modifying the seeded Owner.
      const role = !pending && manual ? 'owner' : 'staff';
      const user = await provision(provider, { email, displayName: 'Fictional Member', ...(pending ? {} : { password: previous }) },
        role, pending && !manual);
      t.after(() => provider.auth.deleteUser(user.uid));
      const browser = await chromium.launch({ channel: 'chrome' });
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: manual ? 320 : 1280, height: 800 } });
      page.setDefaultTimeout(6000);
      const launch = manual ? (pending ? 'terminal' : 'terminal-admin') : '';
      const search = launch ? '?launch=' + launch : '';
      await page.goto(base + search);
      if (manual || !pending) {
        await link(page, 'Forgot password?').click();
        await page.getByLabel('Email', { exact: true }).fill(email);
        await button(page, 'Send reset email').click();
        await page.getByRole('heading', { name: 'Check your email', exact: true }).waitFor();
      }
      if (manual) {
        const field = page.getByLabel('Code from your email');
        await field.waitFor();
        const response = await fetch(provider.base + '/emulator/v1/projects/' + provider.projectId + '/oobCodes');
        const { oobCodes } = await response.json();
        const item = oobCodes.find(item => item.email === email && item.requestType === 'PASSWORD_RESET');
        assert.ok(item, 'the demo emulator recorded a message');
        await field.fill('fictional-bad-paste');
        await button(page, 'Continue').click();
        await link(page, 'Re-enter code').click();
        assert.equal(await field.inputValue(), '');
        assert.ok(await field.evaluate(input => input === document.activeElement));
        await field.fill(item.oobCode);
        await button(page, 'Continue').click();
      } else {
        // Read the actual portal link from the staff recipient's emulator email in memory.
        const mailbox = await browser.newPage();
        await mailbox.setContent(await outbox(provider, 'owner'));
        const entry = mailbox.locator('p').filter({ hasText: email }).getByRole('link');
        const href = await entry.getAttribute('href');
        assert.ok(href.startsWith(base + '#invite='));
        await mailbox.close();
        await page.goto(href);
      }
      await page.getByRole('heading', { name: pending ? 'Set your password' : 'Reset your password', exact: true }).waitFor();
      await page.getByLabel('New password', { exact:true }).fill(password);
      await page.getByLabel('Confirm password', { exact:true }).fill(password);
      await button(page, 'Set password').click();
      await page.getByText(pending ? 'Your password is ready' : 'Password updated', { exact:true }).waitFor();
      const unchanged = await provider.auth.getUser(user.uid);
      assert.equal(unchanged.customClaims.role, role);
      assert.equal(unchanged.disabled, false);
      if (!pending) assert.equal((await passwordSignIn(provider.identity, email, previous)).ok, false);
      await button(page, 'Sign in').click();
      await page.getByLabel('Email', { exact:true }).waitFor();
      assert.equal(page.url(), base + search);
      await page.getByLabel('Email', { exact:true }).fill(email);
      await page.getByLabel('Password', { exact:true }).fill(password);
      // The local portal still performs the launch check. Keep the destination itself offline.
      if (manual) {
        await page.route(base + '/launch/' + launch, async route => {
          const response = await route.fetch({ maxRedirects: 0 });
          const allowed = response.status() === 303 && response.headers().location === destinations[launch].href;
          await route.fulfill({ status: 200, contentType: 'text/plain', body: allowed ? 'Verified local launch' : 'Unexpected launch response' });
        });
      }
      await button(page, 'Sign in').click();
      if (manual) await page.getByText('Verified local launch', { exact:true }).waitFor();
      else await page.getByRole('heading', {name:'Staff dashboard'}).waitFor();
    });
  }
}

test('both links in a reset email lead to the reset-specific completion screen', async t => {
  const email = 'member-' + randomUUID() + '@example.test';
  const user = await provision(provider, { email, password: randomUUID(), displayName: 'Fictional Member' }, 'staff');
  t.after(() => provider.auth.deleteUser(user.uid));
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  for (const manual of [false, true]) {
    // Obtain a fresh emulator code and capture only the delivery of the actual template.
    const action = await provider.auth.generatePasswordResetLink(email);
    let html;
    const capture = t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(url, 'https://api.resend.com/emails');
      html = JSON.parse(options.body).html;
      return Response.json({});
    });
    try {
      await invite({ ...provider, auth: { generatePasswordResetLink: async () => action },
        mail: { sender: 'team@example.test', key: 'local-capture' } }, email, true);
    } finally { capture.mock.restore(); }
    const page = await browser.newPage();
    await page.setContent(html);
    const code = await page.locator('code').textContent();
    await link(page, manual ? 'open the code entry page' : 'Reset your password').click();
    if (manual) {
      await page.getByLabel('Code from your email').fill(code);
      await button(page, 'Continue').click();
    }
    const password = randomUUID();
    await page.getByLabel('New password', { exact: true }).fill(password);
    await page.getByLabel('Confirm password').fill(password);
    await button(page, 'Set password').click();
    await page.getByRole('heading', { name: 'Password updated' }).waitFor();
    await button(page, 'Sign in').click();
    await page.getByLabel('Email', { exact: true }).waitFor();
    assert.equal(page.url(), base);
    await page.close();
  }
});

test('signed-out pages support bookmarks, keyboard navigation, mobile and expired-code recovery', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(6000);
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({width,height:800});
    await page.goto(base + '?launch=terminal-admin');
    for (const [label, heading] of [['Forgot password?', 'Reset your password'], ['Have a code from your email?', 'Enter your code']]) {
      const target = link(page, label);
      await target.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('heading', {name:heading, exact:true}).waitFor();
      assert.equal(await page.locator('form').count(), 1);
      assert.equal(await page.locator('details').count(), 0);
      for (const control of await page.locator('main input,main button,main a').all()) {
        const box = await control.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1 && box.height >= 42);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await link(page, 'Back to sign in').click();
      await button(page, 'Sign in').waitFor();
      assert.equal(page.url(), base + '?launch=terminal-admin');
    }
  }
  await page.goto(base + '?recover=1');
  await link(page, 'Enter code from email').click();
  await page.goBack();
  await page.getByRole('heading', {name:'Reset your password'}).waitFor();
  await page.goto(base + '?code=1&launch=terminal-admin');
  await page.getByLabel('Code from your email').fill('invalid-local-test-code');
  await button(page,'Continue').click();
  await page.getByRole('alert').filter({hasText:'Check that you pasted the full code. If it expired, request a new one. If you already set your password, sign in.'}).waitFor();
  const popup = page.waitForEvent('popup');
  await link(page, 'Request a new code').click();
  const replacement = await popup;
  await replacement.getByRole('heading',{name:'Request a new code'}).waitFor();
  assert.equal(replacement.url(), base + '?recover=code&launch=terminal-admin');
  assert.ok(await page.getByRole('alert').isVisible());
  await link(page, 'Back to sign in').focus();
  await page.keyboard.press('Enter');
  await button(page, 'Sign in').waitFor();
  assert.equal(page.url(), base + '?launch=terminal-admin');
});
