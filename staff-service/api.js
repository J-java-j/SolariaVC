import { createServer } from 'node:http';
import { profile, provision, roles } from './provider.js';
import { codePurpose, invite, outbox } from './invitations.js';
import { browserSession, destination } from './session.js';
import { terminalHandoff } from './terminal-handoff.js';
import { hostedTerminal, sessionDatabase, httpsOrigin } from './hosted-terminal.js';
import { terminalAdmin, MODES } from './terminal-admin.js';
import { joinDesk } from './join.js';

import { HttpError } from './http-error.js';

// Labels are application-owned. Never serialize the provider's diagnostic fields.
const providerDiagnostics = new Map([
  ['app/network-error', 'AUTH_NETWORK_ERROR'],
  [14, 'GRPC_UNAVAILABLE'],
]);

const forbidden = () => new HttpError(403, 'Access denied.');
const unauthorized = () => new HttpError(401, 'A valid Firebase ID token is required.');
// The person asking, looked up: if their own account is gone they are signed out, which is not the "Account not
// found" an edit of a missing account answers with.
const asking = lookup => lookup.catch(err => { throw err.code === 'auth/user-not-found' ? unauthorized() : err; });
const badInput = (message) => new HttpError(400, message);

const pick = (account, keys) => Object.fromEntries(keys.map(key => [key, account[key]]));

// One structured line per account change: Cloud Logging keeps these as searchable fields, so who changed
// whose role or status, and when, can be read back. Role changes made outside the portal (Identity
// Platform admin calls) do not pass through here; those need Cloud Audit Logs.
function audit(action, actor, target, before = null, after = null, note) {
  console.log(JSON.stringify({
    severity: 'NOTICE', message: 'Team account ' + action,
    event: 'team-account-change', action,
    actor: { uid: actor.uid, role: actor.role },
    target: { uid: target.uid },
    ...(before ? { before } : {}), ...(after ? { after } : {}), ...(note ? { note } : {}),
  }));
}

function canManage(actor, role) {
  return (role === 'staff' && ['board-admin', 'owner'].includes(actor)) ||
    (role === 'board-admin' && actor === 'owner');
}

