'use client';

/**
 * one live remote session, full window: what the session page renders in a
 * browser, and what the session tabs host renders once per session tab in
 * owlette swoop, all mounted, only the tab in front shown.
 *
 * the view is deliberately a wiring diagram and nothing else: `useSwoopSession`
 * owns every moving part, and every control is mounted here as its own
 * component, taking the session off the hook. no control should need to edit
 * this file or the hook to add a toolbar button, a menu or an overlay.
 *
 * `active` says this is the tab in front. a view behind another keeps its
 * session and touches nothing the page shares: the bar's side, the picture's
 * shape, fullscreen and the step-up dialog are the front tab's alone.
 *
 * the step-up dialog takes its props straight off the hook. `onProof` takes the
 * body `parseMfaProof` accepts and the hook forwards it verbatim into the
 * session-create request; the view never inspects, stores or logs a proof.
 */

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { useMachines } from '@/hooks/useFirestore';
import { useMachineDisplays } from '@/hooks/useMachineDisplays';
import { SWOOP_SETTINGS_PATH } from '@/lib/siteSettingsPath';
import { VIEW_PARAM, type FirstDisplay } from '@/lib/swoop/pickerDisplays';
import {
  applyBarPosition,
  clearPictureAspect,
  currentBarPosition,
  setPictureAspect,
  subscribeBarPosition,
  type SwoopBarPosition,
} from '@/lib/swoop/barPosition';
import type { SwoopTabStatus } from '@/lib/swoop/tabs';
import { useSwoopSession } from '@/hooks/useSwoopSession';
import type { SwoopBarFold } from '@/hooks/useSwoopBarFold';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { siteBillingPath } from '@/components/plan/UpgradeGate';
import { ServerAnsweringBanner } from '@/components/ServerAnsweringBanner';
import { SwoopStage } from '@/components/swoop/SwoopStage';
import { SwoopToolbar, connectionIsPoor } from '@/components/swoop/SwoopToolbar';
import { SwoopStatsOverlay } from '@/components/swoop/SwoopStatsOverlay';
import { SwoopStepUpDialog } from '@/components/swoop/SwoopStepUpDialog';
import { SwoopQualityMenu } from '@/components/swoop/SwoopQualityMenu';
import { SwoopDisplayPicker } from '@/components/swoop/SwoopDisplayPicker';
import { SwoopSpecialKeys } from '@/components/swoop/SwoopSpecialKeys';
import { SwoopAudioToggle } from '@/components/swoop/SwoopAudioToggle';
import { SwoopPresence } from '@/components/swoop/SwoopPresence';
import { SwoopCursor } from '@/components/swoop/SwoopCursor';
import { SwoopBarPositionMenu } from '@/components/swoop/SwoopBarPositionMenu';
import { SwoopMagnifier } from '@/components/swoop/SwoopMagnifier';
import { SwoopZoomPill } from '@/components/swoop/SwoopZoomPill';
import { SwoopPhoneKeyboard, SwoopPhoneKeyboardButton } from '@/components/swoop/SwoopPhoneKeyboard';

const barOnTop = (): SwoopBarPosition => 'top';

export interface SwoopSessionViewProps {
  siteId: string;
  machineId: string;
  /** false watches, for someone who could control. */
  control: boolean;
  /** whether this is the session tab in front. */
  active?: boolean;
  /** the display the first session starts on. */
  firstDisplay?: FirstDisplay | null;
  /** what heads the bar in place of the way back and the machine's name: the session tabs. */
  lead?: React.ReactNode;
  /** how far the bar folds to make room for the lead. */
  fold?: SwoopBarFold;
  /** how the session stands, each time that changes: the session tab's look. */
  onStatus?: (status: SwoopTabStatus) => void;
  /** the bar's end session closes the tab instead, which ends the session through `ref`. */
  onClose?: () => void;
  ref?: React.Ref<SwoopSessionViewHandle>;
}

/** what the tabs host holds of a view. */
export interface SwoopSessionViewHandle {
  /** the person's own end: the server hears `closed` and the session is not resumed. */
  end(): void;
}

