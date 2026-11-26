import { useEffect, useState } from 'react';
import { apiMessage, authApi, getSession, listenForExpiry, setSession, watchTokenExpiry, workspaceApi } from '../services/api';
import { AuthContext } from './contexts';

export default function AuthProvider({ children }) {
  const [token, setToken] = useState(getSession);
  const [user, setUser] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [workspaces, setWorkspaces] = useState([]);
  const [activeWorkspace, setActiveWorkspace] = useState(null);

  useEffect(() => listenForExpiry(() => {
    setToken(null);
    setUser(null);
    setWorkspaceReady(false); setActiveWorkspace(null); setWorkspaces([]);
    setError('');
    setNotice('Your session expired. Please sign in again.');
  }), []);

  useEffect(() => watchTokenExpiry(token), [token]);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    authApi.me(controller.signal).then((profile) => {
      if (!controller.signal.aborted && getSession() === token) {
        workspaceApi.list(controller.signal).then(async ({ workspaces: available }) => {
          if (controller.signal.aborted || getSession() !== token) return;
          setWorkspaces(available ?? []);
          const preferred = (profile.activeWorkspace && (available ?? []).find((item) => String(item.id) === String(profile.activeWorkspace))) || ((available ?? []).length === 1 ? available[0] : null);
          if (preferred) { await workspaceApi.activate(preferred.id); if (!controller.signal.aborted) { setUser(profile); setActiveWorkspace(preferred); setWorkspaceReady(true); } }
          else if (!controller.signal.aborted) { setUser(profile); setWorkspaceReady(true); }
        }).catch((failure) => { if (!controller.signal.aborted) { setUser(null); setError(apiMessage(failure, 'Unable to initialize your workspace.')); setWorkspaceReady(false); } });
      }
    }).catch((failure) => {
      if (!controller.signal.aborted && getSession() === token) { setUser(null); setWorkspaceReady(false); setError(apiMessage(failure, 'Unable to verify your session.')); }
    });
    return () => controller.abort();
  }, [token, attempt]);

  async function authenticate(mode, input) {
    const session = await authApi[mode](input);
    setSession(session.token);
    setError('');
    setNotice('');
    setUser(null);
    setWorkspaceReady(false); setActiveWorkspace(null); setWorkspaces([]);
    setWorkspaceReady(false); setActiveWorkspace(null); setWorkspaces([]);
    setToken(session.token);
  }

  function logout() {
    setSession(null);
    setToken(null);
    setUser(null);
    setError('');
    setNotice('');
  }

  function retry() {
    setError('');
    setAttempt((count) => count + 1);
  }

  return <AuthContext.Provider value={{ user, pending: Boolean(token && (!user || !workspaceReady) && !error), workspaceReady, workspaces, activeWorkspace, error, notice, authenticate, logout, retry }}>
    {children}
  </AuthContext.Provider>;
}
