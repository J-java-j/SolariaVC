import { useCallback, useEffect, useRef, useState } from 'react';
import Button from '../../components/ui/Button';
import { AccountManagement, Dashboard, PortalFrame, SignIn, type Page } from './PortalScreens';
import type { Account, AccountInput, PreviewView, Role } from './accounts';
import { ApiError, currentAccount, joinAsk, joinDesk, joinOpen, login, changePassword, request, roster, terminalAdmin } from './localApi';
import PasswordForm from './PasswordForm';

type Workspace = { user: Account; page: Page; accounts: Account[] };

function permittedPage(role: Role): Page {
  const section = new URLSearchParams(location.search).get('section');
  if (section === 'settings') return 'settings';
  if (section === 'staff' && role !== 'staff') return 'staff';
  if (section === 'board-admins' && role === 'owner') return 'board-admins';
  return 'dashboard';
}

function setPage(page: Page, replace = false) {
  const url = new URL(location.href);
  url.searchParams.delete('preview');
  if (page === 'dashboard') url.searchParams.delete('section');
  else url.searchParams.set('section', page);
  if (url.href !== location.href) history[replace ? 'replaceState' : 'pushState'](null, '', url);
}

export default function ConnectedPortal() {
  const [code, setCode] = useState(() => new URLSearchParams(location.hash.slice(1)).get('invite'));
  useEffect(() => {
    const changed = () => setCode(new URLSearchParams(location.hash.slice(1)).get('invite'));
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);
  if (code !== null) {
    const finish = async () => {
      await request('/session', 'DELETE');
      history.replaceState(null, '', '/staff');
      setCode(null);
    };
    return <PortalFrame connected view="signin" page="dashboard" navigate={finish}>
      <main id="portal-main" className="container-x portal-main"><PasswordForm key={code} code={code} onSignIn={finish} /></main>
    </PortalFrame>;
  }
  if (new URLSearchParams(location.search).get('recover') === '1') return <RecoveryPage />;
  const join = new URLSearchParams(location.search).get('join');
  if (join !== null) return <JoinPage token={join} />;
  return <WorkspacePortal />;
}

// The sign-up link's page (/staff?join=<code>): a name and an email, sent to wait on the Owner's list. It makes no
// account and signs nobody in; the invitation email comes once the Owner approves.
function JoinPage({ token }: { token: string }) {
  const [status, setStatus] = useState<'checking' | 'ready' | 'sending' | 'sent' | 'closed'>('checking');
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    // a link that can't be checked right now still shows the form: sending it will say if the link is dead
    joinOpen(token).then(open => { if (live) setStatus(open ? 'ready' : 'closed'); }, () => { if (live) setStatus('ready'); });
    return () => { live = false; };
  }, [token]);
  return <PortalFrame connected view="signin" page="dashboard" navigate={() => location.assign('/staff')}>
    <main id="portal-main" className="container-x portal-main"><section className="portal-signin-panel">
      <h1>Join the Solaria Team Portal</h1>
      {status === 'checking' ? <p role="status">Checking your link…</p>
        : status === 'closed' ? <p role="alert">This sign-up link is no longer active. Ask the person who sent it for a new one.</p>
        : status === 'sent' ? <p role="status">Thanks. Your request is with the Owner. Once it is approved you’ll get an email with a link to set your password.</p>
        : <form onSubmit={async event => {
            event.preventDefault();
            if (status === 'sending') return;
            const data = new FormData(event.currentTarget);
            setStatus('sending');
            setError('');
            try {
              await joinAsk(token, String(data.get('name') || '').trim(), String(data.get('email') || '').trim());
              setStatus('sent');
            } catch (err) {
              if (err instanceof ApiError && err.status === 404) { setStatus('closed'); return; }
              setStatus('ready');
              setError(err instanceof ApiError && [400, 503].includes(err.status) ? err.message : 'Could not send your request. Please try again in a few minutes.');
            }
          }}>
            <p>Enter your name and the email address you want to sign in with. The Owner approves each request.</p>
            <label className="field-label">Your name<input className="field" name="name" required autoComplete="name" maxLength={120} /></label>
            <label className="field-label">Email<input className="field" type="email" name="email" required autoComplete="email" maxLength={254} /></label>
            {error && <p className="form-error" role="alert">{error}</p>}
            <Button type="submit" disabled={status === 'sending'}>{status === 'sending' ? 'Sending…' : 'Ask to join'}</Button>
          </form>}
      <a className="portal-text-action" href="/staff">Already have an account? Sign in</a>
    </section></main>
  </PortalFrame>;
}

