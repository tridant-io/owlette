/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * SwoopPicker — the `/swoop` page (dev/active/swoop-viewer, task 1.2).
 *
 * a card opens the viewer the way the dashboard does, or says why it can't;
 * who may turn swoop on for the site gets the way there, everyone else is told
 * who can; inside owlette swoop the page is home, so it has no way back. a
 * click on a ready card opens it in control, and the "…" in its corner or a
 * right-click lists the other ways in: to watch, one of its displays, a new
 * window inside owlette swoop (shift+enter too), owlette swoop from a browser.
 * the machines are a grid of up to four columns (2.10). the site row's sites
 * are a popover with the site filter past five sites, behind a trigger that is
 * still a combobox named site. a card names the people in its machine's
 * session, from the seats the server mirrors onto the machine. inside owlette
 * swoop it is the main menu under the session tabs (dev/active/swoop-session-tabs,
 * task 2.3): a card hands its machine to the tabs host, and says so when the
 * machine already has a tab.
 */

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderToString } from 'react-dom/server.node';
import { SwoopPicker } from '@/components/swoop/SwoopPicker';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ViewerAppProvider } from '@/contexts/ViewerAppContext';
import type { Machine } from '@/hooks/useFirestore';
import type { PickerDisplay } from '@/lib/swoop/pickerDisplays';

const SITE = 'site-1';
const APP_UA = 'Mozilla/5.0 Chrome/141.0.0.0 owlette-swoop-viewer/4.1.8';
const MAC_APP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) owlette-swoop-viewer/4.1.8';

// what the open says when it fails or finds no app is openViewerApp's own test
const mockOpenInViewerApp = jest.fn();
jest.mock('@/lib/swoop/openViewerApp', () => ({
  openInViewerApp: (...args: unknown[]) => mockOpenInViewerApp(...args),
}));

// jsdom ships no ResizeObserver; the card menu's positioning constructs one.
global.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
window.HTMLElement.prototype.scrollIntoView = jest.fn();
window.HTMLElement.prototype.hasPointerCapture = jest.fn();
window.HTMLElement.prototype.releasePointerCapture = jest.fn();

// the root layout's provider, without its delay
const renderPicker = (props: React.ComponentProps<typeof SwoopPicker> = {}) =>
  render(<SwoopPicker {...props} />, {
    wrapper: ({ children }) => <TooltipProvider delayDuration={0}>{children}</TooltipProvider>,
  });
// the tabs host's open, which the app always passes
const mockOpen = jest.fn();
// the session tabs, as the tabs host hands them in
const LEAD = <nav aria-label="sessions" data-testid="tab-strip" />;
// the session bar's box (`SwoopToolbar`)
const SESSION_BAR = ['h-12', 'items-center', 'gap-2', 'bg-card', 'px-3', 'py-2', 'shadow-[inset_0_-1px_0_0_var(--border)]'];

let siteAdmin = true;
let sites = [{ id: SITE, name: 'Site One' }];
let machines: Partial<Machine>[] = [];
let swoopOn = true;
let machinesSiteId = '';
let role: 'owner' | 'admin' | 'member' = 'admin';
// the caller's machine scope by site; a site not listed is the whole site
let scopes: Record<string, readonly string[]> = {};
let machinesScope: readonly string[] | null | undefined;
// the caller's swoop mode on the site, and the machines its swoop settings leave out
let mode: 'none' | 'view' | 'control' = 'control';
let excluded: string[] = [];
// each machine's displays, as its display profile gives them; a machine not listed reports none
let displaysOf: Record<string, PickerDisplay[]> = {};
const updateLastSite = jest.fn();

jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { uid: 'u1' },
    loading: false,
    isSuperadmin: false,
    isSiteAdmin: () => siteAdmin,
    machineScope: (siteId: string) => scopes[siteId] ?? null,
    isMachineAdmin: (siteId: string, machineId: string) =>
      siteAdmin || (role !== 'member' && (scopes[siteId]?.includes(machineId) ?? false)),
    siteRole: () => role,
    swoopMode: () => mode,
    userSites: [SITE],
    lastSiteId: null,
    updateLastSite,
  }),
}));

jest.mock('@/hooks/useFirestore', () => ({
  useSites: () => ({ sites, loading: false }),
  useMachines: (siteId: string, machineIds?: readonly string[] | null) => {
    machinesSiteId = siteId;
    machinesScope = machineIds;
    return { machines: siteId ? machines : [], loading: false };
  },
}));

jest.mock('@/hooks/useSwoopSettings', () => ({
  useSwoopSettings: () => ({
    settings: { enabled: swoopOn, excludedMachineIds: excluded, membersMayWatch: true },
    loading: false,
  }),
}));

jest.mock('@/hooks/useMachineDisplays', () => ({
  useMachineDisplays: (_siteId: string, machineId: string) => displaysOf[machineId] ?? null,
}));

const machine = (machineId: string, patch: Partial<Machine> = {}): Partial<Machine> => ({
  machineId,
  online: true,
  lastHeartbeat: 0,
  capabilities: { swoop: 1 },
  ...patch,
});

const UHD: PickerDisplay = { name: 'DELL P2415Q', width: 3840, height: 2160, hz: 60, primary: false };

const card = (id: string) => screen.getByTestId(`swoop-picker-machine-${id}`);
const reason = (id: string) => screen.getByTestId(`swoop-picker-reason-${id}`);
const more = (id: string) => screen.getByTestId(`swoop-picker-more-${id}`);
/** the card's menu, opened from the button in its corner. */
async function openMenu(user: ReturnType<typeof userEvent.setup>, id: string) {
  await user.click(more(id));
  return screen.findByTestId(`swoop-picker-menu-${id}`);
}
const itemNames = (menu: HTMLElement) => within(menu).getAllByRole('menuitem').map((item) => item.textContent);

