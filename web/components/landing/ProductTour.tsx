'use client';

import { createContext, type ReactNode, useRef, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';

export const TourOpen = createContext(false);

export function ProductTour({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);

  return (
    <Dialog onOpenChange={setOpen}>
      <TourOpen.Provider value={open}>{children}</TourOpen.Provider>
      <DialogContent
        className="gap-0 overflow-hidden p-0 sm:max-w-6xl sm:p-0 sm:portrait:max-w-md"
        // Both hero triggers open the same dialog. Return focus to the one used.
        onOpenAutoFocus={() => {
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          if (opener.current) {
            event.preventDefault();
            opener.current.focus();
          }
        }}
      >
        <DialogTitle className="px-4 py-3 pr-12 text-base">owlette in 44 seconds</DialogTitle>
        <DialogDescription className="sr-only">
          see swoop remote desktop, automatic crash recovery, project sync and fleet automation.
        </DialogDescription>
        <video
          aria-label="owlette product tour"
          className="block aspect-video max-h-[calc(100dvh-6rem)] w-full bg-background portrait:aspect-[9/16]"
          autoPlay
          playsInline
          controls
          preload="none"
        >
          <source media="(orientation: portrait)" src="/landing-screens/owlette-portrait.mp4" type="video/mp4" />
          <source src="/landing-screens/owlette.mp4" type="video/mp4" />
          <track kind="captions" src="/landing-screens/owlette.vtt" srcLang="en" label="English" />
          <a href="/landing-screens/owlette.mp4">download the owlette tour</a>
        </video>
      </DialogContent>
    </Dialog>
  );
}
