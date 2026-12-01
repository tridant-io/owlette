'use client';

import { useEffect } from 'react';
import { useTheme } from 'next-themes';
import { setViewerWindowTheme } from '@/lib/swoop/viewerWindow';

/**
 * in owlette swoop on windows, hands the page's theme to its window, so the
 * window's edge matches the page. 'system' hands back none: the window then
 * follows the os, and the page with it. renders nothing, and does nothing in a
 * browser.
 */
export function ViewerWindowTheme() {
  const { theme } = useTheme();

  useEffect(() => {
    if (theme === 'dark' || theme === 'light') setViewerWindowTheme(theme);
    else if (theme === 'system') setViewerWindowTheme(null);
  }, [theme]);

  return null;
}
