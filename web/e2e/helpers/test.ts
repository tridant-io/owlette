/**
 * The suite's `test`: Playwright's, plus a worker fixture that, once a browser context
 * has closed, takes back the Firestore listens its pages left in the emulator. Specs
 * import from here, never from '@playwright/test' (eslint holds e2e/specs to that);
 * everything else Playwright exports comes through unchanged.
 *
 * Why: the emulator never ends a browser's listen stream. Its WebChannel handler only
 * logs a closed channel (cloud-firestore-emulator 1.22.0, still the one the newest
 * firebase-tools ships), so every page a run has closed keeps its targets, and every
 * later write is matched against all of them. Over a full run the emulator held 24,000
 * targets, a member-row write went from tens of milliseconds to seconds, and specs that
 * seed one write at a time timed out. Closing pages before contexts changes nothing,
 * since the SDK sends nothing on the way out. A target goes when the client sends
 * `removeTarget` on the still-open channel, as the SDK does when a listener
 * unsubscribes, so after a context closes this sends that for every target its pages
 * added and never removed.
 */

import { test as base, type BrowserContext, type Request } from '@playwright/test';
import { FIRESTORE_EMULATOR_URL } from './emulator';

export * from '@playwright/test';

const EMULATOR_HOST = new URL(FIRESTORE_EMULATOR_URL).host;
const LISTEN_CHANNEL = '/google.firestore.v1.Firestore/Listen/channel';

interface ForwardPost {
  request: Request;
  rid: number;
  aid: string | null;
  nextOfs: number;
  added: number[];
  removed: number[];
  finished: boolean;
}

interface ListenSession {
  channel: string;
  database: string;
  posts: ForwardPost[];
}

/** a WebChannel forward post: `count`, `ofs` and a `reqN___data__` per ListenRequest */
function readForwardPost(request: Request, url: URL): ForwardPost {
  const body = new URLSearchParams(request.postData() ?? '');
  const post: ForwardPost = {
    request,
    rid: Number(url.searchParams.get('RID')),
    aid: url.searchParams.get('AID'),
    nextOfs: Number(body.get('ofs')) + Number(body.get('count')),
    added: [],
    removed: [],
    finished: false,
  };
  for (const [key, value] of body) {
    if (!key.endsWith('___data__')) continue;
    let message: { addTarget?: { targetId: number }; removeTarget?: number };
    try {
      message = JSON.parse(value);
    } catch {
      // a body this cannot read is left alone, never a failure in whatever test is running;
      // specs/emulator-listens.spec.ts is what notices
      continue;
    }
    if (message.addTarget) post.added.push(message.addTarget.targetId);
    if (message.removeTarget !== undefined) post.removed.push(message.removeTarget);
  }
  return post;
}

/**
 * Records the listen channels a context's pages open, from every document they load,
 * and returns what releases them. A channel's first post carries no session id: it
 * comes back in that post's response, `[[0,["c","<SID>",...]]]`.
 */
function trackListens(context: BrowserContext): () => Promise<void> {
  const sessions = new Map<string, ListenSession>();
  const posts = new Map<Request, ForwardPost>();
  const handshakes: Promise<void>[] = [];

  const sessionFor = (sid: string, url: URL): ListenSession => {
    let session = sessions.get(sid);
    if (!session) {
      session = { channel: `${url.origin}${url.pathname}`, database: url.searchParams.get('database') ?? '', posts: [] };
      sessions.set(sid, session);
    }
    return session;
  };

  context.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const url = new URL(request.url());
    // only the emulator's channels: the live-dev specs share this test
    if (url.host !== EMULATOR_HOST || url.pathname !== LISTEN_CHANNEL) return;
    const post = readForwardPost(request, url);
    posts.set(request, post);
    const sid = url.searchParams.get('SID');
    if (sid) sessionFor(sid, url).posts.push(post);
  });
  context.on('requestfinished', (request) => {
    const post = posts.get(request);
    if (post) post.finished = true;
  });
  context.on('response', (response) => {
    const post = posts.get(response.request());
    const url = new URL(response.url());
    if (!post || url.searchParams.has('SID')) return;
    handshakes.push(
      response
        .text()
        .then((text) => {
          const sid = /\["c","([^"]+)"/.exec(text)?.[1];
          if (!sid) return;
          // answered, so it arrived: never sent again, which would open a second channel
          post.finished = true;
          sessionFor(sid, url).posts.push(post);
        })
        // the page closed before the body came back; the channel was never opened
        .catch(() => undefined),
    );
  });

  return async () => {
    await Promise.all(handshakes);
    const open = [...sessions];
    sessions.clear();
    posts.clear();
    await Promise.all(open.map(([sid, session]) => releaseSession(sid, session)));
  };
}

async function releaseSession(sid: string, { channel, database, posts }: ListenSession): Promise<void> {
  posts.sort((a, b) => a.rid - b.rid);
  const live = new Set<number>();
  for (const post of posts) {
    post.added.forEach((id) => live.add(id));
    post.removed.forEach((id) => live.delete(id));
  }
  if (live.size === 0) return;

  // the channel hands messages on in offset order and drops an offset it has had. a post
  // cut off by the close may never have arrived, and would leave a gap that holds back
  // everything after it, so send those again first: one that did arrive is a repeat
  for (const { request, finished } of posts) {
    if (!finished) await send(request.url(), request.postData() ?? '');
  }
  // a document that unloads can send one last post Playwright never reports. it takes the
  // offsets the release would use, and may add the next target ids. so the release also
  // names the next ids (removing one the stream lacks does nothing) and sends the list
  // twice, which lands every removal at least once past whatever offsets that post took
  const highest = Math.max(...posts.flatMap((p) => p.added));
  const ids = [...live, ...Array.from({ length: 10 }, (_, i) => highest + 2 * (i + 1))];
  const messages = [...ids, ...ids];
  const last = posts[posts.length - 1];
  const query = new URLSearchParams({
    VER: '8',
    database,
    SID: sid,
    RID: String(last.rid + 1),
    AID: posts.findLast((p) => p.aid !== null)?.aid ?? '0',
    zx: 'e2e-release',
    t: '1',
  });
  const body = new URLSearchParams({ count: String(messages.length), ofs: String(Math.max(...posts.map((p) => p.nextOfs))) });
  messages.forEach((targetId, i) => body.set(`req${i}___data__`, JSON.stringify({ database, removeTarget: targetId })));
  await send(`${channel}?${query}`, body.toString());
}

// a channel the emulator has already dropped refuses the post, which changes nothing
async function send(url: string, body: string): Promise<void> {
  await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    // a hung emulator must not hang every test's teardown with it
    signal: AbortSignal.timeout(5_000),
  })
    .then((response) => response.arrayBuffer())
    .catch(() => undefined);
}

export const test = base.extend<object, { releaseEmulatorListens: void }>({
  releaseEmulatorListens: [
    async ({ browser }, use) => {
      // every context of the worker's browser: the `context` fixture's and the ones specs
      // open on it. a browser a spec launches itself, and global-setup's, go untracked
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        const context = await newContext(options);
        const release = trackListens(context);
        const close = context.close.bind(context);
        context.close = async (closeOptions) => {
          await close(closeOptions);
          await release();
        };
        return context;
      };
      await use();
    },
    { scope: 'worker', auto: true },
  ],
});
