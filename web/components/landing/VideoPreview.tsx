'use client';

import { useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { Maximize2, Pause, Play } from 'lucide-react';
import { DialogTrigger } from '@/components/ui/dialog';
import { TourOpen } from './ProductTour';
import styles from './Motion.module.css';

const clips = {
  action: ['Owlette in action', 1504, 752],
  swoop: ['swoop remote desktop', 1280, 720],
  monitor: ['machine monitoring', 1440, 720],
  control: ['automatic app recovery', 912, 684],
  roost: ['roost project sync', 864, 864],
  hoot: ['hoot diagnostics', 1200, 720],
  talons: ['talons automations', 1360, 680],
  displays: ['display layouts', 1512, 468],
} as const;

// First frames of the six chapters in the 30 fps hero cut.
const chapters = [
  { frame: 0, title: 'swoop' },
  { frame: 154, title: 'fleet overview' },
  { frame: 244, title: 'live metrics' },
  { frame: 301, title: 'app recovery' },
  { frame: 432, title: 'deployments' },
  { frame: 516, title: 'displays' },
];
const chapterLength = (index: number) => (chapters[index + 1]?.frame ?? 585) - chapters[index].frame;

function Timeline({ video, seek }: {
  video: RefObject<HTMLVideoElement | null>;
  seek: (seconds: number) => void;
}) {
  const [chapter, setChapter] = useState(0);
  const fills = useRef<(HTMLSpanElement | null)[]>([]);

  useEffect(() => {
    const player = video.current!;
    let active = -1;
    let animation = 0;
    let lastTick = 0;
    let playhead = 0;

    function draw(seconds: number) {
      const frame = seconds * 30;
      const index = chapters.findLastIndex(({ frame: start }) => frame >= start);
      if (index !== active) {
        active = index;
        setChapter(index);
        fills.current.forEach((fill, i) => {
          if (fill) fill.style.transform = i < index ? 'scaleX(1)' : 'scaleX(0)';
        });
      }
      const fraction = (frame - chapters[index].frame) / chapterLength(index);
      fills.current[index]!.style.transform = `scaleX(${Math.min(1, fraction)})`;
    }

    // Interpolate on the display clock between media samples, snapping on seeks and loops.
    function tick(now: number) {
      const next = lastTick ? playhead + (now - lastTick) * player.playbackRate / 1000 : player.currentTime;
      const drift = player.currentTime - next;
      playhead = Math.abs(drift) > 0.08 ? player.currentTime : next + drift * 0.15;
      lastTick = now;
      draw(playhead);
      animation = requestAnimationFrame(tick);
    }

    function sync() {
      cancelAnimationFrame(animation);
      lastTick = 0;
      draw(player.currentTime);
      if (!player.paused && !player.seeking && player.readyState >= 3 && !document.hidden) {
        animation = requestAnimationFrame(tick);
      }
    }

    const events = ['playing', 'pause', 'waiting', 'seeking', 'seeked', 'ratechange'];
    events.forEach(event => player.addEventListener(event, sync));
    sync();
    return () => {
      cancelAnimationFrame(animation);
      events.forEach(event => player.removeEventListener(event, sync));
    };
  }, [video]);

  return (
    <>
      <span className={styles.chapter}>{chapters[chapter].title}</span>
      <div role="group" aria-label="preview chapters" className={styles.chapters}>
        {chapters.map(({ frame, title }, index) => (
          <button
            key={title}
            type="button"
            title={title}
            aria-label={`skip to ${title}`}
            aria-current={chapter === index ? 'step' : undefined}
            style={{ flexGrow: chapterLength(index) }}
            onClick={() => seek((frame + 0.5) / 30)}
          >
            <span ref={element => { fills.current[index] = element; }} />
          </button>
        ))}
      </div>
    </>
  );
}

function play(video: HTMLVideoElement, src: string, seconds?: number) {
  if (!video.src) {
    video.muted = true;
    video.src = src;
  }
  if (seconds !== undefined) video.currentTime = seconds;
  // When autoplay is blocked, the play button remains available.
  void video.play().catch(() => {});
}

export function VideoPreview({ clip }: { clip: keyof typeof clips }) {
  const hero = clip === 'action';
  const [label, width, height] = clips[clip];
  const path = `/landing-screens/loops/${clip}`;
  const video = useRef<HTMLVideoElement>(null);
  const preference = useRef<'play' | 'pause' | null>(null);
  const [playing, setPlaying] = useState(false);
  const tourOpen = useContext(TourOpen);

  useEffect(() => {
    const player = video.current!;
    if (tourOpen) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let visible = false;
    function refresh() {
      const allowed = preference.current ? preference.current === 'play' : !reduced.matches;
      if (visible && allowed && !document.hidden) play(player, path + '.mp4');
      else player.pause();
    }
    function motionChanged() {
      if (reduced.matches && preference.current === 'play') preference.current = null;
      refresh();
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.intersectionRatio >= 0.36;
      refresh();
    }, { threshold: 0.36 });
    observer.observe(player);
    document.addEventListener('visibilitychange', refresh);
    reduced.addEventListener('change', motionChanged);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', refresh);
      reduced.removeEventListener('change', motionChanged);
      player.pause();
    };
  }, [path, tourOpen]);

  function toggle(seconds?: number) {
    const player = video.current!;
    if (player.paused || seconds !== undefined) {
      preference.current = 'play';
      play(player, path + '.mp4', seconds);
    } else {
      preference.current = 'pause';
      player.pause();
    }
  }

  const button = (
    <button
      type="button"
      aria-label={`${playing ? 'pause' : 'play'} ${hero ? 'preview' : label}`}
      onClick={() => toggle()}
      className={hero ? styles.control : styles.overlay}
    >
      {playing ? <Pause className="fill-current" aria-hidden /> : <Play className="fill-current" aria-hidden />}
    </button>
  );

  return (
    <figure className={hero ? styles.cinema : styles.frame}>
      <video
        ref={video}
        aria-label={label}
        width={width}
        height={height}
        muted
        playsInline
        loop
        preload="none"
        poster={path + '.jpg'}
        onClick={() => toggle()}
        onPlaying={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
      />
      {hero ? (
        <div className={styles.transport}>
          {button}
          <Timeline video={video} seek={toggle} />
          <DialogTrigger aria-label="open the full tour" className={styles.control}>
            <Maximize2 aria-hidden />
          </DialogTrigger>
        </div>
      ) : button}
    </figure>
  );
}
