// Exercises the running review stack with independent browser sessions. Only
// the uniquely named invitee is modified. Seeded identities stay as supplied.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { connectEmulator } from './provider.js';
import { fixturePassword } from './fixtures.js';

const entry = 'http://127.0.0.1:5173/staff?mode=connected';
const managed = entry + '&section=staff';
const boardList = entry + '&section=board-admins';
const button = (page, name) => page.getByRole('button', { name, exact: true });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const nav = page => page.getByRole('navigation', { name: 'Solaria Team Portal' });
const roleTag = (page, role) => page.getByText(role + ' dashboard', { exact: true }).waitFor();

test('narrow roster keeps actions, dialog focus and role-change feedback in place', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 480 }, reducedMotion: 'reduce' });
  await page.goto('http://127.0.0.1:5173/staff?preview=owner&section=staff');
  const edit = button(page, 'Edit Noah Bennett');
  await edit.waitFor();
  // The site's web fonts swap in just after the rows first draw and nudge the row buttons a few pixels sideways. A
  // click that starts during that nudge finds its button "not stable", and Playwright's retry scrolls the button to
  // the bottom of the screen itself, which this test used to take for the page jumping. Start once the fonts are drawn
  // (fonts.ready resolves early on load, before the rows ask for the fonts, so it is awaited only now).
  await page.evaluate(() => document.fonts.ready.then(() => new Promise(drawn => requestAnimationFrame(() => requestAnimationFrame(drawn)))));
  await edit.scrollIntoViewIfNeeded();
  const bounds = await edit.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 360);
  const initialScroll = await page.evaluate(() => scrollY);
  const rowTop = name => page.locator('.portal-table tbody tr', { hasText: name }).evaluate(row => row.getBoundingClientRect().top);
  const above = await rowTop('Avery Morgan'), moving = await rowTop('Noah Bennett');
  await edit.click();
  const dialog = page.getByRole('dialog');
  const name = dialog.getByLabel('Name', { exact: true });
  assert.ok(await name.evaluate(el => el === document.activeElement));
  await page.keyboard.press('Escape');
  assert.ok(await edit.evaluate(el => el === document.activeElement));
  await edit.click();
  await dialog.getByLabel('Role', { exact: true }).selectOption('board-admin');
  await button(dialog, 'Save sample changes').click();
  await page.getByRole('status').filter({ hasText: 'Account moved to Manage Board Admins.' }).waitFor();
  assert.equal(await edit.count(), 0);
  // What the admin sees: the page where it was, the row above unmoved, and the next row in the moved one's place.
  // Chrome rounds fractional scroll positions when a table row disappears.
  assert.ok(Math.abs(await page.evaluate(() => scrollY) - initialScroll) <= 1, 'roster viewport stays in place');
  assert.ok(Math.abs(await rowTop('Avery Morgan') - above) <= 1, 'the row above stays where it was on screen');
  assert.ok(Math.abs(await rowTop('Maya Ellis') - moving) <= 1, 'the next row takes the moved row\'s place');
  assert.ok(await page.getByRole('region', { name: 'Account table' }).evaluate(el => el === document.activeElement));
});

async function login(page, email, password = fixturePassword) {
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await button(page, 'Sign in').click();
}

async function signOut(page) {
  await page.locator('.portal-user-trigger').click();
  await button(page.locator('#portal-user-panel'), 'Sign out').click();
  await button(page, 'Sign in').waitFor();
}

test('password recovery reaches the local API through the development server', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:5173/staff');
  await page.getByRole('link', { name: 'Forgot password?' }).click();
  // An address with no account: the API answers 202 without sending anything or saying whether it exists.
  await page.getByLabel('Email', { exact: true }).fill('nobody-' + randomUUID() + '@example.test');
  await button(page, 'Send reset email').click();
  await page.getByRole('status').filter({ hasText: 'If this address is eligible, you’ll receive an email shortly.' }).waitFor({ timeout: 10000 });
  assert.equal(await page.getByText('Could not send the request.').count(), 0);
});