function RecoveryPage() {
  const [status, setStatus] = useState<'ready' | 'sending' | 'sent' | 'error'>('ready');
  return <PortalFrame connected view="signin" page="dashboard" navigate={() => location.assign('/staff')}>
    <main id="portal-main" className="container-x portal-main"><section className="portal-signin-panel">
      <h1>Recover your Team Login</h1>
      {status === 'sent' ? <p role="status">If your account is eligible, check your inbox for a new password link.</p> :
        <form onSubmit={async event => {
          event.preventDefault();
          if (status === 'sending') return;
          const email = String(new FormData(event.currentTarget).get('email') || '').trim();
          setStatus('sending');
          try { await request('/recovery', 'POST', { email }); setStatus('sent'); }
          catch { setStatus('error'); }
        }}>
          <label className="field-label">Email<input className="field" type="email" name="email" required autoComplete="email" maxLength={254} /></label>
          {status === 'error' && <p className="form-error" role="alert">Could not send the request. Please try again in a few minutes.</p>}
          <Button type="submit" disabled={status === 'sending'}>{status === 'sending' ? 'Requesting…' : 'Email me a password link'}</Button>
        </form>}
      <details><summary>Enter a setup code from your email</summary>
        <form onSubmit={event => {
          event.preventDefault();
          const code = String(new FormData(event.currentTarget).get('setup-code') || '').trim();
          const link = new URL('/staff', location.origin);
          link.hash = new URLSearchParams({ invite: code }).toString();
          location.assign(link.href);
        }}>
          <label className="field-label">Private setup code<input className="field" name="setup-code" type="password" required autoComplete="off" spellCheck={false} pattern="[A-Za-z0-9_\-]{16,2048}" /></label>
          <Button type="submit">Continue to password setup</Button>
        </form>
      </details>
      <a className="portal-text-action" href="/staff">Back to sign in</a>
    </section></main>
  </PortalFrame>;
}

