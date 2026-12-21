'use client';

import { SwoopPicker } from '@/components/swoop/SwoopPicker';
import { SwoopMenuRoute } from '@/components/swoop/SwoopTabsHost';
import { useViewerAppPlatform } from '@/hooks/useViewerAppPlatform';

/**
 * `/swoop` — pick a machine to swoop into. owlette swoop opens here, where the
 * tabs host draws the main menu and the page only brings it to front.
 */
export default function SwoopPickerPage() {
  return useViewerAppPlatform() ? <SwoopMenuRoute /> : <SwoopPicker />;
}
