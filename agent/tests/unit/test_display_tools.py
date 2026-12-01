"""hoot's display tools: get_display_layout and get_display_modes.

display_manager is windows-only and cannot be imported elsewhere, so the
windows arm is driven through a stand-in module and `sys.platform` is
monkeypatched. every test here runs on all three ci legs and none of them
reads or changes a real display.
"""

import sys
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

import display_tools
import mcp_tools


def _monitor(display_id, name, width, height, x=0, y=0, **over):
    monitor = {
        'id': f'00000000-0000A1B2:{len(display_id)}',
        'edidHash': display_id,
        'friendlyName': name,
        'position': {'x': x, 'y': y},
        'resolution': {'width': width, 'height': height},
        'refreshHz': 60.0,
        'rotation': 0,
        'scalePct': 100,
        'primary': x == 0 and y == 0,
        'connectionType': 'dp',
        'builtin': False,
    }
    monitor.update(over)
    return monitor


def _profile(monitors, failed=False):
    return {
        'schemaVersion': 1,
        'signatureHash': 'f' * 32,
        'capturedAt': 1_700_000_000,
        'monitors': monitors,
        'mosaicActive': False,
        'enumerationFailed': failed,
    }


@pytest.fixture
def windows(monkeypatch):
    """A windows machine whose displays are whatever the test sets on `box`."""
    box = SimpleNamespace(
        profile=_profile([_monitor('aaaa', 'DELL P2415Q', 3840, 2160)]),
        catalogue={'ok': True, 'byEdidHash': {}},
        mosaic=None,
        sync=None,
    )
    monkeypatch.setattr(sys, 'platform', 'win32')
    monkeypatch.setitem(sys.modules, 'display_manager', SimpleNamespace(
        build_display_profile=lambda: box.profile,
        display_modes_catalogue=lambda: box.catalogue,
    ))
    monkeypatch.setitem(sys.modules, 'nvapi_display', SimpleNamespace(
        detect_mosaic=lambda: box.mosaic,
        detect_sync=lambda: box.sync,
    ))
    # execute_tool reads the windows arm of the tool table, which imports winreg
    monkeypatch.setitem(sys.modules, 'tools_windows', SimpleNamespace(HANDLERS={}))
    return box


# ─── get_display_layout ─────────────────────────────────────────────────────


def test_one_display_is_still_a_list(windows):
    layout = display_tools.get_layout()

    assert layout['platform'] == 'windows'
    assert [m['displayId'] for m in layout['monitors']] == ['aaaa']
    assert 'error' not in layout


def test_the_display_id_is_the_key_the_saved_layout_and_the_catalogue_use(windows):
    windows.profile = _profile([
        _monitor('aaaa', 'DELL P2415Q', 3840, 2160),
        _monitor('bbbb', 'LG ULTRAFINE', 2560, 1440, x=3840),
    ])

    layout = display_tools.get_layout()

    assert [(m['displayId'], m['edidHash']) for m in layout['monitors']] == [
        ('aaaa', 'aaaa'), ('bbbb', 'bbbb'),
    ]


def test_mixed_resolution_scale_and_rotation_are_reported_per_display(windows):
    windows.profile = _profile([
        _monitor('aaaa', 'DELL P2415Q', 3840, 2160, scalePct=150),
        _monitor('bbbb', 'DELL P2415Q', 3840, 2160, x=-2160, y=-1138,
                 scalePct=125, rotation=270),
        _monitor('cccc', 'BENQ', 1920, 1080, x=3840, refreshHz=59.94),
    ])

    by_id = {m['displayId']: m for m in display_tools.get_layout()['monitors']}

    assert by_id['aaaa']['scalePct'] == 150
    assert by_id['bbbb']['rotation'] == 270
    assert by_id['bbbb']['resolution'] == {'width': 3840, 'height': 2160}
    assert by_id['bbbb']['position'] == {'x': -2160, 'y': -1138}
    assert by_id['cccc']['refreshHz'] == 59.94
    assert [m['primary'] for m in by_id.values()] == [True, False, False]


