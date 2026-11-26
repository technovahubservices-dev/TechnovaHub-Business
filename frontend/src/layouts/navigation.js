import { Activity, CalendarDays, FileText, Image, LayoutDashboard, MapPin, MessageSquare, Settings, Sparkles, Store } from 'lucide-react';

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
  ] },
  { group: 'Preferences', items: [{ label: 'Settings', to: '/settings', icon: Settings }] },
];

export const destinations = navigation.flatMap(({ items }) => items);
