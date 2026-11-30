"""hoot's display tools: which displays a machine has, and what each supports.

One answer shape on Windows, macOS and Linux. Each platform's reader is
imported only where it runs: display_manager cannot be imported off Windows.
"""

import logging
import sys

logger = logging.getLogger(__name__)


class DisplayToolError(Exception):
    """A refusal the caller can act on: a stable code and a sentence."""

    def __init__(self, code, message):
        super().__init__(message)
        self.result = {'error': code, 'message': message}


def get_layout(config=None) -> dict:
    """Every connected display and how it is set now."""
    return _read('get_display_layout', config)


def get_modes(config=None) -> dict:
    """The resolutions, refresh rates and scales each connected display supports."""
    return _read('get_display_modes', config)


def _read(tool, config):
    if config and (config.get('displays') or {}).get('enabled') is False:
        return {
            'error': 'displays_disabled',
            'message': 'display management is turned off on this machine (displays.enabled is false)',
        }
    reader = _READERS[tool].get(sys.platform)
    if reader is None:
        return {
            'error': 'unsupported_on_platform',
            'tool': tool,
            'platform': sys.platform,
            'message': f'{tool} is not supported on this os yet',
        }
    try:
        return reader()
    except DisplayToolError as e:
        return e.result


def mark_mirrors(monitors) -> None:
    """Mirrored displays share one desktop rectangle: each names the first
    display at its origin, and that one names nobody."""
    first_at = {}
    for monitor in monitors:
        origin = (monitor['position']['x'], monitor['position']['y'])
        monitor['mirrorOf'] = first_at.get(origin)
        first_at.setdefault(origin, monitor['displayId'])


def group_modes(modes) -> list:
    """``[{w, h, hz}]`` as one entry per resolution, in the order given."""
    rates_by_size = {}
    for mode in modes:
        rates_by_size.setdefault((mode['w'], mode['h']), []).append(mode['hz'])
    return [
        {'width': width, 'height': height, 'refreshHz': rates}
        for (width, height), rates in rates_by_size.items()
    ]


_WINDOWS_NOT_LISTED = (
    'windows did not list its displays: nobody is signed in at the console, '
    'or the display driver did not answer in time'
)


def _windows_layout() -> dict:
    import display_manager

    profile = display_manager.build_display_profile()
    if profile.get('enumerationFailed'):
        raise DisplayToolError('display_enumeration_failed', _WINDOWS_NOT_LISTED)
    monitors = [
        # the id is the hash the saved layout and the modes catalogue key on
        dict(m, displayId=m.get('edidHash') or '', builtin=bool(m.get('builtin')))
        for m in profile.get('monitors') or []
    ]
    mark_mirrors(monitors)
    layout = {k: v for k, v in profile.items() if k != 'enumerationFailed'}
    layout.update(platform='windows', monitors=monitors, **_nvidia_state())
    return layout


def _nvidia_state() -> dict:
    """Mosaic and sync as the NVIDIA driver reports them; neither off NVIDIA."""
    state = {'mosaicActive': False}
    try:
        import nvapi_display

        mosaic = nvapi_display.detect_mosaic()
        # the driver lists its grids with mosaic off too; `active` is its own flag
        if mosaic and mosaic.get('active'):
            state['mosaicActive'] = True
            state['mosaicGrids'] = mosaic.get('grids', [])
        sync = nvapi_display.detect_sync()
        if sync:
            state['syncDevices'] = sync.get('devices', [])
    except Exception as e:
        logger.debug('nvidia display probe failed: %s', e)
    return state


def _windows_modes() -> dict:
    import display_manager

    catalogue = display_manager.display_modes_catalogue()
    if not catalogue.get('ok') or catalogue.get('enumerationFailed'):
        raise DisplayToolError(
            'display_enumeration_failed', str(catalogue.get('error') or _WINDOWS_NOT_LISTED),
        )
    displays = []
    for display_id, entry in (catalogue.get('byEdidHash') or {}).items():
        display = {
            'displayId': display_id,
            'modes': group_modes(entry.get('modes') or []),
            'scalePcts': list(entry.get('dpiScales') or []),
        }
        if entry.get('recommendedDpiScale') is not None:
            display['recommendedScalePct'] = entry['recommendedDpiScale']
        displays.append(display)
    return {'platform': 'windows', 'displays': displays}


_READERS = {
    'get_display_layout': {'win32': _windows_layout},
    'get_display_modes': {'win32': _windows_modes},
}