def test_a_laptop_panel_is_marked_builtin_beside_its_externals(windows):
    windows.profile = _profile([
        _monitor('aaaa', '', 2880, 1800, builtin=True, scalePct=200),
        _monitor('bbbb', 'LG ULTRAFINE', 3840, 2160, x=2880, connectionType='hdmi'),
    ])

    monitors = display_tools.get_layout()['monitors']

    assert [m['builtin'] for m in monitors] == [True, False]


def test_mirrored_displays_name_the_display_they_duplicate(windows):
    windows.profile = _profile([
        _monitor('aaaa', 'PROJECTOR A', 1920, 1080),
        _monitor('bbbb', 'PROJECTOR B', 1920, 1080),
        _monitor('cccc', 'OPERATOR', 2560, 1440, x=1920),
    ])

    monitors = display_tools.get_layout()['monitors']

    assert [m['mirrorOf'] for m in monitors] == [None, 'aaaa', None]


def test_a_failed_enumeration_is_an_error_not_an_empty_list(windows):
    windows.profile = _profile([], failed=True)

    layout = display_tools.get_layout()

    assert layout['error'] == 'display_enumeration_failed'
    assert 'monitors' not in layout


def test_a_machine_with_no_display_connected_answers_an_empty_list(windows):
    windows.profile = _profile([])

    assert display_tools.get_layout()['monitors'] == []


def test_mosaic_and_sync_are_reported_from_the_driver(windows):
    grids = [{'rows': 1, 'cols': 2, 'compositeWidth': 7680, 'compositeHeight': 2160,
              'members': [{'displayId': 1, 'row': 0, 'col': 0},
                          {'displayId': 2, 'row': 0, 'col': 1}]}]
    windows.mosaic = {'active': True, 'grids': grids}
    windows.sync = {'devices': [{'id': 7, 'master': True, 'locked': True}]}

    layout = display_tools.get_layout()

    assert layout['mosaicActive'] is True
    assert layout['mosaicGrids'] == grids
    assert [m['displayId'] for m in layout['monitors']] == ['aaaa']
    assert layout['syncDevices'] == [{'id': 7, 'master': True, 'locked': True}]


def test_grids_without_mosaic_switched_on_are_not_mosaic(windows):
    windows.mosaic = {'active': False, 'grids': [{'rows': 1, 'cols': 1}]}

    assert display_tools.get_layout()['mosaicActive'] is False


def test_a_driver_probe_that_raises_does_not_cost_the_layout(windows, monkeypatch):
    def boom():
        raise OSError('nvapi64.dll')

    monkeypatch.setattr(sys.modules['nvapi_display'], 'detect_mosaic', boom)

    layout = display_tools.get_layout()

    assert layout['mosaicActive'] is False
    assert len(layout['monitors']) == 1


@pytest.mark.parametrize('read', [display_tools.get_layout, display_tools.get_modes])
def test_the_displays_kill_switch_refuses_both_reads(windows, read):
    result = read({'displays': {'enabled': False}})

    assert result['error'] == 'displays_disabled'


@pytest.mark.parametrize('read,tool', [
    (display_tools.get_layout, 'get_display_layout'),
    (display_tools.get_modes, 'get_display_modes'),
])
def test_an_os_with_no_reader_refuses_in_the_shared_shape(monkeypatch, read, tool):
    monkeypatch.setattr(sys, 'platform', 'freebsd14')

    result = read()

    assert result['error'] == 'unsupported_on_platform'
    assert result['tool'] == tool
    assert result['platform'] == 'freebsd14'


# ─── get_display_modes ──────────────────────────────────────────────────────


def test_modes_are_grouped_by_resolution_under_the_layouts_display_ids(windows):
    windows.catalogue = {'ok': True, 'byEdidHash': {
        'aaaa': {
            'modes': [
                {'w': 3840, 'h': 2160, 'hz': 60}, {'w': 3840, 'h': 2160, 'hz': 30},
                {'w': 1920, 'h': 1080, 'hz': 60},
            ],
            'dpiScales': [100, 125, 150, 175, 200, 225, 250, 300, 350],
            'recommendedDpiScale': 200,
        },
        'bbbb': {
            'modes': [{'w': 2560, 'h': 1440, 'hz': 144}, {'w': 2560, 'h': 1440, 'hz': 60}],
            'dpiScales': [100, 125, 150],
            'recommendedDpiScale': 100,
        },
    }}

    result = display_tools.get_modes()

    assert result == {'platform': 'windows', 'displays': [
        {
            'displayId': 'aaaa',
            'modes': [
                {'width': 3840, 'height': 2160, 'refreshHz': [60, 30]},
                {'width': 1920, 'height': 1080, 'refreshHz': [60]},
            ],
            'scalePcts': [100, 125, 150, 175, 200, 225, 250, 300, 350],
            'recommendedScalePct': 200,
        },
        {
            'displayId': 'bbbb',
            'modes': [{'width': 2560, 'height': 1440, 'refreshHz': [144, 60]}],
            'scalePcts': [100, 125, 150],
            'recommendedScalePct': 100,
        },
    ]}


