"""hoot's display tools on macos: the two reads, and the set.

coregraphics is a stand-in that answers the calls display_macos makes, so
every test here runs on all three ci legs and none of them reads a real
display, and none changes one: the stand-in's displays are its own. it keeps
every reference it hands out until that same reference is released: a call
that leaks one, or releases one it was only lent, fails, since the agent that
makes these calls runs for weeks.
"""

import sys
import time
from types import SimpleNamespace

import pytest

import display_macos
import display_profile
import display_tools
import mcp_tools
import osadapter
import shared_utils

BUILT_IN = '37D8832A-2D66-02CA-B9F7-8F30A301B230'
EXTERNAL = '5B0A6F1E-93C4-4D7A-8E21-0C6D2F4A9B17'
LIST_CALL = 'CGGetOnlineDisplayList'
BEGIN_CALL = 'CGBeginDisplayConfiguration'
FOR_SESSION, PERMANENTLY = 1, 2


def mode(width, height, hz=60.0, scale=1, usable=True):
    return SimpleNamespace(width=width, height=height, pixel_width=width * scale,
                           pixel_height=height * scale, hz=hz, usable=usable)


def display(number, uuid, current, x=0, y=0, **over):
    made = SimpleNamespace(
        id=number, uuid=uuid, mode=current, modes=[current], x=x, y=y, rotation=0.0,
        main=(x, y) == (0, 0), builtin=False, asleep=False, mirrors=0)
    vars(made).update(over)
    return made


def retina(**over):
    """The 15-inch MacBook Air the reader was measured on: 1710 by 1107 points at 2x."""
    return display(1, BUILT_IN, mode(1710, 1107, scale=2), builtin=True, **over)


