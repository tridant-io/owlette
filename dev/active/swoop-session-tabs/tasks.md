# Session tabs in owlette swoop — Tasks
**Progress**: 11/12 complete

Conventions for every task: the build lives in the worktree
`C:\Users\admin\Documents\Git-restored\Owlette-swoop-tabs-wt`, branch `feat/swoop-session-tabs`,
cut from `origin/dev` on 2026-12-20; never work in the main checkout. Several tasks of a wave run
in that folder at once, so touch only the files your task names, and run no git command that
changes anything (no add, commit, stash, checkout, switch, restore, reset, clean): the
orchestrator commits, and only on the owner's go. Read `plan.md` (Behavior, Approach) and
`context.md` (Decisions) before you start; a task that has to contradict a decision there says so
in its report and stops. Where a task says to write something in the Log, put it in your report:
the orchestrator keeps this file. Lowercase UI copy; icons from `lucide-react` only; colors from
theme tokens, never hardcoded; buttons through `button.tsx` variants; no new npm, pip or cargo
package. Read `web/AGENTS.md` first: this Next.js (16.4.6) is not the one you know, and the guide
for anything you use is in `next/dist/docs/`. The worktree has no `node_modules`, and since
2026-12-20 neither has the main checkout; read the docs in
`C:\Users\admin\Documents\Git-restored\Owlette-viewer-edge-wt\web\node_modules\next\dist\docs`
(the same 16.4.6; read only, that folder is another piece of work). Never
restart or stop the Owlette service or the streamer on TEC-A4D, and never edit `agent/src/*.py`
(nothing here needs it). A browser must behave as it does today: `useViewerAppPlatform() === null`
is a browser, and every browser-mode test stays green unchanged. A test comes before the code it
covers. No version bump; changelog lines are task 4.2's. Line numbers are from the main checkout
on 2026-12-20: find the code by the names given if it has moved.

