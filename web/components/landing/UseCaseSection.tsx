import Link from 'next/link';
import { Activity, ArrowRight, Layers, MessageCircle, Monitor, RefreshCcw, Zap } from 'lucide-react';
import { SwoopLogo } from '@/components/swoop/SwoopLockup';
import { VideoPreview } from './VideoPreview';
import styles from './Motion.module.css';

function Guide({ slug, children }: { slug: string; children: string }) {
  return (
    <Link href={`/docs/dashboard/${slug}`} className="group mt-5 inline-flex items-center gap-2 text-accent-cyan hover:text-accent-cyan-hover sm:mt-6">
      {children}
      <ArrowRight className="size-4 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5" aria-hidden />
    </Link>
  );
}

export function UseCaseSection() {
  return (
    <>
      <section id="swoop" className={styles.row} aria-labelledby="swoop-heading">
        <div>
          <div className="mb-3 flex items-center gap-2 text-xl font-semibold tracking-tight max-[970px]:justify-center">
            <SwoopLogo size={30} />
            <span className="-translate-y-px">swoop</span>
          </div>
          <h2 id="swoop-heading">remote desktop, built in.</h2>
          <p>
            see a Windows PC or Mac live in your browser or the swoop app.
            use your mouse and keyboard to close a stray dialog and get the show back on screen.
          </p>
          <p className={styles.note}>
            give teammates view-only access or let them take control with a second factor. every session is logged.
          </p>
          <Guide slug="swoop">read the swoop guide</Guide>
        </div>
        <VideoPreview clip="swoop" />
      </section>

      <section id="capabilities" className={styles.centered}>
        <div className={styles.eyebrow}><Activity aria-hidden /> monitor</div>
        <h2>one dashboard for every machine.</h2>
        <p>spot a hot GPU or a full drive before it interrupts the show. open a machine’s history to see when things changed.</p>
        <VideoPreview clip="monitor" />
      </section>

      <div className={styles.paired}>
        <section id="recovery">
          <div className={styles.eyebrow}><RefreshCcw aria-hidden /> crash recovery</div>
          <h2>back up in seconds.</h2>
          <p>when an app crashes, owlette restarts it right on the machine. even if the venue loses internet.</p>
          <VideoPreview clip="control" />
          <Guide slug="process-management">manage processes</Guide>
        </section>
        <section id="roost">
          <div className={styles.eyebrow}><Layers aria-hidden /> roost</div>
          <h2>ship the changes.</h2>
          <p>sync only the parts of a project that changed. roll back if the new build isn’t ready for the show.</p>
          <VideoPreview clip="roost" />
          <Guide slug="roost">explore project sync</Guide>
        </section>
      </div>

      <section id="hoot" className={`${styles.row} ${styles.reverse}`}>
        <div>
          <div className={styles.eyebrow}><MessageCircle aria-hidden /> hoot</div>
          <h2>what crashed at 3am?</h2>
          <p>ask hoot to check the logs, compare drivers or find out which machines went offline. review a proposed fix before it runs.</p>
          <Guide slug="hoot">meet hoot</Guide>
        </div>
        <VideoPreview clip="hoot" />
      </section>

      <section id="talons" className={styles.row}>
        <div>
          <div className={styles.eyebrow}><Zap aria-hidden /> talons</div>
          <h2>check the screen before doors open.</h2>
          <p>a running app can still show a blank screen. schedule a visual check and have talons email the team or restart the app if it fails.</p>
          <Guide slug="talons">explore automations</Guide>
        </div>
        <VideoPreview clip="talons" />
      </section>

      <section id="displays" className={styles.centered}>
        <div className={styles.eyebrow}><Monitor aria-hidden /> displays</div>
        <h2>displays that stay put.</h2>
        <p>save the layout of a Windows video wall. if a reboot or driver update rearranges the screens, owlette puts them back.</p>
        <VideoPreview clip="displays" />
        <Guide slug="displays">explore display layouts</Guide>
      </section>
    </>
  );
}
