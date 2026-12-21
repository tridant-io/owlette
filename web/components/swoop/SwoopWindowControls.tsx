'use client';

/**
 * the window's own controls inside owlette swoop, whose windows have no native
 * frame (`desktop/viewer/src/windows.rs`): the page's top bar is the title bar.
 * on windows and linux three buttons sit at its right end, drawn the way
 * windows draws them; on macos the system's traffic lights float over the
 * page's top left and the page only leaves them room.
 *
 * the buttons reach the window through `window.__TAURI__` (the app's global
 * api), which the app grants owlette.app for exactly these calls
 * (`desktop/viewer/capabilities/owlette-pages.json`). in a browser there is no
 * app and nothing here renders; with the app but no bridge the buttons are inert.
 */

import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { Copy, Minus, Square, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useViewerAppPlatform } from '@/hooks/useViewerAppPlatform';
import { cn } from '@/lib/utils';
import { leaveCopy } from '@/lib/swoop/tabs';
import { closeViewerWindow, currentViewerWindow } from '@/lib/swoop/viewerWindow';

/**
 * room for the traffic lights at the top left of a macos window with an overlay
 * title bar: 16 px in, where `TRAFFIC_LIGHTS` in desktop/viewer/src/windows.rs
 * lands them, three 16 px lights 23 px apart, then 8 px of air.
 */
export const TRAFFIC_LIGHTS_INSET_PX = 86;

/**
 * spread on a bar to make it the window's drag surface. `deep`: a press on
 * anything inside it that is not a button, link, input or other control drags
 * the window, and a double press maximizes it (tauri's drag script). an
 * attribute the browser ignores, so callers add it in the app only.
 */
export const dragRegion = { 'data-tauri-drag-region': 'deep' } as const;

/**
 * spread on a page's background to make it the window's drag surface while
 * whatever sits on it keeps its presses: only a press on the element itself
 * drags, so text in a card stays selectable (tauri's drag script cancels the
 * press it drags with). app only, as `dragRegion`.
 */
export const dragBackground = { 'data-tauri-drag-region': 'true' } as const;

const BUTTON =
  'inline-flex w-[46px] cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-none';

/**
 * what the close button does instead of closing, when a page holds the whole
 * window's sessions (the tabs host): it asks for every one of them at once, so
 * the button shows no question of its own. null closes as below.
 */
export const SwoopWindowCloseContext = createContext<(() => void) | null>(null);

/**
 * the question before a window with live sessions closes, open while `machines`
 * names any: one machine by name, several by their count. cancel and escape
 * keep everything.
 */
