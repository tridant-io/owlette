"""the display profile is one shape: what a mac and a linux machine write to
`hardware/display` is what windows writes there.

windows' own builder lives in display_manager, which only imports on windows,
so its monitor keys are read from its source: these tests run on every ci leg.
"""

import ast
import os

import pytest

import display_profile

SRC = os.path.join(os.path.dirname(__file__), '..', '..', 'src')
TOP_LEVEL = ['schemaVersion', 'signatureHash', 'capturedAt', 'monitors', 'mosaicActive', 'enumerationFailed']
UUID = '37D8832A-2D66-02CA-B9F7-8F30A301B230'


def _source(name):
    with open(os.path.join(SRC, name), encoding='utf-8') as f:
        return ast.parse(f.read())


def _function(tree, name):
    return next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == name)


def _dict_keys(node):
    return [key.value for key in node.keys]


def windows_monitor_keys():
    """the keys of the dict display_manager appends for each monitor."""
    reader = _function(_source('display_manager.py'), '_enumerate_monitors_ccd')
    appended = next(
        n for n in ast.walk(reader)
        if isinstance(n, ast.Call) and getattr(n.func, 'attr', '') == 'append'
        and n.args and isinstance(n.args[0], ast.Dict))
    return _dict_keys(appended.args[0])


def windows_top_level_keys():
    builder = _function(_source('display_manager.py'), 'build_display_profile')
    made = next(
        n for n in ast.walk(builder)
        if isinstance(n, ast.Assign) and getattr(n.targets[0], 'id', '') == 'profile')
    return _dict_keys(made.value)


def hdmi(**over):
    made = dict(display_id='HDMI-1', position=(1920, 0), resolution=(1920, 1080), refresh_hz=59.94,
                rotation=90, primary=False, builtin=False, connection_type='hdmi',
                manufacturer='DEL', product_code=0xA0B1, friendly_name='DELL P2415Q')
    made.update(over)
    return display_profile.monitor(**made)


def test_a_monitor_has_the_keys_windows_writes_in_windows_order():
    assert list(hdmi().keys()) == windows_monitor_keys()


def test_the_profile_has_the_top_level_keys_windows_writes(monkeypatch):
    assert windows_top_level_keys() == TOP_LEVEL
    monkeypatch.setattr(display_profile.sys, 'platform', 'linux')
    assert list(display_profile.build_display_profile().keys()) == TOP_LEVEL


def test_every_value_has_the_type_windows_gives_it():
    types = {
        'id': str, 'edidHash': str, 'manufacturerId': str, 'productCode': str, 'serialNumber': str,
        'friendlyName': str, 'position': dict, 'resolution': dict, 'refreshHz': float, 'rotation': int,
        'scalePct': int, 'primary': bool, 'connectionType': str, 'builtin': bool, 'adapterLuid': str,
        'targetId': int,
    }
    # a whole rate and sizes read as text still land as windows' float and ints
    made = hdmi(refresh_hz=60, position=('0', '0'), resolution=('1920', '1080'))
    assert {key: type(value) for key, value in made.items()} == types
    assert made['position'] == {'x': 0, 'y': 0}
    assert made['resolution'] == {'width': 1920, 'height': 1080}
    assert made['productCode'] == 'A0B1'


def test_the_hashes_are_the_ones_windows_computes():
    # pinned: a change to either function re-reads every stored layout as drift
    assert display_profile.edid_hash('DEL', 0xA0B1, '') == 'e04d4cd917b63af5'
    profile = {'schemaVersion': 1, 'monitors': [hdmi()], 'mosaicActive': False}
    assert display_profile.display_signature(profile) == 'fdfec541b570ae16cd507a0b4ee6da12'
    # what is not part of a topology does not move the signature
    assert display_profile.display_signature({**profile, 'capturedAt': 5, 'enumerationFailed': True}) == \
        'fdfec541b570ae16cd507a0b4ee6da12'


def test_a_display_with_an_edid_hashes_as_windows_hashes_it():
    assert hdmi()['edidHash'] == display_profile.edid_hash('DEL', 0xA0B1, '')


def test_a_display_with_no_edid_is_known_by_its_own_id():
    made = display_profile.monitor(
        display_id=UUID, position=(0, 0), resolution=(3420, 2214), refresh_hz=60,
        rotation=0, primary=True, builtin=True)
    assert made['edidHash'] == 'd4c9d89137df28a2'
    assert (made['manufacturerId'], made['productCode'], made['serialNumber']) == ('', '', '')
    # a built-in panel is windows' "internal", whatever the reader made of its connector
    assert made['connectionType'] == 'internal'
    assert (made['adapterLuid'], made['targetId'], made['scalePct']) == ('', 0, 100)


@pytest.mark.parametrize('rotation, panel', [(0, (1080, 1920)), (180, (1080, 1920)), (90, (1920, 1080)), (270, (1920, 1080))])
def test_a_turned_display_is_written_at_its_panels_own_size(rotation, panel):
    assert display_profile.unturned(1080, 1920, rotation) == panel


def test_a_read_that_fails_is_marked_and_lists_nothing(monkeypatch):
    import display_linux

    def no_session():
        raise RuntimeError('nobody is signed in at the console')

    monkeypatch.setattr(display_profile.sys, 'platform', 'linux')
    monkeypatch.setattr(display_linux, 'profile_monitors', no_session)
    profile = display_profile.build_display_profile()
    assert profile['enumerationFailed'] is True
    assert profile['monitors'] == []
    assert profile['schemaVersion'] == 1 and profile['mosaicActive'] is False
    assert profile['signatureHash'] == display_profile.display_signature(profile)


def test_the_primary_display_is_first_then_left_to_right(monkeypatch):
    import display_linux

    listed = [
        hdmi(display_id='right', position=(3840, 0)),
        hdmi(display_id='left', position=(1920, 0)),
        hdmi(display_id='main', position=(0, 0), primary=True),
    ]
    monkeypatch.setattr(display_profile.sys, 'platform', 'linux')
    monkeypatch.setattr(display_linux, 'profile_monitors', lambda: listed)
    profile = display_profile.build_display_profile()
    assert [m['id'] for m in profile['monitors']] == ['main', 'left', 'right']
    assert profile['enumerationFailed'] is False
