import { useEffect, useState, type FormEvent } from 'react';
import Button from '../../components/ui/Button';
import { authPath } from './authPath';
import { codePurpose, invitation, UnusableCodeError, type Purpose } from './localApi';

type Props = { code: string; onSignIn: () => void };
type Verified = { recipient: string; purpose: Purpose | null };

const headings = { activation: 'Set your password', reset: 'Reset your password' };

export default function PasswordForm({ code, onSignIn }: Props) {
  // Set once Firebase accepts the code. The wording follows the account it belongs to, never the URL.
  const [verified, setVerified] = useState<Verified | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<Error | null>(null);
  const [mismatch, setMismatch] = useState(false);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    setError(null);
    invitation(code).then(async recipient => ({ recipient, purpose: await codePurpose(code) }))
      .then(result => { if (live) setVerified(result); }, err => { if (live) setError(err); });
    return () => { live = false; };
  }, [code, attempt]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const next = String(fields.get('new'));
    if (fields.get('confirm') !== next) {
      setMismatch(true);
      form.querySelector<HTMLInputElement>('[name="confirm"]')?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await invitation(code, next);
      form.reset();
      setDone(true);
    } catch (err) { setError(err instanceof Error ? err : new Error('Please try again.')); }
    finally { setBusy(false); }
  }
  return <section className="portal-signin-panel">
    <div className="portal-print" aria-hidden="true"><span /></div>
    {done ? <>
      <h1>{verified?.purpose === 'reset' ? 'Password updated' : 'Your password is ready'}</h1>
      <p>You can now sign in with your new password.</p>
      <Button className="portal-password-action" onClick={onSignIn}>Sign in</Button>
    </> : error instanceof UnusableCodeError ? <>
      <h1>This code can’t be used</h1>
      <p role="alert">{error.message}</p>
      <Button className="portal-password-action" href={authPath('code')}>Re-enter code</Button>
      {/* "opener" gives the new tab its copy of this tab's typed address (EmailCodePages.tsx), which then lets go of this tab. */}
      <a className="portal-text-action portal-auth-link" href={authPath('replace')} target="_blank" rel="opener">Request a new code</a>
    </> : !verified ? error ? <>
      <h1>Your code couldn’t be checked</h1>
      <p className="form-error" role="alert">{error.message}</p>
      <Button className="portal-password-action" onClick={() => setAttempt(value => value + 1)}>Try again</Button>
    </> : <p role="status">Checking your code…</p> : <>
        <h1>{verified.purpose ? headings[verified.purpose] : 'Choose a new password'}</h1>
        <p>{verified.recipient}</p>
        <form onSubmit={submit}>
          <div><label className="field-label">New password<input className="field" type="password" name="new" autoComplete="new-password" minLength={6} aria-describedby="password-length" required onInput={() => setMismatch(false)} /></label>
          <p className="portal-fine-print" id="password-length">Use at least 6 characters.</p></div>
          <div><label className="field-label">Confirm password<input className="field" type="password" name="confirm" autoComplete="new-password" required
            aria-invalid={mismatch} aria-describedby={mismatch ? 'password-mismatch' : undefined} onInput={() => setMismatch(false)} /></label>
            {mismatch && <p id="password-mismatch" role="alert" className="form-error">Passwords don’t match</p>}</div>
          <Button type="submit" disabled={busy}>Set password</Button>
        </form>
        {error && <p className="form-error" role="alert">{error.message}</p>}
      </>}
    {!done && <div className="portal-auth-footer"><a className="portal-text-action" href={authPath('signin')}>Back to sign in</a></div>}
  </section>;
}
