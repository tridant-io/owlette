"""hoot's display tools: which displays a machine has, and what each supports.

One answer shape on Windows, macOS and Linux. Each platform's reader is
imported only where it runs: display_manager cannot be imported off Windows.
"""

import logging
import sys

logger = logging.getLogger(__name__)


class DisplayToolError(Exception):
    """A refusal the caller can act on: a stable code and a sentence."""

    def __init__(self, code, message, display_id=None):
        super().__init__(message)
        self.result = {'error': code, 'message': message}
        if display_id is not None:
            self.result['displayId'] = display_id


def emit_audit(fb_client, action: str, level: str, details: str, extras: dict = None) -> None:
    """Fire-and-forget audit emission. Never raises — a broken Firestore client
    must not take down the apply path.

    Two sinks, both required:
      1. ``log_event`` → ``sites/{siteId}/logs``: dashboard feed + talon log
         bridge (``functions/src/talonLogEvents.ts``).
      2. ``send_display_alert`` → ``/api/agent/alert``: email + webhook
         delivery. Non-blocking, and it drops unrouted actions itself, so any
         audit action can be passed verbatim.

    ``details`` is merged into the alert payload because
    ``webhookSender.extractFields`` reads ``data.details``; ``extras`` wins.
    """
    if fb_client is None:
        return
    try:
        fb_client.log_event(
            action=action,
            level=level,
            details=details,
            extra_fields=extras or {},
        )
    except Exception as log_err:  # pragma: no cover — logging must never break callers
        logger.debug('emit_audit(%s) failed: %s', action, log_err)

    try:
        alert_data = {'details': details}
        alert_data.update(extras or {})
        fb_client.send_display_alert(action, alert_data)
    except Exception as alert_err:  # alerting must never break the apply path
        logger.debug('emit_audit(%s) alert dispatch failed: %s', action, alert_err)


def audit_set_kept(fb_client, displays, layout_stored, requested_by) -> None:
    """The audit event of a set_display_modes that took, on any platform."""
    emit_audit(fb_client, 'display_apply_succeeded', 'info', f'{len(displays)} displays set and kept', {
        'eventType': 'display_apply_succeeded', 'severity': 'info', 'via': 'set_display_modes',
        'displays': displays, 'layoutStored': layout_stored, 'requestedBy': requested_by,
    })


def audit_set_failed(fb_client, code, error, requested_by) -> None:
    """The audit event of a set_display_modes that did not take, on any platform."""
    emit_audit(fb_client, 'display_apply_failed', 'warning', error, {
        'eventType': 'display_apply_failed', 'severity': 'warning', 'via': 'set_display_modes',
        'error': error, 'code': code, 'requestedBy': requested_by,
    })


def get_layout(config=None) -> dict:
    """Every connected display and how it is set now."""
    return _read('get_display_layout', config)


def get_modes(config=None) -> dict:
    """The resolutions, refresh rates and scales each connected display supports."""
    return _read('get_display_modes', config)


def set_modes(params, config=None, firebase_client=None, requested_by=None) -> dict:
    """Set resolution, refresh rate and scale on one or more displays as one
    change. `requested_by` is who the stored layout it leaves is put under."""
    return _run('set_display_modes', config,
                lambda setter: setter(_set_requests(params), firebase_client, requested_by))


def _read(tool, config):
    return _run(tool, config, lambda reader: reader())


def _run(tool, config, call):
    if config and (config.get('displays') or {}).get('enabled') is False:
        return {
            'error': 'displays_disabled',
            'message': 'display management is turned off on this machine (displays.enabled is false)',
        }
    backend = _BACKENDS[tool].get(sys.platform)
    if backend is None:
        return {
            'error': 'unsupported_on_platform',
            'tool': tool,
            'platform': sys.platform,
            'message': f'{tool} is not supported on this os yet',
        }
    try:
        return call(backend)
    except DisplayToolError as e:
        return e.result


