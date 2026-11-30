"""set_display_modes on Windows: one call that validates, applies, checks and
either keeps the change or puts the previous configuration back.

Everything runs against a stand-in display driver built on the real CCD
structs. conftest refuses the real SetDisplayConfig and the console-session
helper, so no test here can change a display.
"""

import json
import sys

import pytest

if sys.platform != 'win32':
    pytest.skip('display_manager is windows-only', allow_module_level=True)

import display_manager as dm  # noqa: E402
from display_manager import DisplayErrorCode  # noqa: E402

LISTED = [
    {'w': 3840, 'h': 2160, 'hz': 60}, {'w': 3840, 'h': 2160, 'hz': 30},
    {'w': 2560, 'h': 1440, 'hz': 59},
    {'w': 1920, 'h': 1080, 'hz': 120}, {'w': 1920, 'h': 1080, 'hz': 119},
    {'w': 1920, 'h': 1080, 'hz': 60}, {'w': 1920, 'h': 1080, 'hz': 59},
    {'w': 1280, 'h': 720, 'hz': 60},
]
# the index of the target timing a path the change does not touch keeps
KEPT_TIMING = 7


class Driver:
    """A machine's displays, and a SetDisplayConfig that applies what it is given
    unless a test tells it to do something else."""

    def __init__(self, monkeypatch, displays):
        self.paths, self.modes = [], []
        self.hashes, self.gdi = {}, {}
        self.dpi = {}            # source id -> [min_rel, cur_rel, max_rel]
        self.hdr = set()
        self.calls = []          # SetDisplayConfig flags, in order
        self.dpi_sets = []       # (source id, rel)
        self.validate_rc = dm.ERROR_SUCCESS
        self.apply_rc = dm.ERROR_SUCCESS
        self.dpi_set_rc = dm.ERROR_SUCCESS
        self.on_apply = None     # mutate the supplied arrays the way a driver would
        self.dpi_after_mode = None   # {source id: [min, cur, max]} once a mode is applied
        self.saved = None
        for i, d in enumerate(displays):
            source = d.get('source', i)
            path = dm.DISPLAYCONFIG_PATH_INFO()
            path.flags = dm.DISPLAYCONFIG_PATH_ACTIVE
            path.sourceInfo.id = source
            path.targetInfo.id = 100 + i
            path.targetInfo.targetAvailable = 1
            path.targetInfo.outputTechnology = d.get('tech', dm._OUTPUT_TECH_HDMI)
            path.targetInfo.refreshRate.Numerator = int(d.get('hz', 60) * 1000)
            path.targetInfo.refreshRate.Denominator = 1000
            path.targetInfo.rotation = dm._ROTATION_FROM_DEGREES[d.get('rotation', 0)]
            if source < len(self.modes):
                path.sourceInfo.modeInfoIdx = source
            else:
                mode = dm.DISPLAYCONFIG_MODE_INFO()
                mode.infoType = dm.DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE
                mode.sourceMode.width, mode.sourceMode.height = d['size']
                mode.sourceMode.position.x, mode.sourceMode.position.y = d.get('at', (0, 0))
                path.sourceInfo.modeInfoIdx = len(self.modes)
                self.modes.append(mode)
            path.targetInfo.modeInfoIdx = KEPT_TIMING
            self.paths.append(path)
            self.hashes[100 + i] = d['id']
            self.gdi[source] = f'DISPLAY{source + 1}'
            self.dpi.setdefault(source, list(d.get('dpi', (0, 0, 3))))
            if d.get('hdr'):
                self.hdr.add(100 + i)
        self.listed = {name: list(LISTED) for name in self.gdi.values()}
        self.live = self._copy(self.paths, self.modes)

        monkeypatch.setattr(dm, '_query_active_paths_safe', lambda: self._copy(*self.live))
        monkeypatch.setattr(dm, '_query_active_paths', lambda: self._copy(*self.live))
        monkeypatch.setattr(dm, '_SetDisplayConfig', self._sdc)
        monkeypatch.setattr(dm, '_edid_hash_for_target', lambda adapter, tid: self.hashes[int(tid)])
        monkeypatch.setattr(dm, '_get_source_device_name', lambda adapter, sid: self.gdi[int(sid)])
        monkeypatch.setattr(dm, '_enum_modes_for_monitor', lambda name: list(self.listed[name]))
        monkeypatch.setattr(dm, '_current_devmode', self._devmode)
        monkeypatch.setattr(dm, '_dpi_scale_reply', self._dpi_reply)
        monkeypatch.setattr(dm, '_set_dpi_scale_rel', self._dpi_set)
        monkeypatch.setattr(dm, '_effective_dpi', self._effective_dpi)
        monkeypatch.setattr(dm, '_advanced_color_enabled', lambda adapter, tid: int(tid) in self.hdr)
        monkeypatch.setattr(dm, '_wait_settled', lambda: None)
        monkeypatch.setattr(dm, '_enumerate_monitors_ccd', self._monitors)
        monkeypatch.setattr(dm.time, 'sleep', lambda s: None)

    @staticmethod
    def _copy(paths, modes):
        new_paths = []
        for p in paths:
            c = dm.DISPLAYCONFIG_PATH_INFO()
            dm.ctypes.pointer(c)[0] = p
            new_paths.append(c)
        new_modes = []
        for m in modes:
            c = dm.DISPLAYCONFIG_MODE_INFO()
            dm.ctypes.pointer(c)[0] = m
            new_modes.append(c)
        return new_paths, new_modes

    def _sdc(self, n_paths, paths, n_modes, modes, flags):
        self.calls.append(flags)
        if flags & dm.SDC_VALIDATE:
            return self.validate_rc
        if flags == dm.SDC_APPLY | dm.SDC_USE_DATABASE_CURRENT:
            self.live = self._copy(*self.saved_or_initial())
            return dm.ERROR_SUCCESS
        if self.apply_rc != dm.ERROR_SUCCESS:
            return self.apply_rc
        self.live = self._copy(list(paths), list(modes))
        if self.on_apply and not flags & dm.SDC_SAVE_TO_DATABASE:
            self.on_apply(*self.live)
        if self.dpi_after_mode and not flags & dm.SDC_SAVE_TO_DATABASE:
            self.dpi.update({k: list(v) for k, v in self.dpi_after_mode.items()})
        if flags & dm.SDC_SAVE_TO_DATABASE:
            self.saved = self._copy(*self.live)
        return dm.ERROR_SUCCESS

    def saved_or_initial(self):
        return self.saved or (self.paths, self.modes)

    def _devmode(self, name):
        for p in self.live[0]:
            if self.gdi[int(p.sourceInfo.id)] == name:
                sm = dm._source_mode(p, self.live[1])
                w, h = sm.width, sm.height
                if dm._rotation_degrees(p.targetInfo.rotation) in (90, 270):
                    w, h = h, w
                return {'w': w, 'h': h, 'hz': int(dm._refresh_hz(p.targetInfo.refreshRate))}
        return None

    def _dpi_reply(self, adapter, source_id):
        low, cur, high = self.dpi[int(source_id)]
        reply = dm._DISPLAYCONFIG_GET_DPI_SCALE()
        reply.minScaleRel, reply.curScaleRel, reply.maxScaleRel = low, cur, high
        return reply

    def _dpi_set(self, adapter, source_id, rel):
        self.dpi_sets.append((int(source_id), int(rel)))
        if self.dpi_set_rc == dm.ERROR_SUCCESS:
            self.dpi[int(source_id)][1] = int(rel)
        return self.dpi_set_rc

    def _effective_dpi(self, gdi_name):
        source = next(s for s, name in self.gdi.items() if name == gdi_name)
        low, cur, _high = self.dpi[source]
        return round(96 * dm._DPI_SCALE_TABLE[cur - low] / 100)

    def _monitors(self):
        out = []
        for p in self.live[0]:
            sm = dm._source_mode(p, self.live[1])
            low, cur, _high = self.dpi[int(p.sourceInfo.id)]
            out.append({
                'edidHash': self.hashes[int(p.targetInfo.id)],
                'position': {'x': int(sm.position.x), 'y': int(sm.position.y)},
                'resolution': {'width': int(sm.width), 'height': int(sm.height)},
                'refreshHz': dm._refresh_hz(p.targetInfo.refreshRate),
                'rotation': dm._rotation_degrees(p.targetInfo.rotation),
                'scalePct': dm._DPI_SCALE_TABLE[cur - low],
                'primary': sm.position.x == 0 and sm.position.y == 0,
            })
        return out

    def state(self, display_id):
        for p in self.live[0]:
            if self.hashes[int(p.targetInfo.id)] == display_id:
                sm = dm._source_mode(p, self.live[1])
                return (sm.width, sm.height, round(dm._refresh_hz(p.targetInfo.refreshRate)),
                        (sm.position.x, sm.position.y))
        raise KeyError(display_id)

    def applies(self):
        return [f for f in self.calls if f & dm.SDC_APPLY]


