import { lazy, Suspense } from 'react';
import { BrowserRouter, Link, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { Compass, LoaderCircle } from 'lucide-react';
import { Brand, EmptyState, Notice } from './components/ui';
import AuthProvider from './hooks/AuthProvider';
import DraftsProvider from './hooks/DraftsProvider';
import GoogleProvider from './hooks/GoogleProvider';
import { useAuth } from './hooks/contexts';
import WorkspaceLayout from './layouts/WorkspaceLayout';
import AiStudioPage from './pages/AiStudioPage';
import AuthPage from './pages/AuthPage';
import BusinessProfilesPage from './pages/BusinessProfilesPage';
import CalendarPage from './pages/CalendarPage';
import LocationsPage from './pages/LocationsPage';
import GoogleProfileOnboardingFormPage from './pages/GoogleProfileOnboardingFormPage';
import PostsPage from './pages/PostsPage';
import ReviewsPage from './pages/ReviewsPage';
import PhotosPage from './pages/PhotosPage';
import AnalyticsPage from './pages/AnalyticsPage';
import SettingsPage from './pages/SettingsPage';
import BrandingSettingsPage from './pages/BrandingSettingsPage';
import InstagramPage from './pages/InstagramPage';
import CatalogPage from './pages/CatalogPage';
import ManagementPage from './pages/ManagementPage';
import SeoReportsPage from './pages/SeoReportsPage';
import AttributesPage from './pages/AttributesSyncPage';
import ChecklistPage from './pages/ChecklistPage';
import CreativeTestingPage from './pages/CreativeTestingPage';
import OAuthConsentPage from './pages/OAuthConsentPage';
import RestaurantRetailPage from './pages/RestaurantRetailPageV2';
import { creativeTestingEnabled } from './layouts/navigation';
import './App.css';
import './premium.css';

const DashboardPage = lazy(() => import('./pages/DashboardPage'));

function SessionGate({ error }) {
  const { retry, logout } = useAuth();
  return <main className="session-gate"><Brand />{error ? <div className="card form-card">
    <Notice tone="error">{error}</Notice><div className="button-row"><button className="button button-primary" onClick={retry}>Try again</button><button className="button button-secondary" onClick={logout}>Sign out</button></div>
  </div> : <p role="status"><LoaderCircle size={19} className="spinner" /> Loading your workspace…</p>}</main>;
}

function PublicOnly() {
  const { user, pending, error } = useAuth();
  const { state, search } = useLocation();
  if (pending || error) return <SessionGate error={error} />;
  const googleReturn = new URLSearchParams(search).has('google') && { pathname: '/business-profiles', search };
  if (user) return <Navigate replace to={googleReturn || state?.from || '/dashboard'} />;
  return <Outlet />;
}

function ProtectedWorkspace() {
  const { user, pending, error } = useAuth();
  const { pathname, search, hash } = useLocation();
  if (pending || error) return <SessionGate error={error} />;
  if (!user) return <Navigate to="/login" replace state={{ from: { pathname, search, hash } }} />;
  return <GoogleProvider key={user.id}><DraftsProvider userId={user.id}><WorkspaceLayout /></DraftsProvider></GoogleProvider>;
}

function RedirectTo({ pathname }) {
  const { search, hash } = useLocation();
  return <Navigate replace to={{ pathname, search, hash }} />;
}

function MissingPage() {
  const { search } = useLocation();
  if (new URLSearchParams(search).has('google')) return <RedirectTo pathname="/business-profiles" />;
  return <section className="card"><EmptyState icon={Compass} title="Page not found" description="Choose a workspace page to continue."><Link className="button button-primary" to="/dashboard">Back to overview</Link></EmptyState></section>;
}

export default function App() {
  return <BrowserRouter><AuthProvider><Routes>
    <Route path="oauth/consent" element={<OAuthConsentPage />} />
    <Route element={<PublicOnly />}><Route path="login" element={<AuthPage key="login" />} /><Route path="register" element={<AuthPage key="register" registration />} /></Route>
    <Route element={<ProtectedWorkspace />}>
      <Route index element={<RedirectTo pathname="/dashboard" />} />
      <Route path="dashboard" element={<Suspense fallback={<p className="route-loading" role="status"><LoaderCircle className="spinner" size={18} /> Loading overview…</p>}><DashboardPage /></Suspense>} />
      <Route path="business-profiles" element={<BusinessProfilesPage />} />
      <Route path="business-profiles/create" element={<GoogleProfileOnboardingFormPage />} />
      <Route path="integrations" element={<RedirectTo pathname="/business-profiles" />} />
      <Route path="locations" element={<LocationsPage />} />
      <Route path="posts" element={<PostsPage />} />
      <Route path="instagram" element={<InstagramPage />} />
      <Route path="reviews" element={<ReviewsPage />} />
      <Route path="photos" element={<PhotosPage />} />
      <Route path="analytics" element={<AnalyticsPage />} />
      <Route path="ai-studio" element={<AiStudioPage />} />
      <Route path="calendar" element={<CalendarPage />} />
      <Route path="settings" element={<SettingsPage />} />
      <Route path="settings/branding" element={<BrandingSettingsPage />} />
      <Route path="catalog" element={<CatalogPage />} />
      <Route path="management" element={<ManagementPage />} />
      <Route path="seo-reports" element={<SeoReportsPage />} />
      <Route path="attributes" element={<AttributesPage />} />
      <Route path="checklist" element={<ChecklistPage />} />
      {creativeTestingEnabled && <Route path="creative-testing" element={<CreativeTestingPage />} />}
      <Route path="restaurant-retail" element={<RestaurantRetailPage />} />
      <Route path="*" element={<MissingPage />} />
    </Route>
  </Routes></AuthProvider></BrowserRouter>;
}