Where checks run: nothing heavy runs on this machine (TEC-A4D, the owner's workstation), so the
worktree has no `node_modules` on purpose and every check goes to TEC-B4A through
`dev/scratch/b4a-wip.sh` in the worktree. It ships the folder as it stands, uncommitted work and
new files included, and runs one job of `C:\Users\admin\tools\owlette-b4a` there (its README has
the modes and caps). In Git Bash, every call setting `W` itself:
- `W=/c/Users/admin/Documents/Git-restored/Owlette-swoop-tabs-wt; bash $W/dev/scratch/b4a-wip.sh $W jest __tests__/lib/swoop/tabs.test.ts`
  (test paths are under `web/`)
- `… $W cmd "cd web && npx eslint lib/swoop/tabs.ts __tests__/lib/swoop/tabs.test.ts"`
- `… $W cmd "cd web && npx tsc --noEmit"`
- `… $W cmd "cd desktop\viewer && cargo test -j 8"`, and `cargo clippy -j 8 -- -D warnings`
  (keep `-j 8`: B4A is shared with other projects)
- `… $W e2e e2e/specs/swoop/tabs.spec.ts`

Give jest whole paths: its patterns match the absolute path, and the folder on B4A is named
`feat-swoop-session-tabs`, so a bare `swoop` runs every test there is. `jest` with no path is the
whole suite: 650 files in about 135 s on B4A. A change to an interface also breaks the fakes of
it in tests you did not write: after changing a shared type or a component's props, grep the
tests for its fakes and run those files too.

One job runs at a time on B4A and the rest wait, up to 30 minutes: start each call with
`run_in_background`, never two at once, and run a call that exits 75 (the lane stayed busy)
again. No argument may hold a double quote. Another task's unfinished file travels with yours: an
error in a file you do not own is not yours to fix; name it in your report. Report run times.
TEC-B4A may also run the app or be swooped into for tests (owner, 2026-12-20: "feel free to use
B4A to test swoop functionality too"). TEC-A4D carries the owner's own session: never join it.

Words: **owlette swoop** or **the app** = the desktop app (`desktop/viewer`); **viewer** = the side
of a session that watches or is in control; **session tab** = one session's tab in an owlette swoop
window; **the tab in front** = the one showing; **main menu** = the machine list at `/swoop`
(`SwoopPicker` in code); **swoop window** = one native window. Never "sidecar" (that is the bundled
macOS streamer), never "client", never "remote control" for swoop.

The handshake between the page and the app. Tasks 1.4, 1.5 and 3.1 build its two ends; change it in
all of them or in none.
- Page to app: the command `swoop_page_state` with `{ tabs: boolean, live: number }`. `tabs` says
  this page shows sessions as tabs and takes `owlette:open-session`. `live` is how many sessions
  closing this window would end. The page calls it when it mounts, whenever `live` changes, and
  after the person cancels the leave question.
- App to page, as DOM events on `window` (the app evaluates a one-line script, as it does for
  `owlette:close` today):
  - `owlette:close` (exists): the window is closing now; every session ends itself.
  - `owlette:close-request` (new): the operating system asked to close the window while
    `live > 0`. The page asks the person. Leave: the page reports `live: 0`, then calls the
    window's `close()`. Cancel: the page reports its real state again.
  - `owlette:open-session` (new): a `CustomEvent` whose `detail` is a session path,
    `/swoop/<site>/<machine>`. The page opens it as a tab, or brings its tab to front. The path
    cannot say "watch only", so the app never hands over a link that carries a query of its own
    (`?view=1`, `display=`): it routes that one as it did before tabs, and the page it loads
    reads the query.
- Either side may be older. A page whose command is refused carries on as today. An app that never
  hears `swoop_page_state` from a window treats that window as today.

## Wave 1: foundations

- [x] **Task 1.1: tab state**
  - Files: `web/lib/swoop/tabs.ts` (new), `web/__tests__/lib/swoop/tabs.test.ts` (new)
  - Do: A pure module: no React, and no DOM beyond `sessionStorage` in the two storage functions.
    Export:
    - `interface SwoopTab { key: string; siteId: string; machineId: string; control: boolean;
      firstDisplay?: FirstDisplay }` (`FirstDisplay` from `@/lib/swoop/pickerDisplays`).
      `firstDisplay` is the display the tab's first connection starts on; it is never stored and
      never in the address.
    - `tabKey(siteId, machineId)`: `${siteId}/${machineId}`.
    - `openTab(tabs, ask)` (`ask` is a tab without its key): the same array when the key is already
      open (an open tab keeps the control mode it was opened with); otherwise a new array with the
      tab at the end.
    - `closeTab(tabs, key, front)` → `{ tabs, front }`: removes the tab. If it was in front, the
      tab that now sits at its index comes to front, else the one before it, else `null` (the main
      menu). Closing a background tab leaves `front` as it is.
    - `interface SwoopTabStatus { phase: 'connecting' | 'connected' | 'ended'; poor: boolean;
      needsYou: boolean }` and `tabNote(status)` for a tab's tooltip: ` · session ended`,
      ` · needs a second factor`, ` · connecting`, ` · poor connection`, or nothing; the first that
      applies, in that order. No status yet reads as connecting.
    - `tabPath(tab)`: `/swoop/<site>/<machine>` with `encodeURIComponent` on both ids, plus
      `?view=1` (`VIEW_PARAM`, same file as `FirstDisplay`) when `control` is false.
    - `tabFromPath(path)` → `{ siteId, machineId } | null`: accepts exactly
      `/swoop/<site>/<machine>`, site `[A-Za-z0-9_-]+`, machine `[A-Za-z0-9_.-]+`, nothing before
      or after (no query, no trailing slash, no `%`). This is the grammar of `label_for` in
      `desktop/viewer/src/windows.rs:217-229`, because the app is who sends these paths.
    - `readStoredTabs()` and `writeStoredTabs(tabs)`: `sessionStorage` key `owlette.swoop.tabs`, a
      JSON array of `{ siteId, machineId, control }` in strip order. Reading checks every entry
      (two non-empty strings and a boolean), drops what does not fit and any repeat, and returns
      `[]` for anything unreadable. Neither ever throws (storage can be refused).
    - `restoreTabs(tabs, stored)`: the stored tabs in their order, then any open tab the store did
      not have; where both hold a key the open tab wins (it may carry `firstDisplay`).
    - `leaveCopy(machines)` → `{ title, description } | null`: null for none. One machine:
      `leave <machine> and close the window?` and `you leave the session. anyone else in it stays
      connected.` (today's strings at `SwoopWindowControls.tsx:160-161`, byte for byte). Several:
      `leave <n> sessions and close the window?` and `you leave every session. anyone else in them
      stays connected.`
  - Done when: `npx jest __tests__/lib/swoop/tabs.test.ts` passes with cases for: opening an open
    key returns the same array; closing the tab in front picks right, then left, then null; closing
    a background tab keeps `front`; `tabPath` and `tabFromPath` round-trip `default_site/TEC-B4A`
    and a machine id with a dot; `tabFromPath` refuses `/swoop`, `/swoop/a`, `/swoop/a/b/verify`,
    `/swoop/a/b?view=1`, `//host/swoop/a/b` and `/swoop/a/b%2Fc`; stored garbage, a refused
    storage and repeats; the order `restoreTabs` gives; both `leaveCopy` forms; every `tabNote`.
    eslint and tsc clean.

- [x] **Task 1.2: `active` through the session core**
  - Files: `web/hooks/useSwoopSession.ts`, `web/lib/swoop/features.ts`, `web/lib/swoop/input.ts`,
    `web/lib/swoop/clipboard.ts`, `web/lib/swoop/audio.ts`, `web/lib/swoop/displays.ts`,
    `web/lib/swoop/barPosition.ts`, and their tests: `web/__tests__/hooks/useSwoopSession.test.tsx`
    and `input`, `clipboard`, `audio`, `displays`, `barPosition` under `web/__tests__/lib/swoop/`
    (create one only where none exists).
  - Do: Several sessions will be mounted in one page with one in front (`plan.md`, Approach). Today
    every session assumes it owns the page. Give the session one flag and make each page-global
    thing follow it.
    1. `useSwoopSession(siteId, machineId, options)` (`:394-397`) takes two more options:
       `active?: boolean` (default true) and `firstDisplay?: FirstDisplay | null` (default
       undefined). Keep `active` in a ref the session's closures read, with a set of listeners, and
       put two members on `SwoopSession` (`features.ts:57`): `isActive(): boolean` and
       `onActive(listener: (active: boolean) => void): SwoopDetach`. Every session object the hook
       builds for this mount shares them. A change of the option calls the listeners once.
    2. Watchdogs (`useSwoopSession.ts:1326-1572`). `visibleLink()` (`:1326`) also needs
       `isActive()`. The re-baseline that runs on `visibilitychange` (`:1352`) runs on a change of
       `active` too, both ways. The first-picture watchdog (`FIRST_PICTURE_MS`) counts only while
       active: a session that connects in the background must not end as "no picture showed".
       Nothing here may end, replace or report a session for what happened while it was behind.
    3. Coming to front: after the re-baseline, if the picture has not moved within
       `REATTACH_GRACE_MS`, reload the element once (`reattachPicture`) without calling
       `reportStall` and without spending `STALL_RECOVERY_CAP`. If it still does not move, the
       normal stall path takes over from there. Why: a browser may stop decoding a video it is not
       showing, and a tab switch must not look like a frozen picture to the server or use up the
       recovery budget.
    4. `firstDisplay`. `displays.ts` takes the display to start on from the address and strips it
       there (`takeFirstDisplay`, `:67-75`). Add `readonly firstDisplay?: FirstDisplay | null` to
       `SwoopSession`; `attach` uses it when it is not `undefined` and leaves the address alone,
       else it reads the address as today. The hook hands the option to the first session of the
       mount only; a reconnect gets `null`.
    5. `input.ts`. The Mac app's key slot `window.__owletteNativeKey` (`:56`, set at `:736`,
       cleared at `:866`) is one per page: hold it only while active (set on attach when active and
       on becoming active; clear it, if it is still this session's, on becoming inactive and on
       detach). On becoming inactive call `releaseAll()` and leave pointer lock if this stage holds
       it. Listeners bound to the stage need nothing: a stage behind is `inert`.
    6. `clipboard.ts`. What the machine copies is written to the local clipboard at `:344`. While
       inactive, drop it: no write, and nothing held for later (so no "the machine copied
       something" notice from a tab behind). The other direction is already tied to the stage.
    7. `audio.ts` (`:62-117`). While inactive the element is muted and the machine is told to stop
       sending sound, with the same message `toggle` sends for a mute. On becoming active a session
       the person had playing plays again and tells the machine; if the browser refuses the unmute
       it shows muted, as `toggle` does today. The person's choice survives the time behind.
    8. `barPosition.ts`. Export `setBarHeld(held: boolean)`: while held, `mark()` (`:84-91`) puts
       the bar on top whatever the choice, and listeners hear of it when that moves the bar. The
       tabs host holds the bar while the main menu is in front, which has no side layout. Not held
       by default.
  - Done when: new tests pass for each point. In `useSwoopSession.test.tsx`: an inactive session
    with a frozen picture reports no stall and stays up; becoming active re-baselines; a session
    that connects while inactive does not end with the no-picture reason; coming to front with a
    still picture reloads the element once, reports nothing and leaves the recovery cap untouched;
    `firstDisplay` reaches the first session only. In the lib tests: with two sessions attached the
    key slot belongs to the active one and moves when they swap; held keys are released on going
    inactive; a machine copy while inactive writes nothing and holds nothing; sound mutes and
    resumes, with the messages to the machine; a given `firstDisplay` leaves the address untouched
    and `undefined` reads it as before; `setBarHeld` forces top and gives it back. Every existing
    test in these files passes unchanged (`active` defaults to true). eslint and tsc clean.
  - Depends on: nothing in this plan. Start from `dev` after the swoop drops fix has merged, or
    rebase onto it when it does: it changes `useSwoopSession.ts`.

- [x] **Task 1.3: the fold rule**
  - Files: `web/hooks/useSwoopBarFold.ts` (new), `web/__tests__/hooks/useSwoopBarFold.test.tsx` (new)
  - Do: One fold level for the whole window, from the window's size and the number of tabs, never
    from the tab in front. Export:
    - `type SwoopBarFold = 0 | 1 | 2`: 0 everything in the bar; 1 the session controls in the "…"
      menu; 2 the people pills as a count too. Past 2 the tab strip scrolls by itself.
    - a pure `swoopBarFold({ length, tabs, mac, side })` → `{ fold, menuInBar }`. `length` is the
      bar's long side in px (the window's width for a top bar, its height for a side bar), `tabs`
      the number of tabs, `mac` whether the traffic lights sit in the bar, `side` whether the bar
      is on a side.
    - Top bar, the budget the owner confirmed in the prototype: `need(w) = tabs*w +
      max(0, tabs-1)*4`; `room = length - 48 - (mac ? 70 : 134)` (the bar's padding and gaps, then
      the traffic lights' room or the three window buttons); fold 0 when
      `room - 36 - 170 - (CONTROLS*36 - 4) >= need(112)`; fold 1 when
      `room - 36 - 170 - 32 >= need(96)`; else 2. 36 is the `+`, 170 the room kept for people and
      badges, 32 the "…" button, 112 a tab that still reads, 96 the least a tab gets. `CONTROLS` is
      the most controls a bar shows, fixed so the fold is the same for every tab: count them in
      `SwoopToolbar.tsx:574-667` plus the children the session page passes in, name them in a
      comment, and use your count (9 is expected). `menuInBar` (the main menu's site picker and
      filter stay in the bar) when `room - 124 - 334 >= need(112)`: 124 is the `new session` chip,
      334 the site picker with the filter.
    - Side bar: the same sums on the bar's height. It holds no window buttons and no traffic
      lights (they sit in the strip above it; `SwoopToolbar.tsx:686-688` pads the bar under them
      by 44 px on a Mac's left bar and 36 px on a Windows or Linux right bar), and its own padding
      is `py-3`. Derive `room` from those and name each constant. `menuInBar` does not apply (the
      main menu is never on a side): return true.
    - A `length` of 0 (not measured yet, and on the server) gives fold 0 and `menuInBar` true.
    - the hook `useSwoopBarFold({ tabs, platform, position })` → `{ fold, menuInBar }`: reads
      `window.innerWidth` and `innerHeight` through `useSyncExternalStore` with a `resize`
      subscription (server snapshot 0); treats the bar as on a side only when `position`
      (`SwoopBarPosition`, `@/lib/swoop/barPosition`) is not `top` and the window is at least
      768 px wide, as the `bar-side` variants do; and returns fold 2 with `menuInBar` false when
      `useSwoopCompactBar()` is true (a phone or a touch screen keeps today's compact bar).
  - Done when: `npx jest __tests__/hooks/useSwoopBarFold.test.tsx` passes with a table of tab
    counts 0 to 8 by widths 700 to 2000, on a Mac and not; the fold never falls as tabs are added
    or the window narrows; each top-bar threshold one px either side; a side bar at heights 600 to
    1400; `length` 0; the hook following a `resize`; compact winning. eslint and tsc clean.

- [x] **Task 1.4: the app's half**
  - Files: `desktop/viewer/build.rs`, `desktop/viewer/capabilities/owlette-pages.json`,
    `desktop/viewer/src/lib.rs`, `desktop/viewer/src/windows.rs`,
    `desktop/viewer/src/page_state.rs` (new)
  - Do: The app's end of the handshake at the top of this file, in three parts.
    1. **The command.** New module `page_state.rs`: a managed `PageStates` (a
       `Mutex<HashMap<String, PageState>>` keyed by window label, `PageState { tabs: bool,
       live: u32, asked: bool }`) and the command `swoop_page_state(window: tauri::WebviewWindow,
       states: tauri::State<PageStates>, tabs: bool, live: u32)`, which stores the two values for
       the calling window and clears `asked`. Register it in `lib.rs:60-112` (`.manage(...)`,
       `.invoke_handler(tauri::generate_handler![...])`). A page on owlette.app is a remote origin,
       and tauri refuses a remote origin any app command that no ACL entry allows
       (`tauri-2.12.5/src/webview/mod.rs:2077-2083`), so declare the command in `build.rs` through
       `tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new()
       .commands(&["swoop_page_state"]))` (`tauri-build-2.7.4/src/acl.rs:58-63`; read the generated
       permission's id from the build output, `allow-swoop-page-state` is expected) and add that id
       to `capabilities/owlette-pages.json`. Update that file's description and the comment at
       `lib.rs:47-50`, which both say the page may do nothing else. The pinned list in the test at
       `lib.rs:224-234` gets the new id; the debug build's dev-server capability copies the file,
       so its test follows.
    2. **Ask before a close.** In `on_window_event` (`lib.rs:168-198`), ahead of today's
       handshake: when the window is not in `Ending`, its page state has `live > 0` and `asked` is
       false, prevent the close, set `asked`, and evaluate
       `window.dispatchEvent(new Event('owlette:close-request'))` on its webview. Nothing more: no
       timer and no dialog of the app's own (`context.md`, decision 16). In every other case (no
       state, `live` 0, or `asked` already true, which is the person asking a second time) today's
       handshake runs unchanged. Put the decision in a pure function, `close_step(state) ->
       CloseStep { Ask, End }`, so it has unit tests. Drop a window's entry on
       `WindowEvent::Destroyed`, and whenever its page loads a new document: `on_page_load` with
       `PageLoadEvent::Started` on the builder in `windows.rs` `build()` (`:238-286`). `Started` is
       WebView2's `ContentLoading` (`wry-0.57.0/src/webview2/mod.rs:714-720`) and WebKit's
       navigation commit, neither of which a `history.replaceState` raises; confirm that in the wry
       source before you rely on it, because the page rewrites its address on every tab switch.
    3. **A link as a tab.** Today `open()` navigates main, or opens a `swoop-*` window, for a
       session link (`windows.rs:88-127`), and `open_session` navigates a `swoop-*` window that has
       wandered off its session (`:152-157`). A navigation reloads the page and ends every tab in
       it. New rule: wherever that code would `navigate` a window, or open a new window because
       main is busy, and the target window's page state says `tabs` and its current address is on
       the link's origin, hand the session to the page instead and raise the window: evaluate
       `window.dispatchEvent(new CustomEvent('owlette:open-session',{detail:<path>}))` with the
       path as a JSON string (`serde_json::to_string`; it is `session_of`'s `page`, which
       `label_for` has already held to `[A-Za-z0-9_./-]`). Add `Route::TabInMain { page }` and give
       `route()` what it needs (whether main's page takes tabs, and the two origins) so it stays a
       pure function with tests. Unchanged: a session whose own `swoop-*` window is on it is only
       raised; main on that very session is only raised; `new_window_requested` (`:314-330`) still
       gives the main menu's "new window" its own window; a link on another origin, or to a page
       that has not said `tabs`, routes as today.
    - cmd+Q is out of scope (`plan.md`). Do find out what it does today, from tao's macOS app
      delegate and tauri's `RunEvent` in the cargo registry, and write two lines about it in the
      Log for task 5.1.
  - Done when: `cargo clippy -- -D warnings` and `cargo test` pass in `desktop/viewer` on TEC-B4A
    with new tests for: `close_step` (no state, live 0, live 2 not asked, live 2 asked); a report
    clearing `asked`; `route()` for a main that takes tabs (another session → `TabInMain`, the
    same session → `RaiseMain`, a link on another origin → today's answer, an open `swoop-*`
    window → `SessionWindow`) and for a main that never reported (every existing case unchanged);
    the two event scripts, with the session path embedded as a JSON string; the capability lists.
    `cargo build` succeeds, which proves the generated permission id matches the capability file.
    The existing tests pass with no change other than the permission list.

- [x] **Task 1.5: the page's half of the handshake**
  - Files: `web/lib/swoop/viewerWindow.ts`, `web/__tests__/lib/swoop/viewerWindow.test.ts`
  - Do: The page's end of the handshake at the top of this file. Add:
    - `reportViewerPageState(state: { tabs: boolean; live: number }): Promise<boolean>`: calls
      `window.__TAURI__.core.invoke('swoop_page_state', state)` (add `core` to the `TauriGlobal`
      type at `:25`). Resolves true when the app took it; false with no bridge, no `invoke`, or a
      rejection (an app older than the command refuses it). It never throws and never rejects.
    - `closeViewerWindowConfirmed(tabs: boolean): Promise<boolean>`: awaits
      `reportViewerPageState({ tabs, live: 0 })`, whatever it resolves to, then
      `closeViewerWindow()`. The report tells a new app not to ask again; an old app refuses it and
      closes as it always did.
    - `onViewerCloseRequest(handler)` and `onViewerOpenSession(handler: (path: string) => void)`:
      listen on `window` for `owlette:close-request` and for `owlette:open-session` (a
      `CustomEvent`; pass `detail` on only when it is a string) and return the function that stops
      listening. Export the two event names as constants.
    - Bring the file's opening comment (`:1-10`) up to date: a window holds session tabs.
  - Done when: jest, with the fake `window.__TAURI__` this test file already uses: the command's
    name and payload; true, false and never-throws across the four cases; report-then-close in
    that order, with the close still made after a refused report; the listeners firing and
    stopping; a `detail` that is not a string ignored. Existing tests unchanged. eslint, tsc clean.

## Wave 2: the pieces

- [x] **Task 2.1: `SwoopSessionView`**
  - Files: `web/components/swoop/SwoopSessionView.tsx` (new),
    `web/app/swoop/[siteId]/[machineId]/page.tsx`, `web/components/swoop/SwoopStage.tsx`,
    `web/lib/swoop/viewerWindow.ts` (only to delete what loses its last caller), tests:
    `web/__tests__/components/SwoopSessionView.test.tsx` (new),
    `web/__tests__/app/swoop-viewer-ended.test.tsx`, `web/__tests__/components/SwoopStage.test.tsx`,
    and any other test that renders the session page.
  - Do: Move the session page's body into a component the tabs host can mount once per tab.
    1. `SwoopSessionView({ siteId, machineId, control, active = true, firstDisplay })` holds
       everything `page.tsx` does today from `useSwoopSession` down to the `<main>` and the step-up
       dialog. `page.tsx` keeps reading `params` and `searchParams` and renders
       `<SwoopSessionView siteId machineId control />`. In a browser nothing changes.
    2. `active` and `firstDisplay` go to `useSwoopSession` (task 1.2). `active` also gates the
       page-global effects in the view: the window `resize` listener that calls
       `applyBarPosition` and the video `resize` listener that calls `setPictureAspect` run only
       while active, and on becoming active the view calls `setPictureAspect` with the video's
       size, if it has one, then `applyBarPosition()`, in a layout effect (as `SwoopBarMark` does
       for a route); the effect that leaves pointer lock and fullscreen when the session
       disconnects runs only while active; the step-up dialog opens only while active
       (`open={active && stepUp.required}`).
    3. In the app an ended session stays. Delete the 800 ms return (`ENDED_RETURN_MS`,
       `page.tsx:55, 125-133`): it never ran in a browser, and in the app the session now stays as
       a tab, in the main window and in a session's own window alike (`context.md`, decision 10).
       The one end that does not stay is the person's own (`end session`, or the tab's ✕): task
       3.1 closes that tab. Nothing for it here.
       If `isSessionWindow` or `currentViewerWindowLabel` lose their last caller, delete them and
       their tests.
    4. `SwoopStage` takes `active?: boolean` (default true): it takes focus on `connected`
       (`:260-262`) only while active, and also when it becomes active while connected. In the app
       the settled notice no longer links "back to machines" (`:409`); a browser keeps "back to
       dashboard". Change no other copy.
  - Done when: jest: the view renders what the page rendered (move the page's tests to the view
    where they test the body); `active={false}` opens no step-up dialog, calls neither
    `applyBarPosition` nor `setPictureAspect`, and leaves fullscreen alone when its session ends;
    becoming active sets the aspect and focuses a connected stage; in the app an ended session
    neither navigates nor closes the window (rewrite `swoop-viewer-ended.test.tsx:139-172, 224-265,
    316-325` to say so) and the stage shows no "back to machines" (`SwoopStage.test.tsx:431-439`);
    browser-mode tests unchanged. eslint, tsc clean.
  - Depends on: Task 1.2. Start after tridant-io/owlette#743 has merged, or rebase onto it when it
    does: it changes `SwoopStage.tsx`.

- [x] **Task 2.2: the tab strip, the bar's lead and fold**
  - Files: `web/components/swoop/SwoopTabStrip.tsx` (new), `web/components/swoop/SwoopToolbar.tsx`,
    `web/components/swoop/SwoopWindowControls.tsx`, tests:
    `web/__tests__/components/SwoopTabStrip.test.tsx` (new),
    `web/__tests__/components/SwoopToolbar.test.tsx`,
    `web/__tests__/components/SwoopWindowControls.test.tsx`
  - Do:
    1. **`SwoopTabStrip`**, props `tabs: readonly { key: string; machineId: string;
       status?: SwoopTabStatus }[]`, `front: string | null` (null: the main menu is in front),
       `onSelect(key)`, `onClose(key)`, `onMenu()`. A `<nav aria-label="sessions">` holding a
       scrolling row of tabs, then the `+`.
       The look and the behavior are the prototype the owner approved (2026-12-20). Where the
       prototype and the app's own conventions differ, the app's win; they are named below.
       - A tab is a box (`relative`, 32 px high, `rounded-md`) holding two sibling buttons, never
         one inside the other. The app already has this shape, a row with action chips riding
         over its right edge: read `web/app/hoot/components/HootChatView.tsx:1590-1700` and its
         reasons first, and follow it.
       - The tab's own button fills the box (`h-full min-w-0 flex-1`, `gap-1.5`, `px-2.5`,
         `text-sm font-medium`): a 14 px status icon when there is one, then the machine's name,
         truncated. `title` is the name plus `tabNote(status)`, as the bar's machine name has
         `title={machineId}` today. `aria-current="page"` on the tab in front, as the app's other
         navs mark theirs (`PageHeader.tsx:596`, `app/admin/layout.tsx:314`).
         `data-testid="session-tab"`, `data-key` and `data-phase` on the box. A press on the tab in
         front does nothing. A middle click on a tab (`onAuxClick`, `button === 1`) closes it.
       - The status icon: `Loader2`, spinning, while the phase is `connecting` or there is no
         status yet; `TriangleAlert` in `text-warning` when connected and `poor` or `needsYou`;
         `PowerOff` when `ended`. A healthy connected tab has none.
       - Tone: the tab in front wears the bar's pressed fill, `bg-accent text-accent-foreground`
         (what a `ghost` button in the bar wears when `aria-pressed`, `button.tsx`), and takes no
         sweep. The others are `text-muted-foreground` and sweep on hover and on keyboard focus
         with `btn-sweep`, as rows do across the app. An ended tab's label stays muted even in
         front. No `hover:bg-*` anywhere: the sweep is the app's hover feedback, and source guards
         in the tests refuse the other. Theme tokens only.
       - Its ✕: a 20 px chip over the tab's right edge (`absolute`, 6 px in, centered; hoot's row
         chips are this size, `CONVERSATION_CHIP`) with a 12 px `X`. It shows while the tab is in
         front, hovered, or the chip itself holds keyboard focus, and is `pointer-events-none`
         while hidden; the label keeps 28 px of right padding while it shows, so the name never
         runs under it. On a live tab: `<Button variant="row-destructive">`, `aria-label`
         `end session on <machine>`, tooltip `end session`. On an ended tab (`phase === 'ended'`):
         `variant="row"`, `aria-label` `close <machine>`, tooltip `close tab`. Tooltips through
         `BarTooltip`, like every control of the bar; make sure it also renders in the main
         menu's bar. A press on the ✕ never selects the tab.
       - Sizes: a tab is `flex: 0 1 190px` with `min-width: 96px`; 4 px between tabs. The row
         scrolls sideways with no scrollbar when the tabs no longer fit, with a 28 px fade (a CSS
         mask) at whichever end is cut (`scrollLeft > 1` cuts the start,
         `scrollLeft + clientWidth < scrollWidth - 1` the end). A mouse wheel over the row scrolls
         it sideways, unless shift is held. The tab in front is scrolled into view when `front`
         or the number of tabs changes, and when the row is resized (`ResizeObserver`).
       - After the tabs: when `front` is null, a chip that is not a button (the main menu is
         where the person is): the `Plus` icon (16 px) and `new session`, in the front tab's tone,
         `aria-current="page"`, `shrink-0`, inside `SwoopVersionTooltip` so the app's version stays
         one hover away once the mark is gone. Otherwise
         `<Button variant="ghost" size="icon-sm" aria-label="new session">` with `Plus`, in a
         `BarTooltip` labeled `new session`, calling `onMenu`.
       - The bar is the window's drag surface and a press on a button never drags (`dragRegion`,
         `SwoopWindowControls.tsx:38-44`), so tabs need nothing for that.
       - On a side bar the strip runs down the bar (`context.md`, decision 12): a column, each
         tab's name vertical with the classes the machine name uses there (`VERTICAL`,
         `SwoopToolbar.tsx:143`; export it), the ✕ under the name, scrolling and fading top to
         bottom. Use the `md:bar-side:` variants, not a prop, so the strip always agrees with the
         bar around it.
    2. **`SwoopToolbar`**, two new props. `lead?: React.ReactNode`: when given it replaces the
       back arrow and the machine-name span (`:699-718`); without it the bar renders as today.
       The lead may shrink (`min-w-0`) and does not grow. With a lead the bar's children do not
       fade in (the `platform && '[&>*]:motion-safe:animate-in …'` line, `:681`): the strip is
       the same from tab to tab and must not blink when a tab opens.
       `fold?: SwoopBarFold` (`web/hooks/useSwoopBarFold.ts`, default 0): the controls go into the
       `session controls` popover when `compact || fold >= 1` (`:746-777`), and `ViewerPills` gets
       `compact={compact || fold >= 2}` (`:721`). Export the poor-connection test `badgeFor` uses
       (`:127-134`) as `connectionIsPoor(stats)` and have `badgeFor` call it.
    3. **`SwoopWindowControls.tsx`**. Lift the leave dialog (`:151-180`) into an exported
       `SwoopLeaveDialog({ machines, onCancel, onLeave })`, open while `machines` is a non-empty
       list, its words from `leaveCopy` (`web/lib/swoop/tabs.ts`); `SwoopWindowControls` uses it
       for its own `leaving`, so one machine reads exactly as today. Add and export
       `SwoopWindowCloseContext`, a context holding `(() => void) | null`, null by default: when it
       holds a function the close button calls it and shows no dialog of its own (the tabs host
       asks for the whole window).
  - Done when: jest: the strip renders tabs in order with the right `aria-current`, labels,
    titles and status icons for connecting, poor, ended and healthy tabs; presses call `onSelect`,
    `onClose`, `onMenu`; a middle click closes; a press on the tab in front calls nothing; the
    chip takes the `+`'s place on the main menu; no `hover:bg-` in the new file; the bar with
    `lead` shows it and no back link, and without
    `lead` is as today (`SwoopToolbar.test.tsx:741-746` stays as it is); `fold` 1 puts the controls
    in the popover with the pills still out, `fold` 2 folds the pills too, and a phone is compact
    at `fold` 0 (`:93-118` stays as it is); `connectionIsPoor` at its thresholds; the dialog's two
    wordings; the close button calling the context's function instead of asking;
    `SwoopWindowControls.test.tsx:113, 244` and `SwoopToolbar.test.tsx:784-845` passing unchanged.
    eslint, tsc clean.
  - Depends on: Task 1.1 (`SwoopTabStatus`, `tabNote`, `leaveCopy`), Task 1.3 (`SwoopBarFold`).

- [x] **Task 2.3: the main menu under the tab strip**
  - Files: `web/components/swoop/SwoopPicker.tsx`, `web/__tests__/components/SwoopPicker.test.tsx`
  - Do: The picker becomes the app's main menu under the tab strip. Four new props, all optional
    and none used in a browser:
    - `lead?: React.ReactNode`, the tab strip. With it the Mac's top bar (`:221-233`) is the
      traffic lights' room, the lead, then the site picker and the filter; the Windows and Linux
      header row (`:244-276`) starts with the lead in place of the mark (`swoop-picker-mark`, the
      logo and lockup), then the site picker, the filter and the window controls. The lead takes
      the room that is left (`min-w-0 flex-1`), so tabs shrink before the site picker does.
      With `lead` the bar is the session bar on both systems, so it holds still and keeps its
      color when a tab and the main menu swap: the box `SwoopToolbar` gives its top bar (48 px
      high, `bg-card`, the inset bottom border, the same padding and gap; read them off
      `SwoopToolbar.tsx:670-689`), on the Mac too, whose top bar wears the page's tone today.
      Without `lead` both bars render as today.
    - `openKeys?: ReadonlySet<string>`: the keys (`tabKey(siteId, machineId)`,
      `web/lib/swoop/tabs.ts`) of the machines that have a session tab. A ready card whose
      machine is in it says `open in a tab` on its last line in place of its displays, in
      `text-primary` (the prototype's card); every other card is as today.
    - `menuInBar?: boolean` (default true): when false the site picker and the filter leave the
      bar and sit in one row at the top of the page body, above the grid, with the same components
      and test ids; the bar keeps only the lead and the window controls.
    - `onOpen?: (ask: { siteId: string; machineId: string; control: boolean;
      firstDisplay?: FirstDisplay }) => void`: when given, a card's open calls it (`control` is
      `!ask.view`, `firstDisplay` is `ask.display`) instead of navigating. Remove `openSwoopHere`,
      its `router.push` (`:145-148`) and the `useRouter` it needed: in the app the host always
      passes `onOpen`, and without it a card opens a window as it does in a browser
      (`openSwoopWindow`). "open in new window" on a card (`onOpenNewWindow`, `:190`) stays.
  - Done when: jest: with `lead` the bar shows it and no mark, on a Mac and on Windows, in the
    session bar's tone on both; without it the bars are as today; a card whose machine is in
    `openKeys` says `open in a tab` and the others do not; `menuInBar={false}` moves the site
    picker and the filter into the page;
    `onOpen` gets the site, machine, control and display (rewrite `SwoopPicker.test.tsx:563-571,
    590-660`, which assert `router.push`), and a view-only ask passes `control: false`; a browser
    render is unchanged. eslint, tsc clean.

## Wave 3: wiring

- [x] **Task 3.1: the tabs host**
  - Files: `web/components/swoop/SwoopTabsHost.tsx` (new), `web/app/swoop/layout.tsx`,
    `web/app/swoop/page.tsx`, `web/app/swoop/[siteId]/[machineId]/page.tsx`,
    `web/components/swoop/SwoopSessionView.tsx`, tests:
    `web/__tests__/components/SwoopTabsHost.test.tsx` (new),
    `web/__tests__/components/SwoopSessionView.test.tsx`, and a test for each of the two pages
    beside the existing ones in `web/__tests__/app/`.
  - Do: Wire the pieces. In a browser (`useViewerAppPlatform() === null`) nothing below applies:
    the host renders `children`, `/swoop` renders `<SwoopPicker />`, the session page renders
    `<SwoopSessionView>`. The answer is the request's, the same on the server and in hydration
    (`hooks/useViewerAppPlatform.ts`), so no page ever renders one body and then the other.
    What waves 1 and 2 built, to read before writing anything: `web/lib/swoop/tabs.ts`;
    `web/lib/swoop/viewerWindow.ts` (`reportViewerPageState`, `closeViewerWindowConfirmed`,
    `onViewerCloseRequest`, `onViewerOpenSession`); `useSwoopBarFold`; `setBarHeld` in
    `barPosition.ts`; `SwoopSessionView` (`active`, `firstDisplay`); `SwoopTabStrip` and
    `SwoopStripTab`; `SwoopToolbar`'s `lead`, `fold` and `connectionIsPoor`; `SwoopLeaveDialog`
    and `SwoopWindowCloseContext`; `SwoopPicker`'s `lead`, `openKeys`, `menuInBar`, `onOpen` and
    its `SwoopOpenAsk`.
    1. **Layout.** `web/app/swoop/layout.tsx` stays a server component and wraps its children in
       `<SwoopTabsHost>`.
    2. **State**, in the app: `tabs`, `front` (`string | null`, null is the main menu), a status
       per key, and `routed` (a route marker is mounted). All changes go through the pure
       functions of `web/lib/swoop/tabs.ts`.
       `routed` starts true where `usePathname()` is exactly `/swoop`, so the main menu is in
       the server's HTML and in the first paint, as it is today. That initializer is the host's
       one read of the address (`context.md`, decision 5): nothing else may call `usePathname`
       or `useSearchParams`, and nothing may react to the address changing. A session address
       starts unrouted, since its tab needs `control` and the first display, which only the
       marker has; that window shows the page's ground until it hydrates.
    3. **Markers.** Export `SwoopTabRoute({ siteId, machineId, control, firstDisplay })` and
       `SwoopMenuRoute()`. Both render nothing and reach the host through a context. On mount
       `SwoopTabRoute` opens its tab, or finds the open one, and puts it in front;
       `SwoopMenuRoute` puts the main menu in front; each sets `routed` while it is mounted
       (count the mounted markers: one may mount before the other unmounts). A marker acts once
       for the machine and mode it names. A re-render of the host or of the marker must never
       act again: the session page stays mounted for the life of the document, and its marker
       would otherwise reopen a tab the person closed. So what the markers call is stable (a
       `useCallback` with no changing deps, or a dispatch), and the first display is read at
       that moment, not held as an effect dependency. In
       the app `web/app/swoop/page.tsx` renders `<SwoopMenuRoute />`, and the session page renders
       `<SwoopTabRoute>` with `control` from `VIEW_PARAM` as today and `firstDisplay` from
       `parseFirstDisplay` of `searchParams[FIRST_DISPLAY_PARAM]`
       (`web/lib/swoop/pickerDisplays.ts`). The host never reads the address itself (`context.md`,
       decision 5).
    4. **What the host renders** while `routed`: `children`, then one fixed full-window layer
       above the session layout's own box and below the dialogs' portal, holding the main menu
       when `front` is null (in a box that scrolls: `<SwoopPicker lead={strip}
       menuInBar={menuInBar} onOpen={open} openKeys={…} />`, `openKeys` being the keys of the
       open tabs, mounted only while in front) and one box per tab
       (`absolute inset-0 overflow-hidden`, keyed by the tab's key) with `<SwoopSessionView …
       active={key === front} lead={strip} fold={fold} onStatus={…} />`. A box that is not in
       front gets `inert` and `visibility: hidden`, never `display: none` (decision 9), on the
       box itself: the strip in each bar tells a hidden copy by the `visibility` it inherits.
       While not `routed` (the verify page, say) the host renders `children` only. For the e2e
       of task 4.1: each tab's box is `data-testid="session-view"` with `data-key` and
       `data-front` (`true` or `false`), and the main menu's box is `data-testid="main-menu"`.
    5. **The strip and the fold.** One `<SwoopTabStrip>` element from `tabs`, the statuses and
       `front` (its `tabs` are `SwoopStripTab`s), built with `useMemo` so a view re-renders for
       its own reasons only, and passed as `lead` to every bar. Each bar draws its own copy,
       and the copies already share where the row is scrolled to; the host does nothing for
       that. `useSwoopBarFold({ tabs: tabs.length, platform, position })` once, `position` from
       `useSyncExternalStore(subscribeBarPosition, currentBarPosition, …)` as the session view
       reads it; `fold` goes to every view and `menuInBar` to the main menu. Call
       `setBarHeld(routed && front === null)` in a layout effect (task 1.2), and let go on
       unmount: a view's own layout effect runs first and sets the picture's shape, then the
       host lets the bar go. Not while unrouted: a session address has no main menu drawn
       before its marker acts, and the boot script's mark must stand until the tab is there.
    6. **`SwoopSessionView`** gains `lead` and `fold`, passed to its `SwoopToolbar`, and
       `onStatus(status: SwoopTabStatus)`, called from an effect when it changes: `phase` is
       `ended` when `(state === 'ended' || state === 'error') && retryIn === null`, `connected`
       when `state === 'connected'`, else `connecting` (a countdown to a reconnect is connecting);
       `poor` is `connectionIsPoor(stats)` (task 2.2) while connected; `needsYou` is
       `stepUp.required`. It also gains `onClose?: () => void` and a handle on its `ref`
       (`useImperativeHandle`; `ref` is a plain prop in React 19) with one member, `end()`, the
       hook's own `end`. With `onClose` the bar's `end session` calls it instead of `end`:
       closing is the host's, below.
    7. **Actions.** Open (the main menu's `onOpen`, a marker, or `owlette:open-session` through
       `onViewerOpenSession` and `tabFromPath`, with control): `openTab`, then front. Select:
       front. Close, one function for the tab's ✕, a middle click and the bar's `end session`
       (the view's `onClose`), as in the prototype: first the view's `end()` through its handle,
       then `closeTab`. `end()` is the person's own end: it forgets the continuity token and
       tells the server `closed`, as the bar's button does today, where an unmount alone would
       say `unmounted` and keep the token; on a session that is already over it does nothing.
       The view then unmounts. So a tab stays behind as ended only when something other than
       the person ended its session: the machine, a kick, a refusal, a failure. `+`: front
       null. Before the front changes, leave fullscreen and pointer lock if the document holds
       them. None of these navigates.
    8. **The address.** After every change of `front`, in an effect:
       `window.history.replaceState(null, '', tabPath(tab))`, or `'/swoop'` for the main menu, and
       only when it differs from the current path and query (`04-linking-and-navigating.md`,
       "Native History API").
    9. **Reload.** In an effect after mount, `restoreTabs(tabs, readStoredTabs())`; after every
       change, `writeStoredTabs` with the tabs whose phase is not `ended`. A marker's tab stays in
       front through the restore: a marker's effect runs before the host's (a child's effects
       run first), so restore with a functional update over the tabs as they then are. Never
       write the store before the restore has read it: the first write would otherwise hold
       only the marker's tab, and under React's strict mode, which runs mount effects twice,
       the second read would find that. A `restored` state set together with the restore, and
       a write that waits for it, does both.
    10. **Closing the window.** The live tabs are those whose phase is not `ended`. Report
        `reportViewerPageState({ tabs: true, live })` on mount and whenever the count changes.
        Provide `SwoopWindowCloseContext` with a function that opens `SwoopLeaveDialog` with the
        live machines' names, or closes at once when there are none; `onViewerCloseRequest` calls
        the same function. Leave: `closeViewerWindowConfirmed(true)`. Cancel: report the real
        state again. One dialog for the window, rendered by the host.
  - Done when: jest for the host, with `SwoopSessionView` and `SwoopPicker` mocked: opening three
    machines mounts three views with one active; selecting swaps `active` and `inert` and writes
    the address with `replaceState`, and the router's `push` and `replace` are never called;
    opening an open machine only brings it to front; closing follows right, left, main menu,
    calls that view's `end()` before it unmounts and unmounts that view alone, from the ✕ and
    from the view's `onClose` alike; the main menu is mounted only while in front and gets
    `onOpen`, `lead`, `menuInBar` and `openKeys`; statuses reach the strip; a reload restores
    stored tabs behind the marker's tab, and ended tabs are not stored; `owlette:open-session` opens a tab and a malformed
    path is ignored; the page state is reported on mount and on each change of the live count; the
    close function asks with one name, then with a count, and closes at once with none; cancel
    reports again; leave reports zero and then closes; `setBarHeld` follows the main menu; in a
    browser the host renders its children and reports nothing; a marker acts once (re-render the
    host and the marker after its tab was closed: the tab stays closed); a view whose props did
    not change does not render again when another tab's status changes; at `/swoop` the main
    menu is in the first render, before any effect (render to a string and find it), and at a session address
    the first render holds only `children`; the store is not written before it is read. The two
    pages: a marker in the app, today's body in a browser. eslint and tsc clean, and the whole
    jest suite passes on TEC-B4A.
  - Depends on: every task in waves 1 and 2.

## Wave 4: tests and paper

- [x] **Task 4.1: e2e for tabs**
  - Files: `web/e2e/helpers/swoopHost.ts`, `web/e2e/specs/swoop/tabs.spec.ts` (new),
    `web/e2e/specs/swoop/picker.spec.ts`, `web/e2e/specs/swoop/viewer-app.spec.ts`, and where
    tabs changed what they assert `web/e2e/specs/swoop/session.spec.ts`,
    `web/e2e/specs/swoop/menu-app-icon.spec.ts` and `web/e2e/specs/auth/app-link.spec.ts`;
    `web/e2e/COVERAGE.md`; and `web/hooks/useSwoopBarFold.ts` with its test, only to correct a
    width the spec measured
  - Do:
    1. `FakeSwoopHost.addViewer` (`swoopHost.ts:476-479`) routes every room websocket on the page
       to itself, by prefix, so two fake hosts on one page fight. Route only its own room: compare
       the site and machine segments of the websocket's path (the ones `join` reads at `:529`)
       exactly with the host's own; a prefix would confuse `TEC-B4` with `TEC-B4A`. One host for
       one machine keeps working as today.
    2. New spec `tabs.spec.ts`, in the app's mode: the user agent and the fake `window.__TAURI__`
       bridge of `viewer-app.spec.ts` (`APP_UA` at `:42`, the bridge at `:64-83`), plus a
       `core.invoke` on the bridge that records its calls. Seed two machines in one site with a
       fake host each. What the page offers a test: the tab row is `session-tabs`, a tab
       `session-tab` (`data-key` is `<site>/<machine>`, `data-phase` connecting, connected or
       ended), the main menu's own tab `new-session-chip`, a tab's view `session-view`
       (`data-key`, `data-front` true or false) and the main menu's box `main-menu`. Tests:
       - opening a machine from the main menu shows its tab and a live picture; `+` shows the main
         menu with the tab still in the bar and the `new session` chip; opening a second machine
         gives two tabs.
       - both sessions are live at once: each fake host has its viewer; switching back to the
         first shows a moving picture within a second, and its host saw no reconnect. Record
         whether the hidden tab's video kept advancing and write what you found in the Log:
         `plan.md` lists it as unknown.
       - keys go to the tab in front only: type with the first tab in front, and only the first
         host receives input.
       - opening a machine that already has a tab switches to it: still two tabs, no new viewer;
         on the main menu its card says `open in a tab`.
       - ✕ on the tab behind ends that session (its host sees the viewer leave) and leaves the
         other running; a middle click on a tab does the same; the bar's `end session` ends the
         session in front and closes its tab; a session its machine ends stays as a dimmed tab
         with `reconnect` in the bar, and the ✕ on it, now `close tab`, removes it; closing the
         last tab shows the main menu.
       - the address follows the tab in front, and no document or page-data request is made while
         switching.
       - a reload brings both tabs back and both reconnect.
       - at a narrow window the controls fold into `session controls`, narrower still the pills
         fold into the count, and the fold is the same whichever tab is in front. The fold rule's
         widths are constants nobody has measured in a rendered bar (`useSwoopBarFold.ts`: 70 px
         for a Mac's traffic lights, 134 for the window buttons, 36 a control, 170 for people), so
         measure them here: with three tabs, at each threshold and one px either side, on the
         Mac's and on Windows' user agent, the bar does not wrap or overflow
         (`scrollWidth <= clientWidth`, one row 48 px high) and no tab is narrower than 96 px
         while the strip is not scrolling. Where a constant is off, correct it in
         `useSwoopBarFold.ts` with its test, and write the measured widths in the Log.
       - the page reports `swoop_page_state` with the live count; dispatching
         `owlette:close-request` shows `leave 2 sessions and close the window?`; cancel reports
         again; leave reports `live: 0` and then calls `close`.
       - dispatching `owlette:open-session` with the second machine's path opens it as a tab.
       - with the bar on a side (`localStorage` `owlette.swoop.barPosition` = `left`) the tabs run
         down the bar, and the main menu's bar is on top.
       - nobody has seen any of this drawn, so the spec also takes screenshots for a review,
         as the existing specs save theirs (`page.screenshot({ path: testInfo.outputPath(...) })`,
         named for what they show; `e2e/helpers/themeShots.ts` shows the two themes), in the
         dark theme and the light one, on the Mac's and on Windows' user agent: three tabs with
         one connecting, one poor and one ended; a tab hovered with its ✕ showing; the main menu
         with tabs in its bar; the main menu with no tab open, as the app starts; the main menu
         with the site picker and filter in the page (`menuInBar` false); fold 1 and fold 2;
         twelve tabs with the row scrolled and both ends faded; the bar on the left with three
         tabs; the question before the window closes. They land in `web/e2e/.output/results/`
         on TEC-B4A, which the next run wipes: right after the run that took them, copy that
         folder back (`scp -r admin@tec-b4a:C:/Users/admin/owlette-wt/feat-swoop-session-tabs/web/e2e/.output/results <folder>`,
         as the runner's README does for the report) into the folder the orchestrator names,
         and give the paths in the report.
    3. Every e2e that runs in the app's mode meets the host now. Five files do:
       `specs/swoop/picker.spec.ts`, `specs/swoop/viewer-app.spec.ts`,
       `specs/swoop/session.spec.ts`, `specs/swoop/menu-app-icon.spec.ts` and
       `specs/auth/app-link.spec.ts`. Run them all and bring up to date what tabs change on
       purpose. Known:
       - `picker.spec.ts:1-9, 205-310`: the mark is gone from the main menu's bar on Windows and
         the release is on the `new session` chip's tooltip (`:208-234`; the served HTML still
         holds the main menu, keep that check); a card opens a tab, and the way back is the
         `+`, not "back to machines" (`:236-265`); a display picked from a card's menu is no
         longer in the address, so prove it by what the session asks its host for
         (`:267-277`); "view" keeps `?view=1` in the address and `end session` closes the tab
         (`:279-310`).
       - `viewer-app.spec.ts:131-160, 169-240` (the bar as title bar, the side-bar strip),
         `:257-277` and `:296-317` (the main menu's bar leads with the strip on both systems; the
         site picker is at the bar's end, no longer in its middle), `:710-768` (the close
         question, now the host's and counted over the tabs).
       Leave `picker.spec.ts:311-336` (new window) and every browser-mode test alone. A test
       that fails for a reason tabs did not intend is a finding: report it with the failure,
       do not bend the test to pass.
    4. `web/e2e/COVERAGE.md:35-40`: add the tab flows.
  - Done when: on TEC-B4A the swoop specs are green (`e2e e2e/specs/swoop`), `tabs.spec.ts`
    twice in a row, and the whole e2e suite is green once (`e2e --build-only`, then
    `e2e --no-build`). Every changed tree builds again there, about a minute, so batch your
    edits between runs. `web/e2e/specs/swoop/session.spec.ts` is also changed by a pull request
    that has not merged (tridant-io/owlette#743): touch it as little as you can. Report the
    run times.
  - Depends on: Task 3.1.

- [x] **Task 4.2: docs, glossary, ADR, changelog**
  - Files: `GLOSSARY.md`, `docs/adr/0012-owlette-swoop-hosts-the-web-viewer.md`,
    `web/content/docs/dashboard/swoop.mdx`, `desktop/README.md`, `README.md`, `docs/changelog.md`,
    `web/content/docs/changelog.mdx`
  - Do: Use the `tridant:decisions` skill for the glossary and the ADR, and `tridant:release-notes`
    for the changelog.
    - `GLOSSARY.md`, swoop section (`:204-247`): add **Session tab**: one session's tab in an
      owlette swoop window; a window holds several; the one in front takes keys, the clipboard and
      sound, and the ones behind stay connected; closing a tab takes only that viewer out of its
      session. _Avoid_: tab on its own (that is a browser tab), window (one may hold several
      sessions). Then read the Session, Viewer and Lease entries, which say "a browser tab or an
      owlette swoop window", and fix the wording where a session tab makes it wrong.
    - ADR 0012, amended in its own format, one dated paragraph. Two things changed: a window now
      holds several sessions as tabs (the ADR says a session takes the picker's window, or one of
      its own on request), and the page's grant gained `swoop_page_state` (the ADR treats the
      grant list as a boundary). The reasons are in `plan.md`, Approach, and `context.md`,
      decisions 3, 15 and 16.
    - `web/content/docs/dashboard/swoop.mdx` (`:106`, `:130`, `:217-233`, `:378`), the app's
      section: tabs and the `+`; what the tab in front takes; closing a tab; the question before
      the window closes; the fold; tabs after a reload; that a tab behind keeps receiving video.
      Remove "back to machines".
    - `desktop/README.md:111-130` and `README.md:85`: the app holds sessions as tabs; the page's
      grant list; the two parts that need the new app build.
    - Both changelogs, under `## [Unreleased]`: one line a user would notice under `### added`
      (several sessions in one owlette swoop window as tabs; `+` opens the machine list; tabs
      behind stay connected), and one under `### changed` for the question before a Mac window
      closes. The same lines in both files.
    - `/demo` needs nothing: it does not show the swoop bar.
  - Done when: the docs render (`npx tsc --noEmit`, and the docs check the repo has); nothing in
    `web/content` still says "back to machines"; both changelogs carry the same lines; the glossary
    and the ADR read true against the code on the branch.
  - Depends on: Task 3.1.

## Wave 5: proof

- [ ] **Task 5.1: the installed app, on the Mac and on Windows**
  - Files: none of its own. A bug found here is fixed where it lives, under a test, and logged.
  - Do: Proof where the owner will use it, in two stages.
    - Before the pull request: run the `tridant:verify` skill on the branch, then `/preflight`.
      Then ask the owner for the go to push and open one pull request for the feature.
    - Once it is on `dev` (dev.owlette.app):
      1. The website's half, with the installed app, which is older than this work. On Windows use
         TEC-B4A, driven as memory note `reference_drive_desktop_app.md` describes; the Mac is
         the owner's. Three machines of the TEC Dev site as three tabs (from the Mac: TEC-B4A,
         owlette-kiosk, owlette-e2e-01; from TEC-B4A: owlette-kiosk, owlette-e2e-01, TEC-B7A; never
         TEC-A4D, which carries the owner's own session); switch, close, `+`; the
         fold, by narrowing the window; the question from the page's ✕ on Windows; a link from the
         dashboard's "open in app" while tabs are open (the old app reloads the window, and the
         tabs must come back). A screenshot of each.
      2. The app's half, with a debug build from the branch (`desktop/README.md` says how to point
         it at dev): the Mac's red button and cmd+W ask first while sessions are live, cancel
         keeps them, leave ends them; a link opens as a tab with no reload; a link on the other
         origin routes as before. Write down what cmd+Q does (task 1.4's note). The bar is
         still the window's handle: a press on the empty part of the tab row drags the window
         and a double press there maximizes it, a press on a tab never drags (tauri's drag
         script leaves buttons alone; the tab's button fills its box), and the wheel over the
         row scrolls the tabs. Quit the app with two tabs open and open it again: no tab comes
         back (the docs say quitting forgets them; nobody has seen whether WebView2 and WebKit
         keep `sessionStorage` past a quit).
      3. On the Mac, whose WebKit e2e does not cover: keys reach only the tab in front; fullscreen
         shortcuts still go to the machine; a tab brought to front shows a live picture within a
         second; sound follows the tab in front; the bar on a side.
      4. CPU and memory of the app with 1, 2 and 4 tabs, a minute each, on the Mac and on Windows,
         with the machines showing motion. If four tabs make the tab in front stutter, say so
         plainly: the follow-up (a lower rate for tabs behind) then belongs in this work.
      5. The server log while switching tabs, and after 10 s without network with three tabs
         open: any `[swoop/stall]` line or rate-limit refusal is a finding.
    - The Mac steps need the owner's Mac. Prepare everything first and ask him once, with the
      exact steps, through the `tridant:wizard` skill. Never ask for the same step twice.
    - Show the owner what this plan decided without him: tabs down a side bar, each reading
      from its foot on a left bar as the bar's other parts do there, its ✕ at its head (task 2.2
      had the ✕ under the name); the main menu's bar without the logo on Windows and Linux; the
      main menu loading its list again on each `+`; on a reload, the tab in front in the served
      page and the others joining it after hydration, and an ended tab back only if it was in
      front; a link out of owlette swoop inside the page (one that stays in the window) ending
      every tab's session without the question; the reconnect button taking its room from the
      tabs, not from the other controls; and where the look departs from the prototype
      to follow the app's conventions (tabs sweep on hover where the prototype tinted them, the
      ✕ is a muted chip that turns red on hover where the prototype filled it red, a tab's
      tooltip has no site name).
  - Done when: screenshots from the Mac and from Windows of every behavior in `plan.md`, the CPU
    table, and the owner's yes; or a plain list of what failed and what is unverified.
  - Depends on: Tasks 4.1 and 4.2, and for the second stage the pull request merged to `dev`.

