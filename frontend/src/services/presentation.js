const googleStatuses = {
  connected: ['Connected', 'success', 'The API confirms your Google account is connected.'],
  disconnected: ['Disconnected', 'neutral', 'Connect your Google account to authorize Business Profile access.'],
  reauthorization_required: ['Reconnect required', 'warning', 'Google access is missing or expired, including Google Drive image access. Reconnect to restore it.'],
  disconnect_pending: ['Disconnect pending', 'warning', 'Google has yet to confirm revocation. Retry disconnect to complete it.'],
  unavailable: ['Setup required', 'warning', 'Google OAuth is unavailable on this backend.'],
  endpoint_missing: ['API unavailable', 'warning', 'The running backend does not expose the Google connection endpoint.'],
};

export function connectionLabel(connection, loading, error) {
  if (loading) return ['Checking…', 'neutral', 'Checking the Google connection with the API.'];
  if (error) return ['Status unavailable', 'warning', 'The API did not confirm the connection status.'];
  return googleStatuses[connection?.status] ?? ['Unknown', 'neutral', 'Connection status is unavailable.'];
}

export function initials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map((word) => word[0]).join('').toUpperCase();
}

export const roleLabel = {
  business_owner: 'Business owner', team_member: 'Team member', super_admin: 'Super admin',
};
