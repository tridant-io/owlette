"""A Linux machine's displays, read from its X session with xrandr.

The agent is a root daemon with no display of its own, so xrandr runs as the
user at the seat, with that session's environment, in a process of its own: a
tool that hangs or dies takes nothing of the daemon with it. A Wayland session
answers through XWayland where it runs one, and not at all where it doesn't;
no session, or no xrandr, is a read that failed.
"""

import os
import re
import shutil
import subprocess

import display_profile
import osadapter

_TIMEOUT_S = 5
# where a desktop's xrandr lives; the daemon's own PATH is not trusted to name it
_SEARCH_PATH = '/usr/bin:/bin:/usr/local/bin'
_ROTATIONS = {'normal': 0, 'left': 90, 'inverted': 180, 'right': 270}
_CONNECTIONS = (('edp', 'internal'), ('lvds', 'internal'), ('dsi', 'internal'),
                ('hdmi', 'hdmi'), ('displayport', 'dp'), ('dp', 'dp'),
                ('dvi', 'dvi'), ('vga', 'vga'))

# "HDMI-1 connected primary 1080x1920+1920+0 (0x47) left (normal left ...) 527mm x 296mm"
_OUTPUT = re.compile(
    r'^(?P<name>\S+) connected (?P<primary>primary )?'
    r'(?P<w>\d+)x(?P<h>\d+)\+(?P<x>-?\d+)\+(?P<y>-?\d+)'
    r'(?: \(0x[0-9a-f]+\))?(?: (?P<turn>normal|left|inverted|right))? \(')
_HEADER = re.compile(r'^\S')
_CURRENT = re.compile(r'^\s+\S+ \(0x[0-9a-f]+\).*\*current')
_VERTICAL = re.compile(r'^\s+v:.*clock\s+(?P<hz>[\d.]+)Hz')
_EDID_LINE = re.compile(r'^\s+([0-9a-f]{32})\s*$')


def profile_monitors() -> list:
    """Every lit output, as `display_profile.monitor` writes one."""
    return parse(_xrandr())


def _xrandr() -> str:
    name = osadapter.console_user()
    if name is None:
        raise RuntimeError('nobody is signed in at the console')
    xrandr = shutil.which('xrandr', path=_SEARCH_PATH)
    if xrandr is None:
        raise RuntimeError('xrandr is not installed')
    import pwd  # posix only; this module still imports on windows, for its parser

    account = pwd.getpwnam(name)
    done = subprocess.run(
        [xrandr, '--verbose'],
        user=account.pw_uid,
        group=account.pw_gid,
        extra_groups=os.getgrouplist(account.pw_name, account.pw_gid),
        env=osadapter.session_env(account.pw_uid),
        capture_output=True,
        text=True,
        timeout=_TIMEOUT_S,
    )
    if done.returncode != 0:
        raise RuntimeError(f'xrandr answered {done.returncode}: {done.stderr.strip()[:200]}')
    return done.stdout


def parse(text: str) -> list:
    """`xrandr --verbose` as monitors. An output that is connected but dark has
    no geometry on its line and is left out, like one that is unplugged."""
    monitors = []
    block = None
    for line in text.splitlines():
        if _HEADER.match(line):
            if block is not None:
                monitors.append(_monitor(block))
            found = _OUTPUT.match(line)
            block = {'head': found, 'hz': 0.0, 'edid': '', 'in_current': False} if found else None
            continue
        if block is None:
            continue
        hexed = _EDID_LINE.match(line)
        if hexed:
            block['edid'] += hexed.group(1)
        elif _CURRENT.match(line):
            block['in_current'] = True
        elif block['in_current']:
            rate = _VERTICAL.match(line)
            if rate:
                block['hz'] = float(rate.group('hz'))
                block['in_current'] = False
    if block is not None:
        monitors.append(_monitor(block))
    return monitors


def _monitor(block) -> dict:
    head = block['head']
    name = head.group('name')
    rotation = _ROTATIONS[head.group('turn') or 'normal']
    lowered = name.lower()
    connection = next((kind for prefix, kind in _CONNECTIONS if lowered.startswith(prefix)), 'unknown')
    maker, product, friendly = _edid(block['edid'])
    return display_profile.monitor(
        display_id=name,
        position=(head.group('x'), head.group('y')),
        # the geometry is the output as it shows, turned
        resolution=display_profile.unturned(int(head.group('w')), int(head.group('h')), rotation),
        refresh_hz=block['hz'],
        rotation=rotation,
        primary=bool(head.group('primary')),
        builtin=connection == 'internal',
        connection_type=connection,
        manufacturer=maker,
        product_code=product,
        friendly_name=friendly,
    )


def _edid(hexed: str) -> tuple:
    """(maker's three letters, product code, monitor name) from an EDID block;
    empty where the output has none, as a virtual machine's does."""
    try:
        edid = bytes.fromhex(hexed)
    except ValueError:
        return '', 0, ''
    if len(edid) < 128 or edid[:8] != b'\x00\xff\xff\xff\xff\xff\xff\x00':
        return '', 0, ''
    packed = (edid[8] << 8) | edid[9]
    maker = ''.join(chr(((packed >> shift) & 0x1F) + 64) for shift in (10, 5, 0))
    product = edid[10] | (edid[11] << 8)
    friendly = ''
    for at in (54, 72, 90, 108):
        # a display descriptor of type fc holds the name, ended by a line feed
        if edid[at:at + 3] == b'\x00\x00\x00' and edid[at + 3] == 0xFC:
            friendly = edid[at + 5:at + 18].split(b'\n')[0].decode('ascii', 'replace').strip()
    return (maker if maker.isalpha() else ''), product, friendly
