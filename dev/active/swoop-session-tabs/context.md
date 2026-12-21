# Session tabs in owlette swoop — Context
**Last updated**: 2026-12-20

## Key Files

**Create**
- `web/lib/swoop/tabs.ts` — tab list, keys, session paths, status, stored tabs, leave copy (pure)
- `web/hooks/useSwoopBarFold.ts` — the fold rule
- `web/components/swoop/SwoopSessionView.tsx` — today's session page body, one per tab
- `web/components/swoop/SwoopTabStrip.tsx` — the tabs and the `+`
- `web/components/swoop/SwoopTabsHost.tsx` — the host, `SwoopTabRoute`, `SwoopMenuRoute`
- `desktop/viewer/src/page_state.rs` — what each window's page told the app
- `web/e2e/specs/swoop/tabs.spec.ts`
- tests beside each: `web/__tests__/lib/swoop/tabs.test.ts`, `web/__tests__/hooks/useSwoopBarFold.test.tsx`,
  `web/__tests__/components/SwoopTabStrip.test.tsx`, `web/__tests__/components/SwoopSessionView.test.tsx`,
  `web/__tests__/components/SwoopTabsHost.test.tsx`

**Modify**
- `web/app/swoop/layout.tsx` (15 lines, title only today) — mounts the host
- `web/app/swoop/page.tsx` (8 lines) — the picker in a browser, `SwoopMenuRoute` in the app
- `web/app/swoop/[siteId]/[machineId]/page.tsx` (213 lines) — the view in a browser, `SwoopTabRoute` in the app
- `web/hooks/useSwoopSession.ts` — options at `:394-397`; `owlette:close` listener `:650`; teardown `:732`;
  watchdog gate `visibleLink` `:1326`, `pictureGate` `:1335`, rebaseline on `visibilitychange` `:1352`; unmount `:1584`
- `web/lib/swoop/features.ts` (`SwoopSession` at `:57`), `input.ts` (native key slot `:56`, `:736`, `:866`;
  blur and hidden `:687-693`), `clipboard.ts` (host to local write `:344`), `audio.ts` (`:62-117`),
  `displays.ts` (`takeFirstDisplay` `:67-75`), `barPosition.ts` (`mark` `:84-91`)
- `web/components/swoop/SwoopStage.tsx` — focus on connected `:260-262`, "back to machines" link `:409`
- `web/components/swoop/SwoopToolbar.tsx` — props `:443-469`, `compact` `:506`, `leaving` `:562`, back arrow and
  name `:699-718`, pills `:721`, compact branch `:746-777`, window controls `:779-781`, `VERTICAL` `:143`
- `web/components/swoop/SwoopWindowControls.tsx` — `leaving` `:73`, close `:147`, dialog `:151-180`,
  `SwoopWindowStrip` `:194`
- `web/components/swoop/SwoopPicker.tsx` — open paths `:132-150`, cards `:188-190`, top bars `:219-278`
- `web/lib/swoop/viewerWindow.ts` (70 lines) — the page's calls into the app
- `web/e2e/helpers/swoopHost.ts` — `start` `:447`, `addViewer` `:476-479`, `join` `:526-530`
- `desktop/viewer/build.rs` (3 lines), `desktop/viewer/capabilities/owlette-pages.json`,
  `desktop/viewer/src/lib.rs` (builder `:60-112`, close `:168-214`, capability tests `:216-275`),
  `desktop/viewer/src/windows.rs` (`Route` `:80-86`, `open` `:88-106`, `route` `:111-127`,
  `open_session` `:139-158`, `session_of` `:202`, `label_for` `:217`, `build` `:238-286`,
  `new_window_requested` `:314-330`, tests from `:424`)
- docs: `GLOSSARY.md:204-247`, `docs/adr/0012-owlette-swoop-hosts-the-web-viewer.md`,
  `web/content/docs/dashboard/swoop.mdx` (`:106`, `:130`, `:217-233`, `:378`), `desktop/README.md:111-130`,
  `README.md:85`, `web/e2e/COVERAGE.md:35-40`, `docs/changelog.md`, `web/content/docs/changelog.mdx`