## Log
### 2026-12-20
- Plan created, ready for execution
- Before wave 1: tridant-io/owlette#743 is open with checks green, and the swoop drops fix is one
  small local commit (`396cedba`, 7 lines in `useSwoopSession.ts`) in its own session. Neither is
  on `dev`; tasks 1.2 and 2.1 go ahead and `origin/dev` is merged in when each lands. TEC-B4A was
  powered off and was woken over the LAN at 16:04; it has the Rust toolchain.
- Worktree made (`Owlette-swoop-tabs-wt`, `feat/swoop-session-tabs` at `c025e737`) with the B4A
  helper `dev/scratch/b4a-wip.sh`. First run through it at 16:29: `useSwoopSession.test.tsx`,
  134 of 134 passed, 91 s with the first `npm ci` there (66 s).
- Wave 1 started at 16:33: five task-executor agents, one per task, all in the worktree.
  Nothing is committed; the owner was asked whether to commit the plan and each finished wave.
- Wave 1 done at 16:56, all five tasks, nothing committed. Checks on TEC-B4A on the final tree:
  `tsc --noEmit` and eslint on the touched files clean (24 s); the whole jest suite, 648 files
  and 17,025 tests in 140 s, green but for `SwoopCursor.test.tsx` (9 tests: its fake session had
  no `isActive`), fixed in the fake and green on a rerun (19 s); `cargo clippy --all-targets
  -- -D warnings` and `cargo test` clean, 48 tests (19 s).
