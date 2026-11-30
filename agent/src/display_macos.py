"""A Mac's displays, read from CoreGraphics: the macOS arm of display_tools.

Called in-process. The getters answer the root launchd daemon as they answer
the signed-in session (measured on macOS 26.6 from a one-shot system-domain
job), so there is no helper and nothing crosses into the GUI domain. The
frameworks load on first use: this module imports on every platform.
"""

import ctypes
import functools
from types import SimpleNamespace

import osadapter
from display_tools import DisplayToolError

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
        offered = (quartz.CFArrayGetValueAtIndex(modes, i)
                   for i in range(quartz.CFArrayGetCount(modes)))
        return [_read_mode(quartz, mode) for mode in offered
                if quartz.CGDisplayModeIsUsableForDesktopGUI(mode)]
    finally:
        quartz.CFRelease(modes)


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
