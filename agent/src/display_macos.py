"""A Mac's displays, read from CoreGraphics: the macOS arm of display_tools.

Called in-process. The getters answer the root launchd daemon as they answer
the signed-in session, and a display configuration made from there takes and
outlives the process that made it (both measured on macOS 26.6 from one-shot
system-domain jobs), so there is no helper and nothing crosses into the GUI
domain. The frameworks load on first use: this module imports on every
platform.
"""

import contextlib
import ctypes
import functools
import logging
import threading
import time
from types import SimpleNamespace

import display_profile
import osadapter
from display_tools import DisplayToolError, audit_set_failed, audit_set_kept

logger = logging.getLogger(__name__)

_CORE_GRAPHICS = '/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics'
_CORE_FOUNDATION = '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation'
# CGDisplayCreateUUIDFromDisplayID is declared with the display calls but
# exported from here: coregraphics itself does not carry the symbol
_COLOR_SYNC = '/System/Library/Frameworks/ColorSync.framework/ColorSync'
_CF_STRING_ENCODING_UTF8 = 0x08000100
_UUID_BUFFER = 64
_MAX_DISPLAYS = 32
# a panel with one fixed rate reports 0; swoop reads it as 60 too
# (agent/swoop/src/displays/mac.rs)
_UNREPORTED_REFRESH_HZ = 60
_NOT_LISTED = 'macos did not list its displays: '
_FOR_SESSION = 1  # kCGConfigureForSession
_PERMANENTLY = 2  # kCGConfigurePermanently
# how long a display is given to read back the mode it was just put in
_SETTLE_SECONDS = 3.0
_SETTLE_POLL_SECONDS = 0.1
# macos lists a display's exact rates, 59.94 beside 60, so a request names one of them
_RATE_TOLERANCE_HZ = 0.01
_SET_OFF = (
    'display restore is off for this mac; turn restore on in its displays panel or with op '
    'set_remote_apply on PUT .../display-layout. the test in that panel only runs on windows'
)
_NO_LAYOUT = ('macos is asked to keep the mode itself; owlette stores no layout for a mac '
              'and has no auto-restore there')
# the gap display_manager keeps between changes on windows
_COOLDOWN_SECONDS = 10
_set_lock = threading.Lock()
_last_change = float('-inf')


class _CGPoint(ctypes.Structure):
    _fields_ = [('x', ctypes.c_double), ('y', ctypes.c_double)]


class _CGSize(ctypes.Structure):
    _fields_ = [('width', ctypes.c_double), ('height', ctypes.c_double)]


class _CGRect(ctypes.Structure):
    _fields_ = [('origin', _CGPoint), ('size', _CGSize)]


def layout() -> dict:
    """Every online display and how it is set now.

    `displayId` is the UUID macOS keeps a display's own settings under
    (CGDisplayCreateUUIDFromDisplayID): unlike the CGDirectDisplayID, a reboot
    or a change of configuration does not give the display another one.
    `resolution` and `position` are in points, the size things look;
    `pixelWidth` and `pixelHeight` are what the mode renders.
    """
    quartz, displays = _online()
    uuids = {display: _uuid(quartz, display) for display in displays}
    monitors = []
    for display in displays:
        mode = _current_mode(quartz, display)
        # unplugged between the list and the read: it has no uuid or no mode
        if uuids[display] is None or mode is None:
            continue
        origin = quartz.CGDisplayBounds(display).origin
        monitors.append({
            'displayId': uuids[display],
            # coregraphics has no name; nsscreen does, and appkit stays out of the daemon
            'friendlyName': '',
            'resolution': {'width': mode['width'], 'height': mode['height']},
            'pixelWidth': mode['pixelWidth'],
            'pixelHeight': mode['pixelHeight'],
            'hidpi': mode['hidpi'],
            'scalePct': mode['scalePct'],
            'refreshHz': mode['refreshHz'],
            'rotation': round(quartz.CGDisplayRotation(display)),
            'position': {'x': round(origin.x), 'y': round(origin.y)},
            'primary': bool(quartz.CGDisplayIsMain(display)),
            'mirrorOf': uuids.get(quartz.CGDisplayMirrorsDisplay(display)),
            'builtin': bool(quartz.CGDisplayIsBuiltin(display)),
            'asleep': bool(quartz.CGDisplayIsAsleep(display)),
        })
    return {'platform': 'macos', 'monitors': _described(displays, monitors)}