export function SwoopLeaveDialog({
  machines,
  onCancel,
  onLeave,
}: {
  machines: readonly string[];
  onCancel: () => void;
  onLeave: () => void;
}) {
  const copy = leaveCopy(machines);
  return (
    <Dialog
      open={copy !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      {copy && (
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{copy.title}</DialogTitle>
            <DialogDescription>{copy.description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={onCancel}>
              cancel
            </Button>
            <Button variant="destructive" data-testid="window-close-confirm" onClick={onLeave}>
              close
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}

/**
 * minimize, maximize or restore, and close, on windows and linux; nothing on
 * macos or in a browser. they fill their row's height, or with `half` take
 * 24 px at its top: the session page's side-bar strip, which floats over the
 * picture, so they cover as little of it as they can (owner, 2026-11-10).
 *
 * `leaving` is the machine's name while this page holds a seat in a session:
 * close then asks first. alt+f4, the taskbar and the app's own close do not.
 */
export function SwoopWindowControls({
  className,
  half = false,
  leaving,
}: {
  className?: string;
  half?: boolean;
  leaving?: string | null;
}) {
  const platform = useViewerAppPlatform();
  const drawn = platform === 'windows' || platform === 'linux';
  const closeWindow = useContext(SwoopWindowCloseContext);
  const [maximized, setMaximized] = useState(false);
  // the name as it was when close was pressed: the dialog keeps it if the session ends meanwhile
  const [confirming, setConfirming] = useState<string | null>(null);

  useEffect(() => {
    if (!drawn) return;
    const appWindow = currentViewerWindow();
    if (!appWindow) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const sync = () => {
      appWindow.isMaximized().then(
        (value) => {
          if (!disposed) setMaximized(value);
        },
        () => {},
      );
    };
    sync();
    // maximize, restore, snap and a double press on the bar all arrive as a resize
    appWindow.onResized(sync).then(
      (stop) => {
        if (disposed) stop();
        else unlisten = stop;
      },
      () => {},
    );
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [drawn]);

  const minimize = useCallback(() => void currentViewerWindow()?.minimize().catch(() => {}), []);
  const toggle = useCallback(() => void currentViewerWindow()?.toggleMaximize().catch(() => {}), []);
  const close = useCallback(() => void closeViewerWindow(), []);

  if (!drawn) return null;
  const button = cn(BUTTON, half && 'h-6');
  const glyph = half ? 'size-3.5' : 'size-4';
  const box = half ? 'size-3' : 'size-3.5';
  return (
    <div data-testid="window-controls" className={cn('flex shrink-0 items-stretch', className)}>
      <button
        type="button"
        aria-label="minimize"
        data-testid="window-minimize"
        className={cn(button, 'hover:bg-accent focus-visible:bg-accent')}
        onClick={minimize}
      >
        <Minus aria-hidden className={glyph} />
      </button>
      <button
        type="button"
        aria-label={maximized ? 'restore' : 'maximize'}
        data-testid="window-maximize"
        data-maximized={maximized || undefined}
        className={cn(button, 'hover:bg-accent focus-visible:bg-accent')}
        onClick={toggle}
      >
        {maximized ? <Copy aria-hidden className={cn(box, '-scale-x-100')} /> : <Square aria-hidden className={box} />}
      </button>
      <button
        type="button"
        aria-label="close"
        data-testid="window-close"
        className={cn(
          button,
          'hover:bg-danger-solid hover:text-danger-solid-foreground focus-visible:bg-danger-solid focus-visible:text-danger-solid-foreground',
        )}
        onClick={closeWindow ?? (leaving ? () => setConfirming(leaving) : close)}
      >
        <X aria-hidden className={glyph} />
      </button>
      <SwoopLeaveDialog
        machines={confirming === null ? [] : [confirming]}
        onCancel={() => setConfirming(null)}
        onLeave={() => {
          setConfirming(null);
          close();
        }}
      />
    </div>
  );
}

/**
 * the window's controls where no bar runs along the top: a slim strip across
 * the top of the window holding only the controls, with a short drag handle
 * beside them. the strip lets every other press through to what is under it,
 * so a picture there stays the machine's. `half` makes the strip and its
 * controls 24 px high (the session page with its bar on a side). on macos the
 * traffic lights are the system's, so the strip is only their room. nothing
 * in a browser.
 */
export function SwoopWindowStrip({
  className,
  half = false,
  leaving,
}: {
  className?: string;
  half?: boolean;
  leaving?: string | null;
}) {
  const platform = useViewerAppPlatform();
  if (!platform) return null;
  const mac = platform === 'mac';
  return (
    <div
      data-testid="swoop-window-strip"
      className={cn(
        'pointer-events-none fixed inset-x-0 top-0 z-40 flex',
        half && !mac ? 'h-6' : 'h-8',
        mac ? 'justify-start' : 'justify-end',
        className,
      )}
    >
      {mac ? (
        <div {...dragRegion} className="pointer-events-auto" style={{ width: TRAFFIC_LIGHTS_INSET_PX }} />
      ) : (
        <>
          <div {...dragRegion} data-testid="swoop-window-drag" className="pointer-events-auto w-40" />
          <SwoopWindowControls
            half={half}
            leaving={leaving}
            className="pointer-events-auto bg-background/60 backdrop-blur-sm"
          />
        </>
      )}
    </div>
  );
}