beforeEach(() => {
  siteAdmin = true;
  sites = [{ id: SITE, name: 'Site One' }];
  machines = [];
  swoopOn = true;
  role = 'admin';
  scopes = {};
  machinesScope = undefined;
  mode = 'control';
  excluded = [];
  displaysOf = {};
  localStorage.clear();
  mockOpen.mockClear();
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe('SwoopPicker', () => {
  it('opens a ready machine the way the dashboard does', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    machines = [machine('kiosk.lobby', { osFamily: 'linux' })];
    renderPicker();

    const ready = await screen.findByTestId('swoop-picker-machine-kiosk.lobby');
    expect(ready).toBeEnabled();
    expect(ready).toHaveTextContent('linux');
    expect(screen.queryByTestId('swoop-picker-reason-kiosk.lobby')).toBeNull();

    await user.click(ready);
    expect(open).toHaveBeenCalledWith('/swoop/site-1/kiosk.lobby', '_blank', 'noopener');
  });

  it('groups the machines in the middle of the page, in rows as full as each other', async () => {
    machines = [machine('m1'), machine('m2'), machine('m3'), machine('m4')];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    const group = screen.getByTestId('swoop-picker-grid');
    // auto margins centre it both ways, and a group taller than the page still starts at its top
    expect(group).toHaveClass('m-auto', 'flex', 'flex-wrap', 'justify-center');
    // four machines where three fit are two rows of two, never three and one
    expect(group.style.getPropertyValue('--fit-3')).toBe('2');
    expect(group.style.getPropertyValue('--fit-2')).toBe('2');
    expect(group.style.getPropertyValue('--fit-4')).toBe('4');
    expect(group.style.maxWidth).toContain('var(--cols)');
  });

  it('draws every card the same size, whatever it holds', async () => {
    machines = [
      machine('m-plain'),
      machine('m-offline', { online: false }),
      machine('m-a-very-long-machine-name-that-cannot-fit-on-one-line-of-a-card', {
        osVersion: 'Windows 10 IoT Enterprise LTSC 2021',
        swoopSeats: [{ uid: 'a', displayName: 'Ada Lovelace', ctl: true }],
      }),
    ];
    displaysOf = { 'm-plain': [UHD, UHD, UHD, UHD] };
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m-plain');
    const frames = machines.map((m) => card(m.machineId!).parentElement!);
    for (const frame of frames) {
      expect(frame.tagName).toBe('LI');
      expect(frame).toHaveClass('h-28', 'w-[min(20rem,100%)]', 'rounded-xl', 'border', 'border-border', 'bg-card');
      // the frame takes the hover, so a ready card stays lit under its menu's button and open menu
      expect(frame.classList.contains('hover:bg-accent')).toBe(frame === frames[0] || frame === frames[2]);
      // the button fills the frame, so the whole card opens the machine
      expect(frame.firstElementChild).toHaveClass('h-full', 'w-full');
    }
    expect(card('m-plain')).toHaveClass('cursor-pointer');
    // a long name is cut on its one line and kept whole on hover
    const name = screen.getByText('m-a-very-long-machine-name-that-cannot-fit-on-one-line-of-a-card');
    expect(name).toHaveClass('truncate');
    expect(name).toHaveAttribute('title', 'm-a-very-long-machine-name-that-cannot-fit-on-one-line-of-a-card');
  });

  it("shows the machine's system as the dashboard does, or its platform where the agent reports no version", async () => {
    machines = [machine('m-new', { osFamily: 'macos', osVersion: 'macOS 26.6' }), machine('m-old')];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m-new');
    expect(screen.getByTestId('swoop-picker-os-m-new')).toHaveTextContent('macOS 26.6');
    expect(card('m-old')).toHaveTextContent('windows');
  });

  it('says so on the card of someone who may only watch, and nothing where a click controls', async () => {
    machines = [machine('m1')];
    const { unmount } = renderPicker();
    await screen.findByTestId('swoop-picker-machine-m1');
    expect(card('m1')).not.toHaveTextContent('control');
    expect(card('m1')).not.toHaveAccessibleDescription();
    expect(screen.queryByTestId('swoop-picker-displays-m1')).toBeNull();
    unmount();

    mode = 'view';
    displaysOf = { m1: [UHD] };
    renderPicker();
    const line = await screen.findByTestId('swoop-picker-displays-m1');
    expect(line).toHaveTextContent('view only·3840×2160 @60');
    expect(line.querySelector('svg')).toHaveClass('lucide-eye');
    expect(card('m1')).toHaveAccessibleDescription(/^view only/);
    expect(card('m1')).toBeEnabled();
  });

  it('warns on an empty monitor report but still lets the streamer check for a picture', async () => {
    machines = [machine('m1')];
    displaysOf = { m1: [] };
    renderPicker();
    const button = await screen.findByTestId('swoop-picker-machine-m1');
    expect(button).toHaveAccessibleDescription('no monitor reported');
    expect(button).toBeEnabled();
  });

  it("writes one display out and counts more, on the card's last line", async () => {
    machines = [machine('m-one'), machine('m-two'), machine('m-none')];
    displaysOf = { 'm-one': [UHD], 'm-two': [{ ...UHD, primary: true }, UHD] };
    renderPicker();

    expect(await screen.findByTestId('swoop-picker-displays-m-one')).toHaveTextContent(/^3840×2160 @60$/);
    expect(screen.getByTestId('swoop-picker-displays-m-two')).toHaveTextContent(/^2 displays$/);
    expect(screen.queryByTestId('swoop-picker-displays-m-none')).toBeNull();
    // the line lies over the card, never inside its button
    expect(card('m-one')).not.toContainElement(screen.getByTestId('swoop-picker-displays-m-one'));
  });

  it("lists the other ways in on the card's menu, and control first", async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    machines = [machine('m1')];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    expect(more('m1')).toHaveAccessibleName('more ways to open m1');
    expect(more('m1')).toHaveAttribute('aria-expanded', 'false');
    // in the card's corner, beside the card's button rather than inside it
    expect(card('m1')).not.toContainElement(more('m1'));
    expect(more('m1')).toHaveClass('absolute', 'top-1.5', 'right-1.5');

    const menu = await openMenu(user, 'm1');
    expect(more('m1')).toHaveAttribute('aria-expanded', 'true');
    expect(itemNames(menu)).toEqual(['control', 'view', 'open in owlette swoop']);
    await user.click(within(menu).getByRole('menuitem', { name: 'control' }));
    expect(open).toHaveBeenLastCalledWith('/swoop/site-1/m1', '_blank', 'noopener');

    await user.click(within(await openMenu(user, 'm1')).getByRole('menuitem', { name: 'view' }));
    expect(open).toHaveBeenLastCalledWith('/swoop/site-1/m1?view=1', '_blank', 'noopener');
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('gives the focus back to the menu button when escape closes its menu', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    machines = [machine('m1')];
    renderPicker();

    card('m1').focus();
    await user.tab();
    expect(more('m1')).toHaveFocus();
    await user.keyboard('{Enter}');
    await screen.findByTestId('swoop-picker-menu-m1');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(more('m1')).toHaveFocus();
    expect(open).not.toHaveBeenCalled();
  });

  it('offers someone who may only watch no control, and a card that cannot open no menu', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    machines = [machine('m-watch'), machine('m-offline', { online: false })];
    displaysOf = { 'm-watch': [{ ...UHD, primary: true }, UHD], 'm-offline': [{ ...UHD, primary: true }, UHD] };
    mode = 'view';
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m-watch');
    expect(screen.queryByTestId('swoop-picker-more-m-offline')).toBeNull();
    expect(fireEvent.contextMenu(card('m-offline'))).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();

    const menu = await openMenu(user, 'm-watch');
    // the displays are listed, and none can be picked: a watcher cannot move the picture
    expect(itemNames(menu)).toEqual(['view', 'open in owlette swoop']);
    expect(menu).toHaveTextContent('display 2');
    await user.click(within(menu).getByRole('menuitem', { name: 'view' }));
    expect(open).toHaveBeenCalledWith('/swoop/site-1/m-watch', '_blank', 'noopener');
  });

  it('opens a ready card from the keyboard with enter or space', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    machines = [machine('m1')];
    renderPicker();

    const ready = await screen.findByRole('button', { name: /^m1/ });
    expect(ready).toBe(card('m1'));
    ready.focus();
    await user.keyboard('{Enter}');
    expect(open).toHaveBeenCalledTimes(1);
    await user.keyboard(' ');
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenLastCalledWith('/swoop/site-1/m1', '_blank', 'noopener');
  });

  it('says why each other machine is disabled', async () => {
    machines = [
      machine('m-offline', { online: false }),
      machine('m-old', { capabilities: {} }),
      machine('m-self'),
      machine('m-ready'),
    ];
    // what the viewer page records when the streamer answers `same_machine`
    localStorage.setItem('owlette.swoop.thisMachine', `${SITE}/m-self`);
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m-ready');
    expect(card('m-offline')).toBeDisabled();
    expect(reason('m-offline')).toHaveTextContent(/^offline$/);
    expect(card('m-old')).toBeDisabled();
    expect(reason('m-old')).toHaveTextContent("agent can't stream yet");
    expect(card('m-self')).toBeDisabled();
    expect(reason('m-self')).toHaveTextContent("you're on this machine");
    expect(card('m-ready')).toBeEnabled();
    // the reason is the disabled card's description, and its last line
    expect(card('m-old')).toHaveAccessibleDescription("agent can't stream yet");
    const frame = card('m-old').parentElement!;
    expect(frame.lastElementChild).toBe(reason('m-old'));
    expect(reason('m-old')).toHaveClass('text-muted-foreground');
    expect(card('m-old')).not.toHaveClass('cursor-pointer');
  });

  it("opens a machine on the display picked from its card's menu, as a session tab inside owlette swoop", async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = [machine('m1')];
    displaysOf = { m1: [{ ...UHD, primary: true }, { ...UHD, width: 2160, height: 3840 }] };
    renderPicker({ onOpen: mockOpen });

    await screen.findByTestId('swoop-picker-machine-m1');
    const menu = await openMenu(user, 'm1');
    expect(itemNames(menu)).toEqual(['control', 'view', 'new window', 'display 13840×2160 @60', 'display 22160×3840 @60']);
    await user.click(within(menu).getByRole('menuitem', { name: /display 2/ }));
    expect(mockOpen).toHaveBeenCalledTimes(1);
    expect(mockOpen).toHaveBeenCalledWith({
      siteId: SITE,
      machineId: 'm1',
      control: true,
      firstDisplay: expect.objectContaining({ width: 2160, height: 3840, primary: false }),
    });
    expect(open).not.toHaveBeenCalled();
  });

  it('in a browser the picked display opens in the tab the card would open', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    machines = [machine('m1')];
    displaysOf = { m1: [{ ...UHD, primary: true }, UHD] };
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    await user.click(within(await openMenu(user, 'm1')).getByRole('menuitem', { name: /display 1/ }));
    expect(open).toHaveBeenCalledWith('/swoop/site-1/m1?display=3840x2160p', '_blank', 'noopener');
  });

  it('lists displays that look the same without offering them, and says why', async () => {
    const user = userEvent.setup();
    machines = [machine('m1', { swoopSeats: [{ uid: 'a', displayName: 'Ada Lovelace', ctl: true }] }), machine('m2', { swoopSeats: [{ uid: 'a', displayName: 'Ada Lovelace', ctl: true }] })];
    displaysOf = { m1: [{ ...UHD, primary: true }, UHD, UHD], m2: [{ ...UHD, primary: true }, UHD] };
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    const menu = await openMenu(user, 'm1');
    expect(within(menu).getByRole('menuitem', { name: /display 1/ })).not.toHaveAttribute('aria-disabled');
    expect(within(menu).getByRole('menuitem', { name: /display 2/ })).toHaveAttribute('aria-disabled', 'true');
    expect(within(menu).getByRole('menuitem', { name: /display 3/ })).toHaveAttribute('aria-disabled', 'true');
    expect(menu).toHaveTextContent("displays that look the same can't be told apart from here");
    await user.keyboard('{Escape}');

    // with someone in the session, a pick moves their picture too
    expect(await openMenu(user, 'm2')).toHaveTextContent('switching moves the picture for everyone watching.');
  });

  it('tells an asleep machine from an offline one', async () => {
    machines = [machine('m-asleep', { online: false, asleep: true }), machine('m-ready')];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m-ready');
    expect(card('m-asleep')).toBeDisabled();
    expect(reason('m-asleep')).toHaveTextContent(/^asleep$/);
  });

  it("says so where the site's swoop settings leave a machine out, or this person has no swoop on the site", async () => {
    machines = [machine('m-out'), machine('m-in')];
    excluded = ['m-out'];
    const { unmount } = renderPicker();
    await screen.findByTestId('swoop-picker-machine-m-in');
    expect(card('m-out')).toBeDisabled();
    expect(reason('m-out')).toHaveTextContent('swoop is off for this machine');
    expect(card('m-in')).toBeEnabled();
    unmount();

    excluded = [];
    mode = 'none';
    renderPicker();
    await screen.findByTestId('swoop-picker-machine-m-in');
    expect(card('m-in')).toBeDisabled();
    expect(reason('m-in')).toHaveTextContent("your access to this site doesn't include swoop");
  });

  it('lists online machines first, then by name', async () => {
    machines = [
      machine('zeta'),
      machine('alpha', { online: false }),
      machine('Beta'),
    ];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-zeta');
    const ids = screen
      .getAllByTestId(/^swoop-picker-machine-/)
      .map((el) => el.getAttribute('data-testid'));
    expect(ids).toEqual([
      'swoop-picker-machine-Beta',
      'swoop-picker-machine-zeta',
      'swoop-picker-machine-alpha',
    ]);
  });

  it('gives a site admin the way to swoop settings when swoop is off', async () => {
    swoopOn = false;
    machines = [machine('m1')];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    expect(card('m1')).toBeDisabled();
    expect(reason('m1')).toHaveTextContent('swoop is off for this site');
    const link = within(reason('m1')).getByRole('link', { name: 'open swoop settings' });
    expect(link).toHaveAttribute('href', '/admin/swoop');
    expect(reason('m1')).not.toHaveTextContent('ask a site owner');
  });

  it('tells a member who can turn swoop on', async () => {
    swoopOn = false;
    siteAdmin = false;
    machines = [machine('m1')];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    expect(reason('m1')).toHaveTextContent(
      'swoop is off for this site · ask a site owner or admin to turn it on',
    );
    expect(within(reason('m1')).queryByRole('link')).toBeNull();
  });

  it("reads only the machines in the person's scope on a scoped site, and the whole site on another", async () => {
    const user = userEvent.setup();
    sites = [
      { id: SITE, name: 'Site One' },
      { id: 'site-2', name: 'Site Two' },
    ];
    scopes = { [SITE]: ['m1'] };
    machines = [machine('m1')];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    expect(machinesSiteId).toBe(SITE);
    expect(machinesScope).toEqual(['m1']);

    await user.click(screen.getByTestId('swoop-picker-site'));
    await user.click(within(await screen.findByRole('dialog', { name: 'sites' })).getByRole('button', { name: 'Site Two' }));
    await waitFor(() => expect(machinesSiteId).toBe('site-2'));
    expect(machinesScope).toBeNull();
  });

  it('a scoped admin cannot turn swoop on for the site, so is told who can', async () => {
    // an admin on their own machine, but not of the whole site
    siteAdmin = false;
    scopes = { [SITE]: ['m1'] };
    swoopOn = false;
    machines = [machine('m1')];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    expect(reason('m1')).toHaveTextContent('swoop is off for this site · ask a site owner or admin to turn it on');
    expect(within(reason('m1')).queryByRole('link')).toBeNull();
  });

  it('links back to the dashboard in a browser, not inside owlette swoop', async () => {
    machines = [machine('m1')];
    const { unmount } = renderPicker();
    expect(screen.getByTestId('swoop-picker-dashboard-link')).toHaveAttribute('href', '/dashboard');
    unmount();

    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    renderPicker();
    await screen.findByTestId('swoop-picker-machine-m1');
    expect(screen.queryByTestId('swoop-picker-dashboard-link')).toBeNull();
  });

  it('inside owlette swoop the mark says which owlette swoop is installed, on hover', async () => {
    const user = userEvent.setup();
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    renderPicker();
    await user.hover(screen.getByTestId('swoop-picker-mark'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('owlette swoop v4.1.8');
  });

  it('in a browser the mark has no version to give', async () => {
    const user = userEvent.setup();
    renderPicker();
    await user.hover(screen.getByTestId('swoop-picker-mark'));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it("in a browser, a ready card's menu opens the machine in owlette swoop", async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    machines = [machine('kiosk.lobby')];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-kiosk.lobby');
    const menu = await openMenu(user, 'kiosk.lobby');
    const app = within(menu).getByRole('menuitem', { name: 'open in owlette swoop' });
    expect(app).toBe(screen.getByTestId('swoop-picker-app-kiosk.lobby'));
    await user.click(app);
    expect(mockOpenInViewerApp).toHaveBeenCalledTimes(1);
    expect(mockOpenInViewerApp).toHaveBeenCalledWith('site-1', 'kiosk.lobby');
    // a target of its own: the card's viewer window does not open as well
    expect(open).not.toHaveBeenCalled();
  });

  it('inside owlette swoop the menu offers a new window in place of the app', async () => {
    const user = userEvent.setup();
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = [machine('m1')];
    renderPicker({ onOpen: mockOpen });

    await screen.findByTestId('swoop-picker-machine-m1');
    expect(itemNames(await openMenu(user, 'm1'))).toEqual(['control', 'view', 'new window']);
    expect(screen.queryByTestId('swoop-picker-app-m1')).toBeNull();
  });

  it('inside owlette swoop a ready card hands its machine to the tabs host', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = [machine('kiosk.lobby'), machine('m-offline', { online: false })];
    renderPicker({ onOpen: mockOpen });

    const ready = await screen.findByTestId('swoop-picker-machine-kiosk.lobby');
    await user.click(ready);
    expect(mockOpen).toHaveBeenCalledWith({ siteId: SITE, machineId: 'kiosk.lobby', control: true });
    expect(mockOpen.mock.calls[0][0].firstDisplay).toBeUndefined();
    ready.focus();
    await user.keyboard('{Enter}');
    expect(mockOpen).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
  });

  it('inside owlette swoop a view from the card menu asks the tabs host for a tab without control', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = [machine('m1')];
    renderPicker({ onOpen: mockOpen });

    await screen.findByTestId('swoop-picker-machine-m1');
    await user.click(within(await openMenu(user, 'm1')).getByRole('menuitem', { name: 'view' }));
    expect(mockOpen).toHaveBeenCalledTimes(1);
    expect(mockOpen).toHaveBeenCalledWith({ siteId: SITE, machineId: 'm1', control: false });
    expect(open).not.toHaveBeenCalled();
  });

  it('inside owlette swoop with no tabs host a card opens a window of its own', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = [machine('m1')];
    renderPicker();

    await user.click(await screen.findByTestId('swoop-picker-machine-m1'));
    expect(open).toHaveBeenCalledWith('/swoop/site-1/m1', '_blank', 'noopener');
  });

  it('a right-click on a ready card opens its menu at the pointer, with a new window inside owlette swoop', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = [machine('m1')];
    renderPicker({ onOpen: mockOpen });

    const ready = await screen.findByTestId('swoop-picker-machine-m1');
    // false: the webview's own menu is held back
    expect(fireEvent.contextMenu(ready, { clientX: 120, clientY: 80 })).toBe(false);
    const item = await screen.findByRole('menuitem', { name: 'new window' });
    expect(ready.parentElement!.querySelector('span[aria-haspopup="menu"]')).toHaveStyle({ left: '120px', top: '80px' });
    await user.click(item);
    expect(open).toHaveBeenCalledWith('/swoop/site-1/m1', '_blank', 'noopener');
    expect(mockOpen).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(ready).toHaveFocus();
  });

  it('inside owlette swoop escape closes the right-click menu without opening anything', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = [machine('m1')];
    renderPicker({ onOpen: mockOpen });

    const ready = await screen.findByTestId('swoop-picker-machine-m1');
    fireEvent.contextMenu(ready, { clientX: 10, clientY: 10 });
    await screen.findByRole('menuitem', { name: 'new window' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(ready).toHaveFocus();
    expect(open).not.toHaveBeenCalled();
    expect(mockOpen).not.toHaveBeenCalled();
  });

  it('inside owlette swoop a card that goes offline drops its menu, which stays shut when it is back', async () => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = [machine('m1')];
    const { rerender } = renderPicker();

    fireEvent.contextMenu(await screen.findByTestId('swoop-picker-machine-m1'), { clientX: 10, clientY: 10 });
    await screen.findByRole('menuitem', { name: 'new window' });
    machines = [machine('m1', { online: false })];
    rerender(<SwoopPicker />);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    machines = [machine('m1')];
    rerender(<SwoopPicker />);
    expect(card('m1')).toBeEnabled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('inside owlette swoop shift+enter on a ready card opens a new window', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = [machine('m1')];
    renderPicker({ onOpen: mockOpen });

    (await screen.findByTestId('swoop-picker-machine-m1')).focus();
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('/swoop/site-1/m1', '_blank', 'noopener');
    expect(mockOpen).not.toHaveBeenCalled();
  });

  it('in a browser a right-click opens the same menu, and shift+enter opens the card as enter does', async () => {
    const user = userEvent.setup();
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    machines = [machine('m1')];
    renderPicker();

    const ready = await screen.findByTestId('swoop-picker-machine-m1');
    expect(ready).not.toHaveAttribute('title');
    expect(fireEvent.contextMenu(ready, { clientX: 30, clientY: 40 })).toBe(false);
    expect(itemNames(await screen.findByTestId('swoop-picker-menu-m1'))).toEqual(['control', 'view', 'open in owlette swoop']);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(ready).toHaveFocus();
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('/swoop/site-1/m1', '_blank', 'noopener');
  });

  it("is the window's title bar inside owlette swoop, and only there", async () => {
    machines = [machine('m1')];
    const { unmount } = renderPicker();
    await screen.findByTestId('swoop-picker-machine-m1');
    const browserHeader = screen.getByRole('banner');
    expect(browserHeader).not.toHaveAttribute('data-tauri-drag-region');
    expect(within(browserHeader).getByTestId('swoop-picker-header-row')).toHaveClass('mx-auto');
    expect(within(browserHeader).queryByTestId('window-controls')).toBeNull();
    unmount();

    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    renderPicker();
    await screen.findByTestId('swoop-picker-machine-m1');
    const header = screen.getByRole('banner');
    expect(header).toHaveAttribute('data-tauri-drag-region', 'deep');
    expect(header).toHaveClass('sticky');
    expect(header).toHaveClass('bg-card');
    expect(screen.getByRole('main')).toHaveClass('fade-in-0');
    // the mark sits in the corner, as in the desktop app, not centred like the web page
    expect(within(header).getByTestId('swoop-picker-header-row')).not.toHaveClass('mx-auto');
    expect(within(header).getByTestId('window-controls')).toBeInTheDocument();
    expect(within(header).getByRole('button', { name: 'close' })).toBeInTheDocument();
  });

  it("marks owlette swoop with its own small eye and one plain name, nothing between the words", async () => {
    machines = [machine('m1')];
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    renderPicker();
    await screen.findByTestId('swoop-picker-machine-m1');
    const mark = screen.getByTestId('swoop-picker-mark');
    expect(mark).toHaveTextContent(/^owlette swoop$/);
    // owlette swoop's app icon, the small eye; owlette's own mark is the full one
    expect(mark.querySelector('img')?.getAttribute('src')).toContain('owlette-swoop-icon.png');
    expect(mark.querySelector('svg')).toBeNull();
  });

  it('inside owlette swoop on a mac has no header: the site row is the top bar, beside the traffic lights', async () => {
    machines = [machine('m1')];
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(MAC_APP_UA);
    renderPicker();
    await screen.findByTestId('swoop-picker-machine-m1');
    // the menu bar already names the app
    expect(screen.queryByRole('banner')).toBeNull();
    expect(screen.queryByTestId('swoop-picker-mark')).toBeNull();
    const top = screen.getByTestId('swoop-picker-top');
    expect(top).toHaveAttribute('data-tauri-drag-region', 'deep');
    // the page's tone: with no session tabs above it, a bar of card color would be a header
    expect(top).toHaveClass('bg-background');
    expect(top).not.toHaveClass('bg-card');
    // the traffic lights' room is the bar's first part, not its padding: the site in the
    // middle part is in the middle of the window, not of what the lights leave
    expect(top.children).toHaveLength(3);
    expect(top.children[0]).toHaveStyle({ width: '86px' });
    expect(top).not.toHaveStyle({ paddingLeft: '86px' });
    expect(within(top.children[1] as HTMLElement).getByTestId('swoop-picker-site')).toBeInTheDocument();
  });

  it("puts the site in the middle of the top bar, between the mark and the window's buttons", async () => {
    machines = [machine('m1')];
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    renderPicker();
    await screen.findByTestId('swoop-picker-machine-m1');
    const row = within(screen.getByRole('banner')).getByTestId('swoop-picker-header-row');
    // two equal ends and the site between them, so it is centred whatever the ends hold
    expect(row).toHaveClass('grid', 'grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]', 'items-center');
    // no padding of the bar's own, which would push its middle off the window's
    expect(row.className).not.toMatch(/(^| )p[lrx]-/);
    const [start, middle, end] = Array.from(row.children) as HTMLElement[];
    expect(within(start).getByText('owlette swoop')).toBeInTheDocument();
    expect(within(middle).getByTestId('swoop-picker-site')).toBeInTheDocument();
    expect(within(end).getByTestId('window-controls')).toBeInTheDocument();
    expect(screen.getByRole('main')).not.toContainElement(screen.getByTestId('swoop-picker-site'));
  });

  it('shows the site list even for one site, as the dashboard header does', async () => {
    const user = userEvent.setup();
    machines = [machine('m1')];
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    renderPicker();
    await screen.findByTestId('swoop-picker-machine-m1');
    const site = screen.getByRole('combobox', { name: 'site' });
    expect(site).toHaveTextContent('Site One');
    site.focus();
    await user.keyboard('{ArrowDown}');
    expect(await screen.findByRole('dialog', { name: 'sites' })).toBeInTheDocument();
  });

  it('grows a filter past eight machines', async () => {
    const user = userEvent.setup();
    machines = Array.from({ length: 8 }, (_, i) => machine(`m${i}`));
    const { unmount } = renderPicker();
    await screen.findByTestId('swoop-picker-machine-m0');
    expect(screen.queryByLabelText('filter machines')).toBeNull();
    unmount();

    machines = [...machines, machine('lobby-wall')];
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    renderPicker();
    // in the top bar's far end, which stays put while the group under it re-centres
    expect(screen.getByRole('banner')).toContainElement(await screen.findByLabelText('filter machines'));
    await user.type(screen.getByLabelText('filter machines'), 'lobby');
    expect(within(screen.getByTestId('swoop-picker-grid')).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getAllByTestId(/^swoop-picker-machine-/)).toHaveLength(1);
    expect(card('lobby-wall')).toBeInTheDocument();
  });

  it('opens on the site this browser last used, like the dashboard', async () => {
    sites = [
      { id: SITE, name: 'Site One' },
      { id: 'site-2', name: 'Site Two' },
    ];
    machines = [machine('m1')];
    localStorage.setItem('owlette_current_site', 'site-2');
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    expect(screen.getByTestId('swoop-picker-site')).toHaveTextContent('Site Two');
    expect(machinesSiteId).toBe('site-2');
  });

  it('says so when there is no site, or no machine', () => {
    sites = [];
    const { unmount } = renderPicker();
    expect(screen.getByText("you're not a member of any site yet")).toBeInTheDocument();
    unmount();

    sites = [{ id: SITE, name: 'Site One' }];
    renderPicker();
    expect(screen.getByText('no machines in this site yet')).toBeInTheDocument();
  });

  it('lists the sites in a popover and switches to the one picked', async () => {
    const user = userEvent.setup();
    updateLastSite.mockClear();
    sites = [
      { id: SITE, name: 'Site One' },
      { id: 'site-2', name: 'Site Two' },
    ];
    machines = [machine('m1')];
    renderPicker();

    const trigger = screen.getByRole('combobox', { name: 'site' });
    expect(trigger).toBe(screen.getByTestId('swoop-picker-site'));
    expect(trigger).toHaveTextContent('Site One');
    await user.click(trigger);
    const list = await screen.findByRole('dialog', { name: 'sites' });
    // two sites: no filter
    expect(within(list).queryByRole('textbox')).toBeNull();
    expect(within(list).getByRole('button', { name: 'Site One' })).toHaveAttribute('aria-current', 'true');
    await user.click(within(list).getByRole('button', { name: 'Site Two' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'sites' })).toBeNull());
    expect(trigger).toHaveTextContent('Site Two');
    expect(machinesSiteId).toBe('site-2');
    expect(updateLastSite).toHaveBeenCalledWith('site-2');
  });

  const elevenSites = () => [
    { id: SITE, name: 'Site One' },
    ...Array.from({ length: 10 }, (_, i) => ({ id: `harbor-${i}`, name: `Harbor ${i}` })),
  ];

  it('past five sites the list opens on the site filter, and enter picks the first match', async () => {
    const user = userEvent.setup();
    updateLastSite.mockClear();
    sites = elevenSites();
    machines = [machine('m1')];
    renderPicker();

    // down opens the list, as it did on the select
    screen.getByTestId('swoop-picker-site').focus();
    await user.keyboard('{ArrowDown}');
    const list = await screen.findByRole('dialog', { name: 'sites' });
    const filter = within(list).getByRole('textbox', { name: 'filter sites' });
    await waitFor(() => expect(filter).toHaveFocus());
    await user.keyboard('harbor 7');
    const siteRows = within(list).getAllByRole('button', { name: (name) => name !== 'clear filter' });
    expect(siteRows.map((button) => button.textContent)).toEqual(['Harbor 7']);
    await user.keyboard('{Enter}');

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'sites' })).toBeNull());
    expect(screen.getByTestId('swoop-picker-site')).toHaveTextContent('Harbor 7');
    expect(machinesSiteId).toBe('harbor-7');
    expect(updateLastSite).toHaveBeenCalledWith('harbor-7');
  });

  it('escape clears the site filter and keeps the list open; the next escape closes it', async () => {
    const user = userEvent.setup();
    updateLastSite.mockClear();
    sites = elevenSites();
    machines = [machine('m1')];
    renderPicker();

    await user.click(screen.getByTestId('swoop-picker-site'));
    const list = await screen.findByRole('dialog', { name: 'sites' });
    const filter = within(list).getByRole('textbox', { name: 'filter sites' });
    await waitFor(() => expect(filter).toHaveFocus());
    await user.keyboard('harbor');
    await user.keyboard('{Escape}');

    expect(filter).toHaveValue('');
    expect(screen.getByRole('dialog', { name: 'sites' })).toBe(list);

    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'sites' })).toBeNull());
    expect(screen.getByTestId('swoop-picker-site')).toHaveFocus();
    expect(updateLastSite).not.toHaveBeenCalled();
  });
});