def profile_monitors() -> list:
    """The displays as the display profile lists them (`display_profile.monitor`).

    In pixels, the size the swoop streamer's roster gives a display, where
    `layout()` answers in points. A display that mirrors another shows that
    one's picture and is left out. An asleep one is kept: a kiosk's display is
    asleep most of the day, and a session wakes it.
    """
    quartz, displays = _online()
    shown = [display for display in displays if not quartz.CGDisplayMirrorsDisplay(display)]
    monitors = []
    for display in shown:
        uuid, mode = _uuid(quartz, display), _current_mode(quartz, display)
        # unplugged between the list and the read: it has no uuid or no mode
        if uuid is None or mode is None:
            continue
        origin = quartz.CGDisplayBounds(display).origin
        scale = mode['scalePct'] / 100
        rotation = round(quartz.CGDisplayRotation(display)) % 360
        builtin = bool(quartz.CGDisplayIsBuiltin(display))
        monitors.append(display_profile.monitor(
            display_id=uuid,
            position=(round(origin.x * scale), round(origin.y * scale)),
            # a turned display's mode has its sides swapped already
            resolution=display_profile.unturned(mode['pixelWidth'], mode['pixelHeight'], rotation),
            refresh_hz=mode['refreshHz'],
            rotation=rotation,
            scale_pct=mode['scalePct'],
            primary=bool(quartz.CGDisplayIsMain(display)),
            builtin=builtin,
            # coregraphics has no name (see layout), and a nameless display is
            # drawn as its id, a uuid here: the words macos itself uses
            friendly_name='Built-in Display' if builtin else 'External Display',
        ))
    return _described(shown, monitors)


def modes() -> dict:
    """The modes each online display offers for the desktop. HiDPI is a
    property of the mode here, so a size is listed once per pixel size."""
    quartz, displays = _online()
    listed = []
    for display in displays:
        display_id = _uuid(quartz, display)
        if display_id is None:
            continue
        offered = _offered_modes(quartz, display)
        listed.append({
            'displayId': display_id,
            'modes': _grouped(offered),
            'scalePcts': sorted({mode['scalePct'] for mode in offered}),
        })
    return {'platform': 'macos', 'displays': _described(displays, listed)}


def set_modes(requests, firebase_client=None, requested_by=None) -> dict:
    """Set resolution, refresh rate and scale on one or more displays as one
    change that checks itself, as display_manager.set_display_modes does on
    Windows.

    `requests` is `[{'displayId', 'width'?, 'height'?, 'refreshHz'?,
    'scalePct'?}]`, already checked for shape; sizes are in points and
    `scalePct` picks the 1x or the HiDPI mode of a size. Every entry is checked
    against the modes `modes()` lists before anything changes. The batch is
    then applied for the session in one transaction, read back, and only then
    made permanent; one that did not take is put back before this returns.
    """
    global _last_change
    import shared_utils

    if shared_utils.read_config(['displays', 'remoteApplyEnabled']) is not True:
        raise DisplayToolError('restore_off', _SET_OFF)
    if not _set_lock.acquire(blocking=False):
        raise DisplayToolError(
            'apply_in_progress', 'another display change is in progress on this machine')
    try:
        wait = _COOLDOWN_SECONDS - (time.monotonic() - _last_change)
        if wait > 0:
            raise DisplayToolError(
                'display_cooldown',
                f'the displays were changed a moment ago; try again in {wait:.0f} seconds')
        try:
            displays = _set(requests)
        except DisplayToolError as refused:
            # only a call that changed something starts the gap: a refusal can
            # be corrected and sent again at once
            if 'reverted' in refused.result:
                _last_change = time.monotonic()
            audit_set_failed(
                firebase_client, refused.result['error'], refused.result['message'], requested_by)
            raise
        _last_change = time.monotonic()
    finally:
        _set_lock.release()
    audit_set_kept(firebase_client, displays, False, requested_by)
    return {'platform': 'macos', 'displays': displays, 'layoutStored': False,
            'layoutNote': _NO_LAYOUT}