**Tests that assert what changes** (update them; never delete the browser-mode half)
- `web/__tests__/components/SwoopToolbar.test.tsx:741-746` back link to `/swoop` in the app; `:784-845` close asks;
  `:93-118` compact popover
- `web/__tests__/app/swoop-viewer-ended.test.tsx:139-172, 224-265, 316-325` the 800 ms return and the window close
- `web/__tests__/components/SwoopStage.test.tsx:431-439` "back to machines" link
- `web/__tests__/components/SwoopWindowControls.test.tsx:113, 244`
- `web/__tests__/components/SwoopPicker.test.tsx:563-571, 590-660`
- `web/e2e/specs/swoop/picker.spec.ts:7-9, 236-262` same window, back to machines; `:311-336` new window (stays)
- `web/e2e/specs/swoop/viewer-app.spec.ts:131-160` bar is the title bar; `:169-240` side bar strip; `:710-768` close asks
- `desktop/viewer/src/windows.rs` route tests `:453-615`; `desktop/viewer/src/lib.rs:224-254` the pinned permission list
- Must stay green unchanged (browser mode): `SwoopToolbar.test.tsx:129-135`, `swoop-viewer-refused.test.tsx:140-141, 181`,
  `session.spec.ts:601-602, 1790`, `viewer-pills.spec.ts:165` — all assert "back to dashboard"

## Decisions

1. **The tabs host lives in `web/app/swoop/layout.tsx`.** It is the one layout both swoop routes
   share, so the host is there on either way in. Reason for a host at all: one webview per window
   (child webviews need Tauri's `unstable` feature), iframes are refused by the site's headers on
   purpose, and a session ends when its hook unmounts.
2. **App only.** `useViewerAppPlatform()` null means a browser: the host renders its children, the
   `/swoop` page renders the picker and the session page renders `SwoopSessionView`, as today. The
   owner asked for the app, and in a browser a card already opens a browser tab.
3. **No navigation between tabs.** The host holds the tabs and which is in front as state, and
   writes the address with `window.history.replaceState(null, '', path)` after each change. A
   Next.js navigation would fetch from the web server on every switch (slow on a bad link, dead
   when the server is down) and would reload the whole page after a deploy, ending every session.
4. **The address names what is in front** (`/swoop/<site>/<machine>`, `?view=1` for a view-only
   tab, or `/swoop`). The app reads it for Mac shortcuts (`windows.rs:234`) and for where a link
   goes (`windows.rs:111-127`), so an installed app older than this work keeps working.
5. **Routes hand over through two markers.** The session page renders `SwoopTabRoute` in the app
   and the `/swoop` page renders `SwoopMenuRoute`; each tells the host on mount. They fire on a hard
   load and on a real navigation, never on the host's own address writes, and the host shows its
   layer only while one is mounted (so `/swoop/<site>/<machine>/verify` is left alone). The host
   reads the address once, for its first render only (`firstState`), so what a marker is about
   to open is already in the server's HTML: the main menu at `/swoop` (added 2026-12-20 before
   wave 3), and at a session address its tab, with `view` and `display` from `useSearchParams`
   (added 2026-12-20 in the review of wave 4). With the markers alone the window stayed empty
   until the page hydrated: no bar and no window buttons, where the old pages served theirs.
   After that first render the host never reads the address again.
6. **Tabs survive a reload.** Live tabs are kept in `sessionStorage` (`owlette.swoop.tabs`: site,
   machine, control) and reopened on load. An ended tab is not stored.
7. **`active` is one flag on the session**, not a notion of focus spread across features:
   `SwoopSession.isActive()` plus `onActive(listener)`. Default true, so a browser and every
   existing test see no change.
8. **Only the tab in front** takes keys and the native key slot, writes the local clipboard, plays
   sound, shows the step-up dialog, sets the bar's side, leaves fullscreen when it disconnects, and
   is judged by the stall watchdogs. A background tab discards what its machine copies; it does not
   hold it for later (a stale copy landing on a tab switch would surprise).