class Quartz:
    """CoreGraphics, ColorSync and CoreFoundation as display_macos calls them."""

    def __init__(self, displays):
        self.displays = displays
        self.user = 'kiosk'
        self.list_error = 0
        self.mode_options = object()
        self.calls = []
        self.held = []
        self.remote_apply = True
        self.completed = []        # (option, {display: its mode}) for every complete call
        self.complete_errors = []  # what each complete call answers or raises, in order; 0 once spent
        self.configure_error = 0
        self.lands = None          # (display, mode) -> the mode it comes up in instead
        self.changes_on_error = False  # a complete call that errors and changes the displays anyway
        self.stale_reads = 0       # how many reads after a change still answer the old mode
        self._stale, self._old = 0, {}

    def _display(self, number):
        return next(d for d in self.displays if d.id == number)

    def _hold(self, reference):
        if reference is not None:
            self.held.append(reference)
        return reference

    def _release(self, reference):
        held = [i for i, kept in enumerate(self.held) if kept is reference]
        assert held, f'released a reference that was not held: {reference!r}'
        del self.held[held[0]]

    def __getattr__(self, name):
        answer = getattr(type(self), f'_{name}', None)
        if answer is None:
            raise AttributeError(name)

        def call(*args):
            self.calls.append(name)
            return answer(self, *args)
        return call

    def _CGGetOnlineDisplayList(self, limit, ids, count):
        if self.list_error:
            return self.list_error
        for i, listed in enumerate(self.displays[:limit]):
            ids[i] = listed.id
        count._obj.value = min(limit, len(self.displays))
        return 0

    def _CGDisplayCreateUUIDFromDisplayID(self, number):
        uuid = self._display(number).uuid
        return self._hold(uuid and ['uuid', uuid])

    def _CFUUIDCreateString(self, allocator, uuid):
        return self._hold(['string', uuid[1]])

    def _CFStringGetCString(self, string, buffer, size, encoding):
        buffer.value = string[1].encode()
        return True

    def _CFRelease(self, reference):
        self._release(reference)

    def _CGDisplayModeRelease(self, reference):
        self._release(reference)

    def _CGDisplayCopyDisplayMode(self, number):
        if self._stale and number in self._old:
            self._stale -= 1
            return self._hold(self._old[number])
        return self._hold(self._display(number).mode)

    def _CGDisplayCopyAllDisplayModes(self, number, options):
        modes = self._display(number).modes
        if modes is None:
            return None
        if options is not self.mode_options:
            # as measured: without the option macos lists no hidpi mode at all
            modes = [m for m in modes if m.pixel_width == m.width]
        return self._hold(list(modes))

    def _CFArrayGetCount(self, array):
        return len(array)

    def _CFArrayGetValueAtIndex(self, array, index):
        return array[index]

    def _CGDisplayModeGetWidth(self, m):
        return m.width

    def _CGDisplayModeGetHeight(self, m):
        return m.height

    def _CGDisplayModeGetPixelWidth(self, m):
        return m.pixel_width

    def _CGDisplayModeGetPixelHeight(self, m):
        return m.pixel_height

    def _CGDisplayModeGetRefreshRate(self, m):
        return m.hz

    def _CGDisplayModeIsUsableForDesktopGUI(self, m):
        return m.usable

    def _CGDisplayBounds(self, number):
        d = self._display(number)
        return SimpleNamespace(origin=SimpleNamespace(x=float(d.x), y=float(d.y)))

    def _CGDisplayRotation(self, number):
        return self._display(number).rotation

    def _CGDisplayIsMain(self, number):
        return int(self._display(number).main)

    def _CGDisplayIsBuiltin(self, number):
        return int(self._display(number).builtin)

    def _CGDisplayIsAsleep(self, number):
        return int(self._display(number).asleep)

    def _CGDisplayIsInMirrorSet(self, number):
        return int(bool(self._display(number).mirrors)
                   or any(d.mirrors == number for d in self.displays))

    def _CGBeginDisplayConfiguration(self, config):
        self.pending = {}
        config._obj.value = 1
        return 0

    def _CGConfigureDisplayWithDisplayMode(self, config, number, m, options):
        # a mode read out of a list is only lent, and dies with the list
        assert any(m is kept or (type(kept) is list and any(m is lent for lent in kept))
                   for kept in self.held), 'configured a mode whose list was already released'
        if self.configure_error:
            return self.configure_error
        self.pending[number] = m
        return 0

    def _CGCancelDisplayConfiguration(self, config):
        self.pending = None
        return 0

    def _CGCompleteDisplayConfiguration(self, config, option):
        self.completed.append((option, {
            number: (m.width, m.height, m.pixel_width // m.width * 100, m.hz)
            for number, m in self.pending.items()}))
        error = self.complete_errors.pop(0) if self.complete_errors else 0
        if isinstance(error, Exception):
            raise error
        if not error or self.changes_on_error:
            self._old = {number: self._display(number).mode for number in self.pending}
            self._stale = self.stale_reads
            for number, m in self.pending.items():
                self._display(number).mode = self.lands(number, m) if self.lands else m
        return error

    def _CGDisplayMirrorsDisplay(self, number):
        return self._display(number).mirrors


@pytest.fixture
def mac(monkeypatch):
    """A Mac whose displays are whatever the test puts on `mac.displays`."""
    quartz = Quartz([retina()])
    # before the platform is swapped: saving the real console_user resolves
    # this os's own adapter, and the mac one does not import on windows
    monkeypatch.setattr(osadapter, 'console_user', lambda: quartz.user)
    monkeypatch.setattr(sys, 'platform', 'darwin')
    monkeypatch.setattr(display_macos, '_frameworks', lambda: quartz)
    monkeypatch.setattr(display_macos, '_SETTLE_SECONDS', 0)
    monkeypatch.setattr(display_macos, '_last_change', float('-inf'))
    monkeypatch.setattr(
        shared_utils, 'read_config',
        lambda keys=None, *args, **kwargs:
        quartz.remote_apply if keys == ['displays', 'remoteApplyEnabled'] else None)
    yield quartz
    assert quartz.held == [], 'a coregraphics reference was copied and never released'


# ─── get_display_layout ─────────────────────────────────────────────────────


def test_one_display_is_still_a_list(mac):
    assert display_tools.get_layout() == {'platform': 'macos', 'monitors': [{
        'displayId': BUILT_IN,
        'friendlyName': '',
        'resolution': {'width': 1710, 'height': 1107},
        'pixelWidth': 3420,
        'pixelHeight': 2214,
        'hidpi': True,
        'scalePct': 200,
        'refreshHz': 60,
        'rotation': 0,
        'position': {'x': 0, 'y': 0},
        'primary': True,
        'mirrorOf': None,
        'builtin': True,
        'asleep': False,
    }]}


def test_a_retina_panel_beside_an_external_at_1x(mac):
    mac.displays = [
        retina(),
        display(2, EXTERNAL, mode(2560, 1440, hz=144.0), x=1710, y=-333),
    ]

    panel, external = display_tools.get_layout()['monitors']

    assert (panel['hidpi'], panel['scalePct'], panel['builtin']) == (True, 200, True)
    assert external['displayId'] == EXTERNAL
    assert external['resolution'] == {'width': 2560, 'height': 1440}
    assert (external['pixelWidth'], external['pixelHeight']) == (2560, 1440)
    assert (external['hidpi'], external['scalePct'], external['builtin']) == (False, 100, False)
    assert external['refreshHz'] == 144
    assert external['position'] == {'x': 1710, 'y': -333}
    assert [panel['primary'], external['primary']] == [True, False]


def test_a_mirrored_display_names_the_display_it_duplicates(mac):
    mac.displays = [
        retina(),
        display(2, EXTERNAL, mode(1710, 1107, scale=2), main=False, mirrors=1),
    ]

    monitors = display_tools.get_layout()['monitors']

    assert [m['mirrorOf'] for m in monitors] == [None, BUILT_IN]


def test_a_turned_display_reports_its_rotation(mac):
    mac.displays = [
        retina(),
        display(2, EXTERNAL, mode(1080, 1920), x=1710, rotation=90.0),
    ]

    turned = display_tools.get_layout()['monitors'][1]

    assert turned['rotation'] == 90
    # the size is the one macos lists the mode under, so it is found in the modes
    assert turned['resolution'] == {'width': 1080, 'height': 1920}
    assert display_tools.get_modes()['displays'][1]['modes'][0]['width'] == 1080


def test_an_asleep_display_is_listed_and_says_so(mac):
    mac.displays = [retina(asleep=True)]

    (monitor,) = display_tools.get_layout()['monitors']

    assert monitor['asleep'] is True
    assert monitor['resolution'] == {'width': 1710, 'height': 1107}


@pytest.mark.parametrize('reported,read', [(0.0, 60), (59.94005994, 59.94), (120.0, 120)])
def test_a_refresh_rate_keeps_two_decimals_and_one_not_reported_is_60(mac, reported, read):
    mac.displays = [display(1, BUILT_IN, mode(1440, 900, hz=reported, scale=2))]

    assert display_tools.get_layout()['monitors'][0]['refreshHz'] == read
    assert display_tools.get_modes()['displays'][0]['modes'][0]['refreshHz'] == [read]


@pytest.mark.parametrize('uuid', [None, EXTERNAL])
def test_a_display_that_goes_away_during_the_read_is_left_out(mac, uuid):
    mac.displays = [retina(), display(2, uuid, None, x=1710, modes=None)]

    assert [m['displayId'] for m in display_tools.get_layout()['monitors']] == [BUILT_IN]
    if uuid is None:
        assert [d['displayId'] for d in display_tools.get_modes()['displays']] == [BUILT_IN]


@pytest.mark.parametrize('read,listed', [
    (display_tools.get_layout, 'monitors'), (display_tools.get_modes, 'displays'),
])
def test_displays_listed_and_none_of_them_readable_is_an_error(mac, read, listed):
    mac.displays = [display(1, None, None, modes=None), display(2, None, None, modes=None)]

    result = read()

    assert result['error'] == 'display_enumeration_failed'
    assert 'listed 2' in result['message']
    assert listed not in result


def test_a_mac_with_no_display_connected_answers_an_empty_list(mac):
    mac.displays = []

    assert display_tools.get_layout() == {'platform': 'macos', 'monitors': []}
    assert display_tools.get_modes() == {'platform': 'macos', 'displays': []}


# ─── get_display_modes ──────────────────────────────────────────────────────


def test_modes_are_grouped_per_size_and_hidpi_with_unusable_ones_left_out(mac):
    mac.displays = [
        retina(modes=[
            mode(1440, 932, scale=2),
            mode(1920, 1200),
            mode(1710, 1107, scale=2),
            mode(1920, 1200, scale=2),
            mode(2880, 1864, hz=60.0), mode(2880, 1864, hz=120.0), mode(2880, 1864, hz=120.0),
            mode(640, 480, usable=False),
        ]),
        display(2, EXTERNAL, mode(2560, 1440), x=1710, modes=[
            mode(2560, 1440, hz=59.94005994), mode(2560, 1440, hz=60.0), mode(1280, 720, hz=50.0),
        ]),
    ]

    assert display_tools.get_modes() == {'platform': 'macos', 'displays': [
        {
            'displayId': BUILT_IN,
            'modes': [
                {'width': 2880, 'height': 1864, 'pixelWidth': 2880, 'pixelHeight': 1864,
                 'hidpi': False, 'refreshHz': [120, 60]},
                {'width': 1920, 'height': 1200, 'pixelWidth': 3840, 'pixelHeight': 2400,
                 'hidpi': True, 'refreshHz': [60]},
                {'width': 1920, 'height': 1200, 'pixelWidth': 1920, 'pixelHeight': 1200,
                 'hidpi': False, 'refreshHz': [60]},
                {'width': 1710, 'height': 1107, 'pixelWidth': 3420, 'pixelHeight': 2214,
                 'hidpi': True, 'refreshHz': [60]},
                {'width': 1440, 'height': 932, 'pixelWidth': 2880, 'pixelHeight': 1864,
                 'hidpi': True, 'refreshHz': [60]},
            ],
            'scalePcts': [100, 200],
        },
        {
            'displayId': EXTERNAL,
            'modes': [
                {'width': 2560, 'height': 1440, 'pixelWidth': 2560, 'pixelHeight': 1440,
                 'hidpi': False, 'refreshHz': [60, 59.94]},
                {'width': 1280, 'height': 720, 'pixelWidth': 1280, 'pixelHeight': 720,
                 'hidpi': False, 'refreshHz': [50]},
            ],
            'scalePcts': [100],
        },
    ]}


def test_the_mode_a_display_is_in_is_one_of_the_modes_listed_for_it(mac):
    """macOS lists a Retina panel's HiDPI modes only when asked for them."""
    mac.displays = [retina(modes=[mode(2880, 1864), mode(1710, 1107, scale=2)])]

    (monitor,) = display_tools.get_layout()['monitors']
    (listed,) = display_tools.get_modes()['displays']

    assert {'width': 1710, 'height': 1107, 'pixelWidth': 3420, 'pixelHeight': 2214,
            'hidpi': True, 'refreshHz': [monitor['refreshHz']]} in listed['modes']
    assert monitor['scalePct'] in listed['scalePcts']


def test_a_display_whose_mode_list_could_not_be_read_is_still_listed(mac):
    mac.displays = [retina(modes=None)]

    assert display_tools.get_modes()['displays'] == [
        {'displayId': BUILT_IN, 'modes': [], 'scalePcts': []},
    ]


# ─── refusals ───────────────────────────────────────────────────────────────


@pytest.mark.parametrize('read,listed', [
    (display_tools.get_layout, 'monitors'), (display_tools.get_modes, 'displays'),
])
def test_nobody_signed_in_is_an_error_not_an_empty_list(mac, read, listed):
    mac.user = None

    result = read()

    assert result['error'] == 'display_enumeration_failed'
    assert 'nobody is signed in' in result['message']
    assert listed not in result
    assert mac.calls == []


@pytest.mark.parametrize('read,listed', [
    (display_tools.get_layout, 'monitors'), (display_tools.get_modes, 'displays'),
])
def test_a_list_coregraphics_refuses_is_an_error_not_an_empty_list(mac, read, listed):
    mac.list_error = 1001

    result = read()

    assert result['error'] == 'display_enumeration_failed'
    assert '1001' in result['message']
    assert listed not in result
    assert mac.calls == [LIST_CALL]


@pytest.mark.parametrize('read', [display_tools.get_layout, display_tools.get_modes])
def test_the_displays_kill_switch_refuses_a_macs_reads(mac, read):
    assert read({'displays': {'enabled': False}})['error'] == 'displays_disabled'
    assert mac.calls == []


# ─── dispatch ───────────────────────────────────────────────────────────────


def test_both_reads_are_dispatched_by_name_on_a_mac(mac):
    layout = mcp_tools.execute_tool('get_display_layout', {})
    modes = mcp_tools.execute_tool('get_display_modes', {})

    assert layout['monitors'][0]['displayId'] == BUILT_IN
    assert modes['displays'][0]['displayId'] == BUILT_IN


# ─── set_display_modes ──────────────────────────────────────────────────────


def panel(**over):
    """The built-in panel with the modes a change can pick between."""
    is_in = mode(1710, 1107, scale=2)
    return display(1, BUILT_IN, is_in, builtin=True, **{'modes': [
        mode(2880, 1864), mode(1920, 1200, scale=2), mode(1920, 1200), is_in,
        mode(1440, 932, scale=2), mode(640, 480, usable=False),
    ], **over})


def external(**over):
    is_in = mode(2560, 1440)
    return display(2, EXTERNAL, is_in, x=1710, **{'modes': [
        mode(2560, 1440, hz=144.0), is_in, mode(2560, 1440, hz=59.94005994),
        mode(1920, 1080, hz=60.0), mode(1920, 1080, hz=50.0),
    ], **over})


@pytest.fixture
def audit():
    """A firebase client that keeps what it was asked to log."""
    logged = []
    client = SimpleNamespace(
        logged=logged,
        log_event=lambda **event: logged.append(event),
        send_display_alert=lambda action, data: None)
    return client


def set_modes(*entries, **kwargs):
    return display_tools.set_modes({'displays': list(entries)}, **kwargs)


def test_one_display_is_set_for_the_session_read_back_and_only_then_kept(mac):
    mac.displays = [panel()]

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})

    assert result == {
        'platform': 'macos',
        'displays': [{
            'displayId': BUILT_IN, 'width': 1920, 'height': 1200, 'refreshHz': 60,
            'scalePct': 200, 'position': {'x': 0, 'y': 0},
            'pixelWidth': 3840, 'pixelHeight': 2400, 'hidpi': True,
        }],
        'layoutStored': False,
        'layoutNote': 'macos is asked to keep the mode itself; owlette stores no layout '
                      'for a mac and has no auto-restore there',
    }
    assert mac.completed == [
        (FOR_SESSION, {1: (1920, 1200, 200, 60.0)}),
        (PERMANENTLY, {1: (1920, 1200, 200, 60.0)}),
    ]