def _set(requests) -> list:
    """Plan every entry, change what differs, and answer each named display
    as it reads afterwards."""
    quartz, online = _online()
    numbers = {_uuid(quartz, display): display for display in online}
    with contextlib.ExitStack() as held:
        plan, before, expect = {}, {}, {}
        for request in requests:
            display_id = request['displayId']
            display = numbers.get(display_id)
            current = None if display is None else quartz.CGDisplayCopyDisplayMode(display)
            if not current:
                raise DisplayToolError(
                    'display_not_connected',
                    f'display {display_id} is not connected; get_display_layout lists the '
                    'displays this machine has now', display_id)
            held.callback(quartz.CGDisplayModeRelease, current)
            if quartz.CGDisplayIsAsleep(display):
                raise DisplayToolError(
                    'display_asleep',
                    f'display {display_id} is asleep, and a display is not changed while it is',
                    display_id)
            if quartz.CGDisplayIsInMirrorSet(display):
                raise DisplayToolError(
                    'display_mirrored',
                    f'display {display_id} is part of a mirror set, and a mirrored display is '
                    'not changed on its own', display_id)
            modes = quartz.CGDisplayCopyAllDisplayModes(display, quartz.mode_options)
            if modes:
                # kept until the change is over: a mode read out of the list is
                # only lent, and dies with it
                held.callback(quartz.CFRelease, modes)
            is_now = _read_mode(quartz, current)
            mode, expect[display] = _pick(
                display_id, request, is_now, _usable(quartz, modes) if modes else [])
            before[display] = (current, is_now)
            if expect[display] != is_now:
                plan[display] = mode
        if plan:
            _apply(quartz, {number: name for name, number in numbers.items()},
                   plan, before, expect)
        answers = (_as_set(quartz, numbers[r['displayId']], r['displayId']) for r in requests)
        return [answer for answer in answers if answer]


def _pick(display_id, request, is_now, offered) -> tuple:
    """The listed mode an entry asks for, as (reference, mode as read): a
    field left out keeps what the display has now. Raises for one the display
    does not list, naming what it does."""
    size = (request.get('width', is_now['width']), request.get('height', is_now['height']))
    label = '{0}x{1}'.format(*size)
    if not offered:
        raise DisplayToolError(
            'unsupported_mode',
            f'macos did not list the modes of display {display_id}, so {label} cannot be checked',
            display_id)
    at_size = [(ref, mode) for ref, mode in offered if (mode['width'], mode['height']) == size]
    if not at_size:
        sizes = sorted({(mode['width'], mode['height']) for _, mode in offered}, reverse=True)
        raise DisplayToolError(
            'unsupported_mode',
            f'display {display_id} does not list {label}; it lists '
            + ', '.join('{0}x{1}'.format(*listed) for listed in sizes), display_id)
    scale = request.get('scalePct', is_now['scalePct'])
    at_scale = [(ref, mode) for ref, mode in at_size if mode['scalePct'] == scale]
    if not at_scale:
        asked = f'{scale}% scale' if 'scalePct' in request else f'its current scale, {scale}%'
        scales = ', '.join(str(s) for s in sorted({mode['scalePct'] for _, mode in at_size}))
        raise DisplayToolError(
            'unsupported_scale',
            f'display {display_id} is not offered {label} at {asked}; at that size it is '
            f'offered {scales}, so name a scale_pct from that list', display_id)
    rate = request.get('refreshHz', is_now['refreshHz'])
    for ref, mode in at_scale:
        if abs(mode['refreshHz'] - rate) < _RATE_TOLERANCE_HZ:
            return ref, mode
    asked = (f'{rate:g} hz' if 'refreshHz' in request
             else f'its current refresh rate, {rate:g} hz')
    rates = sorted({mode['refreshHz'] for _, mode in at_scale}, reverse=True)
    raise DisplayToolError(
        'unsupported_mode',
        f'display {display_id} does not list {label} at {asked}; at that size it lists '
        + ', '.join(f'{listed:g}' for listed in rates)
        + ' hz, so name a refresh rate from that list', display_id)