describe('SwoopPicker — the main menu under the session tabs', () => {
  const nineMachines = () => Array.from({ length: 9 }, (_, i) => machine(`m${i}`));

  it('on windows the tabs lead the title bar in place of the mark, in the session bar', async () => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = nineMachines();
    renderPicker({ lead: LEAD, onOpen: mockOpen });
    await screen.findByTestId('swoop-picker-machine-m0');

    const header = screen.getByRole('banner');
    expect(header).toHaveAttribute('data-tauri-drag-region', 'deep');
    expect(header).toHaveClass('sticky');
    expect(screen.queryByTestId('swoop-picker-mark')).toBeNull();
    const row = within(header).getByTestId('swoop-picker-header-row');
    expect(row).toHaveClass('flex', ...SESSION_BAR);
    // the tabs, then the site picker and the filter, then the window's buttons
    const [lead, menu, controls] = Array.from(row.children) as HTMLElement[];
    expect(row.children).toHaveLength(3);
    expect(within(lead).getByTestId('tab-strip')).toBeInTheDocument();
    // the tabs take the room that is left, so they shrink before the site picker does
    expect(lead).toHaveClass('min-w-0', 'flex-1');
    expect(within(menu).getByTestId('swoop-picker-site')).toBeInTheDocument();
    expect(within(menu).getByLabelText('filter machines')).toBeInTheDocument();
    expect(menu).toHaveClass('shrink-0');
    expect(controls).toBe(within(header).getByTestId('window-controls'));
  });

  it('on a mac the tabs follow the traffic lights, and the bar wears the session bar\'s tone', async () => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(MAC_APP_UA);
    machines = nineMachines();
    renderPicker({ lead: LEAD, onOpen: mockOpen });
    await screen.findByTestId('swoop-picker-machine-m0');

    expect(screen.queryByRole('banner')).toBeNull();
    expect(screen.queryByTestId('swoop-picker-mark')).toBeNull();
    const top = screen.getByTestId('swoop-picker-top');
    expect(top).toHaveAttribute('data-tauri-drag-region', 'deep');
    expect(top).toHaveClass('flex', 'sticky', ...SESSION_BAR);
    expect(top).not.toHaveClass('bg-background');
    const [lights, lead, menu] = Array.from(top.children) as HTMLElement[];
    expect(top.children).toHaveLength(3);
    expect(lights).toHaveStyle({ width: '86px' });
    expect(within(lead).getByTestId('tab-strip')).toBeInTheDocument();
    expect(lead).toHaveClass('min-w-0', 'flex-1');
    expect(within(menu).getByTestId('swoop-picker-site')).toBeInTheDocument();
    expect(within(menu).getByLabelText('filter machines')).toBeInTheDocument();
    expect(screen.queryByTestId('window-controls')).toBeNull();
  });

  it('with the menu out of the bar, the site picker and the filter sit in a row at the top of the page', async () => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = nineMachines();
    renderPicker({ lead: LEAD, menuInBar: false, onOpen: mockOpen });
    await screen.findByTestId('swoop-picker-machine-m0');

    const row = within(screen.getByRole('banner')).getByTestId('swoop-picker-header-row');
    expect(row.children).toHaveLength(2);
    expect(within(row).getByTestId('tab-strip')).toBeInTheDocument();
    expect(within(row).getByTestId('window-controls')).toBeInTheDocument();
    expect(within(row).queryByTestId('swoop-picker-site')).toBeNull();
    expect(within(row).queryByLabelText('filter machines')).toBeNull();

    const main = screen.getByRole('main');
    const [menu, grid] = Array.from(main.children) as HTMLElement[];
    expect(within(menu).getByTestId('swoop-picker-site')).toBeInTheDocument();
    expect(within(menu).getByLabelText('filter machines')).toBeInTheDocument();
    expect(grid).toBe(screen.getByTestId('swoop-picker-grid'));
  });

  it('with the menu out of the bar on a mac, the bar keeps only the lights and the tabs', async () => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(MAC_APP_UA);
    machines = nineMachines();
    renderPicker({ lead: LEAD, menuInBar: false, onOpen: mockOpen });
    await screen.findByTestId('swoop-picker-machine-m0');

    const top = screen.getByTestId('swoop-picker-top');
    expect(top.children).toHaveLength(2);
    expect(within(top).queryByTestId('swoop-picker-site')).toBeNull();
    expect(screen.getByRole('main')).toContainElement(screen.getByTestId('swoop-picker-site'));
    expect(screen.getByRole('main')).toContainElement(screen.getByLabelText('filter machines'));
  });

  it("says open in a tab on a ready card whose machine has a session tab, and on no other", async () => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
    machines = [machine('m-tab'), machine('m-watch-tab'), machine('m-plain'), machine('m-off-tab', { online: false })];
    displaysOf = { 'm-tab': [UHD], 'm-plain': [UHD] };
    const openKeys = new Set([`${SITE}/m-tab`, `${SITE}/m-watch-tab`, `${SITE}/m-off-tab`, 'site-2/m-plain']);
    renderPicker({ lead: LEAD, openKeys, onOpen: mockOpen });
    await screen.findByTestId('swoop-picker-machine-m-tab');

    const line = screen.getByTestId('swoop-picker-displays-m-tab');
    expect(line).toHaveTextContent(/^open in a tab$/);
    expect(line).toHaveClass('text-primary');
    expect(line).not.toHaveClass('text-muted-foreground');
    expect(card('m-tab')).toHaveAccessibleDescription('open in a tab');
    // a machine with no displays reported still says it
    expect(screen.getByTestId('swoop-picker-displays-m-watch-tab')).toHaveTextContent(/^open in a tab$/);
    // the same machine id on another site is another machine
    const plain = screen.getByTestId('swoop-picker-displays-m-plain');
    expect(plain).toHaveTextContent(/^3840×2160 @60$/);
    expect(plain).toHaveClass('text-muted-foreground');
    // a card that cannot open says why, as it does today
    expect(reason('m-off-tab')).toHaveTextContent(/^offline$/);
  });

  it('a card says open in a tab in place of view only, for someone who may only watch', async () => {
    mode = 'view';
    machines = [machine('m1')];
    displaysOf = { m1: [UHD] };
    renderPicker({ openKeys: new Set([`${SITE}/m1`]), onOpen: mockOpen });

    expect(await screen.findByTestId('swoop-picker-displays-m1')).toHaveTextContent(/^open in a tab$/);
  });
});