def test_modes_carry_only_what_a_display_supports_not_its_current_state(windows):
    windows.catalogue = {'ok': True, 'byEdidHash': {
        'aaaa': {'modes': [{'w': 1920, 'h': 1080, 'hz': 60}], 'dpiScales': [100]},
    }}

    (display,) = display_tools.get_modes()['displays']

    assert set(display) == {'displayId', 'modes', 'scalePcts'}


def test_a_display_whose_mode_list_could_not_be_read_is_still_listed(windows):
    windows.catalogue = {'ok': True, 'byEdidHash': {'aaaa': {'modes': [], 'dpiScales': []}}}

    assert display_tools.get_modes()['displays'] == [
        {'displayId': 'aaaa', 'modes': [], 'scalePcts': []},
    ]


@pytest.mark.parametrize('catalogue', [
    {'ok': False, 'error': 'no active console session; display helper requires an interactive user',
     'code': 'helper_failed'},
    {'ok': True, 'byEdidHash': {}, 'enumerationFailed': True},
])
def test_a_mode_list_that_could_not_be_built_is_an_error(windows, catalogue):
    windows.catalogue = catalogue

    result = display_tools.get_modes()

    assert result['error'] == 'display_enumeration_failed'
    assert 'displays' not in result


def test_the_helpers_own_reason_reaches_the_caller(windows):
    windows.catalogue = {'ok': False, 'error': 'no active console session'}

    assert 'no active console session' in display_tools.get_modes()['message']


# ─── the audit emitter both platforms share ─────────────────────────────────
# the log write and the alert post are two sinks, not one: `send_display_alert`
# had no call site from v2.11.0 on, which left every routed display email and
# webhook dormant fleet-wide.


def test_an_audit_event_reaches_the_log_and_the_alert():
    fb = MagicMock()

    display_tools.emit_audit(
        fb, 'display_apply_failed', 'warning', 'validate rejected',
        {'eventType': 'display_apply_failed', 'error': 'boom'})

    fb.log_event.assert_called_once_with(
        action='display_apply_failed', level='warning', details='validate rejected',
        extra_fields={'eventType': 'display_apply_failed', 'error': 'boom'})
    fb.send_display_alert.assert_called_once_with('display_apply_failed', {
        'details': 'validate rejected', 'eventType': 'display_apply_failed', 'error': 'boom'})


def test_an_explicit_details_key_wins_over_the_merged_one():
    # `details` is merged in for webhook rendering, but an explicit key is the caller's intent
    fb = MagicMock()

    display_tools.emit_audit(fb, 'display_sync_lost', 'warning', 'positional detail',
                             {'details': 'explicit detail'})

    assert fb.send_display_alert.call_args[0][1]['details'] == 'explicit detail'


def test_an_audit_event_without_extras_still_sends_its_details():
    fb = MagicMock()

    display_tools.emit_audit(fb, 'display_monitor_removed', 'critical', 'panel gone')

    fb.send_display_alert.assert_called_once_with('display_monitor_removed', {'details': 'panel gone'})


def test_an_audit_event_with_no_client_is_dropped():
    # the user-session helper runs display_manager without a firebase client
    display_tools.emit_audit(None, 'display_apply_failed', 'warning', 'x', {})


def test_an_alert_that_fails_does_not_break_the_caller():
    fb = MagicMock()
    fb.send_display_alert.side_effect = RuntimeError('no thread for you')

    display_tools.emit_audit(fb, 'display_drift', 'warning', 'drifted', {})

    fb.log_event.assert_called_once()