VALIDATE = dm.SDC_VALIDATE | dm.SDC_USE_SUPPLIED_DISPLAY_CONFIG | dm.SDC_ALLOW_CHANGES
TEMP = dm.SDC_APPLY | dm.SDC_USE_SUPPLIED_DISPLAY_CONFIG | dm.SDC_ALLOW_CHANGES
COMMIT = TEMP | dm.SDC_SAVE_TO_DATABASE

ROW = [
    {'id': 'left', 'size': (1920, 1080), 'at': (0, 0)},
    {'id': 'mid', 'size': (1920, 1080), 'at': (1920, 0)},
    {'id': 'right', 'size': (1920, 1080), 'at': (3840, 0)},
]


@pytest.fixture
def row(monkeypatch):
    return Driver(monkeypatch, ROW)


def req(display_id, **mode):
    return {'displayId': display_id, **mode}


# ─── where the neighbours go ────────────────────────────────────────────────


class TestPackPositions:
    def test_shrinking_the_first_of_a_row_pulls_the_rest_in(self):
        # what windows' own settings app did on tec-b4a, 2026-11-29: picking
        # 1280x720 for the display at 0,0 moved its neighbours to 1280 and 3200
        rects = {'a': (0, 0, 1920, 1080), 'b': (1920, 0, 1920, 1080), 'c': (3840, 0, 1920, 1080)}
        assert dm._pack_positions(rects, {'a': (1280, 720)}) == {
            'a': (0, 0), 'b': (1280, 0), 'c': (3200, 0),
        }

    def test_growing_the_middle_pushes_the_right_one_out(self):
        rects = {'a': (0, 0, 1920, 1080), 'b': (1920, 0, 1920, 1080), 'c': (3840, 0, 1920, 1080)}
        assert dm._pack_positions(rects, {'b': (2560, 1440)}) == {
            'a': (0, 0), 'b': (1920, 0), 'c': (4480, 0),
        }

    def test_the_primary_keeps_the_origin_when_a_display_to_its_left_changes(self):
        rects = {'l': (-1920, 0, 1920, 1080), 'p': (0, 0, 1920, 1080)}
        assert dm._pack_positions(rects, {'l': (1280, 720)}) == {'l': (-1280, 0), 'p': (0, 0)}

    def test_a_column_is_repacked_downwards(self):
        rects = {'top': (0, 0, 1920, 1080), 'bottom': (0, 1080, 1920, 1080)}
        assert dm._pack_positions(rects, {'top': (1280, 720)}) == {'top': (0, 0), 'bottom': (0, 720)}

    def test_a_row_keeps_each_displays_own_height_offset(self):
        # a turned panel beside the primary, as on the owner's desk
        rects = {'turned': (-2160, -1138, 2160, 3840), 'p': (0, 0, 3840, 2160)}
        assert dm._pack_positions(rects, {'p': (1920, 1080)}) == {
            'turned': (-2160, -1138), 'p': (0, 0),
        }

    def test_one_display_sits_at_the_origin(self):
        assert dm._pack_positions({'a': (0, 0, 3840, 2160)}, {'a': (1920, 1080)}) == {'a': (0, 0)}

    def test_an_l_shape_is_ambiguous(self):
        rects = {'a': (0, 0, 1920, 1080), 'b': (1920, 0, 1920, 1080), 'c': (0, 1080, 1920, 1080)}
        assert dm._pack_positions(rects, {'a': (1280, 720)}) is None

    def test_neighbours_that_would_stop_touching_are_ambiguous(self):
        # the small one hangs off the bottom of the tall one; shrink the tall one
        # and they no longer share an edge
        rects = {'tall': (0, 0, 1920, 2160), 'low': (1920, 1500, 1920, 600)}
        assert dm._pack_positions(rects, {'tall': (1920, 1080)}) is None


