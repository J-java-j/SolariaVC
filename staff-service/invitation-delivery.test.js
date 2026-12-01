import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { codePurpose, invite } from './invitations.js';

for (const { accepted, resetting, launch } of [
  { accepted: true, resetting: false },
  { accepted: true, resetting: true, launch: 'terminal-admin' },
  { accepted: false, resetting: false },
]) {
  test((resetting ? 'Owner reset ' : 'production invitation ') + (accepted ? 'validates the code before delivery' : 'withholds delivery on a recipient mismatch'), async t => {
    const original = { ...process.env };
    t.after(() => {
      for (const key of ['TEAM_AUTH_MODE', 'TEAM_FIREBASE_TENANT', 'TEAM_BROWSER_API_KEY']) {
        if (original[key] === undefined) delete process.env[key];
        else process.env[key] = original[key];
      }
    });
    const tenant = 'fixture-tenant';
    const origin = 'https://portal.example.test';
    const recipient = 'recipient@example.test';
    const code = randomBytes(24).toString('base64url');
    Object.assign(process.env, { TEAM_AUTH_MODE: 'production', TEAM_FIREBASE_TENANT: tenant, TEAM_BROWSER_API_KEY: 'fixture' });
    const action = new URL('/action', 'https://auth.example.test');
    action.search = new URLSearchParams({ tenantId: tenant, oobCode: code });
    const provider = {
      auth: { generatePasswordResetLink: async () => action.href },
      portalOrigin: origin, mail: { sender: 'service@example.test', key: 'fixture' },
    };
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      requests.push(new URL(url).hostname);
      const body = JSON.parse(options.body);
      if (requests.length === 1) {
        // Check-only requests omit newPassword so the recipient can redeem the code.
        assert.ok(body.oobCode === code && body.tenantId === tenant && !('newPassword' in body));
        assert.equal(options.headers.Referer, origin + '/');
        return Response.json({ requestType: 'PASSWORD_RESET', email: accepted ? recipient : 'other@example.test' });
      }
      assert.deepEqual(body.to, [recipient]);
      const entry = new URL('/staff?code=1', origin);
      const direct = new URL('/staff', origin);
      const replacement = new URL('/staff?recover=code', origin);
      const signin = new URL('/staff', origin);
      if (launch) for (const url of [entry, direct, replacement, signin]) url.searchParams.set('launch', launch);
      direct.hash = 'invite=' + code;
      const primary = resetting ? 'Reset your password' : 'Set your password';
      assert.equal(body.subject, resetting ? 'Reset your Solaria Team Portal password' : 'Your Solaria Team Portal invitation');
      const html = body.html.replaceAll('&amp;', '&');
      for (const url of [entry, direct, replacement, signin]) {
        assert.ok(body.text.includes(url.href) && html.includes('href="' + url.href + '"'));
      }
      assert.ok(body.text.includes(primary + '\n' + direct.href) && html.includes('>' + primary + '</a>'));
      assert.ok(body.text.includes('Code to paste\n' + code + '\n'));
      assert.ok(html.match(/<code\b[^>]*>([^<]+)<\/code>/)?.[1] === code);
      const fallback = 'If you can’t open the link, open the code entry page and paste the code below.';
      assert.ok(body.text.includes(fallback) && html.replace(/<[^>]+>/g, '').includes(fallback));
      const expired = 'If this code has expired, request a new code. If you already set your password, sign in.';
      assert.ok(body.text.includes(expired) && html.replace(/<[^>]+>/g, '').includes(expired));
      assert.ok(body.text.includes('Request a new code\n' + replacement.href + '\n') && html.includes('>request a new code</a>'));
      assert.doesNotMatch(body.text + html, /request a new email/i);
      return Response.json({});
    });
    if (accepted) await invite(provider, recipient, resetting, launch);
    else await assert.rejects(invite(provider, recipient), /validate the new invitation/);
    assert.deepEqual(requests, accepted ? ['identitytoolkit.googleapis.com', 'api.resend.com'] : ['identitytoolkit.googleapis.com']);
  });
}

test('a hosted code check uses the tenant, never redeems the code, and reads its purpose from the account', async t => {
  const original = { ...process.env };
  t.after(() => {
    for (const key of ['TEAM_FIREBASE_TENANT', 'TEAM_BROWSER_API_KEY']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  Object.assign(process.env, { TEAM_FIREBASE_TENANT: 'fixture-tenant', TEAM_BROWSER_API_KEY: 'fixture' });
  const code = randomBytes(24).toString('base64url');
  let providerData = [], answer = () => Response.json({ requestType: 'PASSWORD_RESET', email: 'member@example.test' });
  const provider = { portalOrigin: 'https://portal.example.test', auth: { getUserByEmail: async email => {
    assert.equal(email, 'member@example.test');
    return { providerData };
  } } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).hostname, 'identitytoolkit.googleapis.com');
    assert.equal(options.headers.Referer, 'https://portal.example.test/');
    assert.deepEqual(JSON.parse(options.body), { oobCode: code, tenantId: 'fixture-tenant' });
    return answer();
  });
  assert.equal(await codePurpose(provider, code), 'activation');
  providerData = [{ providerId: 'password' }];
  assert.equal(await codePurpose(provider, code), 'reset');
  for (const message of ['INVALID_OOB_CODE', 'EXPIRED_OOB_CODE']) {
    answer = () => Response.json({ error: { message } }, { status: 400 });
    assert.equal(await codePurpose(provider, code), null);
  }
  // Anything else is a failure to find out, not a verdict on the code.
  for (const response of [() => Response.json({ error: { message: 'QUOTA_EXCEEDED' } }, { status: 429 }),
    () => Response.json({ requestType: 'VERIFY_EMAIL', email: 'member@example.test' })]) {
    answer = response;
    await assert.rejects(codePurpose(provider, code), /Could not check the code/);
  }
});