def test_a_log_write_that_fails_still_sends_the_alert():
    # a firestore write failure must not swallow the alert: the sinks fail apart
    fb = MagicMock()
    fb.log_event.side_effect = RuntimeError('firestore down')

    display_tools.emit_audit(fb, 'display_auto_revert_fired', 'error', 'reverted', {})

    fb.send_display_alert.assert_called_once()


# ─── dispatch ───────────────────────────────────────────────────────────────


def test_both_tools_are_dispatched_by_name(windows):
    windows.catalogue = {'ok': True, 'byEdidHash': {'aaaa': {'modes': [], 'dpiScales': []}}}

    layout = mcp_tools.execute_tool('get_display_layout', {})
    modes = mcp_tools.execute_tool('get_display_modes', {})

    assert layout['monitors'][0]['displayId'] == 'aaaa'
    assert modes['displays'][0]['displayId'] == 'aaaa'


def test_the_dispatched_tools_honour_the_kill_switch(windows):
    config = {'displays': {'enabled': False}}

    assert mcp_tools.execute_tool('get_display_modes', {}, config)['error'] == 'displays_disabled'
    assert mcp_tools.execute_tool('get_display_layout', {}, config)['error'] == 'displays_disabled'


# ─── set_display_modes ──────────────────────────────────────────────────────

SET = {'displayId': 'aaaa', 'width': 1280, 'height': 720, 'refreshHz': 60.0,
       'scalePct': 100, 'position': {'x': 0, 'y': 0}}


@pytest.fixture
def setter(windows, monkeypatch):
    """What reached windows, and `windows.set_result` to answer with."""
    calls = []
    windows.set_result = {'success': True, 'displays': [SET], 'layoutStored': True}

    def set_display_modes(requests, firebase_client=None, requested_by=None):
        calls.append((requests, firebase_client, requested_by))
        return windows.set_result

    monkeypatch.setattr(sys.modules['display_manager'], 'set_display_modes',
                        set_display_modes, raising=False)
    return calls


def test_a_batch_reaches_windows_as_one_change(setter):
    result = display_tools.set_modes({'displays': [
        {'display_id': 'aaaa', 'width': 1280, 'height': 720, 'refresh_hz': 60},
        {'display_id': 'bbbb', 'scale_pct': 150},
    ]}, firebase_client='client', requested_by='apiKey:k1')

    assert setter == [([
        {'displayId': 'aaaa', 'width': 1280, 'height': 720, 'refreshHz': 60},
        {'displayId': 'bbbb', 'scalePct': 150},
    ], 'client', 'apiKey:k1')]
    assert result == {'platform': 'windows', 'displays': [SET], 'layoutStored': True}


@pytest.mark.parametrize('params,word', [
    ({}, 'displays'),
    ({'displays': []}, 'displays'),
    ({'displays': 'aaaa'}, 'displays'),
    ({'displays': [{'display_id': 'a', 'width': 1280}] * 17}, '16'),
    ({'displays': ['aaaa']}, 'displays[0]'),
    ({'displays': [{'width': 1280, 'height': 720}]}, 'display_id'),
    ({'displays': [{'display_id': '', 'width': 1280, 'height': 720}]}, 'display_id'),
    ({'displays': [{'display_id': 'aaaa'}]}, 'nothing to change'),
    ({'displays': [{'display_id': 'aaaa', 'width': 1280}]}, 'height'),
    ({'displays': [{'display_id': 'aaaa', 'height': 720}]}, 'width'),
    ({'displays': [{'display_id': 'aaaa', 'width': '1280', 'height': 720}]}, 'width'),
    ({'displays': [{'display_id': 'aaaa', 'width': 1280.5, 'height': 720}]}, 'width'),
    ({'displays': [{'display_id': 'aaaa', 'width': True, 'height': 720}]}, 'width'),
    ({'displays': [{'display_id': 'aaaa', 'width': 0, 'height': 720}]}, 'width'),
    ({'displays': [{'display_id': 'aaaa', 'refresh_hz': 0}]}, 'refresh_hz'),
    ({'displays': [{'display_id': 'aaaa', 'refresh_hz': '60'}]}, 'refresh_hz'),
    ({'displays': [{'display_id': 'aaaa', 'scale_pct': 150.5}]}, 'scale_pct'),
    ({'displays': [{'display_id': 'aaaa', 'scale_pct': 150, 'rotation': 90}]}, 'rotation'),
    ({'displays': [{'display_id': 'aaaa', 'width': 1280, 'height': 720}], 'apply': True}, 'apply'),
])
def test_a_malformed_request_is_refused_before_windows_hears_of_it(setter, params, word):
    result = display_tools.set_modes(params)

    assert result['error'] == 'invalid_request'
    assert word in result['message']
    assert setter == []