# ─── which listed rate a request means ──────────────────────────────────────


@pytest.mark.parametrize('listed,wanted,matched', [
    ([60, 59, 30], 60, 60),
    ([60, 59, 30], 59, 59),
    ([60, 59, 30], 59.94, 59),     # windows lists a 59.94 hz timing as 59
    ([60, 30], 59.94, 60),         # or only as 60
    ([120, 119, 60], 119.88, 119),
    ([59], 60, None),              # 59 and 60 stay two modes
    ([60], 75, None),
    ([], 60, None),
])
def test_a_requested_rate_matches_the_listed_one_it_names(listed, wanted, matched):
    assert dm._match_refresh(listed, wanted) == matched


# ─── the core: validate, apply, check, keep or put back ─────────────────────


class TestSetModesCore:
    def test_one_display_is_applied_checked_and_only_then_saved(self, row):
        result = dm._set_modes_core([req('mid', width=1280, height=720, refreshHz=60)])

        assert result['ok'] is True
        assert row.calls == [VALIDATE, TEMP, COMMIT]
        assert row.state('mid')[:3] == (1280, 720, 60)
        assert result['displays'] == [{
            'displayId': 'mid', 'width': 1280, 'height': 720, 'refreshHz': 60.0,
            'scalePct': 100, 'position': {'x': 1920, 'y': 0},
        }]

    def test_several_displays_change_in_one_call_to_windows(self, row):
        result = dm._set_modes_core([
            req('left', width=1280, height=720), req('right', width=1280, height=720),
        ])

        assert result['ok'] is True
        assert row.applies() == [TEMP, COMMIT]
        assert [row.state(d)[:2] for d in ('left', 'mid', 'right')] == [
            (1280, 720), (1920, 1080), (1280, 720),
        ]

    def test_the_neighbours_are_placed_in_the_same_call(self, row):
        dm._set_modes_core([req('left', width=1280, height=720)])

        assert [row.state(d)[3] for d in ('left', 'mid', 'right')] == [(0, 0), (1280, 0), (3200, 0)]

    def test_a_change_names_no_target_timing_of_its_own(self, row):
        # the way windows' settings app does it: the desktop size changes and
        # the driver decides what the panel is fed
        seen = []
        row.on_apply = lambda paths, modes: seen.extend(p.targetInfo.modeInfoIdx for p in paths)

        dm._set_modes_core([req('mid', width=1280, height=720)])

        assert seen == [KEPT_TIMING, dm.DISPLAYCONFIG_PATH_MODE_IDX_INVALID, KEPT_TIMING]

    def test_one_bad_entry_refuses_the_whole_call_before_anything_changes(self, row):
        result = dm._set_modes_core([
            req('left', width=1280, height=720), req('right', width=1234, height=567),
        ])

        assert result['ok'] is False
        assert result['code'] == DisplayErrorCode.UNSUPPORTED_MODE
        assert result['displayId'] == 'right'
        assert '1234x567' in result['error']
        assert row.calls == []
        assert row.state('left')[:2] == (1920, 1080)

    def test_a_display_that_is_not_connected_is_refused_by_name(self, row):
        result = dm._set_modes_core([req('unplugged', width=1280, height=720)])

        assert result['code'] == DisplayErrorCode.DISPLAY_NOT_CONNECTED
        assert result['displayId'] == 'unplugged'
        assert row.calls == []

    def test_a_display_whose_target_is_not_available_is_refused(self, row):
        row.live[0][1].targetInfo.targetAvailable = 0

        result = dm._set_modes_core([req('mid', width=1280, height=720)])

        assert result['code'] == DisplayErrorCode.DISPLAY_NOT_CONNECTED
        assert row.calls == []

    def test_a_rate_the_display_does_not_list_at_that_size_is_refused_with_the_ones_it_does(self, row):
        result = dm._set_modes_core([req('mid', width=2560, height=1440, refreshHz=60)])

        assert result['code'] == DisplayErrorCode.UNSUPPORTED_MODE
        assert '59' in result['error']
        assert row.calls == []

    def test_a_size_alone_keeps_the_current_rate_only_where_it_is_listed(self, row):
        result = dm._set_modes_core([req('mid', width=2560, height=1440)])

        assert result['code'] == DisplayErrorCode.UNSUPPORTED_MODE
        assert 'refresh' in result['error']

    def test_a_display_whose_modes_the_driver_will_not_list_is_refused(self, row):
        row.listed['DISPLAY2'] = []

        result = dm._set_modes_core([req('mid', width=1280, height=720)])

        assert result['code'] == DisplayErrorCode.UNSUPPORTED_MODE
        assert row.calls == []

    def test_a_mirrored_display_is_refused(self, monkeypatch):
        driver = Driver(monkeypatch, [
            {'id': 'a', 'size': (1920, 1080), 'source': 0},
            {'id': 'b', 'size': (1920, 1080), 'source': 0},
        ])

        result = dm._set_modes_core([req('b', width=1280, height=720)])

        assert result['code'] == DisplayErrorCode.DISPLAY_MIRRORED
        assert result['displayId'] == 'b'
        assert driver.calls == []

    def test_an_hdr_display_keeps_its_timing(self, monkeypatch):
        driver = Driver(monkeypatch, [{'id': 'a', 'size': (3840, 2160), 'hdr': True}])

        result = dm._set_modes_core([req('a', width=1920, height=1080)])

        assert result['code'] == DisplayErrorCode.HDR_ACTIVE
        assert driver.calls == []

    def test_a_turned_panel_takes_its_mode_in_its_own_orientation(self, monkeypatch):
        driver = Driver(monkeypatch, [{'id': 'a', 'size': (3840, 2160), 'rotation': 270}])
        driver.listed['DISPLAY1'] = [{'w': 2160, 'h': 3840, 'hz': 60}, {'w': 1080, 'h': 1920, 'hz': 60}]

        result = dm._set_modes_core([req('a', width=1920, height=1080)])

        assert result['ok'] is True
        assert driver.state('a')[:2] == (1920, 1080)

    def test_a_size_change_in_a_layout_windows_would_have_to_guess_is_refused(self, monkeypatch):
        driver = Driver(monkeypatch, [
            {'id': 'a', 'size': (1920, 1080), 'at': (0, 0)},
            {'id': 'b', 'size': (1920, 1080), 'at': (1920, 0)},
            {'id': 'c', 'size': (1920, 1080), 'at': (0, 1080)},
        ])

        result = dm._set_modes_core([req('a', width=1280, height=720)])

        assert result['code'] == DisplayErrorCode.LAYOUT_AMBIGUOUS
        assert driver.calls == []

    def test_a_rate_change_moves_nobody_so_any_layout_takes_it(self, monkeypatch):
        driver = Driver(monkeypatch, [
            {'id': 'a', 'size': (1920, 1080), 'at': (0, 0)},
            {'id': 'b', 'size': (1920, 1080), 'at': (1920, 0)},
            {'id': 'c', 'size': (1920, 1080), 'at': (0, 1080)},
        ])

        result = dm._set_modes_core([req('a', refreshHz=120)])

        assert result['ok'] is True
        assert driver.state('a')[2:] == (120, (0, 0))
        assert driver.state('c')[3] == (0, 1080)

    def test_a_mode_windows_will_not_validate_changes_nothing(self, row):
        row.validate_rc = dm.ERROR_BAD_CONFIGURATION

        result = dm._set_modes_core([req('mid', width=1280, height=720)])

        assert result['code'] == DisplayErrorCode.UNSUPPORTED_MODE
        assert row.calls == [VALIDATE]

    def test_a_display_that_comes_up_at_another_rate_is_put_back_and_named(self, row):
        def lands_on_60(paths, modes):
            paths[1].targetInfo.refreshRate.Numerator = 60000

        row.on_apply = lands_on_60

        result = dm._set_modes_core([req('mid', refreshHz=59)])

        assert result['ok'] is False
        assert result['code'] == DisplayErrorCode.VERIFY_FAILED
        assert result['displayId'] == 'mid'
        assert '60' in result['error'] and '59' in result['error']
        assert result['reverted'] is True
        assert row.state('mid')[2] == 60
        assert COMMIT not in row.calls[:2]

    def test_windows_moving_a_neighbour_somewhere_else_is_put_back(self, row):
        def shuffles(paths, modes):
            dm._source_mode(paths[2], modes).position.x = 5000

        row.on_apply = shuffles

        result = dm._set_modes_core([req('left', width=1280, height=720)])

        assert result['code'] == DisplayErrorCode.VERIFY_FAILED
        assert result['displayId'] == 'right'
        assert result['reverted'] is True
        assert [row.state(d)[:2] for d in ('left', 'mid', 'right')] == [(1920, 1080)] * 3

    def test_an_apply_windows_refuses_leaves_the_displays_as_they_were(self, row):
        row.apply_rc = dm.ERROR_BAD_CONFIGURATION

        result = dm._set_modes_core([req('mid', width=1280, height=720)])

        assert result['ok'] is False
        assert result['reverted'] is True
        assert row.state('mid')[:2] == (1920, 1080)

    def test_a_rate_change_that_windows_answers_by_moving_the_display_is_put_back(self, row):
        def moves(paths, modes):
            dm._source_mode(paths[1], modes).position.y = 400

        row.on_apply = moves

        result = dm._set_modes_core([req('mid', refreshHz=120)])

        assert result['code'] == DisplayErrorCode.VERIFY_FAILED
        assert result['displayId'] == 'mid'
        assert result['reverted'] is True
        assert row.state('mid')[2:] == (60, (1920, 0))

    def test_anything_going_wrong_after_the_apply_still_puts_the_displays_back(self, row, monkeypatch):
        def driver_went_away(*args):
            raise RuntimeError('driver went away')

        monkeypatch.setattr(dm, '_verify_set', driver_went_away)

        result = dm._set_modes_core([req('mid', width=1280, height=720)])

        assert result['code'] == DisplayErrorCode.UNEXPECTED
        assert result['reverted'] is True
        assert row.state('mid')[:2] == (1920, 1080)

    def test_mixed_sizes_scales_offsets_and_a_turned_panel_keep_their_places(self, monkeypatch):
        # a 4k primary at 150%, a 1080p panel hung halfway down its side, and a
        # 1440p panel turned to portrait beside that
        driver = Driver(monkeypatch, [
            {'id': 'p', 'size': (3840, 2160), 'at': (0, 0), 'dpi': (-4, -2, 4)},
            {'id': 's', 'size': (1920, 1080), 'at': (3840, 540)},
            {'id': 't', 'size': (2560, 1440), 'at': (5760, -200), 'rotation': 270},
        ])

        result = dm._set_modes_core([req('p', width=1920, height=1080, refreshHz=60, scalePct=125)])

        assert result['ok'] is True
        assert [driver.state(d)[3] for d in ('p', 's', 't')] == [(0, 0), (1920, 540), (3840, -200)]
        assert driver.state('t')[:2] == (2560, 1440)
        assert driver.dpi_sets == [(0, -3)]
        assert sorted(result['moved']) == ['s', 't']

    def test_a_virtual_display_is_not_one_the_tool_changes(self, monkeypatch):
        driver = Driver(monkeypatch, [
            {'id': 'real', 'size': (1920, 1080), 'at': (0, 0)},
            {'id': 'rdp', 'size': (1920, 1080), 'at': (1920, 0), 'tech': 17},
        ])

        result = dm._set_modes_core([req('rdp', width=1280, height=720)])

        assert result['code'] == DisplayErrorCode.DISPLAY_NOT_CONNECTED
        assert driver.calls == []

    def test_a_request_for_the_mode_already_set_touches_nothing(self, row):
        result = dm._set_modes_core([req('mid', width=1920, height=1080, refreshHz=60)])

        assert result['ok'] is True
        assert row.calls == []

    # scaling: its own step, after the modes are checked

    def test_scale_is_set_after_the_mode_from_the_range_that_mode_has(self, row):
        row.dpi_after_mode = {1: [0, 0, 5]}   # 2560x1440 offers up to 225%

        result = dm._set_modes_core([req('mid', width=2560, height=1440, refreshHz=59, scalePct=200)])

        assert result['ok'] is True
        assert row.dpi_sets == [(1, 4)]
        assert result['displays'][0]['scalePct'] == 200
        assert row.calls == [VALIDATE, TEMP, COMMIT]

    def test_scale_alone_never_calls_set_display_config(self, row):
        result = dm._set_modes_core([req('mid', scalePct=150)])

        assert result['ok'] is True
        assert row.calls == []
        assert row.dpi_sets == [(1, 2)]

    def test_a_scale_the_display_does_not_offer_is_refused_before_anything_changes(self, row):
        result = dm._set_modes_core([req('mid', scalePct=300)])

        assert result['code'] == DisplayErrorCode.UNSUPPORTED_SCALE
        assert '100, 125, 150, 175' in result['error']
        assert row.dpi_sets == []

    def test_a_scale_that_is_not_a_windows_scale_at_all_is_refused(self, row):
        result = dm._set_modes_core([req('mid', scalePct=110)])

        assert result['code'] == DisplayErrorCode.UNSUPPORTED_SCALE
        assert row.dpi_sets == []

    def test_a_scale_the_new_mode_does_not_offer_puts_the_mode_back_too(self, row):
        row.dpi_after_mode = {1: [0, 0, 0]}   # 1280x720 offers 100% only

        result = dm._set_modes_core([req('mid', width=1280, height=720, scalePct=150)])

        assert result['code'] == DisplayErrorCode.UNSUPPORTED_SCALE
        assert result['displayId'] == 'mid'
        assert result['reverted'] is True
        assert row.state('mid')[:2] == (1920, 1080)
        assert COMMIT not in row.calls[:2]

    def test_a_scale_call_windows_refuses_is_a_named_error_and_everything_goes_back(self, row):
        row.dpi_set_rc = 87

        result = dm._set_modes_core([req('mid', width=1280, height=720, scalePct=100),
                                     req('left', scalePct=125)])

        assert result['code'] == DisplayErrorCode.SCALE_FAILED
        assert result['displayId'] == 'left'
        assert result['reverted'] is True
        assert row.state('mid')[:2] == (1920, 1080)

    def test_a_scale_windows_does_not_report_back_is_put_back(self, row, monkeypatch):
        monkeypatch.setattr(dm, '_effective_dpi', lambda name: 96)

        result = dm._set_modes_core([req('mid', scalePct=150)])

        assert result['code'] == DisplayErrorCode.SCALE_FAILED
        assert row.dpi_sets == [(1, 2), (1, 0)]

    def test_a_display_whose_scale_range_windows_will_not_give_is_refused(self, row, monkeypatch):
        monkeypatch.setattr(dm, '_dpi_scale_reply', lambda adapter, source_id: None)

        result = dm._set_modes_core([req('mid', scalePct=150)])

        assert result['code'] == DisplayErrorCode.UNSUPPORTED_SCALE
        assert row.dpi_sets == []