export function SwoopSessionView({
  siteId,
  machineId,
  control,
  active = true,
  firstDisplay,
  lead,
  fold,
  onStatus,
  onClose,
  ref,
}: SwoopSessionViewProps) {
  const { state, error, refusal, endDetail, stats, session, videoRef, canvasRef, stageRef, stepUp, end, reconnect, retryIn, noPath, restarting, signedOut } =
    useSwoopSession(siteId, machineId, { control, active, firstDisplay });
  const { isSiteAdmin, isSiteOwner } = useAuth();
  // the keyboard follows the machine's system, read off this one machine's
  // document: a scoped member may read no other. a refused read or an agent
  // that reports no system is a windows one, and never says the machine left.
  const { machines } = useMachines(siteId, [machineId]);
  // The profile can lag a hot-plug or omit virtual displays. Warn while waiting,
  // but let the streamer decide whether it has an output to capture.
  const displays = useMachineDisplays(siteId, state === 'connecting' ? machineId : null);
  const osFamily = machines.find((machine) => machine.machineId === machineId)?.osFamily ?? 'windows';
  // the overlay covers the picture, so it is off until asked for — and the
  // toolbar is out of reach once fullscreen holds, so the choice is made here.
  const [statsOpen, setStatsOpen] = useState(false);
  // on a touch screen the overlay is dismissible; a narrow window with a mouse keeps it pinned
  const touch = useMediaQuery('(pointer: coarse)', false);
  const closeStats = useCallback(() => setStatsOpen(false), []);
  // escape twice on the stage lands the keyboard on the bar's first button.
  const toolbarRef = useRef<HTMLDivElement>(null);
  const leaveStage = useCallback(() => {
    toolbarRef.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
  }, []);
  // the menus' and tooltips' side; the layout follows `data-swoop-bar`.
  const position = useSyncExternalStore(subscribeBarPosition, currentBarPosition, barOnTop);
  // auto sums with the window and the picture, so both are watched, by the tab in front only
  useEffect(() => {
    if (!active) return;
    window.addEventListener('resize', applyBarPosition);
    return () => window.removeEventListener('resize', applyBarPosition);
  }, [active]);
  useEffect(() => {
    const video = videoRef.current;
    if (!active || !video) return;
    const onResize = () => setPictureAspect(video.videoWidth, video.videoHeight);
    video.addEventListener('resize', onResize);
    return () => video.removeEventListener('resize', onResize);
  }, [active, videoRef]);
  // a tab brought to front marks the bar for its own picture before that commit
  // paints, as `SwoopBarMark` does for a route; one with no picture yet gives up
  // the shape of the tab it replaced
  useLayoutEffect(() => {
    if (!active) return;
    const video = videoRef.current;
    if (video?.videoWidth && video.videoHeight) setPictureAspect(video.videoWidth, video.videoHeight);
    else clearPictureAspect();
  }, [active, videoRef]);
  // a disconnected session (not one counting down to a reconnect) in front
  // gives fullscreen back, in a browser and in the app alike: the bar and the
  // way on are out of reach while it holds.
  const disconnected = (state === 'ended' || state === 'error') && retryIn === null;
  useEffect(() => {
    if (!active || !disconnected || !document.fullscreenElement) return;
    document.exitPointerLock?.();
    void document.exitFullscreen().catch(() => undefined);
  }, [active, disconnected]);

  useImperativeHandle(ref, () => ({ end }), [end]);
  // a countdown to a reconnect is still connecting; a second factor is asked for while authorizing
  const phase = disconnected ? 'ended' : state === 'connected' ? 'connected' : 'connecting';
  const poor = phase === 'connected' && connectionIsPoor(stats);
  const needsYou = stepUp.required;
  useEffect(() => {
    onStatus?.({ phase, poor, needsYou });
  }, [onStatus, phase, poor, needsYou]);

  return (
    <main className="flex h-full w-full flex-col md:bar-left:flex-row md:bar-right:flex-row-reverse">
      <SwoopToolbar
        ref={toolbarRef}
        machineId={machineId}
        session={session}
        state={state}
        error={error}
        stats={stats}
        retryIn={retryIn}
        onEnd={onClose ?? end}
        onReconnect={reconnect}
        statsOpen={statsOpen}
        onToggleStats={() => setStatsOpen((open) => !open)}
        position={position}
        lead={lead}
        fold={fold}
      >
        <SwoopDisplayPicker session={session} />
        <SwoopQualityMenu session={session} />
        <SwoopAudioToggle session={session} />
        <SwoopSpecialKeys session={session} osFamily={osFamily} />
        <SwoopPhoneKeyboardButton session={session} />
        <SwoopBarPositionMenu position={position} />
      </SwoopToolbar>

      {/* under the bar, in the picture column: the strip covers none of the bar and none of the picture */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ServerAnsweringBanner />
        <div className="min-h-0 flex-1">
          <SwoopStage
            session={session}
            state={state}
            error={error}
            retryIn={retryIn}
            restarting={restarting}
            linkLost={!stats.linkUp}
            refusal={refusal}
            endDetail={endDetail}
            settingsHref={isSiteAdmin(siteId) ? SWOOP_SETTINGS_PATH : null}
            // only the site's owner can change its billing, so only the owner is sent to upgrade it
            upgradeHref={isSiteOwner(siteId) ? siteBillingPath(siteId) : null}
            noPath={noPath}
            displayStatus={stats.receiver.metaRecords > 0 ? 'streaming' : displays?.length === 0 ? 'missing' : undefined}
            onTryAgain={stepUp.cancelled || refusal === 'no_capture_source' ? reconnect : undefined}
            // and a lapsed sign-in comes back to this machine once signed in
            signInHref={
              signedOut
                ? `/login?redirect=${encodeURIComponent(`/swoop/${encodeURIComponent(siteId)}/${encodeURIComponent(machineId)}${control ? '' : `?${VIEW_PARAM}=1`}`)}`
                : null
            }
            stall={stats.stall.recovery}
            stageRef={stageRef}
            videoRef={videoRef}
            canvasRef={canvasRef}
            onLeave={leaveStage}
            active={active}
          >
            <SwoopCursor session={session} />
            <SwoopPresence session={session} />
            <SwoopStatsOverlay
              session={session}
              stats={stats}
              open={statsOpen}
              onClose={touch ? closeStats : undefined}
            />
            <SwoopMagnifier session={session} />
            <SwoopZoomPill session={session} />
            <SwoopPhoneKeyboard session={session} osFamily={osFamily} />
          </SwoopStage>
        </div>
      </div>

      {/* a background tab's step-up waits until the tab comes to front */}
      <SwoopStepUpDialog
        open={active && stepUp.required}
        siteId={siteId}
        machineId={machineId}
        factors={stepUp.factors}
        onProof={stepUp.submitProof}
        onCancel={stepUp.cancel}
      />
    </main>
  );
}