def test_one_display_named_twice_refuses_the_whole_call(setter):
    result = display_tools.set_modes({'displays': [
        {'display_id': 'aaaa', 'width': 1280, 'height': 720},
        {'display_id': 'bbbb', 'scale_pct': 150},
        {'display_id': 'aaaa', 'refresh_hz': 60},
    ]})

    assert result['error'] == 'duplicate_display'
    assert result['displayId'] == 'aaaa'
    assert setter == []


def test_a_refusal_names_the_display_and_says_whether_it_was_put_back(setter, windows):
    windows.set_result = {'success': False, 'code': 'verify_failed', 'displayId': 'aaaa',
                          'error': 'display aaaa came up at 1920x1080 60 hz, not 1280x720 60 hz',
                          'reverted': True}

    result = display_tools.set_modes({'displays': [{'display_id': 'aaaa', 'width': 1280, 'height': 720}]})

    assert result == {
        'error': 'verify_failed', 'displayId': 'aaaa', 'reverted': True,
        'message': 'display aaaa came up at 1920x1080 60 hz, not 1280x720 60 hz',
    }


def test_a_change_that_took_without_a_stored_layout_says_why(setter, windows):
    windows.set_result = {'success': True, 'displays': [SET], 'layoutStored': False,
                          'layoutNote': 'two displays mirror each other, so no layout was stored'}

    result = display_tools.set_modes({'displays': [{'display_id': 'aaaa', 'scale_pct': 100}]})

    assert result['layoutStored'] is False
    assert 'mirror' in result['layoutNote']


def test_set_honours_the_displays_kill_switch(setter):
    result = display_tools.set_modes(
        {'displays': [{'display_id': 'aaaa', 'scale_pct': 150}]}, {'displays': {'enabled': False}})

    assert result['error'] == 'displays_disabled'
    assert setter == []


def test_set_says_plainly_where_it_is_not_supported_yet(monkeypatch):
    monkeypatch.setattr(sys, 'platform', 'linux')

    result = display_tools.set_modes({'displays': [{'display_id': 'aaaa', 'scale_pct': 150}]})

    assert result['error'] == 'unsupported_on_platform'
    assert result['tool'] == 'set_display_modes'
    assert result['message'] == 'set_display_modes is not supported on this os yet'


def test_the_service_answers_a_set_itself_with_its_client_and_who_asked(monkeypatch):
    import json
    import owlette_service
    import shared_utils

    seen = {}

    def set_modes(params, config=None, firebase_client=None, requested_by=None):
        seen.update(params=params, client=firebase_client, by=requested_by)
        return {'platform': 'windows', 'displays': []}

    monkeypatch.setattr(display_tools, 'set_modes', set_modes)
    monkeypatch.setattr(shared_utils, 'read_config', lambda *a, **kw: {})
    service = object.__new__(owlette_service.OwletteService)
    service.firebase_client = client = object()
    service._shutting_down = False
    service._command_rate_limits = {}
    service._command_router = SimpleNamespace(has_handler=lambda cmd_type: False)
    service._log_cortex_tool = lambda *args: None

    answer = service.handle_firebase_command('cmd-1', {
        'type': 'mcp_tool_call', 'tool_name': 'set_display_modes',
        'tool_params': {'displays': []}, 'queuedBy': 'apiKey:k1'})

    assert json.loads(answer) == {'platform': 'windows', 'displays': []}
    assert seen == {'params': {'displays': []}, 'client': client, 'by': 'apiKey:k1'}


def test_the_tool_table_no_longer_applies_a_layout_nobody_can_keep():
    # the old handler armed a 30 s revert that no tool could acknowledge
    assert mcp_tools.execute_tool('apply_display_topology', {'layout': {'monitors': []}}) == {
        'error': 'Unknown tool: apply_display_topology',
    }


