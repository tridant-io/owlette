'use client';

/**
 * `/swoop/{siteId}/{machineId}` — one live remote session, full window. the
 * session itself is `SwoopSessionView`; the page only reads which machine, and
 * whether to watch. in owlette swoop the session is a tab the tabs host holds,
 * and the page only hands it over, with the display a card asked for.
 */

import { use } from 'react';
import { sessionAsk } from '@/lib/swoop/pickerDisplays';
import { useViewerAppPlatform } from '@/hooks/useViewerAppPlatform';
import { SwoopSessionView } from '@/components/swoop/SwoopSessionView';
import { SwoopTabRoute } from '@/components/swoop/SwoopTabsHost';

export default function SwoopPage({
  params,
  searchParams,
}: {
  params: Promise<{ siteId: string; machineId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { siteId, machineId } = use(params);
  const query = use(searchParams);
  const { control, firstDisplay } = sessionAsk((name) => [query[name] ?? []].flat());
  const platform = useViewerAppPlatform();
  if (platform) {
    return <SwoopTabRoute siteId={siteId} machineId={machineId} control={control} firstDisplay={firstDisplay} />;
  }
  return <SwoopSessionView siteId={siteId} machineId={machineId} control={control} />;
}
