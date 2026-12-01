import { useEffect, useState } from 'react';
import Button from '../../components/ui/Button';
import { authPath } from './authPath';
import { request } from './localApi';

// The address typed into a request form, kept for this tab only so a later form can offer it again.
// "Request a new code" opens a tab that starts with a copy. The sign-in page forgets it.
const emailKey = 'solaria.staff.recoveryEmail';
const rememberedEmail = () => { try { return sessionStorage.getItem(emailKey) ?? ''; } catch { return ''; } };
const rememberEmail = (email: string) => { try { sessionStorage.setItem(emailKey, email); } catch { /* The form just starts empty. */ } };
export const forgetEmail = () => { try { sessionStorage.removeItem(emailKey); } catch { /* Nothing was kept. */ } };

export function CodeForm({ describedBy }: { describedBy?: string }) {
  const [issue, setIssue] = useState('');
  return <form noValidate onSubmit={event => {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem('code') as HTMLInputElement;
    // Mail apps can add spaces or line breaks when a long code wraps. Codes never contain any.
    const code = field.value.replace(/\s/g, '');
    if (!/^[A-Za-z0-9_-]{16,2048}$/.test(code)) {
      setIssue(code ? 'That isn’t a full code. Copy it again from your email.' : 'Paste the code from your email.');
      field.focus();
      return;
    }
    location.assign(authPath('signin') + '#' + new URLSearchParams({ invite: code }));
  }}>
    <div><label className="field-label">Code from your email<input className="field" name="code" type="password" autoFocus
      autoComplete="one-time-code" autoCapitalize="none" spellCheck={false} required maxLength={4096}
      aria-invalid={issue ? true : undefined} aria-describedby={issue ? 'code-error' : describedBy} onInput={() => setIssue('')} /></label>
    {issue && <p id="code-error" className="form-error" role="alert">{issue}</p>}</div>
    <Button type="submit">Continue</Button>
  </form>;
}

export function CodeEntryPage() {
  return <><h1>Enter your code</h1><CodeForm /></>;
}

export function RequestCodePage({ replacing }: { replacing: boolean }) {
  const [email, setEmail] = useState(rememberedEmail);
  // Kept with this history entry, so a phone that reloads the page after a visit to the mail app
  // still shows the code field.
  const [sent, setSent] = useState(() => history.state?.codeRequested === true);
  const [status, setStatus] = useState<'ready' | 'sending' | 'error'>('ready');
  // The opening tab was only needed for its copy of the address.
  useEffect(() => { window.opener = null; }, []);

  function show(codeRequested: boolean) {
    history.replaceState({ ...history.state, codeRequested }, '');
    setStatus('ready');
    setSent(codeRequested);
  }

  if (sent) return <><h1>Check your email</h1>
    <p id="code-sent" role="status">If this address is eligible, you’ll receive an email shortly. Open the link or paste the code below.</p>
    <CodeForm describedBy="code-sent" />
    <button type="button" className="portal-text-action portal-auth-link" onClick={() => show(false)}>Change email or send again</button>
  </>;
  return <><h1>{replacing ? 'Request a new code' : 'Reset your password'}</h1>
    <form onSubmit={async event => {
      event.preventDefault();
      if (status === 'sending') return;
      const address = email.trim();
      const launch = new URLSearchParams(location.search).get('launch');
      setStatus('sending');
      try {
        await request('/recovery', 'POST', { email: address, ...(launch === 'terminal' || launch === 'terminal-admin' ? { launch } : {}) });
        rememberEmail(address);
        show(true);
      } catch { setStatus('error'); }
    }}>
      <label className="field-label">Email<input className="field" type="email" name="email" required autoFocus autoComplete="email" maxLength={254}
        value={email} readOnly={status === 'sending'} onChange={event => setEmail(event.target.value)} /></label>
      {status === 'error' && <p className="form-error" role="alert">Could not send the request. Please try again in a few minutes.</p>}
      <Button type="submit" disabled={status === 'sending'}>{status === 'sending' ? 'Sending…' : replacing ? 'Send code' : 'Send reset email'}</Button>
    </form>
    {!replacing && <a className="portal-text-action portal-auth-link" href={authPath('code')}>Enter code from email</a>}
  </>;
}