# ─── over the real display_manager ──────────────────────────────────────────


@pytest.mark.windows(reason='drives the real display_manager over stand-in ccd paths')
def test_layout_and_modes_name_the_same_displays_from_the_same_paths(monkeypatch):
    """Two projectors mirroring one source beside a third panel turned to
    portrait: both tools read the same paths and must agree on every id."""
    from unittest.mock import MagicMock

    import display_manager as dm
    import nvapi_display

    def path(source_id, target_id, rotation=dm.DISPLAYCONFIG_ROTATION_IDENTITY):
        p = MagicMock()
        p.flags = dm.DISPLAYCONFIG_PATH_ACTIVE
        p.sourceInfo.adapterId = p.targetInfo.adapterId = 'A1'
        p.sourceInfo.id = p.sourceInfo.modeInfoIdx = source_id
        p.targetInfo.id = target_id
        p.targetInfo.outputTechnology = dm._OUTPUT_TECH_HDMI
        p.targetInfo.refreshRate.Numerator = 60
        p.targetInfo.refreshRate.Denominator = 1
        p.targetInfo.rotation = rotation
        return p

    def source_mode(x, width, height):
        m = MagicMock()
        m.infoType = dm.DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE
        m.sourceMode.position.x, m.sourceMode.position.y = x, 0
        m.sourceMode.width, m.sourceMode.height = width, height
        return m

    def device_name(adapter, target_id):
        info = MagicMock()
        info.monitorFriendlyDeviceName = f'PANEL {target_id}'
        info.flags.bits.edidIdsValid = 1
        info.edidManufactureId = 0x1040
        info.edidProductCodeId = 0x40F0
        # identical panels: only the port's instance token tells them apart
        info.monitorDevicePath = f'DISPLAY#DEL40F0#5&abc&0&UID{target_id}#{{x}}'
        return info

    paths = [path(0, 100), path(0, 101), path(1, 102, dm.DISPLAYCONFIG_ROTATION_ROTATE270)]
    modes = [source_mode(0, 1920, 1080), source_mode(1920, 2560, 1440)]
    listed = {
        'DISPLAY1': [{'w': 1920, 'h': 1080, 'hz': 60}, {'w': 1280, 'h': 720, 'hz': 60}],
        # windows lists the turned panel's modes turned
        'DISPLAY2': [{'w': 1440, 'h': 2560, 'hz': 60}],
    }
    monkeypatch.setattr(dm, '_is_session_0', lambda: False)
    monkeypatch.setattr(dm, '_query_active_paths', lambda: (paths, modes))
    monkeypatch.setattr(dm, '_query_active_paths_safe', lambda: (paths, modes))
    monkeypatch.setattr(dm, '_get_target_device_name', device_name)
    monkeypatch.setattr(dm, '_get_source_device_name', lambda adapter, sid: f'DISPLAY{sid + 1}')
    monkeypatch.setattr(dm, '_enum_modes_for_monitor', lambda name: list(listed[name]))
    monkeypatch.setattr(dm, '_get_dpi_scale_percent', lambda *a: 100)
    monkeypatch.setattr(dm, '_get_dpi_scales', lambda *a: ([100, 125], 100))
    monkeypatch.setattr(dm, '_luid_to_str', str)
    monkeypatch.setattr(nvapi_display, 'detect_mosaic', lambda: None)
    monkeypatch.setattr(nvapi_display, 'detect_sync', lambda: None)

    monitors = display_tools.get_layout()['monitors']
    by_id = {d['displayId']: d for d in display_tools.get_modes()['displays']}

    assert len(by_id) == 3
    assert sorted(m['displayId'] for m in monitors) == sorted(by_id)
    (mirror,) = [m for m in monitors if m['mirrorOf']]
    shared = [{'width': 1920, 'height': 1080, 'refreshHz': [60]},
              {'width': 1280, 'height': 720, 'refreshHz': [60]}]
    assert by_id[mirror['displayId']]['modes'] == by_id[mirror['mirrorOf']]['modes'] == shared
    (turned,) = [m for m in monitors if m['rotation'] == 270]
    assert turned['resolution'] == {'width': 2560, 'height': 1440}
    assert by_id[turned['displayId']]['modes'] == [{'width': 2560, 'height': 1440, 'refreshHz': [60]}]