def test_two_displays_change_in_one_transaction(mac):
    mac.displays = [panel(), external()]

    result = set_modes(
        {'display_id': EXTERNAL, 'width': 1920, 'height': 1080},
        {'display_id': BUILT_IN, 'width': 1440, 'height': 932})

    both = {2: (1920, 1080, 100, 60.0), 1: (1440, 932, 200, 60.0)}
    assert mac.completed == [(FOR_SESSION, both), (PERMANENTLY, both)]
    assert [(d['displayId'], d['width'], d['position']) for d in result['displays']] == [
        (EXTERNAL, 1920, {'x': 1710, 'y': 0}), (BUILT_IN, 1440, {'x': 0, 'y': 0}),
    ]


def test_a_refresh_rate_alone_keeps_the_size_and_scale(mac):
    mac.displays = [panel(), external()]

    (changed,) = set_modes({'display_id': EXTERNAL, 'refresh_hz': 144})['displays']

    assert (changed['width'], changed['height'], changed['refreshHz']) == (2560, 1440, 144)
    assert mac.completed[0] == (FOR_SESSION, {2: (2560, 1440, 100, 144.0)})


@pytest.mark.parametrize('was,asked', [(200, 100), (100, 200)])
def test_a_scale_alone_picks_the_other_variant_of_the_same_size(mac, was, asked):
    mac.displays = [panel()]
    mac.displays[0].mode = next(
        m for m in mac.displays[0].modes
        if (m.width, m.pixel_width) == (1920, 1920 * was // 100))

    (changed,) = set_modes({'display_id': BUILT_IN, 'scale_pct': asked})['displays']

    assert (changed['width'], changed['height']) == (1920, 1200)
    assert (changed['scalePct'], changed['pixelWidth'], changed['hidpi']) == (
        asked, 1920 * asked // 100, asked == 200)


def test_a_request_for_the_mode_already_set_changes_nothing(mac):
    mac.displays = [panel()]

    result = set_modes({'display_id': BUILT_IN, 'width': 1710, 'height': 1107, 'scale_pct': 200})

    assert result['displays'][0]['width'] == 1710
    assert BEGIN_CALL not in mac.calls


def test_one_bad_entry_refuses_the_whole_call_before_anything_changes(mac):
    mac.displays = [panel(), external()]

    result = set_modes(
        {'display_id': BUILT_IN, 'width': 1920, 'height': 1200},
        {'display_id': EXTERNAL, 'width': 3840, 'height': 2160})

    assert result['error'] == 'unsupported_mode'
    assert result['displayId'] == EXTERNAL
    assert '2560x1440, 1920x1080' in result['message']
    assert 'reverted' not in result
    assert BEGIN_CALL not in mac.calls


def test_a_display_that_is_not_connected_is_refused_by_name(mac):
    mac.displays = [panel()]

    result = set_modes({'display_id': EXTERNAL, 'scale_pct': 100})

    assert (result['error'], result['displayId']) == ('display_not_connected', EXTERNAL)
    assert BEGIN_CALL not in mac.calls


def test_a_rate_the_display_does_not_list_at_that_size_is_refused_with_the_ones_it_does(mac):
    mac.displays = [external()]

    result = set_modes({'display_id': EXTERNAL, 'refresh_hz': 75})

    assert (result['error'], result['displayId']) == ('unsupported_mode', EXTERNAL)
    assert '144, 60, 59.94 hz' in result['message']


def test_a_size_alone_keeps_the_current_rate_only_where_it_is_listed(mac):
    mac.displays = [external()]
    mac.displays[0].mode = mac.displays[0].modes[0]

    result = set_modes({'display_id': EXTERNAL, 'width': 1920, 'height': 1080})

    assert result['error'] == 'unsupported_mode'
    assert 'its current refresh rate, 144 hz' in result['message']
    assert '60, 50 hz' in result['message']


@pytest.mark.parametrize('entry,said', [
    ({'width': 2880, 'height': 1864}, 'its current scale, 200%'),
    ({'scale_pct': 150}, '150% scale'),
])
def test_a_scale_the_size_is_not_offered_at_is_refused_with_the_ones_it_is(mac, entry, said):
    mac.displays = [panel()]

    result = set_modes(dict(entry, display_id=BUILT_IN))

    assert (result['error'], result['displayId']) == ('unsupported_scale', BUILT_IN)
    assert said in result['message']
    assert BEGIN_CALL not in mac.calls


def test_a_display_whose_modes_macos_will_not_list_is_refused(mac):
    mac.displays = [panel(modes=None)]

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})

    assert result['error'] == 'unsupported_mode'
    assert 'did not list the modes' in result['message']


def test_a_display_that_comes_up_in_another_mode_is_put_back_and_named(mac):
    mac.displays = [panel(), external()]
    wrong = mac.displays[1].modes[3]
    mac.lands = lambda number, m: wrong if (number, m.hz) == (2, 144.0) else m

    result = set_modes(
        {'display_id': BUILT_IN, 'width': 1920, 'height': 1200},
        {'display_id': EXTERNAL, 'refresh_hz': 144})

    assert result == {
        'error': 'verify_failed', 'displayId': EXTERNAL, 'reverted': True,
        'message': f'display {EXTERNAL} came up at 1920x1080 at 100% 60 hz, '
                   'not 2560x1440 at 100% 144 hz',
    }
    assert mac.completed == [
        (FOR_SESSION, {1: (1920, 1200, 200, 60.0), 2: (2560, 1440, 100, 144.0)}),
        (FOR_SESSION, {1: (1710, 1107, 200, 60.0), 2: (2560, 1440, 100, 60.0)}),
    ]
    assert [(d.mode.width, d.mode.hz) for d in mac.displays] == [(1710, 60.0), (2560, 60.0)]


def test_a_named_display_the_call_did_not_change_is_read_back_too(mac):
    mac.displays = [panel(), external()]
    moved = mac.displays[1].modes[3]
    mac.lands = lambda number, m: (setattr(mac.displays[1], 'mode', moved), m)[1]

    result = set_modes(
        {'display_id': BUILT_IN, 'width': 1920, 'height': 1200},
        {'display_id': EXTERNAL, 'refresh_hz': 60})

    assert (result['error'], result['displayId'], result['reverted']) == (
        'verify_failed', EXTERNAL, True)
    assert mac.completed[-1] == (
        FOR_SESSION, {1: (1710, 1107, 200, 60.0), 2: (2560, 1440, 100, 60.0)})


def test_a_display_that_takes_a_moment_to_read_its_new_mode_is_waited_for(mac, monkeypatch):
    mac.displays = [panel()]
    mac.stale_reads = 2
    monkeypatch.setattr(display_macos, '_SETTLE_SECONDS', 5)
    monkeypatch.setattr(display_macos, '_SETTLE_POLL_SECONDS', 0)

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})

    assert result['displays'][0]['width'] == 1920
    assert [option for option, _ in mac.completed] == [FOR_SESSION, PERMANENTLY]


