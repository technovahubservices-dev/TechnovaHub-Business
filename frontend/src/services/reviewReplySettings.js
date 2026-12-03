export function reviewReplyModeState(settings = {}) {
  const automaticFields = settings.reviewReplyMode === 'AUTOMATIC' || settings.automaticRepliesEnabled === true;
  const automatic = settings.reviewReplyMode === 'AUTOMATIC' && settings.automaticRepliesEnabled === true;
  const consentValid = settings.consentStatus === 'GRANTED' && settings.consentVersion === 'v1' && Boolean(settings.consentAcceptedAt);
  const inconsistent = automaticFields && (!automatic || !consentValid);
  if (inconsistent) return { mode: 'INCONSISTENT', badge: 'Settings need attention', description: 'Automatic reply settings are incomplete or consent is no longer valid.', warning: 'Automatic publishing is not considered active until mode, enablement, and consent are all valid.' };
  if (automatic) return { mode: 'AUTOMATIC', badge: 'Automatic publishing', description: 'AI drafts eligible replies and publishes them automatically after validation and consent.', warning: null };
  return { mode: 'SUGGESTIONS_ONLY', badge: 'Suggestions only', description: 'AI prepares drafts for your review. Replies are published only after manual approval.', warning: null };
}
