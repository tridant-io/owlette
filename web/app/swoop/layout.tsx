/**
 * the layout both swoop routes share. `swoop/page.tsx` is a client component,
 * and a 'use client' module cannot export `metadata`, so the tab name lives
 * here. a session names its own tab after the machine
 * (`[siteId]/[machineId]/layout.tsx`).
 *
 * it mounts the session tabs host, which in owlette swoop holds the window's
 * sessions across both routes and in a browser renders the route as it is.
 */
import type { Metadata } from 'next';
import { SwoopTabsHost } from '@/components/swoop/SwoopTabsHost';

export const metadata: Metadata = {
  title: 'swoop',
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return <SwoopTabsHost>{children}</SwoopTabsHost>;
}