9. **Background views are hidden with `visibility: hidden` and `inert`, never `display: none`**, so
   the video box keeps its size. A tab brought to front re-baselines its watchdogs, and a picture
   that does not move gets one recovery that is neither reported nor counted.
10. **A session something else ended stays mounted as a tab** (the machine, a kick, a refusal, a
    failure) in every app window, the main window and a session's own window alike. The 800 ms
    return to the machine list and the self-closing session window both go in the app. The
    person's own end closes the tab, from the tab's ✕, a middle click and the bar's `end session`
    alike (the prototype): the host calls the view's `end()` first, so the server hears `closed`
    and the continuity token is forgotten as with today's button, then removes the tab, which
    unmounts the view.
11. **The bar stays `SwoopToolbar`.** It gains `lead` (replaces the back arrow and the name) and
    `fold` (0, 1, 2). Its compact branch already holds both folded forms: the `session controls`
    popover and the people count. Phones keep fold 2 through `useSwoopCompactBar`.
12. **Bar on a side: the tabs run down the side bar**, each a vertical label like the machine name
    there today (`VERTICAL`, `SwoopToolbar.tsx:143`), and the fold measures the bar's height. The
    strip across the top of that layout floats over the picture, and the owner wants the picture
    uncovered (`SwoopWindowControls.tsx:57-62`, 2026-11-10). On 2026-12-20 I told him the tabs
    would sit in that strip; this is the correction. While the main menu is in front the bar is
    held on top (`setBarHeld`), since the main menu has no side layout. Show him both before it ships.
13. **One fold for the whole window**, from the window's size and the tab count, by
    `useSwoopBarFold`. The widths are the prototype's budget: 36 px a button with its gap, 170 px for
    people and badges, 112 px a tab that still reads, 96 px the least a tab gets, and the
    controls a running session shows whatever the tab in front has: nine, or eight on a Mac,
    whose bar has no mouse capture. Reconnect joins end session only while a picture is frozen
    and is not counted: it takes its room from the tabs. Wave 1 counted it (ten), and a lone tab
    folded its controls out of a 720 px side bar; fixed in the review of wave 4.
14. **The main menu's top bar leads with the tab strip.** On Windows and Linux the strip replaces
    the mark (logo and lockup); the version tooltip moves onto the `new session` chip. Site picker
    and filter sit in the bar when `menuInBar`, else in a row at the top of the page.
15. **One new grant for the page: `swoop_page_state { tabs, live }`.** It stores a flag and a number
    per window. Told to the owner on 2026-12-20 as my call; he went ahead with the task files. It
    amends ADR 0012, which lists what a page may do.
16. **The page draws the question; the app only asks.** On a close from the operating system with
    `live > 0` the app holds the window and sends `owlette:close-request` once. The page answers by
    closing (after reporting `live: 0`) or by reporting again (cancel). A second close request while
    the question is out closes the window, so a hung page never traps it. No timer: a page too busy
    to answer in time would lose the question exactly when it holds the most sessions.
17. **A link becomes a tab** only when the window's page said `tabs: true`, is on the link's
    origin, and has loaded no other document since (the entry is dropped on every page load).
    Otherwise today's routing: navigate, or a new window.
18. **Background tabs keep full video in this version.** Lowering their rate needs a streamer
    change (an agent release). Follow-up unless task 5.1 shows four tabs are too heavy on the Mac.
19. **Words.** "session tab" gets a glossary entry; "tab" alone means a browser tab there today.
    "main menu" is the owner's name for the machine list at `/swoop` (`SwoopPicker` in code). Never
    "sidecar" or "client"; say "the app" or "owlette swoop".

## Facts the tasks rely on (verified 2026-12-20)

- Tauri 2.12.5, `tauri-build` 2.7.4, wry 0.57.0, no features; plugins single-instance, deep-link,
  log; `serde_json` is a dependency (`desktop/viewer/Cargo.toml`). `withGlobalTauri: true`, so
  `window.__TAURI__.core.invoke` exists on the page. No app command exists today; no code imports
  `@tauri-apps/api`.