test('connected portal in Chrome, including cross-session access changes', { timeout: 120000 }, async t => {
  const provider = connectEmulator();
  const visit = randomUUID().slice(0, 8);
  const name = 'Portal Test ' + visit;
  const email = 'portal-' + visit + '@example.test';
  const password = 'Invitee-' + randomUUID();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(async () => {
    await browser.close();
    const invitee = await provider.auth.getUserByEmail(email).catch(error => {
      if (error.code !== 'auth/user-not-found') throw error;
    });
    if (invitee) await provider.auth.deleteUser(invitee.uid);
  });
  const errors = [];
  async function session(mobile = false) {
    const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', err => errors.push(err.message));
    return page;
  }
  const staff = await session(true);
  await staff.goto('http://127.0.0.1:5173/');
  await staff.getByRole('link', { name: 'Team login', exact: true }).click();
  await login(staff, 'staff@example.test');
  await roleTag(staff, 'Staff');
  assert.equal(await nav(staff).getByRole('button').count(), 1);
  assert.equal(await staff.getByLabel('Development preview').count(), 0);
  assert.equal(new URL(staff.url()).pathname, '/staff');
  await staff.goto(boardList + '&preview=owner');
  await roleTag(staff, 'Staff');
  assert.equal(await nav(staff).getByRole('button').count(), 1);
  await staff.reload();
  await roleTag(staff, 'Staff');
  await signOut(staff);
  await staff.goto(managed);
  await button(staff, 'Sign in').waitFor();
  assert.equal(await nav(staff).count(), 0);
  t.diagnostic('Staff: mobile viewport, direct route guard, reload and sign-out');

  const board = await session();
  await board.goto('http://127.0.0.1:5173/');
  await board.getByRole('link', { name: 'Team login', exact: true }).click();
  await board.goto(managed);
  const seededBoard = await provider.auth.getUser('seed-board-admin');
  await login(board, seededBoard.disabled ? 'review-board@example.test' : seededBoard.email);
  await heading(board, 'Manage Staff').waitFor();
  await board.reload();
  await heading(board, 'Manage Staff').waitFor();
  assert.equal(await button(nav(board), 'Board Admins').count(), 0);
  await button(board, 'Add staff').click();
  await board.getByLabel('Name', { exact: true }).fill(name);
  await board.getByLabel('Email', { exact: true }).fill(email);
  await button(board, 'Send invitation').click();
  await board.getByText('Invitation created for ' + email + '.', { exact: false }).first().waitFor();
  const opened = board.waitForEvent('popup');
  await board.getByRole('link', { name: /Open local outbox/ }).click();
  const outbox = await opened;
  assert.equal(outbox.url(), 'http://127.0.0.1:5173/staff/outbox');
  const message = outbox.locator('p').filter({ hasText: email });
  const invite = await message.getByRole('link').getAttribute('href');
  await message.getByRole('link').click();
  await heading(outbox, 'Set your password').waitFor();
  await outbox.getByLabel('New password').fill(password);
  await outbox.getByLabel('Confirm password').fill(password + 'x');
  await button(outbox, 'Set password').click();
  await outbox.getByText('Passwords don’t match').waitFor();
  await outbox.getByLabel('Confirm password').fill(password);
  await button(outbox, 'Set password').click();
  await outbox.getByText('Your password is ready').waitFor();
  await button(outbox, 'Sign in').click();
  const member = outbox;
  await login(member, email, password);
  await roleTag(member, 'Staff');
  const reused = await session();
  await reused.goto(invite);
  await reused.getByText('Check that you pasted the full code. If it expired, request a new one. If you already set your password, sign in.').waitFor();
  await reused.getByRole('link', { name: 'Request a new code' }).waitFor();
  // The emulator does not age its action codes. Exercise Firebase's expiry
  // response explicitly in addition to the real consumed-code check above.
  await reused.route('**/accounts:resetPassword?*', r => r.fulfill({ status: 400, contentType: 'application/json',
    headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ error: { message: 'EXPIRED_OOB_CODE' } }) }));
  await reused.reload();
  await reused.getByText('Check that you pasted the full code. If it expired, request a new one. If you already set your password, sign in.').waitFor();
  await reused.close();
  await member.locator('.portal-user-trigger').click();
  await button(member, 'Settings').click();
  await button(member, 'Change password').click();
  const identityBefore = await (await member.request.get('http://127.0.0.1:5173/staff/local-api/me')).json();
  const otherBefore = await provider.auth.getUser('seed-board-admin');
  await member.getByLabel('Current password', { exact: true }).fill('wrong-current-password');
  const changedPassword = password + 'New';
  await member.getByLabel('New password', { exact: true }).fill(changedPassword);
  await member.getByLabel('Confirm new password', { exact: true }).fill(changedPassword + 'x');
  await button(member, 'Save password').click();
  await member.getByText('Passwords don’t match').waitFor();
  await member.getByLabel('Confirm new password', { exact: true }).fill(changedPassword);
  await button(member, 'Save password').click();
  await member.getByText(/Current password is incorrect/).waitFor();
  await member.getByLabel('Current password', { exact: true }).fill(password);
  await button(member, 'Save password').click();
  await member.getByText('Your password has been changed.').waitFor();
  assert.deepEqual(await (await member.request.get('http://127.0.0.1:5173/staff/local-api/me')).json(), identityBefore);
  const otherAfter = await provider.auth.getUser('seed-board-admin');
  assert.equal(otherAfter.tokensValidAfterTime, otherBefore.tokensValidAfterTime);
  assert.equal(otherAfter.disabled, otherBefore.disabled);
  assert.deepEqual(otherAfter.customClaims, otherBefore.customClaims);
  await signOut(member);
  await login(member, email, password);
  await member.getByText('Check your email and password.').waitFor();
  await login(member, email, changedPassword);
  await roleTag(member, 'Staff');
  // The invitee and inviter now share one browser cookie. End this browser session.
  await board.reload();
  await signOut(board);
  await member.reload();
  await login(member, email, changedPassword);
  t.diagnostic('Board Admin: direct navigation, invite, emulator outbox, recipient password setup and sign-in');

  const owner = await session();
  await owner.goto('http://127.0.0.1:5173/');
  await owner.getByRole('link', { name: 'Team login', exact: true }).click();
  await owner.goto(boardList);
  await login(owner, 'owner@example.test');
  await heading(owner, 'Manage Board Admins').waitFor();
  await button(nav(owner), 'Manage Staff').click();
  await button(owner, 'Edit ' + name).click();
  await owner.getByLabel('Role', { exact: true }).selectOption('board-admin');
  await button(owner, 'Save changes').click();
  await owner.getByText('Account moved to Manage Board Admins.').waitFor();
  await member.goto(managed);
  await heading(member, 'Manage Staff').waitFor();
  // Prepare a manager action before the Owner changes this open session's role.
  await member.getByRole('button', { name: /^Edit / }).first().click();
  await button(nav(owner), 'Board Admins').click();
  await button(owner, 'Edit ' + name).click();
  await owner.getByLabel('Role', { exact: true }).selectOption('staff');
  await button(owner, 'Save changes').click();
  await owner.getByText('Account moved to Manage Staff.').waitFor();
  const edit = member.waitForResponse(r => r.url().includes('/staff/local-api/accounts/') && r.request().method() === 'PATCH');
  await button(member, 'Save changes').click();
  assert.equal((await edit).status(), 403);
  await roleTag(member, 'Staff');
  assert.equal(await nav(member).getByRole('button').count(), 1);
  assert.equal((await member.request.get('http://127.0.0.1:5173/staff/launch/terminal-admin', { maxRedirects: 0 })).status(), 403);
  assert.equal(await member.getByRole('dialog').count(), 0);
  assert.equal(await member.getByRole('link', { name: 'Admin', exact: false }).count(), 0);
  t.diagnostic('Owner demotion: pending Board Admin edit received 403; same session showed Staff dashboard and lost admin controls');

  await button(nav(owner), 'Manage Staff').click();
  await button(owner, 'Deactivate ' + name).click();
  await button(owner.getByRole('dialog'), 'Deactivate').click();
  await owner.getByText('Account deactivated.').waitFor();
  const blocked = await member.context().newPage();
  await blocked.goto('http://127.0.0.1:5173/staff/launch/documents');
  await blocked.getByRole('heading', { name: 'Access denied' }).waitFor();
  await blocked.close();
  const profile = member.waitForResponse(r => r.url().endsWith('/staff/local-api/me'));
  await button(nav(member), 'Dashboard').click();
  assert.equal((await profile).status(), 403);
  await member.getByText('This account no longer has portal access.').waitFor();
  assert.equal(await nav(member).count(), 0);
  await member.reload();
  await button(member, 'Sign in').waitFor();
  await button(owner, 'Reactivate ' + name).click();
  await button(owner.getByRole('dialog'), 'Reactivate').click();
  await owner.getByText('Account reactivated.').waitFor();
  await login(member, email, changedPassword);
  await roleTag(member, 'Staff');
  t.diagnostic('Deactivation: next /me returned 403 and cleared the portal session; reactivation restored sign-in');
  await signOut(owner);

  await staff.goto('http://127.0.0.1:5173/staff?preview=owner');
  await staff.getByLabel('Development preview').selectOption('signin');
  await staff.getByLabel('Username').waitFor();
  for (const query of ['mode=connected&section=board-admins', 'preview=owner']) {
    await staff.goto('http://127.0.0.1:8080/staff?' + query);
    await heading(staff, 'Staff').waitFor();
    await staff.getByText(/Each tool has its own sign-in/).waitFor();
    assert.equal(await staff.getByLabel('Development preview').count(), 0);
    assert.equal(await button(staff, 'Sign in').count(), 0);
  }
  assert.deepEqual(errors, []);
  t.diagnostic('Mock switcher works separately. Both development queries render the launcher on the local production build.');
});

