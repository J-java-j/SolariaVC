import { useEffect, useState, type FormEvent } from 'react';
import Button from '../../components/ui/Button';
import { authPath } from './authPath';
import { invitation } from './localApi';

type Props = { code: string; onSignIn: () => void };

export default function PasswordForm({ code, onSignIn }: Props) {
  const [recipient, setRecipient] = useState('');
  const [error, setError] = useState('');
  const [mismatch, setMismatch] = useState(false);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    invitation(code).then(email => { if (live) setRecipient(email); }).catch(err => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [code]);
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
    setError('');
    try {
      await invitation(code, next);
      form.reset();
      setDone(true);
    } catch (err) { setError(err instanceof Error ? err.message : 'Please try again.'); }
    finally { setBusy(false); }
  }
  return <section className="portal-signin-panel">
    <div className="portal-print" aria-hidden="true"><span /></div><h1>Set your password</h1>
    {done ? <><p role="status">Your password is set.</p><Button onClick={onSignIn}>Go to sign in</Button></>
      : <>
        {recipient && <p>{recipient}</p>}
        {!recipient && !error && <p role="status">Checking your code…</p>}
        {recipient && <form onSubmit={submit}>
          <div><label className="field-label">New password<input className="field" type="password" name="new" autoComplete="new-password" minLength={6} aria-describedby="password-length" required onInput={() => setMismatch(false)} /></label>
          <p className="portal-fine-print" id="password-length">Use at least 6 characters.</p></div>
          <div><label className="field-label">Confirm password<input className="field" type="password" name="confirm" autoComplete="new-password" required
            aria-invalid={mismatch} aria-describedby={mismatch ? 'password-mismatch' : undefined} onInput={() => setMismatch(false)} /></label>
            {mismatch && <p id="password-mismatch" role="alert" className="form-error">Passwords don’t match</p>}</div>
          <Button type="submit" disabled={busy}>Set password</Button>
        </form>}
        {error && <p className="form-error" role="alert">{error}</p>}
        {error && <a className="portal-text-action" href={authPath('reset')} target="_blank" rel="noopener noreferrer">Request a new invitation</a>}
        <div className="portal-auth-footer"><a className="portal-text-action" href={authPath('signin')}>Back to sign in</a></div>
      </>}
  </section>;
}