# a wall is a few dozen outputs at most; past this a call is a mistake
MAX_SET_DISPLAYS = 16
_SET_FIELDS = {'display_id': 'displayId', 'width': 'width', 'height': 'height',
               'refresh_hz': 'refreshHz', 'scale_pct': 'scalePct'}


def _whole(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def _set_requests(params) -> list:
    """The tool's `displays` list as the platform setters take it, or a refusal
    for the first thing wrong with it: one bad entry refuses the whole call."""
    def bad(message, display_id=None, code='invalid_request'):
        return DisplayToolError(code, message, display_id)

    params = params if isinstance(params, dict) else {}
    unknown = sorted(set(params) - {'displays'})
    if unknown:
        raise bad(f'set_display_modes takes no parameter named {unknown[0]}')
    displays = params.get('displays')
    if not isinstance(displays, list) or not displays:
        raise bad('displays must be a list with one entry per display to change')
    if len(displays) > MAX_SET_DISPLAYS:
        raise bad(f'displays takes at most {MAX_SET_DISPLAYS} entries')
    requests, seen = [], set()
    for i, entry in enumerate(displays):
        where = f'displays[{i}]'
        if not isinstance(entry, dict):
            raise bad(f'{where} must be an object with a display_id and a mode')
        unknown = sorted(set(entry) - set(_SET_FIELDS))
        if unknown:
            raise bad(f'{where} takes no field named {unknown[0]}')
        display_id = entry.get('display_id')
        if not isinstance(display_id, str) or not display_id:
            raise bad(f'{where}.display_id must be a display id from get_display_layout')
        if display_id in seen:
            raise bad(f'display {display_id} is named more than once', display_id, 'duplicate_display')
        seen.add(display_id)
        if ('width' in entry) != ('height' in entry):
            missing = 'height' if 'width' in entry else 'width'
            raise bad(f'{where} names one side of a resolution; {missing} is needed too', display_id)
        for side in ('width', 'height'):
            if side in entry and not _whole(entry[side]):
                raise bad(f'{where}.{side} must be a whole number of pixels', display_id)
        hz = entry.get('refresh_hz')
        if 'refresh_hz' in entry and (isinstance(hz, bool) or not isinstance(hz, (int, float)) or hz <= 0):
            raise bad(f'{where}.refresh_hz must be a refresh rate in hertz', display_id)
        if 'scale_pct' in entry and not _whole(entry['scale_pct']):
            raise bad(f'{where}.scale_pct must be a whole percentage', display_id)
        if len(entry) == 1:
            raise bad(f'{where} names nothing to change', display_id)
        requests.append({_SET_FIELDS[name]: value for name, value in entry.items()})
    return requests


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


def _windows_set(requests, firebase_client, requested_by) -> dict:
    import display_manager

    result = display_manager.set_display_modes(
        requests, firebase_client=firebase_client, requested_by=requested_by,
    )
    if not result.get('success'):
        refusal = {'error': result.get('code') or 'apply_failed', 'message': result.get('error')}
        refusal.update({k: result[k] for k in ('displayId', 'reverted') if k in result})
        return refusal
    answer = {'platform': 'windows', 'displays': result.get('displays') or [],
              'layoutStored': bool(result.get('layoutStored'))}
    if result.get('layoutNote'):
        answer['layoutNote'] = result['layoutNote']
    return answer


def _macos_layout() -> dict:
    import display_macos

    return display_macos.layout()


def _macos_modes() -> dict:
    import display_macos

    return display_macos.modes()


def _macos_set(requests, firebase_client, requested_by) -> dict:
    import display_macos

    return display_macos.set_modes(requests, firebase_client, requested_by)


_BACKENDS = {
    'get_display_layout': {'win32': _windows_layout, 'darwin': _macos_layout},
    'get_display_modes': {'win32': _windows_modes, 'darwin': _macos_modes},
    'set_display_modes': {'win32': _windows_set, 'darwin': _macos_set},
}