def test_a_put_back_macos_refuses_is_said_not_hidden(mac):
    mac.displays = [panel()]
    mac.lands = lambda number, m: mac.displays[0].modes[4]
    mac.complete_errors = [0, 1004]

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})

    assert (result['error'], result['reverted']) == ('verify_failed', False)


def test_a_change_macos_refuses_leaves_the_displays_as_they_were(mac):
    mac.displays = [panel()]
    mac.complete_errors = [1004]

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})

    assert (result['error'], result['displayId']) == ('apply_failed', BUILT_IN)
    assert '1004' in result['message']
    assert 'reverted' not in result
    assert mac.displays[0].mode.width == 1710
    assert [option for option, _ in mac.completed] == [FOR_SESSION]


def test_a_change_macos_refused_and_made_anyway_is_put_back(mac):
    mac.displays = [panel()]
    mac.complete_errors = [1004]
    mac.changes_on_error = True

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})

    assert (result['error'], result['reverted']) == ('apply_failed', True)
    assert mac.displays[0].mode.width == 1710


def test_anything_going_wrong_after_the_change_still_puts_the_displays_back(mac, audit):
    mac.displays = [panel()]
    mac.complete_errors = [0, RuntimeError('boom')]

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200},
                       firebase_client=audit)

    assert (result['error'], result['reverted']) == ('unexpected', True)
    assert 'RuntimeError: boom' in result['message']
    assert mac.displays[0].mode.width == 1710
    assert audit.logged[0]['extra_fields']['code'] == 'unexpected'


