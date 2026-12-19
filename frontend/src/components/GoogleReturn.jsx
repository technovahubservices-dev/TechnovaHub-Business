import { X } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useGoogle } from '../hooks/contexts';
import { BRANDING } from '../config/branding';
import { Notice } from './ui';

const outcomes = {
  connected: ['info', 'Returned from Google. Check the current connection status in Business Profiles.'],
  cancelled: ['info', 'Google authorization was cancelled.'],
  invalid_state: ['error', 'This Google authorization link expired or could not be verified. Start again from Business Profiles.'],
  authorization_failed: ['error', 'Google authorization did not finish. Please try again.'],
  account_unavailable: ['error', `The ${BRANDING.displayName} account that started this request is unavailable.`],
  exchange_failed: ['error', 'Google authorization could not be completed. Please try again.'],
  missing_refresh_token: ['error', 'Google did not grant offline access. Start a new connection and confirm the consent request.'],
  permission_required: ['error', 'Allow Business Profile access on the Google consent screen to connect.'],
};

export default function GoogleReturn() {
  const [params, setParams] = useSearchParams();
  const { connection } = useGoogle();
  const result = params.get('google');
  if (!result || !Object.hasOwn(outcomes, result)) return null;
  const [tone, message] = result === 'connected' && connection?.connected === true
    ? ['success', 'Your Google account is connected.']
    : outcomes[result];

  function dismiss() {
    const remaining = new URLSearchParams(params);
    remaining.delete('google');
    setParams(remaining, { replace: true });
  }

  return <Notice tone={tone} action={<button className="icon-button notice-close" aria-label="Dismiss Google notice" onClick={dismiss}><X size={16} /></button>}>{message}</Notice>;
}
