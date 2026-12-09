"""The display profile a machine keeps at `hardware/display`: one shape on
every platform.

Windows builds its monitors from CCD (`display_manager.build_display_profile`);
a Mac and a Linux machine build theirs here, from `display_macos` and
`display_linux`, with the same keys in the same units: sizes and positions in
pixels, a turned display at its panel's own size with `rotation` saying how it
is turned. This module imports on every platform; `display_manager` does not.
"""

import hashlib
import json
import logging
import sys
import time

logger = logging.getLogger(__name__)

SCHEMA_VERSION = 1


def edid_hash(manufacturer: str, product_code: int, serial: str) -> str:
    # Identity fields only — deliberately excludes the friendly name, which
    # Windows reports inconsistently across driver state transitions (RDP
    # attach/detach, sleep, EDID re-read). Including it made every stored
    # monitor read "not connected" after a remote session.
    payload = '{0}|{1}|{2}'.format(manufacturer, product_code, serial)
    return hashlib.sha1(payload.encode('utf-8')).hexdigest()[:16]


def display_signature(profile: dict) -> str:
    """Deterministic md5 over the identity fields that define "same topology"."""
    monitors = []
    for m in profile.get('monitors', []) or []:
        monitors.append({
            'id': m.get('id'),
            'edidHash': m.get('edidHash'),
            'position': m.get('position'),
            'resolution': m.get('resolution'),
            'refreshHz': m.get('refreshHz'),
            'rotation': m.get('rotation'),
            'scalePct': m.get('scalePct'),
            'primary': m.get('primary'),
            'connectionType': m.get('connectionType'),
        })
    stable = {
        'schemaVersion': profile.get('schemaVersion'),
        'monitors': monitors,
        'mosaicActive': bool(profile.get('mosaicActive', False)),
    }
    payload = json.dumps(stable, sort_keys=True, separators=(',', ':'))
    return hashlib.md5(payload.encode('utf-8')).hexdigest()


def monitor(*, display_id: str, position: tuple, resolution: tuple, refresh_hz: float,
            rotation: int, primary: bool, builtin: bool, connection_type: str = 'unknown',
            scale_pct: int = 100, manufacturer: str = '', product_code: int = 0,
            friendly_name: str = '') -> dict:
    """One monitor in the keys windows writes (`display_manager._enumerate`).

    A platform with no EDID to read leaves the maker and product empty; its
    display's own id then stands in for them in `edidHash`, which only has to
    be stable. `adapterLuid` and `targetId` are CCD's and have no value here.
    """
    identified = bool(manufacturer or product_code)
    return {
        'id': display_id,
        'edidHash': (edid_hash(manufacturer, product_code, '') if identified
                     else hashlib.sha256(display_id.encode('utf-8')).hexdigest()[:16]),
        'manufacturerId': manufacturer,
        'productCode': '{0:04X}'.format(product_code) if product_code else '',
        'serialNumber': '',
        'friendlyName': friendly_name,
        'position': {'x': int(position[0]), 'y': int(position[1])},
        'resolution': {'width': int(resolution[0]), 'height': int(resolution[1])},
        'refreshHz': round(float(refresh_hz), 2),
        'rotation': int(rotation),
        'scalePct': int(scale_pct),
        'primary': bool(primary),
        'connectionType': 'internal' if builtin else connection_type,
        'builtin': bool(builtin),
        'adapterLuid': '',
        'targetId': 0,
    }


def unturned(width: int, height: int, rotation: int) -> tuple:
    """A display's size as its panel has it, from the size it shows turned.

    macOS and X11 both report a display turned a quarter with its sides already
    swapped; the profile keeps the panel's own size, as windows does, and its
    readers turn it by `rotation`.
    """
    return (height, width) if rotation in (90, 270) else (width, height)


def build_display_profile() -> dict:
    """The profile of a Mac or a Linux machine.

    Never raises. A read that fails (nobody at the console, no X session, a
    tool that is missing) answers `enumerationFailed: True` with no monitors,
    which the uploader skips, so the last good profile stays in firestore.
    """
    failed = False
    try:
        if sys.platform == 'darwin':
            import display_macos as source
        else:
            import display_linux as source
        monitors = source.profile_monitors()
    except Exception as e:
        logger.debug('display profile: enumeration failed (%s)', e)
        monitors, failed = [], True
    # windows' order: the primary display first, then left to right, top to bottom
    monitors.sort(key=lambda m: (not m['primary'], m['position']['x'], m['position']['y']))
    profile = {
        'schemaVersion': SCHEMA_VERSION,
        'signatureHash': '',
        'capturedAt': int(time.time()),
        'monitors': monitors,
        'mosaicActive': False,
        'enumerationFailed': failed,
    }
    profile['signatureHash'] = display_signature(profile)
    return profile