test('Settings shows the signed-in identity and role, and the inline editor works with a keyboard', { timeout: 90000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const cases = [
    ['staff', 'Staff', 'Avery Morgan', 'You can use team tools and view your own account.', 390],
    ['board-admin', 'Board Admin', 'Riley Chen', 'while the Owner manages Board Admins.', 1360],
    ['owner', 'Owner', 'Alex Rowan', 'You can manage Staff and Board Admin accounts.', 320],
  ];
  for (const [role, label, name, permission, width] of cases) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    await page.goto(entry + '&section=settings');
    await login(page, role + '@example.test');
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      const profile = page.getByRole('region', { name: 'Profile' });
      await profile.getByText(name, { exact: true }).waitFor();
      await profile.getByText(role + '@example.test', { exact: true }).waitFor();
      assert.equal(await profile.locator('input,button').count(), 0);
      const access = page.getByRole('region', { name: 'Access' });
      await access.getByText(label, { exact: true }).waitFor();
      await access.getByText(permission, { exact: false }).waitFor();
    }
    const profileUrl = 'http://127.0.0.1:5173/staff/local-api/me';
    const original = await (await page.request.get(profileUrl)).json();
    const rejected = await page.request.patch(profileUrl, {
      headers: { Origin: 'http://127.0.0.1:5173', 'X-Team-Request':'1' },
      data: { displayName:'Other identity', role:'owner', active:false },
    });
    assert.equal(rejected.status(), 404);
    assert.deepEqual(await (await page.request.get(profileUrl)).json(), original);

    const open = button(page, 'Change password');
    for (let i=0; i<20 && !await open.evaluate(el => el === document.activeElement); i++) await page.keyboard.press('Tab');
    assert.ok(await open.evaluate(el => el === document.activeElement));
    const start = await page.evaluate(() => scrollY);
    await page.keyboard.press('Enter');
    const current = page.getByLabel('Current password', { exact: true });
    assert.ok(await current.evaluate(el => el === document.activeElement));
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - start) <= 1);
    await page.keyboard.type('fictional-draft');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Space');
    assert.equal(await current.getAttribute('type'), 'text');
    await page.keyboard.press('Space');
    assert.equal(await current.getAttribute('type'), 'password');
    const cancel = button(page, 'Cancel');
    for (let i=0; i<12 && !await cancel.evaluate(el => el === document.activeElement); i++) await page.keyboard.press('Tab');
    assert.ok(await cancel.evaluate(el => el === document.activeElement));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    for (const el of await page.locator('.account-settings button, .account-settings input').all()) {
      const bounds = await el.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    }
    await page.keyboard.press('Enter');
    assert.ok(await open.evaluate(el => el === document.activeElement));
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - start) <= 1);
    await page.keyboard.press('Enter');
    assert.equal(await current.inputValue(), '');

    if (role === 'staff') {
      await current.fill(fixturePassword);
      const next = 'Fictional-failed-update!';
      await page.getByLabel('New password', { exact:true }).fill(next);
      await page.getByLabel('Confirm new password', { exact:true }).fill(next);
      let calls = 0;
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      await page.route('**/accounts:update?*', async route => {
        calls++;
        await gate;
        await route.fulfill({ status:503, contentType:'application/json',
          headers:{ 'Access-Control-Allow-Origin':'*' }, body:JSON.stringify({error:{message:'UNAVAILABLE'}}) });
      });
      const updating = page.waitForRequest(req => req.url().includes('/accounts:update?'));
      await button(page, 'Save password').click();
      await updating;
      assert.ok(await button(page, 'Saving…').isDisabled());
      await page.getByRole('form', {name:'Change password'}).evaluate(form => form.requestSubmit());
      release();
      await page.getByRole('alert').filter({hasText:'Firebase could not complete'}).waitFor();
      assert.equal(calls, 1);
      assert.equal(await current.inputValue(), fixturePassword);
      assert.equal(await page.getByLabel('New password', {exact:true}).inputValue(), next);
    }
    await cancel.click();
    await button(page, 'Sign out').click();
    await button(page, 'Sign in').waitFor();
    assert.equal((await page.request.get(profileUrl)).status(), 401);
    await page.close();
  }
});