def _apply(quartz, names, plan, before, expect) -> None:
    """The change: for the session, read back, then permanent. `plan` is the
    mode of each display that changes; `before` and `expect` hold every named
    display, as it was and as it is to read afterwards. Raises with `reverted`
    set whenever something had been changed by then."""
    was = {display: read for display, (_, read) in before.items()}
    # from here a failure may have changed something, whatever it is
    applied = True
    try:
        error = _configure(quartz, plan, _FOR_SESSION)
        if error:
            # a refused transaction is meant to change nothing; the displays say whether it did
            applied = any(_current_mode(quartz, display) != read for display, read in was.items())
            raise DisplayToolError(
                'apply_failed', f'macos refused the change (error {error})',
                names[next(iter(plan))])
        wrong = _not_in(quartz, expect)
        if wrong:
            display, got = wrong
            raise DisplayToolError(
                'verify_failed',
                f'display {names[display]} came up at {_label(got)}, '
                f'not {_label(expect[display])}', names[display])
        error = _configure(quartz, plan, _PERMANENTLY)
        if error:
            raise DisplayToolError(
                'commit_failed', f'the change took but macos would not keep it (error {error})')
    except Exception as e:
        refused = e
        if not isinstance(e, DisplayToolError):
            logger.exception('set_display_modes: unexpected failure')
            refused = DisplayToolError('unexpected', f'unexpected: {type(e).__name__}: {e}')
        if applied:
            refused.result['reverted'] = _put_back(quartz, before, was)
        if refused is e:
            raise
        raise refused from e


def _put_back(quartz, before, was) -> bool:
    """Every named display back in the mode it was in, in one transaction;
    whether each then reads it."""
    try:
        error = _configure(
            quartz, {display: mode for display, (mode, _) in before.items()}, _FOR_SESSION)
        return not error and _not_in(quartz, was) is None
    except Exception:
        logger.exception('set_display_modes: putting the displays back failed')
        return False


def _configure(quartz, modes, option) -> int:
    """Put every display of `modes` in its mode in one transaction; the error
    macOS answers, 0 for none."""
    config = ctypes.c_void_p()
    error = quartz.CGBeginDisplayConfiguration(ctypes.byref(config))
    if error:
        return error
    for display, mode in modes.items():
        error = quartz.CGConfigureDisplayWithDisplayMode(config, display, mode, None)
        if error:
            quartz.CGCancelDisplayConfiguration(config)
            return error
    return quartz.CGCompleteDisplayConfiguration(config, option)


def _not_in(quartz, expected):
    """The first display not reading its mode of `expected` once the wait is
    spent, as (display, what it reads); None when every one does."""
    deadline = time.monotonic() + _SETTLE_SECONDS
    while True:
        wrong = None
        for display, read in expected.items():
            got = _current_mode(quartz, display)
            if got != read:
                wrong = (display, got)
                break
        if wrong is None or time.monotonic() >= deadline:
            return wrong
        time.sleep(_SETTLE_POLL_SECONDS)


def _label(mode) -> str:
    if mode is None:
        return 'no mode at all'
    return '{width}x{height} at {scalePct}% {refreshHz:g} hz'.format(**mode)


def _as_set(quartz, display, display_id):
    """A display a set named, as it reads now; None for one that has gone."""
    mode = _current_mode(quartz, display)
    if mode is None:
        return None
    origin = quartz.CGDisplayBounds(display).origin
    return {
        'displayId': display_id,
        'width': mode['width'],
        'height': mode['height'],
        'refreshHz': mode['refreshHz'],
        'scalePct': mode['scalePct'],
        'position': {'x': round(origin.x), 'y': round(origin.y)},
        'pixelWidth': mode['pixelWidth'],
        'pixelHeight': mode['pixelHeight'],
        'hidpi': mode['hidpi'],
    }


