'use client';

import type { ReactNode } from 'react';
import { Play } from 'lucide-react';
import {
  Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger,
} from '@/components/ui/dialog';

// Both cuts follow the same timeline. The Swoop preview skips the opening
// titles and fleet overview, but the rest of the tour is still seekable.
export function ProductTour({ swoopPreview }: { swoopPreview?: ReactNode }) {
  const start = swoopPreview ? '#t=4.5' : '';

  return (
    <Dialog>
      {swoopPreview ? (
        <DialogTrigger
          aria-label="watch the tour starting at swoop"
          className="group relative block w-full cursor-pointer overflow-hidden rounded-xl border border-border shadow-2xl shadow-elevation-shadow/60 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent-cyan"
        >
          {swoopPreview}
          <span className="absolute inset-0 grid place-items-center">
            <span className="grid size-14 place-items-center rounded-full border border-foreground/40 bg-background/80 text-foreground backdrop-blur-md transition-colors group-hover:bg-background sm:size-16">
              <Play className="size-6 translate-x-px fill-current" aria-hidden />
            </span>
          </span>
        </DialogTrigger>
      ) : (
        <DialogTrigger className="inline-flex h-12 cursor-pointer items-center justify-center gap-2 rounded-md px-3 text-base font-medium text-foreground transition-colors hover:text-accent-cyan">
          <Play className="size-4 fill-current text-accent-cyan" aria-hidden />
          watch the tour
          <span className="text-sm font-normal tabular-nums text-muted-foreground">0:44</span>
        </DialogTrigger>
      )}

      {/* Radix mounts the player on demand and removes it when the dialog closes. */}
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-6xl sm:portrait:max-w-md">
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
          <source media="(orientation: portrait)" src={`/landing-screens/owlette-portrait.mp4${start}`} type="video/mp4" />
          <source src={`/landing-screens/owlette.mp4${start}`} type="video/mp4" />
          <track kind="captions" src="/landing-screens/owlette.vtt" srcLang="en" label="English" />
          <a href="/landing-screens/owlette.mp4">download the owlette tour</a>
        </video>
      </DialogContent>
    </Dialog>
  );
}