test('the signed-in brand opens the person\'s own dashboard in the same tab, by click or Enter', { timeout: 120000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const profileUrl = 'http://127.0.0.1:5173/staff/local-api/me';
  for (const [role, label] of [['staff', 'Staff'], ['board-admin', 'Board Admin'], ['owner', 'Owner']]) {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.goto(entry);
      // Signed out, the brand is still the way to the public site, and is not the dashboard link.
      const signedOutBrand = page.locator('.portal-brand');
      assert.equal(await signedOutBrand.getAttribute('href'), '/');
      assert.equal(await page.getByRole('link', { name: 'Team Portal dashboard' }).count(), 0);
      await login(page, role + '@example.test');
      await roleTag(page, label);
      const starts = role === 'staff' ? ['settings'] : ['settings', 'staff'];
      for (const [index, section] of starts.entries()) {
        await page.goto(entry + '&section=' + section);
        await heading(page, section === 'settings' ? 'Settings' : 'Manage Staff').first().waitFor();
        const tabs = context.pages().length;
        const brand = page.getByRole('link', { name: 'Team Portal dashboard', exact: true });
        assert.equal(await brand.count(), 1, 'one brand link, for the sidebar and the phone header alike');
        assert.ok(await brand.isVisible());
        assert.equal(await brand.getAttribute('href'), '/staff');
        assert.equal(await brand.getAttribute('target'), null);
        if (index === 0) await brand.click();
        else { await brand.focus(); await page.keyboard.press('Enter'); }
        await roleTag(page, label);
        assert.equal(new URL(page.url()).searchParams.has('section'), false);
        assert.equal(context.pages().length, tabs, 'no new tab');
        assert.equal((await page.request.get(profileUrl)).status(), 200, 'still signed in');
        await page.locator('.portal-user-trigger').waitFor();
      }
      // Already on the dashboard, it stays there.
      const before = page.url();
      await page.getByRole('link', { name: 'Team Portal dashboard', exact: true }).click();
      await roleTag(page, label);
      assert.equal(page.url(), before);
      assert.equal(context.pages().length, 1);
      // The tool shortcuts keep opening new tabs.
      assert.equal(await page.getByRole('link', { name: /Open Terminal/ }).first().getAttribute('target'), '_blank');
      assert.equal(await page.getByRole('link', { name: /Documents/ }).first().getAttribute('target'), '_blank');
      await signOut(page);
      await button(page, 'Sign in').waitFor();
      await context.close();
    }
  }
});