- The orchestrator's changes on top of the agents' work, from reading each diff:
  - 1.2: the quiet reload on coming to front now also needs the machine to have sent frames
    since (`metaRecords`), so a paused capture (a UAC prompt) keeps the frame it holds; one test
    added. `clipboard.ts` calls `session.isActive()` plainly and its test fake gained the member.
  - 1.4: a link carrying a query of its own (`?view=1`) is never handed to the page as a tab; it
    routes as before (`takes_as_tab`). `desktop/viewer/.gitignore` now ignores
    `/permissions/autogenerated`, which tauri-build writes on every build.
- 1.3: `CONTROLS` is 10, not 9: a frozen picture shows `reconnect` beside `end session`. With
  three tabs and not on a Mac: fold 0 from 1088 px, fold 1 from 716 px, `menuInBar` from 984 px
  (Mac: 1024, 652, 920). A side bar always takes its system's inset (44 px Mac, 36 px others).
- 1.4: the generated permission id is `allow-swoop-page-state`. `PageLoadEvent::Started` is
  WebView2's `ContentLoading` (`wry-0.57.0/src/webview2/mod.rs:714-720`), WebKit's
  `didCommitNavigation` (`wkwebview/navigation.rs:17-25`) and WebKitGTK's `LoadEvent::Committed`.
  That `replaceState` raises none of them rests on the engines' documentation, not on a running
  app (task 5.1). An app-link to a window that takes tabs hands over only its `next`; the sign-in
  code goes unused. A link to a page that is not a session still navigates main, which reloads
  its tabs.