async function readFields(req, creating, provider) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, 'Send an application/json body.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new HttpError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  let fields;
  try { fields = JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw badInput('Invalid JSON.'); }
  if (creating === 'recovery') {
    if (!fields || Object.keys(fields).some(key => key !== 'email' && key !== 'launch') || typeof fields.email !== 'string') throw badInput('Enter your email.');
    const email = fields.email.trim().toLowerCase();
    if (email.length > 254 || !/^[^@\s]+@[^@\s]+$/.test(email)) throw badInput('Enter your email.');
    if (fields.launch !== undefined && !['terminal', 'terminal-admin'].includes(fields.launch)) throw badInput('Unknown Terminal entry.');
    return { email, launch: fields.launch };
  }
  if (creating === 'code') {
    if (!fields || Object.keys(fields).length !== 1 || typeof fields.code !== 'string' || !/^[A-Za-z0-9_-]{16,2048}$/.test(fields.code)) throw badInput('Enter your code.');
    return fields;
  }
  if (creating === 'join' || creating === 'join-check') {
    // The public form: a name and an address with the link's own code, and nothing else. A code that is not text is
    // simply not the link (the caller answers as for a wrong one).
    const wanted = creating === 'join' ? ['token', 'displayName', 'email'] : ['token'];
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw badInput('Invalid request.');
    if (creating === 'join-check') return { token: fields.token };
    if (Object.keys(fields).some(key => !wanted.includes(key))) throw badInput('Invalid request.');
    if (typeof fields.displayName !== 'string' || !fields.displayName.trim() || fields.displayName.trim().length > 120) {
      throw badInput('Enter your name (up to 120 characters).');
    }
    const email = typeof fields.email === 'string' ? fields.email.trim().toLowerCase() : '';
    if (!provider.accepts(email)) throw badInput('Enter your email address.');
    return { token: fields.token, displayName: fields.displayName.trim(), email };
  }
  if (creating === 'join-link') {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length !== 1 || !['new', 'off'].includes(fields.action)) {
      throw badInput('Choose new or off.');
    }
    return { action: fields.action };
  }
  if (creating === 'join-answer') {
    const keys = fields && typeof fields === 'object' && !Array.isArray(fields) ? Object.keys(fields) : [];
    const approve = fields?.action === 'approve' && keys.every(key => ['action', 'role'].includes(key)) &&
      (!('role' in fields) || ['staff', 'board-admin'].includes(fields.role));
    const decline = fields?.action === 'decline' && keys.length === 1;
    if (!approve && !decline) throw badInput('Choose approve (as staff or board-admin) or decline.');
    return { action: fields.action, role: fields.role || 'staff' };
  }
  if (creating === 'mode') {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length !== 1 || !MODES.includes(fields.mode)) {
      throw badInput('Choose auto, fast, eco or paused.');
    }
    return { mode: fields.mode };
  }
  const allowed = creating ? ['displayName', 'email', 'role'] : ['displayName', 'role', 'active'];
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.keys(fields).length ||
      Object.keys(fields).some(key => !allowed.includes(key))) throw badInput('Invalid account fields.');
  if (creating || 'displayName' in fields) {
    if (typeof fields.displayName !== 'string' || !fields.displayName.trim() || fields.displayName.trim().length > 120) {
      throw badInput('Enter a display name of 1 to 120 characters.');
    }
    fields.displayName = fields.displayName.trim();
  }
  if ((creating || 'role' in fields) && !roles.includes(fields.role)) throw badInput('Unknown role.');
  if ('active' in fields && typeof fields.active !== 'boolean') throw badInput('active must be a boolean.');
  if (creating) {
    if (typeof fields.email !== 'string' || !provider.accepts(fields.email.trim().toLowerCase())) {
      throw badInput(provider.base ? 'Use a fictional address at example.test.' : 'Use an approved team email.');
    }
    fields.email = fields.email.trim().toLowerCase();
  }
  return fields;
}