# ─── the service side: gates, the helper, the stored layout ─────────────────


class Recorder:
    """A firebase client that records what it is asked to write."""

    def __init__(self):
        self.events, self.layouts, self.resyncs = [], [], 0

    def log_event(self, action, level, details, extra_fields=None):
        self.events.append((action, level, extra_fields or {}))

    def send_display_alert(self, action, data):
        pass

    def save_display_layout(self, assigned, first_layout):
        self.layouts.append((assigned, first_layout))
        return True

    def _ensure_display_profile(self, force=False):
        self.resyncs += 1


@pytest.fixture
def service(monkeypatch):
    """The service's side of a set, with the config and the driver probes stood in."""
    import nvapi_display
    import shared_utils

    state = type('S', (), {})()
    state.config = {'displays': {'enabled': True, 'remoteApplyEnabled': True}}
    state.core_result = None
    state.journal = None     # what the set helper had written when it stopped
    state.spawned = []

    def read_config(keys=None):
        node = state.config
        for key in keys or []:
            node = (node or {}).get(key) if isinstance(node, dict) else None
        return node

    def spawn(helper_args, out_path, timeout):
        state.spawned.append(helper_args[0])
        if helper_args[0] == '--set-modes-json':
            with open(helper_args[1], encoding='utf-8') as f:
                journal_path = json.load(f)['journal']
            if state.journal is not None:
                with open(journal_path, 'w', encoding='utf-8') as f:
                    json.dump(state.journal, f)
            if isinstance(state.core_result, Exception):
                raise state.core_result
            return state.core_result
        return {'ok': True}

    monkeypatch.setattr(shared_utils, 'read_config', read_config)
    monkeypatch.setattr(nvapi_display, 'detect_mosaic', lambda: None)
    monkeypatch.setattr(dm, '_is_session_0', lambda: True)
    monkeypatch.setattr(dm, '_ipc_tempdir', lambda: str(state.tmp))
    monkeypatch.setattr(dm, '_spawn_user_session_helper', spawn)
    monkeypatch.setattr(dm, '_last_apply_time', 0.0)
    monkeypatch.setattr(dm, '_last_apply_finished_at', 0.0)
    monkeypatch.setattr(dm, '_apply_in_flight', False)
    return state