- cmd+Q today, for task 5.1: the menu's Quit sends `terminate:`, and tao's delegate has no
  `applicationShouldTerminate:`, so no window gets `CloseRequested`, no page hears `owlette:close`
  or the new question, and the sessions end only at the server's timeout.
- 1.5 exports: `VIEWER_CLOSE_REQUEST_EVENT`, `VIEWER_OPEN_SESSION_EVENT`, `reportViewerPageState`,
  `closeViewerWindowConfirmed`, `onViewerCloseRequest`, `onViewerOpenSession`.
- 1.2, unverified: that a browser stops decoding a hidden tab's video, and that the quiet reload
  mends it, is proven against fakes only (tasks 4.1 and 5.1). A session whose sound arrives while
  its tab is behind tells the machine nothing until its first switch; its element is muted.
- Before wave 2 the tasks were corrected against the prototype the owner approved: the bar's
  `end session` closes its tab (`plan.md` said it left a dimmed tab); the tab's look follows the
  prototype inside the app's conventions (the sweep, the bar's pressed fill, row chips); a middle
  click closes; the wheel scrolls the strip; a card with a tab says `open in a tab`; the Mac main
  menu's bar takes the session bar's tone.
- Wave 2 started at 16:58: tasks 2.1, 2.2 and 2.3, one task-executor each.
- Wave 2 done at 17:24, all three tasks, nothing committed. Checks on TEC-B4A on the final tree:
  `tsc --noEmit` and eslint on the 24 touched files clean (23 s); the whole jest suite, 650 files
  and 17,076 tests (1 skipped) in 133 s, all green; after the last change to the strip, tsc,
  eslint and 8 files with 399 tests green again (41 s). No Rust changed in this wave.
