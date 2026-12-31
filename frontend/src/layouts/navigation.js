import { Activity, BarChart3, CalendarDays, CheckSquare, ClipboardCheck, FileText, FlaskConical, Image, LayoutDashboard, MapPin, MessageSquare, Settings, SlidersHorizontal, Sparkles, Store, Wrench } from 'lucide-react';

export const creativeTestingDevelopmentEnabled = import.meta.env.DEV && import.meta.env.VITE_TECHNOVAHUB_DEV_CREATIVE_TESTING === 'true';
export const creativeTestingProductionEnabled = !import.meta.env.DEV && import.meta.env.VITE_TECHNOVAHUB_PROD_CREATIVE_TESTING === 'true';
export const creativeTestingEnabled = creativeTestingDevelopmentEnabled || creativeTestingProductionEnabled;

export const navigation = [
  { group: 'Workspace', items: [
    { label: 'Overview', to: '/dashboard', icon: LayoutDashboard },
    { label: 'Business Profiles', to: '/business-profiles', icon: Store },
    { label: 'Locations', to: '/locations', icon: MapPin },
    { label: 'Analytics', to: '/analytics', icon: Activity },
  ] },
  { group: 'Content & reputation', items: [
    { label: 'Posts', to: '/posts', icon: FileText },
    { label: 'Instagram', to: '/instagram', icon: Image },
    { label: 'Reviews', to: '/reviews', icon: MessageSquare },
    { label: 'Photos', to: '/photos', icon: Image },
    { label: 'AI Content Studio', to: '/ai-studio', icon: Sparkles },
    ...(creativeTestingEnabled ? [{ label: 'Creative Testing', to: '/creative-testing', icon: FlaskConical, adminOnly: creativeTestingProductionEnabled }] : []),
    { label: 'Calendar', to: '/calendar', icon: CalendarDays },
    { label: 'Services', to: '/catalog', icon: Wrench },
  ] },
  { group: 'Preferences', items: [{ label: 'Settings', to: '/settings', icon: Settings }, { label: 'Branding Settings', to: '/settings/branding', icon: Image }] },
  { group: 'Growth', items: [{ label: 'SEO & reports', to: '/seo-reports', icon: BarChart3 }, { label: 'Attributes', to: '/attributes', icon: SlidersHorizontal }] },
  { group: 'Automation', items: [{ label: 'Management center', to: '/management', icon: CheckSquare }, { label: 'Checklist', to: '/checklist', icon: ClipboardCheck }] },
];

export const destinations = navigation.flatMap(({ items }) => items);
