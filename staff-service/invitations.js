function portalUrl(origin, path, launch) {
  const url = new URL(path, origin);
  if (launch === 'terminal' || launch === 'terminal-admin') url.searchParams.set('launch', launch);
  return url;
}

function setupLink(origin, code, launch) {
  const url = portalUrl(origin, '/staff', launch);
  url.hash = new URLSearchParams({ invite: code }).toString();
  return url.href;
}

function passwordEmail(origin, code, resetting, launch) {
  const direct = setupLink(origin, code, launch);
  const entry = portalUrl(origin, '/staff?code=1', launch);
  const request = portalUrl(origin, '/staff?recover=code', launch);
  const signin = portalUrl(origin, '/staff', launch);
  const primary = resetting ? 'Reset your password' : 'Set your password';
  const intro = resetting ? 'You requested a password reset for the Solaria Team Portal.' : 'You’ve been invited to the Solaria Team Portal.';
  const fallback = 'If you can’t open the link, open the code entry page and paste the code below.';
  const expiry = 'If this code has expired, request a new code. If you already set your password, sign in.';
  // These URLs are generated locally. Escape query separators for HTML attributes.
  const href = url => String(url).replaceAll('&', '&amp;');
  const secondary = 'color:#285246;text-decoration:underline;';
  return {
    subject: resetting ? 'Reset your Solaria Team Portal password' : 'Your Solaria Team Portal invitation',
    text: `Solaria Capital\n\n${intro}\n\n${primary}\n${direct}\n\n${fallback}\n${entry}\n\nCode to paste\n${code}\n\n${expiry}\n\nRequest a new code\n${request}\n\nSign in\n${signin}`,
    html: `<div lang="en" style="max-width:520px;margin:16px auto;background:#fffefa;border:1px solid #d5dbd2;border-radius:12px;font:16px/1.5 Arial,sans-serif;color:#223229;">
      <div style="padding:16px 22px;background:#254538;border-radius:11px 11px 0 0;color:#fffefa;font:24px/1.2 Georgia,serif;">Solaria Capital</div>
      <div style="padding:22px;">
        <p style="margin:0 0 18px;">${intro}</p>
        <a href="${href(direct)}" style="display:inline-block;padding:12px 20px;background:#2e5043;border-radius:6px;color:#fff;font-weight:bold;text-decoration:none;">${primary}</a>
        <div style="margin-top:24px;padding-top:18px;border-top:1px solid #d5dbd2;">
          <p style="margin:0 0 14px;">If you can’t open the link, <a href="${href(entry)}" style="${secondary}">open the code entry page</a> and paste the code below.</p>
          <div style="padding:12px 14px;background:#eef2eb;border:1px solid #d5dbd2;border-radius:6px;">
            <div style="font-size:13px;font-weight:bold;color:#375144;">Code to paste</div>
            <code dir="ltr" style="display:block;margin-top:6px;font:15px/1.5 monospace;overflow-wrap:anywhere;word-break:break-all;-webkit-user-select:all;user-select:all;">${code}</code>
          </div>
          <p style="margin:16px 0 0;color:#506055;font-size:14px;">If this code has expired, <a href="${href(request)}" style="${secondary}">request a new code</a>. If you already set your password, <a href="${href(signin)}" style="${secondary}">sign in</a>.</p>
        </div>
      </div>
    </div>`,
  };
}

// Firebase's check-only request says which email a code belongs to. It cannot change the account or
// use up the code. Invitation and reset codes are the same kind, so it cannot tell them apart.
function checkCode(provider, code, signal) {
  const apiKey = provider.base ? 'local-demo' : process.env.TEAM_BROWSER_API_KEY;
  if (!apiKey) throw new Error('Incorrect invitation configuration.');
  return fetch((provider.identity ?? 'https://identitytoolkit.googleapis.com/v1') + '/accounts:resetPassword?key=' + encodeURIComponent(apiKey), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Referer: provider.portalOrigin + '/' },
    body: JSON.stringify({ oobCode: code, tenantId: provider.base ? undefined : process.env.TEAM_FIREBASE_TENANT }),
    signal,
  });
}

// What a working code is for, from the account it belongs to: an invited account has no password
// sign-in until it is activated. Null when Firebase does not accept the code.
export async function codePurpose(provider, code) {
  const response = await checkCode(provider, code, AbortSignal.timeout(5000));
  const check = await response.json();
  if (['INVALID_OOB_CODE', 'EXPIRED_OOB_CODE'].includes(check.error?.message?.split(' ')[0])) return null;
  if (!response.ok || check.requestType !== 'PASSWORD_RESET' || !check.email) throw new Error('Could not check the code.');
  const user = await provider.auth.getUserByEmail(check.email);
  return user.providerData.some(p => p.providerId === 'password') ? 'reset' : 'activation';
}

export async function invite(provider, email, resetting = false, launch) {
  const action = await provider.auth.generatePasswordResetLink(email);
  if (!provider.mail) return; // Firebase already recorded the message in its emulator outbox.
  const code = new URL(action).searchParams.get('oobCode');
  if (!code) throw new Error('Firebase returned an invalid action link.');
  if (!/^[a-zA-Z0-9_-]{16,2048}$/.test(code)) throw new Error('Invalid password setup code format.');
  if (process.env.TEAM_AUTH_MODE === 'production') {
    const tenantId = process.env.TEAM_FIREBASE_TENANT;
    if (new URL(action).searchParams.get('tenantId') !== tenantId) throw new Error('Incorrect invitation configuration.');
    const response = await checkCode(provider, code);
    const check = await response.json();
    if (!response.ok || check.requestType !== 'PASSWORD_RESET' || check.email?.toLowerCase() !== email.toLowerCase()) {
      console.error('Invitation pre-delivery validation failed', response.status);
      throw new Error('Could not validate the new invitation.');
    }
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + provider.mail.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: provider.mail.sender, to: [email], ...passwordEmail(provider.portalOrigin, code, resetting, launch) }),
  });
  if (!response.ok) throw new Error('Invitation delivery failed.');
}

// Local operator view of the emulator's existing outbox. No second store.
export async function outbox(provider, role) {
  const response = await fetch(provider.base + '/emulator/v1/projects/' + provider.projectId + '/oobCodes');
  if (!response.ok) throw new Error('Local outbox unavailable.');
  const { oobCodes } = await response.json();
  const messages = [];
  for (const item of oobCodes.filter(item => item.requestType === 'PASSWORD_RESET').reverse()) {
    const user = await provider.auth.getUserByEmail(item.email).catch(err => {
      if (err.code !== 'auth/user-not-found') throw err;
    });
    if (user && !user.disabled && (user.customClaims?.role === 'staff' ||
        (role === 'owner' && user.customClaims?.role === 'board-admin'))) messages.push(item);
  }
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Local invitation outbox</title><main><h1>Local invitation outbox</h1>' +
    messages.map(item => '<p>' + item.email.replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';') +
      ' · <a href="' + setupLink(provider.portalOrigin, item.oobCode) + '">Set your password</a></p>').join('') +
    (messages.length ? '' : '<p>No pending invitations.</p>') + '</main>';
}