def _online():
    """The frameworks and the id of every online display: the active ones and
    those mirroring another or asleep."""
    # reading at the login window is not measured, so it is refused as on windows
    if osadapter.console_user() is None:
        raise DisplayToolError(
            'display_enumeration_failed', _NOT_LISTED + 'nobody is signed in at the console')
    quartz = _frameworks()
    ids = (ctypes.c_uint32 * _MAX_DISPLAYS)()
    count = ctypes.c_uint32()
    error = quartz.CGGetOnlineDisplayList(_MAX_DISPLAYS, ids, ctypes.byref(count))
    if error:
        raise DisplayToolError(
            'display_enumeration_failed', f'{_NOT_LISTED}coregraphics answered error {error}')
    return quartz, list(ids[:count.value])


def _described(displays, described) -> list:
    """`described`, unless displays were listed and none of them could be
    read: that is a read that failed, not a Mac with no display."""
    if displays and not described:
        raise DisplayToolError(
            'display_enumeration_failed',
            f'{_NOT_LISTED}coregraphics listed {len(displays)} and described none')
    return described


def _uuid(quartz, display):
    """The display's uuid as a string; None for a display that has gone."""
    uuid = quartz.CGDisplayCreateUUIDFromDisplayID(display)
    if not uuid:
        return None
    try:
        string = quartz.CFUUIDCreateString(None, uuid)
    finally:
        quartz.CFRelease(uuid)
    if not string:
        return None
    try:
        buffer = ctypes.create_string_buffer(_UUID_BUFFER)
        quartz.CFStringGetCString(string, buffer, _UUID_BUFFER, _CF_STRING_ENCODING_UTF8)
        return buffer.value.decode() or None
    finally:
        quartz.CFRelease(string)


def _current_mode(quartz, display):
    mode = quartz.CGDisplayCopyDisplayMode(display)
    if not mode:
        return None
    try:
        return _read_mode(quartz, mode)
    finally:
        quartz.CGDisplayModeRelease(mode)


def _offered_modes(quartz, display) -> list:
    modes = quartz.CGDisplayCopyAllDisplayModes(display, quartz.mode_options)
    if not modes:
        return []
    try:
        return [mode for _, mode in _usable(quartz, modes)]
    finally:
        quartz.CFRelease(modes)


def _usable(quartz, modes) -> list:
    """(reference, mode as read) for each mode of a copied list that macOS
    offers for the desktop. The references live as long as the list does."""
    lent = (quartz.CFArrayGetValueAtIndex(modes, i) for i in range(quartz.CFArrayGetCount(modes)))
    return [(mode, _read_mode(quartz, mode)) for mode in lent
            if quartz.CGDisplayModeIsUsableForDesktopGUI(mode)]


def _read_mode(quartz, mode) -> dict:
    width = quartz.CGDisplayModeGetWidth(mode)
    pixel_width = quartz.CGDisplayModeGetPixelWidth(mode)
    rate = round(quartz.CGDisplayModeGetRefreshRate(mode), 2)
    if rate < 1:
        rate = _UNREPORTED_REFRESH_HZ
    return {
        'width': width,
        'height': quartz.CGDisplayModeGetHeight(mode),
        'pixelWidth': pixel_width,
        'pixelHeight': quartz.CGDisplayModeGetPixelHeight(mode),
        'hidpi': pixel_width > width,
        'scalePct': round(100 * pixel_width / width) if width else 100,
        'refreshHz': int(rate) if rate == int(rate) else rate,
    }


def _grouped(modes) -> list:
    """One entry per size and pixel size, largest first, with its refresh
    rates fastest first."""
    rates = {}
    for mode in modes:
        size = (mode['width'], mode['height'], mode['pixelWidth'], mode['pixelHeight'])
        rates.setdefault(size, set()).add(mode['refreshHz'])
    return [
        {'width': width, 'height': height, 'pixelWidth': pixel_width,
         'pixelHeight': pixel_height, 'hidpi': pixel_width > width,
         'refreshHz': sorted(rates[width, height, pixel_width, pixel_height], reverse=True)}
        for width, height, pixel_width, pixel_height in sorted(rates, reverse=True)
    ]


