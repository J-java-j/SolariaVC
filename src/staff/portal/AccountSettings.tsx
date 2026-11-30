import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import Button from '../../components/ui/Button';
import { canManageAccount, roleLabels, type Account } from './accounts';
import { PasswordFieldError } from './localApi';
import './settings.css';

const fields = { current: 'Current password', next: 'New password', confirm: 'Confirm new password' } as const;
type Field = keyof typeof fields;
type Issue = { field?: Field; message: string };
type Change = (current: string, next: string) => Promise<void>;

function PasswordEditor({ save, close }: { save: Change; close: (saved: boolean) => void }) {
  const form = useRef<HTMLFormElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState<Partial<Record<Field, boolean>>>({});
  const [issue, setIssue] = useState<Issue | null>(null);
  useLayoutEffect(() => { form.current?.querySelector('input')?.focus({ preventScroll: true }); }, []);

  function report(issue: Issue) {
    setIssue(issue);
    if (issue.field) form.current?.querySelector<HTMLInputElement>('[name="' + issue.field + '"]')?.focus();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const data = new FormData(event.currentTarget);
    const current = String(data.get('current')), next = String(data.get('next'));
    if (!current) return report({ field: 'current', message: 'Enter your current password.' });
    if (next.length < 6) return report({ field: 'next', message: 'Use at least 6 characters.' });
    if (data.get('confirm') !== next) return report({ field: 'confirm', message: 'Passwords don’t match.' });
    pending.current = true;
    setBusy(true);
    setIssue(null);
    try {
      await save(current, next);
      close(true);
    } catch (err) {
      report({ field: err instanceof PasswordFieldError ? err.field : undefined,
        message: err instanceof Error ? err.message : 'Could not save your password. Try again.' });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <form ref={form} className="settings-editor" aria-label="Change password" noValidate onSubmit={submit}>
    {(Object.keys(fields) as Field[]).map(field => {
      const invalid = issue?.field === field;
      const id = 'settings-' + field;
      return <div key={field}>
        <label htmlFor={id} className="field-label">{fields[field]}</label>
        <div className="settings-input">
          <input id={id} className="field" type={visible[field] ? 'text' : 'password'} name={field} required readOnly={busy}
            autoComplete={field === 'current' ? 'current-password' : 'new-password'} minLength={field === 'next' ? 6 : undefined}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? id + '-error' : field === 'next' ? 'settings-policy' : undefined}
            onInput={() => { if (invalid || !issue?.field) setIssue(null); }} />
          <button type="button" aria-controls={id} aria-label={(visible[field] ? 'Hide ' : 'Show ') + fields[field].toLowerCase()}
            onClick={() => setVisible(value => ({ ...value, [field]: !value[field] }))}>{visible[field] ? 'Hide' : 'Show'}</button>
        </div>
        {field === 'next' && !invalid && <p className="settings-hint" id="settings-policy">Use at least 6 characters.</p>}
        {invalid && <p id={id + '-error'} className="settings-error" role="alert">{issue.message}</p>}
      </div>;
    })}
    {issue && !issue.field && <p className="settings-error" role="alert">{issue.message}</p>}
    <div className="settings-actions">
      <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save password'}</Button>
      <Button variant="secondary" disabled={busy} onClick={() => close(false)}>Cancel</Button>
    </div>
  </form>;
}

export default function AccountSettings({ user, changePassword, signOut }: {
  user: Account; changePassword: Change; signOut: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const openingScroll = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (openingScroll.current === null) return;
    window.scrollTo({ top: openingScroll.current, behavior: 'instant' });
    if (!editing) {
      trigger.current?.focus({ preventScroll: true });
      openingScroll.current = null;
    }
  }, [editing]);
  const permissions = canManageAccount(user.role, 'board-admin') ? 'You can manage Staff and Board Admin accounts.'
    : canManageAccount(user.role, 'staff') ? 'You can manage Staff accounts, while the Owner manages Board Admins.'
    : 'You can use team tools and view your own account.';
  return <div className="account-settings">
    <div className="portal-page-intro"><h1>Settings</h1></div>
    <div className="settings-sheet">
      <section aria-labelledby="settings-profile"><h2 id="settings-profile">Profile</h2>
        <dl className="settings-identity">
          <div><dt>Display name</dt><dd>{user.name}</dd></div>
          <div><dt>Sign-in email</dt><dd>{user.username}</dd></div>
        </dl>
      </section>
      <section aria-labelledby="settings-access"><h2 id="settings-access">Access</h2>
        <div><dl><dt>Your role</dt><dd>{roleLabels[user.role]}</dd></dl><p>{permissions}</p></div>
      </section>
      <section aria-labelledby="settings-security"><h2 id="settings-security">Security</h2>
        <div>
          <div className="settings-row"><div><h3>Password</h3><p>Confirm your current password to set a new one.</p></div>
            {!editing && <button ref={trigger} type="button" className="btn btn--secondary" aria-expanded={false}
              onClick={() => { openingScroll.current = window.scrollY; setSaved(false); setEditing(true); }}>Change password</button>}
          </div>
          {editing && <PasswordEditor save={changePassword} close={success => {
            setSaved(success); setEditing(false);
          }} />}
          <div role="status">{saved && <p className="settings-success">Your password has been changed.</p>}</div>
          <div className="settings-row settings-session"><div><h3>Browser session</h3><p>Sign out of the Team Portal in this browser.</p></div>
            <Button variant="secondary" disabled={leaving} onClick={async () => {
              setLeaving(true);
              try { await signOut(); } finally { setLeaving(false); }
            }}>{leaving ? 'Signing out…' : 'Sign out'}</Button>
          </div>
        </div>
      </section>
    </div>
  </div>;
}
