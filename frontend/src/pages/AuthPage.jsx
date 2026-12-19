import { useRef, useState } from 'react';
import { ArrowRight, CalendarDays, Eye, EyeOff, MapPin, Store } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { Brand, Field, Notice } from '../components/ui';
import { BRANDING } from '../config/branding';
import { useAuth } from '../hooks/contexts';
import { apiMessage } from '../services/api';

export default function AuthPage({ registration = false }) {
  const { authenticate, notice } = useAuth();
  const { state } = useLocation();
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submissionInFlight = useRef(false);

  async function submit(event) {
    event.preventDefault();
    if (submissionInFlight.current) return;
    submissionInFlight.current = true;
    setError('');
    const data = new FormData(event.currentTarget);
    const password = data.get('password');
    if (registration && ([...password].length < 12 || new TextEncoder().encode(password).length > 72)) {
      setError('Use at least 12 characters and at most 72 UTF-8 bytes for your password.');
      submissionInFlight.current = false;
      return;
    }
    const input = { email: data.get('email').trim(), password };
    if (registration) {
      input.name = data.get('name').trim();
      const businessName = data.get('businessName').trim();
      if (businessName) input.businessName = businessName;
    }
    setBusy(true);
    try {
      await authenticate(registration ? 'register' : 'login', input);
    } catch (failure) {
      setError(apiMessage(failure, registration ? 'Unable to create your account.' : 'Unable to sign in.'));
    } finally {
      submissionInFlight.current = false;
      setBusy(false);
    }
  }

  return <main className="auth-page">
    <div className="auth-main"><Brand /><div className="auth-form-wrap">
      <h1>{registration ? 'Create your workspace' : 'Welcome back'}</h1>
      <p className="auth-subtitle">{registration ? `Set up your ${BRANDING.displayName} account.` : `Sign in to your ${BRANDING.displayName} workspace.`}</p>
      {notice && !registration && <Notice>{notice}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      <form className="stack-form" onSubmit={submit}>
        {registration && <>
          <Field id="name" name="name" label="Full name" placeholder="Alex Morgan" autoComplete="name" required maxLength={100} />
          <Field id="businessName" name="businessName" label="Business name (optional)" placeholder="Your business name" autoComplete="organization" maxLength={120} />
        </>}
        <Field id="email" name="email" label="Email address" placeholder="you@company.com" type="email" autoComplete="email" required maxLength={254} />
        <Field id="password" label="Password" hint={registration ? 'Use at least 12 characters.' : null}>
          <div className="password-field"><input id="password" name="password" type={passwordVisible ? 'text' : 'password'} placeholder={registration ? 'Create a password' : 'Enter your password'} autoComplete={registration ? 'new-password' : 'current-password'} required aria-describedby={registration ? 'password-hint' : undefined} />
            <button type="button" className="icon-button" aria-label={passwordVisible ? 'Hide password' : 'Show password'} onClick={() => setPasswordVisible(!passwordVisible)}>{passwordVisible ? <EyeOff size={17} /> : <Eye size={17} />}</button></div>
        </Field>
        <button className="button button-primary auth-submit" disabled={busy}>{busy ? (registration ? 'Creating account…' : 'Signing in…') : (registration ? 'Create account' : 'Sign in')}<ArrowRight size={18} /></button>
      </form>
      <p className="auth-switch">{registration ? 'Already have an account?' : `New to ${BRANDING.displayName}?`} <Link to={registration ? '/login' : '/register'} state={state}>{registration ? 'Sign in' : 'Create an account'}</Link></p>
    </div><span className="auth-footer">{BRANDING.displayName}</span></div>
    <aside className="auth-feature" aria-label={`${BRANDING.displayName} workspace`}>
      <div className="auth-feature-copy"><span className="auth-kicker"><Store size={17} /> Google Business workspace</span><h2>Manage how your<br />business shows up.</h2><p>Connect your Google account, draft updates, and organize your content in one workspace.</p></div>
      <div className="auth-art" aria-hidden="true"><div className="auth-ring" /><span className="art-float art-pin"><MapPin size={32} /></span><span className="art-float art-calendar"><CalendarDays size={29} /></span><div className="art-board"><div className="art-window"><i /><i /><i /></div><div className="art-board-body"><div><Store size={42} /></div><span /><span /><span /></div></div></div>
    </aside>
  </main>;
}
