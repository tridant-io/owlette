# Session tabs in owlette swoop — Plan
**Created**: 2026-12-20 | **Status**: Active

## Summary

One owlette swoop window holds several live sessions. The session bar's back arrow and machine
name become a strip of session tabs with a `+` that opens the main menu; sessions in background
tabs stay connected. The owner confirmed the behavior on 2026-12-20 from a clickable prototype
("tabs for swoop look good; let's implement").

Almost all of it is website code that the app loads, so tabs reach the installed app with a web
deploy. Two parts need the next app release: asking before a close that starts in the operating
system (the only close button a Mac has), and a link that opens as a tab instead of reloading the
window or opening another one.

## Behavior (what the owner confirmed)

The prototype is the artifact "Swoop app session tabs", slug `a051225b-54d4-47ae-86c9-1d97ca97ea56`,
file `project/Main.dc.html`, version `1797806366-91ac`. Everything it does is written out here, so
no task needs to open it.

- **A tab per session**, named after the machine, in the session bar where the back arrow and the
  machine name are today. The tab in front is marked; an ended session's tab is dimmed.
- **`+` after the tabs** opens the main menu (the machine list at `/swoop`). While the main menu is
  in front the `+` shows as an active chip reading `new session`.
- **Picking a machine that is already open** switches to its tab. It never starts a second session.
- **The people pills and badges of the tab in front** sit right of the `+`, then the session
  controls, then the window buttons (Windows and Linux) at the far end. On a Mac the room for the
  traffic lights comes first.
- **Background tabs stay connected.** Only the tab in front takes keys, the clipboard and sound.
- **The ✕ on a tab** ends that session and removes its tab (`aria-label="end session on <machine>"`,
  title `end session`). On an ended tab it only removes the tab (`aria-label="close <machine>"`,
  title `close tab`). A middle click on a tab does the same. When the tab in front goes, the tab to
  its right comes to front, else the one to its left, else the main menu.
- **The bar's `end session`** ends the session in front and closes its tab, as the ✕ does.
- **A session something else ended stays** as a dimmed tab with `reconnect` in the bar: one the
  machine ended, a kick, a refusal, a failure. Today the app goes back to the machine list 800 ms
  after a session ends; that goes away in the app. (Corrected 2026-12-20: this said the bar's
  `end session` also left a dimmed tab; in the prototype the owner approved it closes the tab.)
- **A machine that has a tab** says `open in a tab` on its card in the main menu.
- **Closing the window asks first** while any session is live: `leave <machine> and close the
  window?` for one, `leave N sessions and close the window?` for several. Cancel keeps everything.
- **No tab shortcuts.** cmd/ctrl+T, W and Tab keep going to the machine.
- **When the tabs need room** the bar folds in this order: the session controls into the existing
  `session controls` "…" menu (its 4-column grid), then the people pills into the people count, then
  the tab strip scrolls with a fade at the cut edge. The fold follows the window's size and the
  number of tabs, never the tab in front, so the bar holds still from tab to tab.
- **On the main menu** the site picker and the filter sit in the bar when there is room and drop
  into the page under it when there is not.
- Tab tooltip notes: ` · connecting`, ` · session ended`, ` · poor connection`.

Decided in this plan, not in the prototype (show the owner before it ships):
- With the bar on a side, the tabs run down the side bar, each a vertical label as the machine
  name is there today (decision 12 in `context.md`). On 2026-12-20 I told the owner they would sit
  in a strip along the top; that strip floats over the picture, and he has asked for the picture
  to stay uncovered, so this plan puts them in the bar instead.
- A background tab that needs a second factor waits, with ` · needs a second factor` on its tab,
  until it is brought to front.
- The open tabs come back after the page reloads.

Not in scope: drag to reorder, pulling a tab into its own window (right-click → new window stays
as it is), tabs in a browser, a lower video rate for background tabs, asking before cmd+Q on a Mac
(it quits the app without asking today, too).

## Approach