@functools.lru_cache(maxsize=None)
def _frameworks():
    """CoreGraphics, ColorSync and CoreFoundation, loaded once and typed for
    the calls made, with the options the mode list is asked for."""
    cg = ctypes.CDLL(_CORE_GRAPHICS)
    cf = ctypes.CDLL(_CORE_FOUNDATION)
    color_sync = ctypes.CDLL(_COLOR_SYNC)
    display, pointer, size = ctypes.c_uint32, ctypes.c_void_p, ctypes.c_size_t
    quartz = SimpleNamespace()
    for library, name, argtypes, restype in (
        (cg, 'CGGetOnlineDisplayList',
         [ctypes.c_uint32, ctypes.POINTER(display), ctypes.POINTER(ctypes.c_uint32)], ctypes.c_int32),
        (cg, 'CGDisplayBounds', [display], _CGRect),
        (cg, 'CGDisplayRotation', [display], ctypes.c_double),
        (cg, 'CGDisplayIsMain', [display], ctypes.c_uint32),
        (cg, 'CGDisplayIsBuiltin', [display], ctypes.c_uint32),
        (cg, 'CGDisplayIsAsleep', [display], ctypes.c_uint32),
        (cg, 'CGDisplayIsInMirrorSet', [display], ctypes.c_uint32),
        (cg, 'CGDisplayMirrorsDisplay', [display], display),
        (cg, 'CGDisplayCopyDisplayMode', [display], pointer),
        (cg, 'CGDisplayCopyAllDisplayModes', [display, pointer], pointer),
        (cg, 'CGDisplayModeGetWidth', [pointer], size),
        (cg, 'CGDisplayModeGetHeight', [pointer], size),
        (cg, 'CGDisplayModeGetPixelWidth', [pointer], size),
        (cg, 'CGDisplayModeGetPixelHeight', [pointer], size),
        (cg, 'CGDisplayModeGetRefreshRate', [pointer], ctypes.c_double),
        (cg, 'CGDisplayModeIsUsableForDesktopGUI', [pointer], ctypes.c_bool),
        (cg, 'CGDisplayModeRelease', [pointer], None),
        (cg, 'CGBeginDisplayConfiguration', [ctypes.POINTER(pointer)], ctypes.c_int32),
        (cg, 'CGConfigureDisplayWithDisplayMode', [pointer, display, pointer, pointer], ctypes.c_int32),
        (cg, 'CGCompleteDisplayConfiguration', [pointer, ctypes.c_uint32], ctypes.c_int32),
        (cg, 'CGCancelDisplayConfiguration', [pointer], ctypes.c_int32),
        (color_sync, 'CGDisplayCreateUUIDFromDisplayID', [display], pointer),
        (cf, 'CFUUIDCreateString', [pointer, pointer], pointer),
        (cf, 'CFStringGetCString',
         [pointer, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32], ctypes.c_bool),
        (cf, 'CFArrayGetCount', [pointer], ctypes.c_long),
        (cf, 'CFArrayGetValueAtIndex', [pointer, ctypes.c_long], pointer),
        (cf, 'CFRelease', [pointer], None),
    ):
        function = getattr(library, name)
        function.argtypes, function.restype = argtypes, restype
        setattr(quartz, name, function)

    # without this option macos lists a retina panel's 1x modes only, and the
    # hidpi mode it is in is not among them (measured on macos 26.6). kept for
    # the life of the process, so never released
    cf.CFDictionaryCreate.argtypes = [
        pointer, ctypes.POINTER(pointer), ctypes.POINTER(pointer), ctypes.c_long, pointer, pointer]
    cf.CFDictionaryCreate.restype = pointer
    quartz.mode_options = cf.CFDictionaryCreate(
        None,
        (pointer * 1)(pointer.in_dll(cg, 'kCGDisplayShowDuplicateLowResolutionModes')),
        (pointer * 1)(pointer.in_dll(cf, 'kCFBooleanTrue')),
        1,
        ctypes.addressof(ctypes.c_char.in_dll(cf, 'kCFTypeDictionaryKeyCallBacks')),
        ctypes.addressof(ctypes.c_char.in_dll(cf, 'kCFTypeDictionaryValueCallBacks')),
    )
    if not quartz.mode_options:
        # not cached, so the next read tries again instead of listing 1x modes for good
        raise OSError('CFDictionaryCreate answered no mode options')
    return quartz