- The orchestrator's changes on top of the agents' work, from reading each diff:
  - **The step-up dialog took its machine from the route** (`useParams`), which in a session tab
    is not the tab's machine, or no machine at all on `/swoop`: the app's "verify in your
    browser" would have gone to the wrong machine or not been offered. `SwoopStepUpProps` now
    carries `siteId` and `machineId`, the view passes its own, and `useParams` is gone. Red
    first: 3 of the dialog's 22 tests failed with the route naming another machine; green after.
  - A tab brought to front with no picture yet gave the bar the shape of the tab it replaced:
    `clearPictureAspect()` in `barPosition.ts` goes back to the common shape, with a test.
  - `SwoopStage`'s button row is `empty:hidden`: in the app a settled notice can have no button.
  - The strip: a tab waiting on a second factor shows the warning, not the spinner (the hook's
    state there is `authorizing`, so `needsYou` only ever comes with phase `connecting`; the
    task text had it backwards). The wheel is a listener of its own that keeps the wheel from
    the page under the bar (React's `onWheel` is passive). Every bar draws its own copy of the
    strip, so the copies share where the row is scrolled to (`scrolledTo`, module state): the
    copy that is seen takes the row up where the last one left it, in a layout effect.
  - Two dead `next/navigation` mocks left in tests once the page lost its router.
- 2.1: `isSessionWindow`, `currentViewerWindowLabel` and `SESSION_WINDOW_PREFIX` are deleted.
  The view passes `active: true` to the hook by default, so tests that assert the hook's
  arguments expect it. `swoop.mdx:106, 231, 378` and `picker.spec.ts:261` still say "back to
  machines" or describe the 800 ms return: tasks 4.2 and 4.1.
- 2.2: `connectionIsPoor(stats)` is true for a lost link and a reconnecting signal as well as
  the two thresholds (150 ms round trip, 100 ms delay rise). With a `lead` the bar is
  `flex-nowrap`. A middle mousedown on a tab is canceled, so Chromium's autoscroll does not
  start. A tab with no status has `data-phase="connecting"`. Exports: `SwoopStripTab`,
  `VERTICAL`, `SwoopLeaveDialog`, `SwoopWindowCloseContext`. Test ids: `session-tabs` (the
  row), `session-tab`, `new-session-chip`.
- 2.3: the picker exports `SwoopOpenAsk` (`{ siteId, machineId, control, firstDisplay? }`).
  `menuInBar` acts only with `lead`. A plain press on a card asks for control even for someone
  who may only watch, as today's address did, and the server decides; only the menu's "view"
  sends `control: false`. `open in a tab` takes the whole last line, "view only" included.
- Checked for several sessions on one page, nothing to change: every page-wide listener in the
  session components compares against its own stage (`SwoopStage.tsx:241-252`,
  `SwoopCursor.tsx:119-128`, `SwoopToolbar.tsx:541-554` through `session.stage`), there is no
  hard-coded element id, and nothing calls `router.refresh()`. "open in new window" on a card
  still builds a `swoop-*` window: the app routes a page's `window.open` through
  `open_session`, never through the tab hand-over (`windows.rs:360-376`). The Mac's room for
  the traffic lights is the same span in both bars, so the strip starts at the same x.
- Untested by eye, all of it: the tab's look, the fade, the side-bar strip, the main menu's
  bar. Task 4.1 takes screenshots for a review before anything ships.
- Known and left: a menu open in a tab stays open over the next tab when the app, not the
  person, changes the tab in front (a link arriving); it closes on the next press. More than
  ten tabs restored at once after a reload run into the 10-a-minute budget for control.
- Before wave 3, task 3.1 gained: `routed` starts true at `/swoop` so the main menu is in the
  server's HTML (decision 5 amended); a marker acts once; the store is not written before it
  is read; the bar is held only while routed; test ids for task 4.1. Task 4.1 gained the
  screenshots for a review. The main checkout's `web/node_modules` was emptied during the
  day (C: went from about 5 GB free to 333 GB), so the Next.js docs are read from
  `Owlette-viewer-edge-wt` now; the conventions say so.
- Wave 3 started at 17:50: task 3.1, one task-executor. tridant-io/owlette#743 was still open
  and `origin/dev` still at `c025e737`.
- Wave 3 done at 18:08, nothing committed. The orchestrator's own run on TEC-B4A on the final
  tree: `tsc --noEmit` and eslint on the ten touched files clean (21 s); the whole jest suite,
  653 files and 17,129 tests (1 skipped), green in 134 s. The agent's runs waited up to 645 s
  for the lane behind another project's e2e.
- 3.1 as built: `SwoopTabsHost` splits at the platform (a browser gets `children` and no
  hooks), and the app's inner host keeps one reducer (`tabs`, `front`, `statuses`,
  `restored`). The strip reaches the bars through a context: every bar is handed the same
  constant element that reads it, because a new `lead` per status change would render every
  view again. The first display is read in the marker through `useEffectEvent` (first use in
  the codebase). A view is always handed `firstDisplay ?? null`, never undefined, which would
  read a display off the address meant for another tab. A status that changes nothing is
  dropped. An ended tab is neither stored nor counted as live; a tab with no status yet is
  live. "Closes at once" and "leave" both go through `closeViewerWindowConfirmed(true)`.
  New export: `SwoopSessionViewHandle`. `swoop-viewer-ended.test.tsx` changed outside the
  task's list: in the app the page is only a marker now, so the test mounts the host.
