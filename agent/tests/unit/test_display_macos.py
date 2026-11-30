"""hoot's two display reads on macos.

coregraphics is a stand-in that answers the calls display_macos makes, so
every test here runs on all three ci legs and none of them reads a real
display. the stand-in keeps every reference it hands out until that same
reference is released: a read that leaks one, or releases one it was only
lent, fails, since the agent that makes these calls runs for weeks.
"""

import sys
from types import SimpleNamespace

import pytest

import display_macos
import display_tools
import mcp_tools
import osadapter

BUILT_IN = '37D8832A-2D66-02CA-B9F7-8F30A301B230'
EXTERNAL = '5B0A6F1E-93C4-4D7A-8E21-0C6D2F4A9B17'
LIST_CALL = 'CGGetOnlineDisplayList'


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


# ─── the real frameworks ────────────────────────────────────────────────────


@pytest.mark.skipif(sys.platform != 'darwin', reason='loads the macos frameworks')
def test_the_stand_in_answers_exactly_the_calls_the_frameworks_are_typed_for():
    """Loads and types the symbols; it lists no display and reads none."""
    real = display_macos._frameworks()

    assert set(vars(real)) - {'mode_options'} == {
        name[1:] for name in vars(Quartz) if name.startswith('_C')
    }
    assert real.mode_options
