"""a linux machine's displays, read from `xrandr --verbose`.

the parser is plain text in, monitors out, so it runs on every ci leg. the
call itself is posix: it runs xrandr as the user at the seat.
"""

import subprocess
import sys
from types import SimpleNamespace

import pytest

import display_linux
import display_profile
import osadapter


def edid(maker='DEL', product=0xA0B1, name='DELL P2415Q'):
    """a 128-byte edid block with a maker, a product code and a name descriptor."""
    packed = 0
    for letter in maker:
        packed = (packed << 5) | (ord(letter) - 64)
    block = bytearray(128)
    block[:8] = b'\x00\xff\xff\xff\xff\xff\xff\x00'
    block[8], block[9] = packed >> 8, packed & 0xFF
    block[10], block[11] = product & 0xFF, product >> 8
    text = (name.encode('ascii') + b'\n').ljust(13, b' ')
    block[54:72] = b'\x00\x00\x00\xfc\x00' + text
    return bytes(block)


def edid_lines(block):
    hexed = block.hex()
    return '\n'.join('\t\t' + hexed[at:at + 32] for at in range(0, len(hexed), 32))


TWO_OUTPUTS = f"""Screen 0: minimum 320 x 200, current 3000 x 1920, maximum 16384 x 16384
eDP-1 connected primary 1920x1200+0+0 (0x47) normal (normal left inverted right x axis y axis) 302mm x 189mm
\tIdentifier: 0x42
\tGamma:      1.0:1.0:1.0
\tnon-desktop: 0
  1920x1200 (0x47) 154.000MHz +HSync -VSync *current +preferred
        h: width  1920 start 1968 end 2000 total 2080 skew    0 clock  74.04KHz
        v: height 1200 start 1203 end 1209 total 1235           clock  59.95Hz
  1680x1050 (0x48) 146.250MHz -HSync +VSync
        h: width  1680 start 1784 end 1960 total 2240 skew    0 clock  65.29KHz
        v: height 1050 start 1053 end 1059 total 1089           clock  75.00Hz
HDMI-1 connected 1080x1920+1920+0 (0x4a) left (normal left inverted right x axis y axis) 527mm x 296mm
\tIdentifier: 0x43
\tEDID:
{edid_lines(edid())}
\tnon-desktop: 0
  1920x1080 (0x4a) 148.500MHz +HSync +VSync *current +preferred
        h: width  1920 start 2008 end 2052 total 2200 skew    0 clock  67.50KHz
        v: height 1080 start 1084 end 1089 total 1125           clock  60.00Hz
DP-1 disconnected (normal left inverted right x axis y axis)
\tIdentifier: 0x44
DP-2 connected (normal left inverted right x axis y axis)
\tIdentifier: 0x45
  1920x1080 (0x4a) 148.500MHz +HSync +VSync +preferred
        h: width  1920 start 2008 end 2052 total 2200 skew    0 clock  67.50KHz
        v: height 1080 start 1084 end 1089 total 1125           clock  60.00Hz
"""

# the kiosk vm: one virtual output with no edid
VIRTUAL = """Screen 0: minimum 320 x 200, current 1024 x 768, maximum 1920 x 1200
Virtual-1 connected primary 1024x768+0+0 (0x47) normal (normal left inverted right x axis y axis) 0mm x 0mm
\tIdentifier: 0x42
  1024x768 (0x47) 65.000MHz -HSync -VSync *current +preferred
        h: width  1024 start 1048 end 1184 total 1344 skew    0 clock  48.36KHz
        v: height  768 start  771 end  777 total  806           clock  60.00Hz
"""


def test_lit_outputs_are_listed_and_dark_or_unplugged_ones_are_not():
    assert [m['id'] for m in display_linux.parse(TWO_OUTPUTS)] == ['eDP-1', 'HDMI-1']


def test_a_laptop_panel_reads_as_built_in_at_its_current_mode():
    panel = display_linux.parse(TWO_OUTPUTS)[0]
    assert panel['resolution'] == {'width': 1920, 'height': 1200}
    assert panel['position'] == {'x': 0, 'y': 0}
    # the current mode's rate, not the next mode's
    assert panel['refreshHz'] == 59.95
    assert (panel['primary'], panel['builtin'], panel['connectionType']) == (True, True, 'internal')
    assert (panel['rotation'], panel['scalePct']) == (0, 100)


def test_a_turned_output_keeps_its_panels_own_size_and_its_edids_name():
    turned = display_linux.parse(TWO_OUTPUTS)[1]
    # xrandr's geometry is 1080x1920, the output as it shows
    assert turned['resolution'] == {'width': 1920, 'height': 1080}
    assert turned['rotation'] == 90
    assert turned['position'] == {'x': 1920, 'y': 0}
    assert (turned['primary'], turned['builtin'], turned['connectionType']) == (False, False, 'hdmi')
    assert (turned['manufacturerId'], turned['productCode'], turned['friendlyName']) == ('DEL', 'A0B1', 'DELL P2415Q')
    assert turned['edidHash'] == display_profile.edid_hash('DEL', 0xA0B1, '')