- The orchestrator read the whole host and changed nothing. Considered and dropped: folding
  the bar hold into one effect with a cleanup. The cleanup would run before the view's layout
  effect and move the bar with the last picture's shape first; the agent's two effects let
  go after it. Checked in the hook: `end()` sends the DELETE itself (`teardown("closed")`,
  keepalive) and the unmount that follows returns at `disposed`, so closing a tab tells the
  server once, as `closed`.
- Known after wave 3, for task 5.1 to look at: at a session address the app's first paint is
  the page's ground until it hydrates, where today the bar is in the server's HTML; the main
  menu mounts again on every `+`, so its machine list loads again; on a swoop page with no
  marker (verify) the host still reports `tabs: true`, so a link handed over there is added
  but not shown (the app never loads that page).
- Before wave 4: task 4.1 now names all five specs that run in the app's mode and the tests
  tabs change on purpose (the main menu's header on both systems, a card's display no longer
  in the address), the page's test ids, and how e2e runs on TEC-B4A.
- Wave 4 started at 18:10: tasks 4.1 and 4.2, one task-executor each. The e2e agent may fix a
  product bug its spec finds, smallest change, and must report it; anything bigger it reports
  and leaves. Its review screenshots come back to the session's scratchpad, folder
  `tabs-results`.
- 18:12: the two reviewers of the `tridant:verify` skill (standards and spec, on Opus) started
  early, on the tree as wave 3 left it, pinned as the dangling commit `9fd5d6fa` (52 files,
  +4892 −469 against `c025e737`), so the wait for the e2e is not idle. Wave 4's delta gets
  its own look when it lands; the skill's checks and evidence steps come after.
- 18:14, notes from the two other sessions. tridant-io/owlette#743 has all 13 checks green and
  is not merged; the merge is the owner's word in that session. The drops session holds five
  local commits, unpushed (`useSwoopSession.ts`: only `scheduleReconnect` and the receiver's
  `onIdrRequest` wiring; `feedback.ts`, `video/receiver.ts`, one new describe block in
  `viewer-app.spec.ts`). It raised two things for tabs, both checked against the branch:
  - "an ended session with no retry pending goes back to the picker after 800 ms; a tab behind
    must not trip that rule": the rule is gone in the app (decision 10; `ENDED_RETURN_MS` and
    `isSessionWindow` have no caller left), so no tab can trip it. A side effect worth telling
    the owner: the drop he saw as "thrown back to the machine list" now shows as the tab
    reconnecting, because the retry that page used to abandon is no longer abandoned. Read
    from the code, not measured.
  - "a tab behind is a hidden page, and WebKit slows a hidden page's timers": not so here.
    All tabs share one document, so a tab behind runs its timers at full rate while the window
    shows, and when the window is hidden every tab is where one session is today. The
    picture's own watchdog judges only the tab in front of a visible page
    (`useSwoopSession.ts`, `watchable`).
