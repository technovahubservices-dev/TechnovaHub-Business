import { useEffect, useRef, useState } from 'react';
import { ArrowRight, ChevronDown, ChevronRight, LogOut, Menu, Search, Settings, X } from 'lucide-react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import GoogleReturn from '../components/GoogleReturn';
import InstagramReturn from '../components/InstagramReturn';
import { Brand } from '../components/ui';
import { useAuth, useGoogle } from '../hooks/contexts';
import { initials, roleLabel } from '../services/presentation';
import { navigation } from './navigation';
import NotificationCenter from '../components/NotificationCenter';

export default function WorkspaceLayout() {
  const { user, logout } = useAuth();
  const { connections, connectionsLoading, connectionsError, selectedConnectionId, selectConnection } = useGoogle();
  const { pathname } = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [query, setQuery] = useState('');
  const search = useRef(null);
  const account = useRef(null);
  const visibleNavigation = navigation.map((group) => ({ ...group, items: group.items.filter((item) => !item.adminOnly || user.role === 'administrator') })).filter((group) => group.items.length);
  const visibleDestinations = visibleNavigation.flatMap(({ items }) => items);
  const current = visibleDestinations.find(({ to }) => to === pathname)?.label ?? 'Overview';
  const matches = visibleDestinations.filter(({ label }) => label.toLowerCase().includes(query.trim().toLowerCase()));

  useEffect(() => {
    function keyboard(event) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (search.current && !search.current.open) search.current.showModal();
      }
      if (event.key === 'Escape') setMobileOpen(false);
    }
    function outside(event) {
      if (account.current?.open && !account.current.contains(event.target)) account.current.open = false;
    }
    document.addEventListener('keydown', keyboard);
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('keydown', keyboard);
      document.removeEventListener('pointerdown', outside);
    };
  }, []);

  return <div className="workspace">
    <a className="skip-link" href="#main-content">Skip to content</a>
    {mobileOpen && <button className="drawer-backdrop" aria-label="Close navigation" onClick={() => setMobileOpen(false)} />}
    <aside id="workspace-navigation" className={`sidebar${mobileOpen ? ' sidebar-open' : ''}`}>
      <div className="sidebar-brand"><div className="sidebar-brand-lockup"><Brand /><span>Business workspace</span></div><button className="icon-button drawer-close" aria-label="Close navigation" onClick={() => setMobileOpen(false)}><X size={19} /></button></div>
      <nav aria-label="Main navigation" className="side-nav">
        {visibleNavigation.map(({ group, items }) => <div className="nav-group" key={group}><span>{group}</span>
          {items.map(({ label, to, icon: Icon }) => <NavLink end key={to} to={to} onClick={() => setMobileOpen(false)}><Icon size={18} /><span>{label}</span></NavLink>)}
        </div>)}
      </nav>
      <div className="sidebar-footer"><span className="avatar avatar-small">{initials(user.name)}</span><div><strong>{user.name}</strong><small>{roleLabel[user.role] ?? 'Workspace member'}</small></div><button className="icon-button" aria-label="Sign out" onClick={logout}><LogOut size={16} /></button></div>
    </aside>
    <div className="workspace-main">
      <header className="topbar">
        <div className="topbar-leading"><div className="breadcrumbs"><button className="icon-button mobile-menu" aria-label="Open navigation" aria-controls="workspace-navigation" aria-expanded={mobileOpen} onClick={() => setMobileOpen(!mobileOpen)}><Menu size={22} /></button><span>Workspace</span><ChevronRight size={14} /><strong>{current}</strong></div></div>
        <div className="topbar-actions">
          <NotificationCenter />
          <label className="connection-selector">{connectionsError ? 'Google unavailable' : <><span>Google</span><select aria-label="Select Google connection" value={selectedConnectionId} onChange={(event) => selectConnection(event.target.value)} disabled={connectionsLoading || !connections.length}><option value="">{connectionsLoading ? 'Loading…' : connections.length ? 'Select connection' : 'No connection'}</option>{connections.map((item) => <option key={item.connectionId} value={item.connectionId}>{item.connectionId.slice(0, 8)} · {item.status}</option>)}</select></>}</label>
          <button className="search-trigger" aria-label="Search workspace" onClick={() => search.current.showModal()}><Search size={17} /><span>Search workspace</span><kbd>Ctrl K</kbd></button>
          <details className="account-menu" ref={account}>
            <summary aria-label="Account menu"><span className="avatar">{initials(user.name)}</span><ChevronDown size={14} /></summary>
            <div className="account-popover"><strong>{user.name}</strong><small>{user.email}</small><Link to="/settings" onClick={() => { account.current.open = false; }}><Settings size={16} /> Settings</Link><button onClick={logout}><LogOut size={16} /> Sign out</button></div>
          </details>
        </div>
      </header>
      <main className="main-content" id="main-content"><GoogleReturn /><InstagramReturn /><Outlet /></main>
    </div>
    <dialog ref={search} className="search-dialog" onClose={() => setQuery('')}>
      <div className="search-dialog-top"><Search size={21} /><input autoFocus aria-label="Find a page" placeholder="Find a page…" value={query} onChange={(event) => setQuery(event.target.value)} /><button className="icon-button" aria-label="Close search" onClick={() => search.current.close()}><X size={18} /></button></div>
      <nav aria-label="Search results">{matches.length ? matches.map(({ label, to, icon: Icon }) => <Link key={to} to={to} onClick={() => search.current.close()}><Icon size={17} /> {label}<ArrowRight size={15} /></Link>) : <p>No matching pages.</p>}</nav>
    </dialog>
  </div>;
}