- A remote page can never call an app command without an ACL entry: tauri 2.12.5
  `src/webview/mod.rs:2077-2083` rejects when the origin is not local and no ACL resolves. The entry
  comes from `tauri_build::AppManifest::commands(&["swoop_page_state"])` in `build.rs`
  (`tauri-build-2.7.4/src/acl.rs:58-63`), which generates `allow-swoop-page-state`; that id then
  goes in `capabilities/owlette-pages.json`. Sources are under
  `C:\Users\admin\.cargo\registry\src\index.crates.io-1949cf8c6b5b557f\`.
- `on_page_load` exists on the window builder (`tauri-2.12.5/src/webview/webview_window.rs:421`).
  Its `Started` event is WebView2's `ContentLoading` (`wry-0.57.0/src/webview2/mod.rs:714-720`),
  which a same-document change such as `history.replaceState` does not raise, and WebKit's commit
  of a navigation on a Mac (`wry-0.57.0/src/wkwebview/navigation.rs:25`).
- Today's close: the first `CloseRequested` is prevented, the app evaluates
  `window.dispatchEvent(new Event('owlette:close'))`, waits 300 ms and closes; the page cannot stop
  it (`lib.rs:168-198`). `window.close()` raises `CloseRequested` again, which passes because the
  label is in `Ending`. Only the page's own close button asks (`SwoopWindowControls.tsx:147`); a Mac
  has no such button, so a Mac never asks today.
- The window's title is a constant (`windows.rs:247`), not the page's title.
- Main menu to session is a client-side `router.push` today (`SwoopPicker.tsx:146-148`); the app's
  `navigate()` is a full page load (`windows.rs:98-101`).
- `window.open` from the main menu ("new window") is caught by the app and always builds a
  `swoop-*` window (`windows.rs:314-330`). That stays.
- The server has no limit on sessions per person or per browser. Per machine: 4 people. A second
  request to a machine that has a session joins it (`sessions/route.ts:380-405`).
- Rate budgets are per person across all machines: control creates 10 a minute, view calls 20 a
  minute (`web/lib/rateLimit.server.ts:49-50`).
- Step-up is per person, site and machine; a window lasts 7 days; a sign-in ceremony under 5
  minutes old covers a new machine (`policy.server.ts:103, 302-307, 505`).
- Next.js 16.4.6: `window.history.replaceState` changes the address with no navigation and is the
  documented way to do it (`web/node_modules/next/dist/docs/01-app/01-getting-started/04-linking-and-navigating.md`,
  "Native History API"). Layouts persist across navigation (`.../03-layouts-and-pages.md`).
  `cacheComponents` is off, so the Activity-based state keeping in
  `.../02-guides/preserving-ui-state.md` does not apply.
- `FIRST_DISPLAY_PARAM` (`display`), `VIEW_PARAM` (`view`) and `FirstDisplay` are in
  `web/lib/swoop/pickerDisplays.ts:35-45`. `SwoopVersionTooltip` is its own file.
- The bar's side is `data-swoop-bar` on `<html>`; the `bar-side`, `bar-left`, `bar-right` variants
  read it (`web/app/globals.css:6-8`), from `md` up only.
- The e2e fake host routes every room websocket by prefix (`swoopHost.ts:476-479`); the room's
  path carries the site and the machine (`:529`). Two hosts on one page collide today.
- Plans in `dev/active/` are ignored by `.gitignore:32` and force-added in practice (21 plan
  folders are tracked).
- The prototype's rules: `need(w) = n*w + max(0, n-1)*4`; `room = barWidth - 48 - (mac ? 70 : 134)`;
  fold 0 when `room - 36 - 170 - (controls*36 - 4) >= need(112)`; fold 1 when
  `room - 36 - 170 - 32 >= need(96)`; else 2; site picker and filter in the bar when
  `room - 124 - 334 >= need(112)`. A tab is 190 px wide and never under 96 px.

## Work in flight that shares files

- **tridant-io/owlette#743** (branch `fix/swoop-key-row-pointer-offset`): `SwoopStage.tsx`,
  `SwoopPhoneKeyboard.tsx`, `useSwoopPictureBox.ts`, `useSwoopView.ts`, `lib/swoop/view.ts`,
  `web/e2e/specs/swoop/session.spec.ts`, both changelogs. Open and mergeable with checks green on
  2026-12-20; merging is the owner's call. Task 2.1 waits for it.
- **The swoop drops fix** (session "Find why swoop to TEC-A4D keeps dropping"): may change
  `useSwoopSession.ts`. Task 1.2 waits for it or rebases.
- The main checkout sits on `fix/american-english-copy`, 1 commit ahead of and 8 behind
  `origin/dev` as last fetched (`c025e737`). In the files this plan touches, the two differ by one
  spelling line each in `useSwoopSession.ts`, `owlette-pages.json` and `GLOSSARY.md`. Line numbers
  here are from that checkout.

## Next Steps

1. The build worktree exists: `C:\Users\admin\Documents\Git-restored\Owlette-swoop-tabs-wt`,
   branch `feat/swoop-session-tabs`, cut from `origin/dev` (`c025e737`) on 2026-12-20, no upstream.
   Never build in the main checkout.
2. It has no `node_modules`, on purpose: nothing heavy runs on TEC-A4D, the owner's workstation.
   Every check runs on TEC-B4A through `dev/scratch/b4a-wip.sh` in the worktree (git ignores
   `dev/scratch/`), which ships the folder as it stands as a dangling commit and runs one job of
   `C:\Users\admin\tools\owlette-b4a` (`tasks.md`, "Where checks run"). The commit gate then stays
   on B4A too: a worktree that cannot run checks locally waits for B4A instead. B4A has the Rust
   toolchain (cargo 1.100.1) and 136 GB free. It was powered off until 2026-12-20 16:04, when it
   was woken over the LAN (memory note `feedback_heavy_tests_on_b4a`); sleep is off on it.
3. Nothing is committed. The owner's standing rule is no commit without his ask; he was asked on
   2026-12-20 whether to commit the plan and each finished wave on the local branch. Until he says
   yes the work sits uncommitted in the worktree, and every B4A run leaves a dangling commit of the
   folder as it stood (its id is the run's first line, and in `C:\Users\admin\tools\owlette-b4a\logs`).
4. These plan files live in the main checkout's `dev/active/swoop-session-tabs/`, which git
   ignores. On the owner's yes: copy the folder into the worktree, `git add -f` it there, and from
   then on copy it across before each commit.
5. Waves 1 to 4 are done (2026-12-20: 16:56, 17:24, 18:08; wave 4 reviewed twice, its fixes in
   on 2026-12-21 at 04:08); the Log in `tasks.md` has what each task found and what each
   review changed. The whole e2e suite, jest, types, lint and `cargo test` ran green on B4A on
   2026-12-21 (05:19; one dashboard spec timed out under load and passed 3 of 3 alone). Left
   before the pull request: the owner's go to commit, push and open one pull request.
   Still to meet: the drops fix in `useSwoopSession.ts` (`claude/swoop-session-drops-6f5259`,
   unpushed) and tridant-io/owlette#743 in `SwoopStage.tsx` and five more files (checks green,
   waiting on the owner's word to merge). Merge `origin/dev` into the branch when each lands, on
   the owner's go (a merge is a commit).
6. After a wave: read every diff (an agent's report is not proof), then on B4A `tsc --noEmit`,
   eslint on the touched files and the whole jest suite (`jest` with no path, about 140 s; wave
   1's agents each ran only their own files and one broke a test file none of them ran), plus
   `cargo clippy` and `cargo test` when `desktop/viewer` changed. Then tick the tasks and write
   the Log. Push, open the pull request and merge only on the owner's go. One pull request for
   the feature.