**Where sessions live.** `SwoopTabsHost`, a client component mounted by `web/app/swoop/layout.tsx`.
In the app it owns the list of tabs and which one is in front. It renders one `SwoopSessionView`
per tab (today's session page body), all mounted, only the one in front visible, and the main menu
when no tab is in front. In a browser it renders its children and nothing else, so the website's
own `/swoop` is unchanged.

Why this shape:
- One page per window is all the app can do: both Tauri crates use one webview per window, and
  several webviews per window sit behind Tauri's `unstable` feature, which neither crate enables.
- An iframe per session is refused on purpose (`web/next.config.ts` sends `X-Frame-Options: DENY`,
  `web/proxy.ts` sends `frame-ancestors 'none'`, `desktop/viewer/src/lib.rs:1-4`).
- A session cannot stay in its route: `useSwoopSession` ends its session when it unmounts
  (`useSwoopSession.ts:1584`), and leaving the route unmounts it.

**No navigation between tabs.** Opening, switching and closing tabs are state changes in the host.
The host then writes the address with `window.history.replaceState`, which Next.js 16 supports
without a navigation, so the address always names what is in front: `/swoop/<site>/<machine>`, or
`/swoop` for the main menu. A Next.js navigation is ruled out for two reasons. It fetches the page
from the web server every time, so switching tabs would stall on a slow link and stop when the
server is down, while the sessions themselves are peer to peer and unaffected. And after a web
deploy the next navigation reloads the whole page, which would end every session in the window.

**Why the address is kept true.** The app reads the window's address to decide whether a captured
Mac shortcut goes to a machine (`windows.rs:234`, `mac.rs`) and where a link opens
(`windows.rs:111-127`), and a reload lands on the tab that was in front. An installed app older
than this work keeps working because of it.

**Routes still work.** A hard load of, or a real navigation to, a session address mounts
`SwoopTabRoute` (what the session page renders in the app), which hands its tab to the host. The
`/swoop` page mounts `SwoopMenuRoute`, which brings the main menu to front. Neither fires on the
host's own address writes.

**Tabs survive a reload.** The host keeps the open, live tabs in `sessionStorage` and reopens them
when the page loads again; each reconnects by itself. Without it a reload keeps one tab of several:
an installed app older than this work reloads the window for a link, a stray navigation after a
deploy reloads, and F5 reloads when focus is on the bar.

**Data flow.**
1. The main menu opens a machine by calling the host (`onOpen`), not by navigating.
2. The host adds the tab, or finds the open one, and puts it in front. It renders a
   `SwoopSessionView` per tab in a full-window layer; the views behind stay mounted, laid out,
   `visibility: hidden` and `inert`.
3. Each view runs its own `useSwoopSession` with `active` true only in front. `active` gates
   everything page-global: keys, the Mac app's native key slot, the clipboard, sound, the step-up
   dialog, the bar's side, fullscreen exit and the stall watchdogs.
4. Each view tells the host how its session stands (connecting, connected, ended, poor, needs a
   second factor). The host builds one `SwoopTabStrip` from that and passes it into every bar: each
   view's `SwoopToolbar` (new `lead` prop) and the main menu's top bar.
5. The host works out one fold level for the window (`useSwoopBarFold`) and passes it to every bar.
6. The host tells the app how many sessions are live (`swoop_page_state`). With that the app asks
   the page before a close that starts in the operating system, and hands a link to the page as a
   tab. The page draws the question; the app shows no dialog of its own.

**Key decisions** (full list with reasons in `context.md`):
- The tabs are in the app only. The owner asked for the app; a browser already has tabs.
- The fold is three levels from one hook, reusing the bar's existing compact pieces.
- The page gets one new grant in the app: `swoop_page_state`, which carries a flag and a number.
- Background tabs keep receiving full video in this version.
- An old app with the new website, and a new app with the old website, both keep today's
  behavior for closing and for links. Nothing depends on the two shipping together.

## Waves

Details, files and done-when for every task are in `tasks.md`.

**Wave 1: foundations** (parallel, no shared files)
- 1.1 Tab state: `web/lib/swoop/tabs.ts`
- 1.2 `active` through the session core: `useSwoopSession.ts` and the input, clipboard, sound,
  display and bar-position code
- 1.3 The fold rule: `web/hooks/useSwoopBarFold.ts`
- 1.4 The app's half: `desktop/viewer` (page state, ask before close, a link as a tab)
- 1.5 The page's half of the handshake: `web/lib/swoop/viewerWindow.ts`

**Wave 2: the pieces** (parallel, no shared files)
- 2.1 `SwoopSessionView` out of the session page; an ended session stays
- 2.2 `SwoopTabStrip`, the bar's `lead` and fold levels, the leave dialog for several sessions
- 2.3 The main menu under the tab strip

**Wave 3: wiring**
- 3.1 The tabs host, its two route markers, the close and link handshakes

**Wave 4: tests and paper** (parallel)
- 4.1 e2e spec for tabs, and the picker and app specs that change
- 4.2 Docs, glossary entry "session tab", ADR 0012 amendment, changelog

**Wave 5: proof**
- 5.1 The installed app on the Mac and on Windows, with CPU figures for 1, 2 and 4 tabs

## Risks

- **Shared files with work in flight.** `web/hooks/useSwoopSession.ts` is being changed by the swoop
  drops fix, and `web/components/swoop/SwoopStage.tsx` by tridant-io/owlette#743 (open, checks
  green on 2026-12-20). Tasks 1.2 and 2.1 start from `dev` after those land, or rebase onto them.