test('"Back to main site" opens the public homepage in the same tab, and Back returns to the signed-in portal', { timeout: 150000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const profileUrl = 'http://127.0.0.1:5173/staff/local-api/me';
  for (const [role, label] of [['staff', 'Staff'], ['board-admin', 'Board Admin'], ['owner', 'Owner']]) {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.goto(entry);
      await login(page, role + '@example.test');
      await roleTag(page, label);
      const rounds = role === 'staff' ? [['settings', 'click'], ['settings', 'Enter']] : [['settings', 'click'], ['staff', 'Enter']];
      for (const [section, how] of rounds) {
        await page.goto(entry + '&section=' + section);
        await heading(page, section === 'settings' ? 'Settings' : 'Manage Staff').first().waitFor();
        const portalUrl = page.url();
        const link = page.getByRole('link', { name: 'Back to main site', exact: true });
        assert.equal(await link.count(), 1, 'one link, for the sidebar and the phone header alike');
        assert.equal(await page.getByRole('link', { name: /Back to the site/ }).count(), 0);
        assert.equal(await link.getAttribute('href'), '/');
        assert.equal(await link.getAttribute('target'), null);
        const box = await link.boundingBox();
        assert.ok(box && box.height >= 40 && box.x >= 0 && box.x + box.width <= viewport.width, 'a comfortable target, on screen');
        const tabs = context.pages().length;
        if (how === 'click') await link.click();
        else { await link.focus(); await page.keyboard.press('Enter'); }
        await page.waitForURL(url => new URL(url).pathname === '/', { waitUntil: 'domcontentloaded' });
        await page.locator('.site-header__brand').waitFor();
        assert.equal(context.pages().length, tabs, 'no new tab');
        await page.goBack({ waitUntil: 'domcontentloaded' });
        assert.equal(page.url(), portalUrl);
        await heading(page, section === 'settings' ? 'Settings' : 'Manage Staff').first().waitFor();
        assert.equal(await button(page, 'Sign in').count(), 0, 'still signed in');
        assert.equal((await page.request.get(profileUrl)).status(), 200);
      }
      // The logo still leads to the dashboard.
      await page.getByRole('link', { name: 'Team Portal dashboard', exact: true }).click();
      await roleTag(page, label);
      assert.equal(context.pages().length, 1);
      await signOut(page);
      await button(page, 'Sign in').waitFor();
      await context.close();
    }
  }
});