@pytest.fixture(autouse=True)
def _ipc_dir(request, tmp_path):
    if 'service' in request.fixturenames:
        request.getfixturevalue('service').tmp = tmp_path


def monitor(display_id, width, height, x=0, hz=60.0, scale=100):
    return {'edidHash': display_id, 'friendlyName': display_id.upper(),
            'position': {'x': x, 'y': 0}, 'resolution': {'width': width, 'height': height},
            'refreshHz': hz, 'rotation': 0, 'scalePct': scale, 'primary': x == 0}


def took(*monitors, named=('left',), moved=()):
    return {'ok': True, 'monitors': list(monitors), 'moved': list(moved),
            'displays': [{'displayId': d} for d in named]}


class TestSetDisplayModes:
    def test_restore_switched_off_refuses_in_the_dashboards_words(self, service):
        service.config['displays']['remoteApplyEnabled'] = False

        result = dm.set_display_modes([req('left', width=1280, height=720)])

        assert result == {
            'success': False, 'code': 'restore_off',
            'error': 'display restore is off for this machine; run test and turn restore on '
                     'in its displays panel',
        }
        assert service.spawned == []

    def test_mosaic_refuses_as_restore_does(self, service, monkeypatch):
        import nvapi_display
        monkeypatch.setattr(nvapi_display, 'detect_mosaic', lambda: {'active': True, 'grids': []})
        client = Recorder()

        result = dm.set_display_modes([req('left', width=1280, height=720)], firebase_client=client)

        assert result['code'] == DisplayErrorCode.MOSAIC_ACTIVE
        assert [e[0] for e in client.events] == ['display_apply_refused_mosaic']
        assert service.spawned == []

    def test_a_restore_waiting_for_keep_is_not_raced(self, service, monkeypatch):
        monkeypatch.setattr(dm, '_apply_in_flight', True)

        result = dm.set_display_modes([req('left', width=1280, height=720)])

        assert result['code'] == 'apply_in_progress'
        assert service.spawned == []

    def test_a_second_change_inside_the_cooldown_waits(self, service, monkeypatch):
        monkeypatch.setattr(dm, '_last_apply_time', dm.time.time() - 2)

        result = dm.set_display_modes([req('left', width=1280, height=720)])

        assert result['code'] == 'display_cooldown'
        assert service.spawned == []

    def test_the_service_runs_the_change_in_the_console_session(self, service):
        service.core_result = took(monitor('left', 1280, 720))

        result = dm.set_display_modes([req('left', width=1280, height=720)])

        assert result['success'] is True
        assert service.spawned == ['--set-modes-json']

    def test_a_helper_that_never_started_changed_nothing_and_says_so(self, service):
        service.core_result = dm.DisplayEnumerationError('no active console session')

        result = dm.set_display_modes([req('left', width=1280, height=720)])

        assert result['code'] == DisplayErrorCode.HELPER_FAILED
        assert 'reverted' not in result
        assert service.spawned == ['--set-modes-json']

    def test_a_helper_that_dies_mid_change_has_its_change_and_its_scales_put_back(self, service):
        service.journal = {'phase': 'applied', 'scales': [[1, 0, 2, 0]]}
        service.core_result = dm.DisplayEnumerationError('display helper timed out')

        result = dm.set_display_modes([req('left', width=1280, height=720, scalePct=150)])

        assert result['success'] is False
        assert result['reverted'] is True
        assert service.spawned == ['--set-modes-json', '--restore-saved-json']

    def test_a_helper_lost_after_saving_is_not_called_reverted(self, service):
        service.journal = {'phase': 'saved', 'scales': []}
        service.core_result = dm.DisplayEnumerationError('display helper timed out')
        client = Recorder()

        result = dm.set_display_modes([req('left', width=1280, height=720)], firebase_client=client)

        assert result['success'] is False
        assert result['reverted'] is False
        assert 'applied and saved' in result['error']
        assert service.spawned == ['--set-modes-json']
        assert client.layouts == []

    def test_a_refusal_that_changed_nothing_starts_no_cooldown(self, service):
        service.core_result = {'ok': False, 'code': DisplayErrorCode.UNSUPPORTED_MODE,
                               'displayId': 'left', 'error': 'display left does not list 1234x567'}
        dm.set_display_modes([req('left', width=1234, height=567)])
        service.core_result = took(monitor('left', 1280, 720))

        result = dm.set_display_modes([req('left', width=1280, height=720)])

        assert result['success'] is True

    def test_the_restore_helper_sets_the_journalled_scales_back_then_the_saved_modes(
        self, monkeypatch, tmp_path,
    ):
        undone, restored = [], []
        monkeypatch.setattr(dm, '_set_dpi_scale_rel',
                            lambda adapter, source, rel: undone.append((adapter.LowPart, source, rel)) or 0)
        monkeypatch.setattr(dm, '_restore_saved_config', lambda: restored.append(True) or True)
        journal, request, answer = (tmp_path / n for n in ('journal.json', 'req.json', 'out.json'))
        journal.write_text(json.dumps({'phase': 'applied', 'scales': [[7, 0, 1, 0], [7, 0, 2, -1]]}))
        request.write_text(json.dumps({'journal': str(journal)}))

        assert dm._helper_restore_saved_to_json(str(request), str(answer)) == 0

        assert undone == [(7, 2, -1), (7, 1, 0)]
        assert restored == [True]
        assert json.loads(answer.read_text()) == {'ok': True}

    def test_a_change_that_took_becomes_the_stored_layout_under_who_asked(self, service):
        service.config['displays']['assigned'] = {
            'monitors': [monitor('left', 1920, 1080), monitor('right', 1920, 1080, x=1920)],
            'capturedBy': 'alice@acme.com',
        }
        service.core_result = took(
            monitor('left', 1280, 720, hz=59.94), monitor('right', 2560, 1440, x=1280),
            moved=('right',),
        )
        client = Recorder()

        result = dm.set_display_modes(
            [req('left', width=1280, height=720)], firebase_client=client,
            requested_by='apiKey:key_1',
        )

        (assigned, first_layout), = client.layouts
        left, right = assigned['monitors']
        assert first_layout is False
        assert assigned['capturedBy'] == 'apiKey:key_1'
        # the named display is stored as it reads back, not as it was asked for
        assert (left['resolution'], left['refreshHz']) == ({'width': 1280, 'height': 720}, 59.94)
        # a display the call did not name keeps its stored mode, and takes only
        # the position the change moved it to
        assert right['resolution'] == {'width': 1920, 'height': 1080}
        assert right['position'] == {'x': 1280, 'y': 0}
        assert result['layoutStored'] is True

    def test_a_display_the_change_did_not_move_keeps_its_stored_position(self, service):
        # right has drifted down on its own; a rate change on left is not what
        # makes that the layout
        service.config['displays']['assigned'] = {
            'monitors': [monitor('left', 1920, 1080), monitor('right', 1920, 1080, x=1920)],
        }
        drifted = monitor('right', 1920, 1080, x=1920)
        drifted['position'] = {'x': 1920, 'y': 500}
        service.core_result = took(monitor('left', 1920, 1080, hz=120.0), drifted)
        client = Recorder()

        dm.set_display_modes([req('left', refreshHz=120)], firebase_client=client)

        (assigned, _first), = client.layouts
        assert assigned['monitors'][0]['refreshHz'] == 120.0
        assert assigned['monitors'][1]['position'] == {'x': 1920, 'y': 0}

    def test_the_first_stored_layout_is_the_whole_checked_arrangement(self, service):
        service.core_result = took(monitor('left', 1280, 720), monitor('right', 1920, 1080, x=1280))
        client = Recorder()

        dm.set_display_modes([req('left', width=1280, height=720)], firebase_client=client)

        (assigned, first_layout), = client.layouts
        assert first_layout is True
        assert [m['edidHash'] for m in assigned['monitors']] == ['left', 'right']

    def test_mirrored_displays_are_never_stored_as_a_first_layout(self, service):
        # two displays at one origin both read primary, and a layout with two
        # primaries is one auto-restore can never apply
        service.core_result = took(
            monitor('left', 1280, 720), monitor('a', 1920, 1080, x=1280),
            monitor('b', 1920, 1080, x=1280),
        )
        client = Recorder()

        result = dm.set_display_modes([req('left', width=1280, height=720)], firebase_client=client)

        assert client.layouts == []
        assert result['success'] is True
        assert result['layoutStored'] is False
        assert 'mirror' in result['layoutNote']

    def test_a_change_that_did_not_take_stores_nothing(self, service):
        service.core_result = {
            'ok': False, 'code': DisplayErrorCode.VERIFY_FAILED, 'displayId': 'left',
            'error': 'display left came up at 60 hz, not 59', 'reverted': True,
        }
        client = Recorder()

        result = dm.set_display_modes([req('left', refreshHz=59)], firebase_client=client)

        assert result == {
            'success': False, 'code': DisplayErrorCode.VERIFY_FAILED, 'displayId': 'left',
            'error': 'display left came up at 60 hz, not 59', 'reverted': True,
        }
        assert client.layouts == []
        assert [e[0] for e in client.events] == ['display_apply_failed']

    def test_the_layout_is_stored_and_drift_muted_before_auto_restore_can_look(self, service, monkeypatch):
        service.core_result = took(monitor('left', 1280, 720))
        seen = {}

        class Client(Recorder):
            def save_display_layout(self, assigned, first_layout):
                seen['locked'] = dm._apply_lock.locked()
                seen['muted'] = dm.is_within_apply_suppression_window()
                return super().save_display_layout(assigned, first_layout)

        dm.set_display_modes([req('left', width=1280, height=720)], firebase_client=Client())

        assert seen == {'locked': True, 'muted': True}
        assert not dm._apply_lock.locked()

    def test_a_layout_that_could_not_be_stored_is_said_not_hidden(self, service):
        service.core_result = took(monitor('left', 1280, 720))

        class Offline(Recorder):
            def save_display_layout(self, assigned, first_layout):
                return False

        result = dm.set_display_modes([req('left', width=1280, height=720)], firebase_client=Offline())

        assert result['success'] is True
        assert result['layoutStored'] is False

    def test_the_change_is_audited_with_who_asked(self, service):
        service.core_result = took(monitor('left', 1280, 720))
        client = Recorder()

        dm.set_display_modes([req('left', width=1280, height=720)], firebase_client=client,
                             requested_by='machine:TEC-A4D')

        (action, level, extras), = client.events
        assert (action, level) == ('display_apply_succeeded', 'info')
        assert extras['via'] == 'set_display_modes'
        assert extras['requestedBy'] == 'machine:TEC-A4D'
        assert client.resyncs == 1