function WorkspacePortal() {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [checking, setChecking] = useState(true);
  const [offline, setOffline] = useState(false);
  const [message, setMessage] = useState('');
  const version = useRef(0);
  // The last account list this tab loaded, and whose it was: a click shows a management page from it at
  // once, and refresh() then brings it up to date. Signing in or out forgets it.
  const kept = useRef<{ id: string; list: Account[] } | null>(null);

  const signOut = async () => {
    ++version.current;
    try {
      await request('/session', 'DELETE');
      ++version.current;
      kept.current = null;
      setWorkspace(null);
      setOffline(false);
      setChecking(false);
      setMessage('');
      setPage('dashboard', true);
    } catch { setMessage('Could not sign out. Please try again.'); }
  };

  const refresh = useCallback(async () => {
    const revision = ++version.current;
    try {
      let user = await currentAccount();
      if (revision !== version.current) return;
      const resume = new URLSearchParams(location.search).get('launch');
      if (resume && /^[a-zA-Z0-9-]{1,64}$/.test(resume)) {
        // The server resolves the ID and checks current permissions in this tab.
        setWorkspace({ user, page: 'dashboard', accounts: [] });
        setOffline(false);
        const clean = new URL(location.href);
        clean.searchParams.delete('launch');
        history.replaceState(null, '', clean);
        location.assign('/staff/launch/' + resume);
        return;
      }
      let page = permittedPage(user.role);
      let accounts: Account[] = [];
      if (page === 'staff' || page === 'board-admins') {
        try {
          accounts = await roster();
          kept.current = { id: user.id, list: accounts };
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 403) throw error;
          kept.current = null;
          // Permissions may have changed between the profile and roster requests.
          user = await currentAccount();
          page = 'dashboard';
        }
      }
      if (revision !== version.current) return;
      const redirected = page === 'dashboard' && new URLSearchParams(location.search).has('section');
      setOffline(false);
      setPage(page, true);
      setMessage(redirected ? 'Your current role can access the dashboard.' : '');
      setWorkspace({ user, page, accounts });
      // Load the list ahead of the first click on a management page (not for staff, who have none; once a person).
      if (page !== 'staff' && page !== 'board-admins' && user.role !== 'staff' && kept.current?.id !== user.id) {
        const person = user.id;
        roster().then((list) => { if (revision === version.current) kept.current = { id: person, list }; }).catch(() => {});
      }
    } catch (error) {
      if (revision !== version.current) return;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        setWorkspace(null);
        setOffline(false);
        setMessage(error.status === 401 ? '' : 'This account no longer has portal access.');
      } else {
        setWorkspace(null);
        setOffline(true);
        setMessage('Could not load your workspace. Check your connection and try again.');
      }
    } finally {
      if (revision === version.current) setChecking(false);
    }
  }, []);

  useEffect(() => {
    sessionStorage.removeItem('solaria.staff.local.idToken'); // Discard pre-cookie sessions.
    void refresh();
    const visible = () => { if (!document.hidden) void refresh(); };
    window.addEventListener('popstate', refresh);
    window.addEventListener('focus', visible);
    window.addEventListener('pageshow', visible);
    document.addEventListener('visibilitychange', visible);
    return () => {
      ++version.current;
      window.removeEventListener('popstate', refresh);
      window.removeEventListener('focus', visible);
      window.removeEventListener('pageshow', visible);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [refresh]);

  async function signIn(email: string, password: string) {
    const token = await login(email, password);
    await request('/session', 'POST', undefined, token);
    kept.current = null;
    setChecking(true);
    await refresh();
  }

  function navigate(view: PreviewView, page: Page = 'dashboard') {
    if (view === 'signin') { signOut(); return; }
    setPage(page);
    setMessage('');
    // Show the page at once from what this tab has; refresh() then checks it. A management page with no list
    // kept for this person waits for it, as before.
    setWorkspace((current) => {
      if (!current) return current;
      const next = permittedPage(current.user.role), held = kept.current;
      const managing = next === 'staff' || next === 'board-admins';
      if (managing && held?.id !== current.user.id) return current;
      return { user: current.user, page: next, accounts: managing && held ? held.list : [] };
    });
    void refresh();
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  async function mutate(id: string | undefined, fields: object) {
    try {
      await request(id ? '/accounts/' + encodeURIComponent(id) : '/accounts', id ? 'PATCH' : 'POST', fields);
    } finally {
      // Reconcile even on denial: the target may have moved, or the current
      // administrator may have lost management access in another session.
      await refresh();
    }
  }

  // Delete: for an account that is already inactive (the server refuses any other). It sends no body.
  async function remove(id: string) {
    try {
      await request('/accounts/' + encodeURIComponent(id), 'DELETE');
    } finally {
      // Reconcile even on refusal, as a change does: the account may have been reactivated or removed meanwhile.
      await refresh();
    }
  }

  function save(input: AccountInput, id?: string) {
    const fields = { displayName: input.name, role: input.role };
    return mutate(id, id ? fields : { ...fields, email: input.username });
  }

  const user = workspace?.user;
  return <PortalFrame connected view={user?.role ?? 'signin'} page={workspace?.page ?? 'dashboard'} name={user?.name} navigate={navigate}>
    {checking ? <main id="portal-main" className="container-x portal-main"><div className="portal-signin-panel portal-loading" role="status">Opening your workspace…</div></main>
      : workspace ? <main id="portal-main" className="container-x portal-main" tabIndex={-1}>
        {message && <p className="portal-inline-notice" role="status">{message}</p>}
        {workspace.page === 'dashboard'
          ? <Dashboard role={workspace.user.role} onManage={page => navigate(workspace.user.role, page)} terminalAdmin={terminalAdmin} join={joinDesk} />
          : workspace.page === 'settings' ? <PasswordForm onChange={async (current, next) => {
              try {
                const token = await changePassword(workspace.user, current, next);
                await request('/session', 'POST', undefined, token);
              } finally { await refresh(); }
            }} />
          : <AccountManagement key={workspace.user.id + workspace.user.role + workspace.page} connected
              role={workspace.user.role} group={workspace.page === 'staff' ? 'staff' : 'board-admin'}
              accounts={workspace.accounts} onSave={save} join={joinDesk} onJoined={refresh}
              onResend={async id => {
                try { await request('/accounts/' + encodeURIComponent(id) + '/invite', 'POST'); }
                finally { await refresh(); }
              }}
              onStatus={account => mutate(account.id, { active: account.status !== 'active' })}
              onDelete={account => remove(account.id)} />}
      </main> : offline ? <main id="portal-main" className="container-x portal-main">
        <section className="portal-signin-panel"><h1>Workspace unavailable</h1><p role="alert">{message}</p>
        <div className="portal-dialog-actions"><Button variant="secondary" onClick={() => signOut()}>Sign out</Button>
        <Button onClick={() => void refresh()}>Try again</Button></div></section>
      </main> : <SignIn onLogin={signIn} message={message} />}
  </PortalFrame>;
}