- 18:15, the standards reviewer (Opus, read-only, on `9fd5d6fa`): one medium bug and three low
  cleanups, each checked against the code and accepted; they are fixed after wave 4's agents
  finish, so nobody edits a file under a running e2e job.
  - medium: the tabs host never withdraws its report. A soft navigation out of `/swoop` (the
    stage's "sign in again", "open swoop settings", "upgrade") unmounts the tabs host, the
    app forgets a page's state only when a new document loads (`windows.rs:308`), so it keeps
    `tabs: true, live: N`: the next close from the operating system is swallowed once, and a
    session link is handed to a page that no longer listens. Fix: report
    `{ tabs: false, live: 0 }` when the tabs host unmounts, under a test.
  - low: the glossary says never to write "the host" alone; comments and test names say it for
    the tabs host (`SwoopTabsHost.tsx:18, 228`, `SwoopSessionView.test.tsx`). Write "the tabs
    host". The plan files and this Log say "the host" too; read it as the tabs host.
  - low: `closeViewerWindowConfirmed(tabs)` is only ever called with `true`: drop the parameter.
  - low: the picker's `SESSION_BAR` restates the session bar's box (`SwoopToolbar.tsx:693`):
    share it, as `VERTICAL` is shared.
  - noted, not changed: a page that reports again after each `owlette:close-request` resets the
    app's "asked" mark, so only a page that keeps reporting and never asks could hold its
    window open; `page_state.rs` records why there is no timer. cmd+Q still quits.
  - clean: the grant (one command, the caller's own window only), the script the app evals
    (a json string, covered by the injection test), the web landmines, dead code, the tests.
  - known and left for the owner: the same soft navigation ends every other live tab without
    the leave question. The tabs come back when the window returns to `/swoop`.
- 18:18, the spec reviewer (Opus, read-only, on `9fd5d6fa`): nothing missing, nothing added
  unasked that this Log does not record, and one thing wrong, the same stale report the
  standards reviewer found (it also reaches it from the main menu, a card's "open swoop
  settings", `SwoopPicker.tsx:727`). It traced as right: keys, the Mac key slot, held keys,
  pointer lock, the clipboard, sound and the mute message, the step-up dialog, the bar's side
  and fullscreen all follow the tab in front; the watchdogs judge only the tab in front; the
  three ways to close a tab all send `closed` before the tab goes; the store is read before it
  is written and keeps no ended tab; the app's close steps and both version-skew directions;
  and a browser renders as before.
- 18:23, task 4.2 (docs) came back; every changed line read against the code by the
  orchestrator. Accepted with one sentence corrected in `swoop.mdx` (the next tab comes to
  front only when the closed one was in front). What it changed: the glossary gained
  **Session tab** and a flagged ambiguity for "tab", and Session, Viewer and Lease now say
  "browser tab or session tab"; ADR 0012 has one paragraph dated 2026-12-20 and its grant
  list names `swoop_page_state`; `swoop.mdx` has a new "session tabs" section and no "back to
  machines"; `desktop/README.md` describes the hand-over, the grant and "close = end, after a
  question"; both changelogs carry the same two lines. Its checks on TEC-B4A: `fumadocs-mdx`
  and `tsc --noEmit` exit 0 (20 s, after 380 s waiting for the lane), `pricingFacts.test.ts`
  11 of 11 (4 s). The pages' own MDX compiles only in `next build`: the e2e build proves it.
  - found by it, and right: the toolbar still draws the app's old back arrow ("back to
    machines") and fade when it has no lead, which cannot happen in the app any more. Dead
    code: it goes with the review fixes, with its two tests.
  - for the release that carries this: the docs say "from a later agent release" for the
    question on a close from the operating system and for a link opening as a tab; put the
    version number there when it is known.
  - for the Mac sitting (5.1): `desktop/README.md` says cmd+Q raises no close request and that
    cmd+W does; both are read from the code, neither has been watched.
  - ADR 0012 and `desktop/README.md` still spell "colours", "centred", "minimised" in older
    text; the American English change (`fix/american-english-copy`) is not on `dev` yet and
    owns that.
- 18:29: preflight step 1 on the branch, `node scripts/check-security-alerts.mjs`: exit 0,
  `RESULT: CLEAR` (one blocker the repo already acknowledges, katex through mermaid; 31
  warnings, the usual stale Dependabot pull requests).
- 18:26: the review fixes are one script, dry-run clean against the tree, in the session's
  scratchpad (`apply-review-fixes.cjs`): the unmount report under a test, "the tabs host" in
  comments and test names, `closeViewerWindowConfirmed()` without its parameter, the bar's
  box shared as `BAR_BOX`, and the toolbar's dead back arrow and fade. Applied when the e2e
  agent is done.
- 18:36, task 4.1 (e2e) came back unfinished: the specs were written, nothing was green on its
  tree. No product file changed. `helpers/swoopHost.ts`: a fake host takes only its own
  machine's room (so one page can hold a host per machine), `roomSize`, `roomDown()` (a poor
  connection), `displays` for `hello-host`, `controls[]`. New `swoop/tabs.spec.ts`; `picker`,
  `viewer-app` and `session` specs updated; one row in `COVERAGE.md`. Its runs on TEC-B4A:
  the five app specs before its edits 71 passed, 6 failed (665 s, all six the intended tab
  changes); tabs + picker + viewer-app 45 passed, 8 failed (409 s, all eight faults in its
  specs); `tsc` and eslint on its files clean (21 s); the swoop folder on its last tree 115
  passed, 2 failed (811 s, read by the lead at 18:50):
  - `session.spec.ts:1140` (the pointer in owlette swoop): the agent had moved the describe
    to a 1280x800 window to get round the fold below, which moved the picture 24 px.
  - `tabs.spec.ts:281`: it asked a card's last line not to read "open in a tab", and a card
    with no tab and no displays has no last line.
- Measured by it in Chromium: a tab behind keeps decoding (28 frames, then 73 two seconds
  later). The spec no longer measures it: what matters is asserted, a moving picture within a
  second of coming to front with no reconnect.
- **Found by its specs, fixed by the lead at 18:54: a lone tab folded its controls out of a
  side bar.** The fold rule held room for ten controls, the most a bar can show. A running
  session shows eight (display picker, quality, sound, special keys, bar position, stats,
  fullscreen, end session) and off a Mac a ninth, mouse capture; reconnect joins only while a
  picture is frozen. With one tab a side bar folded below 746 px tall (754 on a Mac), so a
  1280x720 window, which puts the bar on a side and held every control before tabs, hid end
  session and the rest behind "session controls". Measured there: everything fits in 570 px.
  `CONTROLS` is now 8 plus `MOUSE_CAPTURE` off a Mac, and reconnect takes its room from the
  tabs. New thresholds with three tabs: top bar 1052 (952 on a Mac), was 1088 (1024); side
  bar 942 (914), was 978 (986). One tab on a side bar: 710 (682). The default windows are
  unchanged: 1120x678 and 1280x768 put the bar on top, with every control up to three tabs.
  The agent's two workarounds are gone (the 1280x800 window in `session.spec.ts`, the
  `endFromBar` helper in `picker.spec.ts`), so those tests guard it, with a unit test at 720.
- **Fixed by the lead at 18:54: a session address started as an empty window.** Decision 5
  left the tab to the marker, so the server's html at `/swoop/<site>/<machine>` held nothing
  in the app until the page hydrated: no bar, no window buttons, where the old session page
  served its bar. The tabs host now takes its first state from the address (`firstState`:
  the path through `tabFromPath`, `view` and `display` from `useSearchParams`), so the tab is
  in the first render and the marker's open finds it there. A window opened for one session,
  a link into a fresh window and a reload all paint their bar at once. On a reload the tabs
  behind still join after hydration, from `sessionStorage`. Tests: the first render at a
  session address (jest), the served html and no hydration error on a reload (e2e).
- 18:48: the review fixes went in (`apply-review-fixes.cjs`, ten files).
- Spec cleanups by the lead: three `console.log` lines out (no spec in the repo logs; the
  measures stay as attachments), and the review shot of the main menu waits for its cards
  (it had caught the loading word).
- 18:56, on TEC-B4A, tree `b9c6e891`: `tsc --noEmit` and the whole `npm run lint` exit 0 (62 s;
  two warnings, both in files this branch does not touch: `components/ErrorBoundary.tsx`,
  `lib/inAppBrowser.ts`).
- 18:58, on TEC-B4A, tree `551bafe5`: the whole jest suite, 653 files, 17,130 passed, 1 skipped
  (134 s). The swoop e2e folder started on the same tree.
- **Found by the lead in the review screenshots, fixed at 19:07: a top-bar tab was as wide as
  the names are on average, not 190 px.** The tab had its 190 px as a flex basis, and a row's
  own width comes from its items' sizes, not their bases: three tabs measured 140.3 px each at
  every window width from 1025 down to 651, and the name in front was cut ("tabs-a-ff4d3f…")
  while the bar had 100 px to spare. Long names would have left a gap before the `+`. A side
  bar was right (190 px), because a column is laid out with the basis. The tab now carries
  `w-[190px]` (and `h-[190px]` down a side bar), no basis. The e2e asserts 190 px with room, on
  a session bar and on the main menu's.
- **Fixed with it: down a left side bar a tab read backwards.** Every rotated part of a left
  bar reads from its foot (the people pill has its icon at the foot); a tab had its status
  icon at the head and its ✕ at the foot. On a left bar the tab's button is now
  `flex-col-reverse` and the ✕ sits at the head; a right bar is unchanged. The e2e asserts the
  order by position.
- Known and left: the main menu's rule reserves 334 px for the site picker and the filter,
  the prototype's figure; the real ones measured 193 + 176 with a 19-character site name, so
  at the threshold three tabs are 97 px, not 112, and a site name near the picker's 320 px cap
  makes the strip scroll while the picker stays in the bar. The strip scrolling is the rule's
  own safety valve, as it is for a third viewer's pill.
- 19:07: second pass of both reviewers (Opus, read-only) on everything since their first,
  snapshot `7a5542b8` against `9fd5d6fa`.
- 19:11, on TEC-B4A, tree `551bafe5` (the fold fix, the first-render fix, the review fixes):
  the swoop e2e folder, 117 passed (12.2 min). The agent's two reds are green, and it is
  `tabs.spec.ts`'s first green run.
- 19:15: the second reviews (Opus, read-only, snapshot `7a5542b8` against `9fd5d6fa`).
  - standards, one medium: the reload test's hydration check listened on the console, where a
    production build never reports a hydration error (next's `reportGlobalError` hands it to
    `reportError`, an uncaught error, which Playwright gives as `pageerror`), so it could not
    fail. Low: GLOSSARY's "Avoid: tab on its own" contradicted the copy shipped with it
    ("open in a tab", "close tab"); `firstState` and the session page read the query in two
    ways. Nits: British spellings in new lines.
  - spec: nothing missing but the measured widths in this Log (next entry). Wrong: the fold
    tests never drew the display picker (the fake hosts named no displays), so each bar drew
    one control fewer than the rule counts: 36 px of slack in every "holds" assertion, and the
    drawn count was recorded but never asserted. The docs said an ended tab does not come back
    on a reload; the one in front does, as the address names it, and reconnects. A repeated
    `view` or `display` read differently by `firstState` and the page. Unasked and justified:
    the left bar's reading order (now in 5.1's list for the owner) and 190 px as a width.
- Measured in Chromium (tree `551bafe5`): a control 32 px and its 4 px gap (the rule's 36);
  the `+` 32 px (36 with its gap); one person's pill 98.3 px (the rule keeps 170 for people
  and badges); the window buttons on Windows 126 px (134 kept); a Mac's traffic-light inset
  74 px with its margin (70 kept, covered by the people reserve); on the main menu the new
  session chip 124.7 px (124 kept), the site picker 198 px with a 19-character site name and
  the filter 176 px (334 kept for the two). The picker alone at its 320 px cap fits the 334;
  with the filter (past eight machines) three tabs fall to 96 to 100 px at the threshold,
  the known case above. On a side bar: eight drawn controls 284 px (Windows), seven 248 px
  (Mac), a person's pill 98.3 px down the bar. The group of controls also holds the phone
  keyboard's button, hidden under a mouse, so counting its buttons counted one too many.
- 19:21, on TEC-B4A, tree `b05246e6` (with the tab strip's width and the left bar's order):
  `tsc --noEmit` and the whole `npm run lint` exit 0 (61 s; the same two warnings in files
  this branch does not touch), the whole jest suite 653 files, 17,132 passed (134 s), the
  tabs, picker and viewer-app specs 53 passed (4.3 min).

### 2026-12-21
- 04:08: the second reviews' fixes (`apply-review2-fixes.cjs` in the session's scratchpad,
  14 files): the reload test listens for page errors; the fold and side-bar tests start their
  hosts with two displays and, at fold 0, assert the controls drawn (nine on Windows, eight on
  a Mac), counting only drawn buttons; `sessionAsk` in `lib/swoop/pickerDisplays.ts` reads a
  session address's query for the page and the tabs host alike (a parameter given twice asks
  for nothing, as the page always read it), with a unit test; the docs say an ended tab comes
  back on a reload only if it was in front, and then reconnects; GLOSSARY's Avoid line keeps
  to where a browser tab could be meant; seven new lines in American English.
- 04:16: the reload test's hydration check proved able to fail, on B4A, with a mutation put
  back byte for byte after each run (`hydration-guard-proof.sh` and `-2.sh` in the session's
  scratchpad). First try, `firstState` giving nothing in the browser: red, but before the check,
  at the tab count (3 for 2), once React had thrown the served page away and drawn it again; tab
  keys are one per machine and the restore merges by key, so not a merge bug. The check then
  moved to right after hydration (the tab behind, which an effect brings back, is attached).
  Second try, one hidden word the server and the browser write differently: red at the check,
  `Minified React error #418`.
- 04:16 to 05:19, on TEC-B4A, the finished tree (`2acdcff7`, the same tree as each job of the
  run): `tsc --noEmit` and the whole `npm run lint` exit 0 (91 s, after 109 s behind another
  session; the same two warnings in files this branch does not touch); the whole jest suite,
  653 files, 17,134 passed, 1 skipped (152 s); `cargo test` in `desktop/viewer`, 48 passed
  (12 s, tauri-build checking the capability); the e2e build (62 s); the whole e2e suite, both
  projects, 1,087 passed and 1 failed (41.6 min, after 13 min behind the drops session's run).
  The failure, `time-travel/display-self-test-timeout.spec.ts:21`, is the dashboard's display
  panel, which imports nothing this branch changed: it waited 10 s for its command's post. Alone
  on the same build at 05:26 it passed 3 of 3 (4 to 5 s each): a timeout under load. CI's last
  e2e runs on `dev` (2026-12-17) and on tridant-io/owlette#743 (2026-12-20) were green.
- Security gate at 04:11 in the worktree: `RESULT: CLEAR` (1 acknowledged blocker, 31 warnings).
- Tasks 4.1 and 4.2 ticked. Wave 4 complete: 11 of 12. Left: task 5.1, which starts with the
  owner's go to commit, push and open one pull request.