describe('SwoopPicker — who is in the session', () => {
  const ada = { uid: 'uid-ada', displayName: 'Ada Lovelace', ctl: true };
  const bob = { uid: 'uid-bob', displayName: 'Bob Watcher', ctl: false };
  /** the people beside a card's machine name: the span their full names hover on. */
  const peopleOn = (id: string, everyone: string) => within(card(id)).getByTitle(everyone);
  /** the icon drawn before a short name. */
  const iconOf = (name: HTMLElement) => name.parentElement!.querySelector('svg');

  it('names one in control with a pointer and one watching with an eye, beside the machine', async () => {
    machines = [machine('m1', { swoopViewers: 2, swoopSeats: [ada, bob] })];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    const people = peopleOn('m1', 'Ada Lovelace, Bob Watcher');
    expect(iconOf(within(people).getByText('Ada L.'))).toHaveClass('lucide-mouse-pointer-2');
    expect(iconOf(within(people).getByText('Bob W.'))).toHaveClass('lucide-eye');
    expect(within(people).getByText('2 in the session: Ada Lovelace, Bob Watcher')).toHaveClass('sr-only');
    // a screen reader hears the sentence, not the short names drawn for the eye
    expect(card('m1')).toHaveAccessibleName(/2 in the session: Ada Lovelace, Bob Watcher/);
    expect(card('m1')).not.toHaveAccessibleName(/Ada L[.]/);
    // on the right of the name row, and never wider than its share of it
    // on the second row beside the platform, at its end: the name's row stays the name's
    expect(people).toHaveClass('ml-auto', 'justify-end');
    expect(people.parentElement).toHaveTextContent(/^windows/);
    expect(screen.getByText('m1')).toHaveClass('flex-1', 'truncate');
  });

  it('shows two people and counts the rest', async () => {
    const cy = { uid: 'uid-cy', displayName: 'Cy Third', ctl: false };
    machines = [machine('m1', { swoopViewers: 3, swoopSeats: [ada, bob, cy] })];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    const people = peopleOn('m1', 'Ada Lovelace, Bob Watcher, Cy Third');
    expect(within(people).getByText('+1')).toBeInTheDocument();
    expect(within(people).queryByText('Cy T.')).toBeNull();
    expect(within(people).getByText('3 in the session: Ada Lovelace, Bob Watcher, Cy Third')).toBeInTheDocument();
  });

  it('marks your own account (you)', async () => {
    machines = [machine('m1', { swoopViewers: 2, swoopSeats: [{ uid: 'u1', displayName: 'Una One', ctl: true }, bob] })];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    const people = peopleOn('m1', 'Una One (you), Bob Watcher');
    expect(within(people).getByText('Una O. (you)')).toBeInTheDocument();
    expect(within(people).getByText('Bob W.')).toBeInTheDocument();
    expect(within(people).getByText('2 in the session: Una One (you), Bob Watcher')).toBeInTheDocument();
  });

  it('calls someone with no name viewer', async () => {
    machines = [machine('m1', { swoopViewers: 1, swoopSeats: [{ uid: 'uid-anon', displayName: null, ctl: false }] })];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    const people = peopleOn('m1', 'viewer');
    expect(within(people).getByText('viewer')).toBeInTheDocument();
    expect(within(people).getByText('1 in the session: viewer')).toBeInTheDocument();
  });

  it('names one person in two tabs once, in control if either tab is', async () => {
    machines = [machine('m1', { swoopViewers: 2, swoopSeats: [bob, { ...bob, ctl: true }] })];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    const people = peopleOn('m1', 'Bob Watcher');
    expect(within(people).getAllByText('Bob W.')).toHaveLength(1);
    expect(iconOf(within(people).getByText('Bob W.'))).toHaveClass('lucide-mouse-pointer-2');
    expect(within(people).getByText('1 in the session: Bob Watcher')).toBeInTheDocument();
  });

  it('names nobody on an offline or incapable card, whatever the mirror says, or when nobody is in', async () => {
    machines = [
      machine('m-offline', { online: false, swoopViewers: 1, swoopSeats: [ada] }),
      machine('m-old', { capabilities: {}, swoopViewers: 1, swoopSeats: [ada] }),
      machine('m-empty', { swoopViewers: 0, swoopSeats: [] }),
    ];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m-empty');
    for (const id of ['m-offline', 'm-old', 'm-empty']) {
      expect(card(id)).not.toHaveTextContent(/Ada|in the session/);
    }
  });

  it('shows no bare count: a machine with a count and no seats shows nothing', async () => {
    machines = [machine('m1', { swoopViewers: 2 })];
    renderPicker();

    await screen.findByTestId('swoop-picker-machine-m1');
    expect(card('m1')).not.toHaveTextContent(/2|watching|in the session/);
  });
});

describe("SwoopPicker in the server's html", () => {
  // the root layout's provider carries what the request's ua said
  const serve = (platform: 'windows' | null) =>
    renderToString(
      <ViewerAppProvider platform={platform} nativeKeys={false} version={platform ? '4.1.8' : null}>
        <TooltipProvider delayDuration={0}>
          <SwoopPicker />
        </TooltipProvider>
      </ViewerAppProvider>,
    );

  it('has no way back to the dashboard inside owlette swoop, so none flashes on load', () => {
    machines = [machine('m1')];
    const html = serve('windows');
    expect(html).not.toContain('swoop-picker-dashboard-link');
    expect(html).toContain('data-tauri-drag-region');
  });

  it('links back to the dashboard in a browser', () => {
    machines = [machine('m1')];
    const html = serve(null);
    expect(html).toContain('swoop-picker-dashboard-link');
    expect(html).not.toContain('data-tauri-drag-region');
  });
});
