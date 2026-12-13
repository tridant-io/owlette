import Link from 'next/link';
import { Play } from 'lucide-react';
import { DialogTrigger } from '@/components/ui/dialog';
import type { HeroHeadline } from '@/lib/heroHeadlines';
import { PRICE_LINE } from '@/lib/product-facts';
import { LICENSE_URL } from '@/lib/repoLinks';
import { VideoPreview } from './VideoPreview';
import styles from './Motion.module.css';

export function HeroSection({ headline }: { headline: HeroHeadline }) {
  return (
    <section className={styles.intro}>
      <VideoPreview clip="action" />
      <h1>{headline}</h1>
      <p className={styles.lede}>
        provision, monitor, diagnose and take control of your machines remotely{' '}
        <span className="block">— all from one dashboard</span>
      </p>
      <div className={styles.actions}>
        <Link href="/register" className="bg-accent-cyan text-background hover:bg-accent-cyan-hover">
          get started
        </Link>
        <Link href="/demo" target="_blank" className="border border-border bg-card text-muted-foreground hover:text-foreground">
          see the live demo
        </Link>
        <DialogTrigger className="gap-2 hover:text-accent-cyan">
          <Play className="size-4 fill-current text-accent-cyan" aria-hidden />
          watch the tour
          <span className="text-sm font-normal tabular-nums text-muted-foreground">0:44</span>
        </DialogTrigger>
      </div>
      <p className={styles.finePrint}>
        <span>windows, macos and linux</span>
        <span aria-hidden>·</span>
        <span>{PRICE_LINE}</span>
        <span aria-hidden>·</span>
        <a href={LICENSE_URL} target="_blank" rel="noopener noreferrer" className="hover:text-foreground">
          FSL-1.1 source on github
        </a>
      </p>
    </section>
  );
}