def test_a_mode_macos_will_not_take_into_the_transaction_cancels_it(mac):
    mac.displays = [panel()]
    mac.configure_error = 1001

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})

    assert result['error'] == 'apply_failed'
    assert 'reverted' not in result
    assert mac.calls.count('CGCancelDisplayConfiguration') == 1
    assert mac.completed == []


def test_a_change_that_took_and_would_not_be_kept_is_put_back(mac):
    mac.displays = [panel()]
    mac.complete_errors = [0, 1004]

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})

    assert (result['error'], result['reverted']) == ('commit_failed', True)
    assert mac.completed == [
        (FOR_SESSION, {1: (1920, 1200, 200, 60.0)}),
        (PERMANENTLY, {1: (1920, 1200, 200, 60.0)}),
        (FOR_SESSION, {1: (1710, 1107, 200, 60.0)}),
    ]
    assert mac.displays[0].mode.width == 1710


def test_an_asleep_display_is_not_changed(mac):
    mac.displays = [panel(asleep=True)]

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})

    assert (result['error'], result['displayId']) == ('display_asleep', BUILT_IN)
    assert BEGIN_CALL not in mac.calls


@pytest.mark.parametrize('named', [BUILT_IN, EXTERNAL])
def test_neither_display_of_a_mirror_set_is_changed_on_its_own(mac, named):
    mac.displays = [panel(), external(mirrors=1)]

    result = set_modes({'display_id': named, 'refresh_hz': 60})

    assert (result['error'], result['displayId']) == ('display_mirrored', named)
    assert BEGIN_CALL not in mac.calls


