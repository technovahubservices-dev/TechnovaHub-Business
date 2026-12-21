import { X } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { Notice } from './ui';

const outcomes = {
  connected: ['success', 'Your Instagram account is connected.'],
  select_account: ['info', 'Meta returned more than one Instagram account. Select the account you want to use below.'],
  cancelled: ['info', 'Instagram authorization was cancelled.'],
  invalid_state: ['error', 'This Instagram authorization link expired or could not be verified. Start again.'],
  account_unavailable: ['error', 'Meta did not return an Instagram Professional account for this authorization.'],
  exchange_failed: ['error', 'Meta could not complete the Instagram authorization.'],
  authorization_failed: ['error', 'Instagram authorization did not finish. Please try again.'],
};

export default function InstagramReturn() {
  const [params, setParams] = useSearchParams();
  const result = params.get('instagram');
  if (!result || !Object.hasOwn(outcomes, result)) return null;
  const [tone, message] = outcomes[result];
  function dismiss() {
    const remaining = new URLSearchParams(params);
    remaining.delete('instagram'); remaining.delete('connectionId');
    setParams(remaining, { replace: true });
  }
  return <Notice tone={tone} action={<button className="icon-button notice-close" aria-label="Dismiss Instagram notice" onClick={dismiss}><X size={16} /></button>}>{message}</Notice>;
}