test('Quick Links is one row that opens and closes all three groups, by mouse or keyboard, for every role', { timeout: 150000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  // [label, launch id, opens a new tab, downloads]: the same for every role, in this order.
  const expected = [
    ['Johnson Jiang', 'johnson-card', true, false], ['Karl Li', 'karl-card', true, false],
    ['Johnson’s contact', 'johnson-contact', false, true], ['Karl’s contact', 'karl-contact', false, true],
    ['Webmail', 'webmail', true, false], ['Contact inbox', 'contact', false, false],
    ['Website', 'website', true, false], ['Linktree', 'linktree', true, false],
  ];
  for (const [role, label] of [['staff', 'Staff'], ['board-admin', 'Board Admin'], ['owner', 'Owner']]) {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.goto(entry);
      await login(page, role + '@example.test');
      await roleTag(page, label);
      const details = page.locator('details.portal-quick');
      const row = details.locator('> summary');
      const isOpen = () => details.evaluate(el => el.open);
      const quick = page.locator('.portal-quick-grid a');
      for (const reload of [false, true]) {
        if (reload) { await page.reload(); await roleTag(page, label); }
        assert.equal(await page.getByRole('heading', { name: 'Quick Links' }).count(), 1, 'the title appears once');
        assert.equal(await isOpen(), false, 'closed on load');
        assert.equal(await page.getByRole('link', { name: /Webmail|Linktree|Johnson Jiang/ }).count(), 0, 'hidden from the accessibility tree');
        assert.equal(await quick.first().isVisible(), false);
        const box = await details.boundingBox();
        assert.ok(box.height <= 60 && box.height >= 44, 'one compact row, a comfortable target: ' + box.height);
      }
      // Closed, Tab moves from the row straight past its links.
      await row.focus();
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('.portal-quick-grid'))), false);
      // Mouse: open, check every link, close.
      await row.click();
      assert.equal(await isOpen(), true);
      assert.notEqual(await page.locator('.portal-quick-chevron').evaluate(el => getComputedStyle(el).transform), 'none', 'chevron points up');
      const links = await quick.all();
      assert.equal(links.length, expected.length);
      for (const [index, [name, id, newTab, download]] of expected.entries()) {
        const link = links[index];
        assert.ok(await link.isVisible());
        assert.equal((await link.locator('span').first().innerText()).trim(), name);
        assert.equal(await link.getAttribute('href'), '/staff/launch/' + id);
        assert.equal(await link.getAttribute('target'), newTab ? '_blank' : null, name + ' tab behavior');
        assert.equal(await link.getAttribute('download'), null, name);   // signed in, the server names the file
        if (download) assert.match(await link.innerHTML(), /M8 2v9/, name + ' keeps its download arrow');
      }
      // A link inside behaves as before: Website opens in a new tab and leaves the portal where it is.
      const opened = context.waitForEvent('page');
      await page.getByRole('link', { name: /^Website/ }).click();
      await (await opened).close();
      assert.equal(await isOpen(), true);
      await row.click();
      assert.equal(await isOpen(), false);
      assert.equal(await quick.first().isVisible(), false);
      // Keyboard: Enter opens, Space closes.
      await row.focus();
      await page.keyboard.press('Enter');
      assert.equal(await isOpen(), true);
      await page.keyboard.press('Tab');
      const first = await page.evaluate(() => document.activeElement?.closest('.portal-quick-grid') ? document.activeElement.textContent : '');
      assert.ok(first.startsWith('Johnson Jiang'), 'open, Tab reaches the first link: ' + first);
      await row.focus();
      await page.keyboard.press('Space');
      assert.equal(await isOpen(), false);
      await signOut(page);
      await button(page, 'Sign in').waitFor();
      await context.close();
    }
  }
});

test('a signed-in member is told whether Team Login is down or their own connection is', { timeout: 60000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(8000);
  await page.goto(entry);
  await login(page, 'staff@example.test');
  await roleTag(page, 'Staff');
  // The staff API answers, but its provider is down: say so, not "check your connection".
  await page.route('**/staff/local-api/me', route => route.fulfill({ status: 503, json: { error: 'Team Login is unavailable right now. Try again in a few minutes.' } }));
  await page.reload();
  await heading(page, 'Workspace unavailable').waitFor();
  await page.getByRole('alert').filter({ hasText: 'Team Login is unavailable right now. Try again in a few minutes.' }).waitFor();
  // The request never reaches the site: that is about the member's connection.
  await page.unroute('**/staff/local-api/me');
  await page.route('**/staff/local-api/me', route => route.abort('internetdisconnected'));
  await button(page, 'Try again').click();
  await page.getByRole('alert').filter({ hasText: 'Could not load your workspace. Check your connection and try again.' }).waitFor();
  // Back again, the same session continues.
  await page.unroute('**/staff/local-api/me');
  await button(page, 'Try again').click();
  await roleTag(page, 'Staff');
  await signOut(page);
});