def test_the_switch_being_off_refuses_in_words_that_are_true_of_a_mac(mac, audit):
    mac.displays = [panel()]
    mac.remote_apply = False

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200}, firebase_client=audit)

    assert result['error'] == 'restore_off'
    assert 'set_remote_apply' in result['message']
    # a mac's panel has the switch, and a test that only runs on windows
    assert 'in its displays panel' in result['message'] and 'run test' not in result['message']
    assert mac.calls == [] and audit.logged == []


def test_nobody_signed_in_refuses_a_set_as_it_does_a_read(mac):
    mac.displays = [panel()]
    mac.user = None

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})

    assert result['error'] == 'display_enumeration_failed'
    assert mac.calls == []


def test_a_second_change_does_not_race_one_in_progress(mac):
    mac.displays = [panel()]

    with display_macos._set_lock:
        result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})

    assert result['error'] == 'apply_in_progress'
    assert mac.calls == []
    assert 'error' not in set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})


def test_a_second_change_inside_the_gap_waits(mac, monkeypatch, audit):
    mac.displays = [panel()]
    assert 'error' not in set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})
    calls = list(mac.calls)

    result = set_modes({'display_id': BUILT_IN, 'width': 1440, 'height': 932}, firebase_client=audit)

    assert result['error'] == 'display_cooldown'
    assert result['message'] == 'the displays were changed a moment ago; try again in 10 seconds'
    assert mac.calls == calls and audit.logged == []
    monkeypatch.setattr(display_macos, '_last_change', time.monotonic() - 10)
    assert 'error' not in set_modes({'display_id': BUILT_IN, 'width': 1440, 'height': 932})