- **Cost of several live sessions in one page.** Each tab decodes its own video and each machine
  keeps encoding. Four tabs on a laptop is unmeasured; task 5.1 measures it. If it is too heavy, the
  follow-up (the streamer lowers the rate for a background tab) moves into this work.
- **A hidden video may stop decoding.** Whether WebKit (the Mac app) and Chromium keep decoding a
  video under `visibility: hidden` is not known. The watchdogs are off for background tabs, and a
  tab brought to front gets one quiet recovery if its picture does not move, so a paused decoder
  shows as a short wait and never as a reported stall or a replaced session. Task 4.1 checks it in
  Chromium, task 5.1 on the Mac.
- **e2e runs Chromium only.** The Mac app is WebKit. Focus, hidden video and the native key slot get
  a hand check on the Mac (task 5.1).
- **The host is a small router of its own.** Its address writes leave Next.js showing one route's
  page under another route's address. Next.js documents this use of `history.replaceState`; if a
  later `router.refresh()` or stray link turns it into a full reload, the tabs come back from
  `sessionStorage`.
- **Tabs reconnect together.** After one network drop every tab retries. Control requests are
  limited to 10 a minute per person across all machines (`web/lib/rateLimit.server.ts:49-50`). Three
  tabs that each fail four times pass it. Not mitigated in this version; watched in task 5.1.
- **Version skew.** The website deploys daily, the app ships with a release. Every handshake falls
  back to today's behavior when the other side is older; tasks 1.4, 1.5 and 3.1 test both ways.
- **A direct load paints late.** A window loaded straight onto a session address shows the page
  background until the page hydrates and the host adds the tab. The usual way in, from the main
  menu, is faster than today because it no longer navigates.

## Success Criteria

- In the app: three machines open as three tabs in one window, the two in the background stay
  connected, and switching shows a live picture within a second, with the web server stopped too.
- Keys, clipboard and sound reach only the tab in front.
- ✕ ends one session and leaves the others alone; an ended session stays as a dimmed tab.
- `+` opens the main menu with the tabs still in the bar; a machine that is already open switches
  to its tab.
- The bar folds controls, then people, then scrolls, and does not change when switching tabs.
- Closing a window with live sessions asks first: from the page's close button now, from the Mac's
  close button with the new app build.
- A reload brings every live tab back.
- A browser behaves exactly as before: every browser-mode test passes unchanged.
- `npm run e2e -- specs/swoop` is green, with the new tabs spec.
- Screenshots from the installed app on the Mac and on Windows, and CPU figures for 1, 2 and 4 tabs.