export function staffServer(provider) {
  const { auth } = provider;
  const session = browserSession(provider);
  // Tests may hand in an in-memory session store as provider.db; configuredProvider never sets it.
  const db = provider.db ?? (provider.app && sessionDatabase(provider.app));
  const hosted = db && hostedTerminal(auth, db, httpsOrigin(process.env.TEAM_TERMINAL_ORIGIN));
  const terminal = hosted || (provider.base && process.env.TEAM_LOCAL_TERMINAL === '1' ? terminalHandoff() : null);
  // The Owner dashboard's terminal panel: this server asks the terminal for the Owner, as their browser would.
  const panel = hosted && terminalAdmin({ origin: httpsOrigin(process.env.TEAM_TERMINAL_ORIGIN), portalOrigin: provider.portalOrigin,
    ticket: cookie => hosted.ticket('terminal-admin', cookie) });
  // The sign-up link and the list of people waiting on the Owner (join.js). Where there is no session database (the
  // emulator build) there is no link.
  const joining = db && joinDesk(db, provider.portalOrigin);
  // This independently running service is the single portal writer. Serialize
  // authorization and mutation together, including competing role/status edits.
  let lastWrite = Promise.resolve();
  function serialize(write) {
    const result = lastWrite.then(write);
    lastWrite = result.catch(() => {});
    return result;
  }

  async function currentRole(req, management = false, cookieOnly = false, cookie = session.read(req), fresh = req.method !== 'GET') {
    const token = !cookieOnly && /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1];
    if (!token && !cookie) throw unauthorized();
    if (hosted && !token) {
      // Only portal page reads may use the 10-second memory; changes and guards check fresh.
      const actor = profile(await hosted.user(cookie, fresh));
      if (management && actor.role === 'staff') throw forbidden();
      return actor;
    }
    const { uid } = await asking(token ? auth.verifyIdToken(token, true) : auth.verifySessionCookie(cookie, true));
    const actor = profile(await asking(auth.getUser(uid)));
    if (!actor.active || !roles.includes(actor.role) || (management && actor.role === 'staff')) throw forbidden();
    return actor;
  }

  async function handle(req) {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && path === '/health') {
      await auth.listUsers(1);
      return [200, { status: 'ok', project: provider.projectId }];
    }
    if (req.method === 'GET' && path === '/me') return [200, await currentRole(req)];
    if (req.method === 'GET' && path === '/accounts') {
      // The list shows other people's details, so it follows the reader's current role and status, not the
      // 10-second memory. Every other remembered read is checked again at its destination.
      const actor = await currentRole(req, true, false, undefined, true);
      const accounts = [];
      let page;
      do {
        const batch = await auth.listUsers(1000, page);
        accounts.push(...batch.users.filter(user => canManage(actor.role, user.customClaims?.role)).map(user => ({
          ...profile(user), awaitingSetup: !user.providerData.some(p => p.providerId === 'password')
        })));
        page = batch.pageToken;
      } while (page);
      return [200, { accounts }];
    }
    const create = req.method === 'POST' && path === '/accounts';
    const target = req.method === 'PATCH' && /^\/accounts\/([A-Za-z0-9_-]+)$/.exec(path);
    const resend = req.method === 'POST' && /^\/accounts\/([A-Za-z0-9_-]+)\/invite$/.exec(path);
    // Delete: for an account that is already inactive, by whoever may deactivate it. It takes no body.
    const remove = req.method === 'DELETE' && /^\/accounts\/([A-Za-z0-9_-]+)$/.exec(path);
    if (!create && !target && !resend && !remove) throw new HttpError(404, 'Unknown endpoint.');
    await currentRole(req, true);
    const fields = resend || remove ? {} : await readFields(req, create, provider);
    return serialize(async () => {
      const actor = await currentRole(req, true);
      if ('role' in fields && !canManage(actor.role, fields.role)) throw forbidden();
      if (create) {
        const { email, displayName, role } = fields;
        try {
          const account = await provision(provider, { email, displayName }, role, true);
          audit('created', actor, account, null, { role, active: true });
          return [201, account];
        } catch (error) {
          // The account exists even when its invitation could not be delivered.
          if (error instanceof HttpError && error.account) audit('created', actor, error.account, null, { role, active: true }, 'invitation not delivered');
          throw error;
        }
      }
      const user = await auth.getUser((resend || target || remove)[1]);
      if (!canManage(actor.role, user.customClaims?.role)) throw forbidden();
      if (remove) {
        // Inactive first: every way in is shut before anything is erased, and no working account goes in one step.
        if (!user.disabled) throw new HttpError(409, 'Deactivate the account before deleting it.');
        // Their sessions and recovery record go first and the account last, so that if anything fails the account
        // is still on the list, inactive, and the delete can be tried again. The emulator build keeps no sessions.
        if (hosted) await hosted.end(user.uid);
        if (db) await db.collection('teamRecoveryMail').doc(user.uid).delete();
        await auth.deleteUser(user.uid);
        // ids and roles only, like every other account change: no name and no address
        audit('deleted', actor, { uid: user.uid }, { role: user.customClaims?.role, active: false });
        return [200, { deleted: true }];
      }
      if (resend) {
        if (user.disabled || !provider.accepts(user.email) || user.providerData.some(p => p.providerId === 'password')) {
          throw badInput('Invitations are for active accounts awaiting password setup.');
        }
        try { await invite(provider, user.email); }
        catch {
          // Only the email failed: the account is as it was, and Resend can be pressed again. Said as such, like the
          // 502 a new account gets when its first invitation fails, not as Team Login being down.
          audit('invitation resent', actor, profile(user), null, null, 'invitation not delivered');
          throw new HttpError(502, 'The invitation email could not be sent. Try Resend invitation again in a few minutes.');
        }
        audit('invitation resent', actor, profile(user));
        return [200, { sent: true }];
      }
      const previous = profile(user), updated = profile(await provider.updateAccount(user, fields));
      const changed = Object.keys(fields).filter(key => key === 'role' || key === 'active');
      audit('updated', actor, updated, pick(previous, changed), pick(updated, changed), 'displayName' in fields ? 'display name updated' : undefined);
      return [200, updated];
    });
  }

  return createServer(async (req, res) => {
    let status, body;
    const path = new URL(req.url, 'http://localhost').pathname;
    const launch = /^\/staff\/launch\/([^/]+)$/.exec(path);
    const guard = /^\/guard\/([^/]+)$/.exec(path);
    const inbox = provider.base && ['/staff/outbox', '/outbox'].includes(path);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      if (path === '/recovery' && req.method === 'POST') {
        if (!session.sameOrigin(req)) throw forbidden();
        const fields = await readFields(req, 'recovery', provider);
        if (provider.accepts(fields.email)) {
          const user = await auth.getUserByEmail(fields.email).catch(err => {
            if (err.code !== 'auth/user-not-found') throw err;
            return null;
          });
          if (user && !user.disabled && roles.includes(user.customClaims?.role)) {
            const ref = db?.collection('teamRecoveryMail').doc(user.uid);
            const send = !ref || await db.runTransaction(async tx => {
              const last = (await tx.get(ref)).get('requestedAt');
              if (last && Date.now() - last.toMillis() < 120000) return false;
              tx.set(ref, { requestedAt: new Date() });
              return true;
            });
            if (send) {
              await invite(provider, fields.email, user.providerData.some(p => p.providerId === 'password'), fields.launch);
              console.info('Team recovery email accepted by mail provider');
            }
          }
        }
        res.writeHead(202, { 'Content-Type': 'application/json' }).end('{}');
        return;
      }
      if (path === '/code' && req.method === 'POST') {
        // Signed out: only someone holding a working emailed code learns anything, and only whether it
        // activates the account or resets its password. This picks page wording and grants nothing.
        if (!session.sameOrigin(req)) throw forbidden();
        const { code } = await readFields(req, 'code', provider);
        const purpose = await codePurpose(provider, code);
        if (!purpose) throw badInput('This code can’t be used.');
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ purpose }));
        return;
      }
      if (joining && (path === '/join' || path === '/join/check')) {
        // Open to anyone who has the link, from the portal's own page only. It makes no account: the Owner approves.
        if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
        if (!session.sameOrigin(req)) throw forbidden();
        const fields = await readFields(req, path === '/join' ? 'join' : 'join-check', provider);
        if (!await joining.open(fields.token)) throw new HttpError(404, 'This sign-up link is not active. Ask for a new one.');
        if (path === '/join/check') { res.writeHead(204).end(); return; }
        // An address that has an account already gets the same answer as any other, and no place on the list.
        const taken = await auth.getUserByEmail(fields.email).then(() => true, err => {
          if (err.code !== 'auth/user-not-found') throw err;
          return false;
        });
        if (!taken && await joining.ask(fields) === 'full') {
          throw new HttpError(503, 'Sign-ups are paused for now. Tell the person who sent you the link.');
        }
        res.writeHead(202, { 'Content-Type': 'application/json' }).end('{}');
        return;
      }
      if (!hosted && terminal && path === '/internal/terminal/exchange' && req.method === 'POST') {
        // This loopback endpoint accepts only a one-time ticket from Terminal's backchannel.
        const grant = terminal.exchange(req.headers['x-terminal-ticket']);
        if (!grant) throw unauthorized();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(grant)); return;
      }
      if (req.method !== 'GET' && (!/^Bearer \S+$/.test(req.headers.authorization || '') || path === '/session') && !session.sameOrigin(req)) throw forbidden();
      if (path === '/session' && req.method === 'POST') {
        const token = /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1];
        if (!token) throw unauthorized();
        const claims = await asking(auth.verifyIdToken(token, true));
        if (Date.now() / 1000 - claims.auth_time > 300) throw unauthorized();
        await currentRole(req);
        if (hosted) await hosted.forget(session.read(req));
        if (panel) panel.forget(session.read(req));
        res.setHeader('Set-Cookie', hosted ? session.header(await hosted.start(claims)) : await session.issue(token));
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); return;
      }
      if (path === '/session' && req.method === 'DELETE') {
        await terminal?.forget(session.read(req));
        if (panel) panel.forget(session.read(req));
        res.setHeader('Set-Cookie', session.clear);
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); return;
      }
      const figures = /^\/terminal-admin(\/mode)?$/.exec(path);
      if (figures && panel && process.env.TEAM_TERMINAL_HANDOFF !== 'off') {
        const change = Boolean(figures[1]);
        if (req.method !== (change ? 'POST' : 'GET')) throw new HttpError(405, 'Method not allowed.');
        // From the portal's own page and with its session cookie only: a ticket is bound to that session, and a
        // request that brings a token instead skips the same-origin check above.
        if (change && !session.sameOrigin(req)) throw forbidden();
        const cookie = session.read(req);
        if ((await currentRole(req, false, true, cookie, change)).role !== 'owner') throw forbidden();
        const { mode } = change ? await readFields(req, 'mode', provider) : {};
        body = change ? await panel.mode(cookie, mode) : await panel.state(cookie);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body)); return;
      }
      const answer = /^\/join-requests\/([a-f0-9]{64})$/.exec(path);
      if (joining && (path === '/join-link' || answer)) {
        // The Owner's alone, with the portal's session cookie only; a change also needs the portal page's own header
        // and origin (a request that brings a token instead skips the same-origin check above).
        const change = req.method === 'POST';
        if (answer ? !change : !change && req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
        if (change && !session.sameOrigin(req)) throw forbidden();
        const cookie = session.read(req);
        const owner = await currentRole(req, false, true, cookie, change);
        if (owner.role !== 'owner') throw forbidden();
        if (!change) body = await joining.view();
        else if (!answer) {
          const { action } = await readFields(req, 'join-link', provider);
          body = action === 'new' ? await joining.renew(owner.uid) : await joining.off();
        } else {
          const { action, role } = await readFields(req, 'join-answer', provider);
          // one writer at a time, with the Owner checked again inside it, as every account change is
          body = await serialize(async () => {
            if ((await currentRole(req, false, true, cookie, true)).role !== 'owner') throw forbidden();
            const asked = await joining.one(answer[1]);
            if (!asked) throw new HttpError(404, 'That request is no longer waiting.');
            if (action === 'decline') { await joining.drop(asked.id); return { waiting: (await joining.view()).waiting }; }
            let account;
            try {
              // the same act as adding the person in Manage Staff: the account, then the emailed link to set a password
              account = await provision(provider, { email: asked.email, displayName: asked.displayName }, role, true);
              audit('created', owner, account, null, { role, active: true }, 'approved sign-up request');
            } catch (err) {
              if (err instanceof HttpError && err.account) audit('created', owner, err.account, null, { role, active: true }, 'approved sign-up request; invitation not delivered');
              // added by hand meanwhile, or made here with its email still to send (Manage Staff can resend it):
              // either way the person has an account now and no longer waits
              if (err.code === 'auth/email-already-exists' || err.status === 502) await joining.drop(asked.id);
              if (err.code === 'auth/email-already-exists') throw new HttpError(409, 'That address already has an account. The request was cleared.');
              throw err;
            }
            await joining.drop(asked.id);
            return { account, waiting: (await joining.view()).waiting };
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body)); return;
      }
      let actor;
      if (launch || guard || inbox) {
        if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
        const id = (launch || guard)?.[1] ?? 'outbox';
        const item = destination(id, Boolean(provider.base));
        if (!item) throw new HttpError(404, 'Unknown shortcut.');
        const terminalEntry = id === 'terminal' || id === 'terminal-admin';
        let cookie = session.read(req);
        if (!hosted && guard && terminalEntry && req.headers['x-terminal-session']) {
          cookie = terminal?.cookie(req.headers['x-terminal-session']);
          if (!cookie) throw unauthorized();
        }
        const authorize = async () => {
          // Guards always check fresh: the website authorizes every Sign page and Sign API
          // call, writes included, through a GET to /guard/<id>.
          const user = await currentRole(req, false, true, cookie, Boolean(guard) || req.method !== 'GET');
          if (item.roles && !item.roles.includes(user.role)) throw forbidden();
          return user;
        };
        if (launch && terminal && terminalEntry && cookie && process.env.TEAM_TERMINAL_HANDOFF !== 'off') {
          await terminal.launch(res, id, cookie, authorize);
          return;
        }
        actor = await authorize();
        if (launch) { res.writeHead(303, { Location: item.href }); res.end(); return; }
        if (guard) { res.writeHead(204); res.end(); return; }
      }
      if (inbox) {
        const html = await outbox(provider, actor.role);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" });
        res.end(html);
        return;
      }
      [status, body] = await handle(req);
    } catch (err) {
      let error = err;
      if (err?.code === 'auth/user-disabled') error = forbidden();
      if (['auth/invalid-id-token', 'auth/id-token-expired', 'auth/id-token-revoked', 'auth/argument-error', 'auth/session-cookie-expired', 'auth/session-cookie-revoked', 'auth/invalid-session-cookie'].includes(err?.code)) error = unauthorized();
      if (err?.code === 'auth/user-not-found') error = new HttpError(404, 'Account not found.');
      if (err?.code === 'auth/email-already-exists') error = new HttpError(409, 'Email address already in use.');
      if (err?.code === 'auth/invalid-email') error = badInput('Invalid email.');
      if (err?.code === 'auth/mismatching-tenant-id') {
        // The sign-in page signed in to a different tenant than this server checks: a build or service setting is wrong.
        console.error('Team Login tenant mismatch: the token is not from TEAM_FIREBASE_TENANT. Rebuild the website with the service\'s tenant.');
        error = new HttpError(503, 'Team Login is set up incorrectly on this site, so sign-in cannot finish. Tell the site administrator.');
      }
      const known = error instanceof HttpError;
      status = known ? error.status : 503;
      if (!known) {
        const diagnostic = providerDiagnostics.get(err?.code) ?? 'STAFF_PROVIDER_FAILURE';
        console.error('Staff provider request failed: ' + diagnostic);
      }
      const message = known ? error.message
        : provider.base ? 'Local authentication service unavailable.' : 'Team Login is unavailable right now. Try again in a few minutes.';
      if ((launch || inbox) && status === 401) {
        const origin = path === '/outbox' ? provider.portalOrigin : '';
        res.writeHead(303, { Location: origin + '/staff?launch=' + encodeURIComponent(launch?.[1] || 'outbox'), 'Set-Cookie': session.clear });
        res.end(); return;
      }
      if (launch || inbox) {
        // A shortcut is a navigation, usually in a new tab, so every failure is a small page with a way back.
        const [title, ...rest] = status === 403 ? ['Access denied'] : message.split(/(?<=\.) /);
        const text = value => value.replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><meta charset="utf-8"><title>' + text(title.replace(/\.$/, '')) + '</title><h1>' + text(title.replace(/\.$/, '')) + '</h1>' +
          (rest.length ? '<p>' + text(rest.join(' ')) + '</p>' : '') + '<a href="/staff">Team portal</a>');
        return;
      }
      body = { error: message };
    }
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  });
}