def test_a_refusal_that_changed_nothing_starts_no_gap(mac):
    mac.displays = [panel()]
    assert set_modes({'display_id': BUILT_IN, 'width': 3000, 'height': 2000})['error'] == 'unsupported_mode'

    assert 'error' not in set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})


def test_a_change_that_was_put_back_starts_the_gap_too(mac):
    mac.displays = [panel()]
    mac.complete_errors = [0, 1004]
    assert set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})['reverted'] is True

    assert set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200})['error'] == 'display_cooldown'


def test_a_change_that_took_is_audited_with_who_asked(mac, audit):
    mac.displays = [panel()]

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200},
                       firebase_client=audit, requested_by='apiKey:k1')

    (event,) = audit.logged
    assert (event['action'], event['level']) == ('display_apply_succeeded', 'info')
    assert event['extra_fields'] == {
        'eventType': 'display_apply_succeeded', 'severity': 'info', 'via': 'set_display_modes',
        'displays': result['displays'], 'layoutStored': False, 'requestedBy': 'apiKey:k1',
    }


def test_a_change_that_did_not_take_is_audited_with_its_code_and_who_asked(mac, audit):
    mac.displays = [panel()]
    mac.complete_errors = [1004]

    result = set_modes({'display_id': BUILT_IN, 'width': 1920, 'height': 1200},
                       firebase_client=audit, requested_by='user:u1')

    (event,) = audit.logged
    assert (event['action'], event['level'], event['details']) == (
        'display_apply_failed', 'warning', result['message'])
    assert event['extra_fields'] == {
        'eventType': 'display_apply_failed', 'severity': 'warning', 'via': 'set_display_modes',
        'error': result['message'], 'code': 'apply_failed', 'requestedBy': 'user:u1',
    }