def test_an_output_with_no_edid_is_known_by_its_name():
    [virtual] = display_linux.parse(VIRTUAL)
    assert virtual['id'] == 'Virtual-1'
    assert virtual['resolution'] == {'width': 1024, 'height': 768}
    assert virtual['refreshHz'] == 60.0
    assert (virtual['manufacturerId'], virtual['productCode'], virtual['friendlyName']) == ('', '', '')
    assert virtual['connectionType'] == 'unknown'
    assert len(virtual['edidHash']) == 16


def test_a_monitor_from_xrandr_has_the_profiles_keys():
    made = display_profile.monitor(
        display_id='x', position=(0, 0), resolution=(1, 1), refresh_hz=60, rotation=0,
        primary=True, builtin=False)
    assert all(list(m.keys()) == list(made.keys()) for m in display_linux.parse(TWO_OUTPUTS))


def test_text_that_is_not_xrandrs_lists_nothing():
    assert display_linux.parse('') == []
    assert display_linux.parse("Can't open display :0\n") == []


def test_an_edid_that_is_cut_short_names_nothing():
    assert display_linux._edid(edid().hex()[:100]) == ('', 0, '')
    assert display_linux._edid('zz') == ('', 0, '')


def test_nobody_at_the_console_is_a_read_that_failed(monkeypatch):
    monkeypatch.setattr(osadapter, 'console_user', lambda: None)
    with pytest.raises(RuntimeError, match='nobody is signed in'):
        display_linux.profile_monitors()


def test_a_machine_without_xrandr_is_a_read_that_failed(monkeypatch):
    monkeypatch.setattr(osadapter, 'console_user', lambda: 'kiosk')
    monkeypatch.setattr(display_linux.shutil, 'which', lambda *args, **kwargs: None)
    with pytest.raises(RuntimeError, match='xrandr is not installed'):
        display_linux.profile_monitors()


@pytest.mark.skipif(sys.platform == 'win32', reason='runs xrandr as a posix account')
class TestTheCall:
    @pytest.fixture
    def seat(self, monkeypatch):
        """a seat whose xrandr answers `seat.done`; `seat.ran` is how it was called."""
        import pwd

        seat = SimpleNamespace(ran=None, done=SimpleNamespace(returncode=0, stdout=VIRTUAL, stderr=''))
        account = SimpleNamespace(pw_uid=1000, pw_gid=1000, pw_name='kiosk')

        def run(argv, **kwargs):
            seat.ran = (argv, kwargs)
            return seat.done

        monkeypatch.setattr(osadapter, 'console_user', lambda: 'kiosk')
        monkeypatch.setattr(osadapter, 'session_env', lambda uid: {'DISPLAY': ':0', 'uid': str(uid)})
        monkeypatch.setattr(pwd, 'getpwnam', lambda name: account)
        monkeypatch.setattr(display_linux.os, 'getgrouplist', lambda name, gid: [gid, 27])
        monkeypatch.setattr(display_linux.shutil, 'which', lambda *args, **kwargs: '/usr/bin/xrandr')
        monkeypatch.setattr(display_linux.subprocess, 'run', run)
        return seat

    def test_xrandr_runs_as_the_user_at_the_seat_with_that_sessions_environment(self, seat):
        assert [m['id'] for m in display_linux.profile_monitors()] == ['Virtual-1']
        argv, kwargs = seat.ran
        assert argv == ['/usr/bin/xrandr', '--verbose']
        assert (kwargs['user'], kwargs['group'], kwargs['extra_groups']) == (1000, 1000, [1000, 27])
        assert kwargs['env'] == {'DISPLAY': ':0', 'uid': '1000'}
        # in a process of its own, and never for long: this is the heartbeat's path
        assert kwargs['timeout'] == 5

    def test_an_xrandr_that_fails_is_a_read_that_failed(self, seat):
        seat.done = SimpleNamespace(returncode=1, stdout='', stderr="Can't open display :0")
        with pytest.raises(RuntimeError, match="xrandr answered 1: Can't open display :0"):
            display_linux.profile_monitors()

    def test_an_xrandr_that_hangs_is_a_read_that_failed_not_a_stuck_heartbeat(self, seat, monkeypatch):
        def hang(argv, **kwargs):
            raise subprocess.TimeoutExpired(argv, kwargs['timeout'])

        monkeypatch.setattr(display_linux.subprocess, 'run', hang)
        monkeypatch.setattr(display_profile.sys, 'platform', 'linux')
        profile = display_profile.build_display_profile()
        assert profile['enumerationFailed'] is True and profile['monitors'] == []
