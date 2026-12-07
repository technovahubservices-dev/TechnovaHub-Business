import { Activity, BarChart3, CalendarDays, CheckSquare, ClipboardCheck, FileText, Image, LayoutDashboard, MapPin, MessageSquare, Package, Settings, SlidersHorizontal, Sparkles, Store } from 'lucide-react';

export const navigation = [
  { group: 'Workspace', items: [
    { label: 'Overview', to: '/dashboard', icon: LayoutDashboard },
    { label: 'Business Profiles', to: '/business-profiles', icon: Store },
    { label: 'Locations', to: '/locations', icon: MapPin },
    { label: 'Analytics', to: '/analytics', icon: Activity },
  ] },
  { group: 'Content & reputation', items: [
    { label: 'Posts', to: '/posts', icon: FileText },
    { label: 'Reviews', to: '/reviews', icon: MessageSquare },
    { label: 'Photos', to: '/photos', icon: Image },
    { label: 'AI Content Studio', to: '/ai-studio', icon: Sparkles },
    { label: 'Calendar', to: '/calendar', icon: CalendarDays },
    { label: 'Products & services', to: '/catalog', icon: Package },
    { label: 'Restaurant & retail', to: '/restaurant-retail', icon: Store },
  ] },
  { group: 'Preferences', items: [{ label: 'Settings', to: '/settings', icon: Settings }] },
  { group: 'Growth', items: [{ label: 'SEO & reports', to: '/seo-reports', icon: BarChart3 }, { label: 'Attributes', to: '/attributes', icon: SlidersHorizontal }] },
  { group: 'Automation', items: [{ label: 'Management center', to: '/management', icon: CheckSquare }, { label: 'Checklist', to: '/checklist', icon: ClipboardCheck }] },
];

export const destinations = navigation.flatMap(({ items }) => items);