# ─── the real frameworks ────────────────────────────────────────────────────


@pytest.mark.skipif(sys.platform != 'darwin', reason='loads the macos frameworks')
def test_the_stand_in_answers_exactly_the_calls_the_frameworks_are_typed_for():
    """Loads and types the symbols; it lists no display and reads none."""
    real = display_macos._frameworks()

    assert set(vars(real)) - {'mode_options'} == {
        name[1:] for name in vars(Quartz) if name.startswith('_C')
    }
    assert real.mode_options


# ─── the display profile ────────────────────────────────────────────────────


def test_the_profile_lists_a_display_in_pixels_as_the_swoop_roster_does(mac):
    [monitor] = display_macos.profile_monitors()
    assert monitor['id'] == BUILT_IN
    # 1710 by 1107 points at 2x
    assert monitor['resolution'] == {'width': 3420, 'height': 2214}
    assert monitor['position'] == {'x': 0, 'y': 0}
    assert (monitor['scalePct'], monitor['rotation']) == (200, 0)
    assert monitor['refreshHz'] == 60.0 and isinstance(monitor['refreshHz'], float)
    assert (monitor['primary'], monitor['builtin'], monitor['connectionType']) == (True, True, 'internal')
    assert monitor['friendlyName'] == 'Built-in Display'


def test_the_profile_has_the_keys_every_platform_writes(mac):
    made = display_profile.monitor(
        display_id='x', position=(0, 0), resolution=(1, 1), refresh_hz=60, rotation=0,
        primary=True, builtin=False)
    [monitor] = display_macos.profile_monitors()
    assert list(monitor.keys()) == list(made.keys())


def test_the_profile_places_a_second_display_by_its_own_scale(mac):
    mac.displays = [retina(), display(2, EXTERNAL, mode(1920, 1080, hz=59.94), x=1710, y=-200)]
    external = display_macos.profile_monitors()[1]
    assert external['resolution'] == {'width': 1920, 'height': 1080}
    assert external['position'] == {'x': 1710, 'y': -200}
    assert (external['scalePct'], external['refreshHz']) == (100, 59.94)
    assert (external['primary'], external['builtin'], external['connectionType']) == (False, False, 'unknown')
    assert external['friendlyName'] == 'External Display'


def test_the_profile_leaves_out_a_mirror_and_keeps_an_asleep_display(mac):
    mac.displays = [retina(asleep=True), display(2, EXTERNAL, mode(1920, 1080), x=1710, mirrors=1)]
    assert [monitor['id'] for monitor in display_macos.profile_monitors()] == [BUILT_IN]


def test_the_profile_gives_a_turned_display_its_panels_own_size(mac):
    # macos reports a display turned a quarter with its sides already swapped
    mac.displays = [retina(), display(2, EXTERNAL, mode(1080, 1920), x=1710, rotation=90.0)]
    turned = display_macos.profile_monitors()[1]
    assert turned['resolution'] == {'width': 1920, 'height': 1080}
    assert turned['rotation'] == 90


def test_the_profile_is_a_read_that_failed_with_nobody_at_the_console(mac):
    mac.user = None
    profile = display_profile.build_display_profile()
    assert profile['enumerationFailed'] is True
    assert profile['monitors'] == []


def test_the_profile_is_built_whole_from_the_macs_displays(mac):
    mac.displays = [display(2, EXTERNAL, mode(1920, 1080), x=1710), retina()]
    profile = display_profile.build_display_profile()
    assert profile['enumerationFailed'] is False
    # the primary display first, as windows orders them
    assert [monitor['id'] for monitor in profile['monitors']] == [BUILT_IN, EXTERNAL]
    assert profile['signatureHash'] == display_profile.display_signature(profile)
