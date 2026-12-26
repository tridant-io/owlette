"""Unit tests for SwoopManager.

The spawn backend is injected, so no streamer, no pipes and no win32 calls are
involved. The two properties that matter most here are that no public method
blocks its caller -- the service's 5-second loop calls them -- and that the
bundle never reaches a log record.
"""

import json
import os
import threading
import time

import pytest
from unittest.mock import MagicMock

import swoop_manager
import swoop_spawn
from swoop_manager import SwoopManager


BUNDLE_SECRET = 'BUNDLESENTINEL0123'


def wait_for(predicate, timeout=3.0):
    """Poll ``predicate`` until true; the manager's work is on its own thread."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return False


class FakeProc:
    """A streamer stand-in. ``ops`` records the order of the teardown calls."""

    def __init__(self, lines=None, exit_code=0):
        self.pid = 1234
        self.exit_code = exit_code
        self.ops = []
        self.written = []
        self.bundle_len = None
        self._lines = list(lines or [])
        self._released = threading.Event()

    def write_bundle(self, buf):
        self.bundle_len = len(buf)
        buf[:] = b'\x00' * len(buf)

    def write_line(self, obj):
        self.ops.append('write_line')
        self.written.append(obj)

    def iter_lines(self):
        for line in self._lines:
            yield line
        self._released.wait(3.0)

    def wait(self, timeout):
        self.ops.append('wait')
        return self.exit_code

    def close(self):
        self.ops.append('close')
        self._released.set()


class FakeSpawn:
    """Injected ``spawn_backend``: the three calls SwoopManager makes."""

    def __init__(self, proc=None, verify_error=None, bundle_error=None, delay=0.0,
                 post_error=None, bundle_error_after=None):
        self.proc = proc or FakeProc()
        self.verify_error = verify_error
        self.bundle_error = bundle_error
        # raise `bundle_error` only from this fetch count on: the spawn's own
        # fetch succeeds and a later refresh fails
        self.bundle_error_after = bundle_error_after
        self.delay = delay
        self.spawned = 0
        self.sids = []
        self.fetched = 0
        self.post_error = post_error
        self.posted = []
        self.post_attempts = 0

    def verify_install(self):
        if self.delay:
            time.sleep(self.delay)
        if self.verify_error:
            raise self.verify_error
        return r'C:\x\swoop\owlette-swoop.exe'

    def fetch_bundle(self, sid, site_id, machine_id, auth_manager):
        self.fetched += 1
        if self.bundle_error and (self.bundle_error_after is None
                                  or self.fetched >= self.bundle_error_after):
            raise self.bundle_error
        return bytearray(json.dumps({
            'sid': sid, 'sessionKey': BUNDLE_SECRET,
            'hostToken': f'host-token-{self.fetched}',
        }).encode())

    def spawn(self, exe_path, log_dir=None, *, sid=None):
        self.spawned += 1
        self.sids.append(sid)
        return self.proc

    def post_host_events(self, events, site_id, machine_id, auth_manager):
        self.post_attempts += 1
        if self.post_error:
            raise self.post_error
        self.posted.append((list(events), site_id, machine_id))
        return True


@pytest.fixture
def firebase():
    client = MagicMock()
    client.site_id = 'site_1'
    client.machine_id = 'machine_1'
    return client


def make_manager(backend, firebase=None, on_refresh=None):
    return SwoopManager(
        firebase_client=firebase, on_refresh=on_refresh, spawn_backend=backend,
    )


def session_ends(firebase):
    """The details of every ``swoop_session_end`` the manager logged, in order."""
    return [call.kwargs.get('details') for call in firebase.log_event.call_args_list
            if call.args[0] == 'swoop_session_end']


class TestSpawnRefusals:
    """Both gates are dead ends: refuse, log, do not degrade."""

    def test_unverified_install_refuses_the_spawn(self, firebase):
        backend = FakeSpawn(verify_error=swoop_spawn.SwoopSpawnError(
            swoop_spawn.REFUSAL_INSTALL_UNVERIFIED, 'layout mismatch',
        ))
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')

        assert wait_for(lambda: manager.status()['lastRefusal'])
        assert manager.status()['lastRefusal'] == swoop_spawn.REFUSAL_INSTALL_UNVERIFIED
        assert backend.spawned == 0
        actions = [call.args[0] for call in firebase.log_event.call_args_list]
        assert 'swoop_spawn_refused' in actions

    def test_version_mismatch_refuses_the_spawn(self, firebase):
        backend = FakeSpawn(verify_error=swoop_spawn.SwoopSpawnError(
            swoop_spawn.REFUSAL_VERSION_MISMATCH, "'9.9.9' != '3.3.5'",
        ))
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')

        assert wait_for(lambda: manager.status()['lastRefusal'])
        assert manager.status()['lastRefusal'] == swoop_spawn.REFUSAL_VERSION_MISMATCH
        assert backend.spawned == 0

    def test_bundle_failure_refuses_and_leaves_no_session(self, firebase):
        backend = FakeSpawn(bundle_error=swoop_spawn.SwoopSpawnError(
            swoop_spawn.REFUSAL_BUNDLE_UNAVAILABLE, 'bundle fetch failed: 503',
        ))
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')

        assert wait_for(lambda: manager.status()['lastRefusal'])
        status = manager.status()
        assert status['state'] == swoop_manager.STATE_IDLE
        assert status['sid'] is None
        assert backend.spawned == 0

    def test_spawn_rate_ceiling_refuses_and_logs(self, firebase):
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        now = time.monotonic()
        manager._spawn_times = [now] * swoop_manager.SPAWN_CEILING

        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: manager.status()['lastRefusal'] == 'spawn_rate_ceiling')
        assert backend.spawned == 0
        details = [call.kwargs.get('details', '') for call in firebase.log_event.call_args_list]
        assert any('spawn_rate_ceiling' in d for d in details)

    def test_clean_exit_does_not_count_toward_the_ceiling(self, firebase):
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        now = time.monotonic()
        manager._spawn_times = [now] * swoop_manager.SPAWN_CEILING

        with manager._lock:
            manager._apply_backoff(swoop_spawn.EXIT_OK)
        assert len(manager._spawn_times) == swoop_manager.SPAWN_CEILING - 1

        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)
        assert manager.status()['lastRefusal'] is None

    def test_bundle_failures_do_not_count_toward_the_ceiling(self, firebase):
        # no streamer was started; the polled command also re-sends a refused
        # sid, so each failed start used to count twice.
        backend = FakeSpawn(bundle_error=swoop_spawn.SwoopSpawnError(
            swoop_spawn.REFUSAL_BUNDLE_UNAVAILABLE, 'bundle fetch failed: 503',
        ))
        manager = make_manager(backend, firebase)
        for attempt in range(1, swoop_manager.SPAWN_CEILING + 1):
            manager.ensure_streamer(f'sid_{attempt}')
            assert wait_for(lambda: backend.fetched == attempt
                            and manager.status()['state'] == swoop_manager.STATE_IDLE)

        backend.bundle_error = None
        manager.ensure_streamer('sid_ok')
        assert wait_for(lambda: backend.spawned == 1)
        assert manager.status()['lastRefusal'] is None
        assert len(manager._spawn_times) == 1
        manager.kill('test')

    def test_a_streamer_that_dies_before_its_bundle_counts_toward_the_ceiling(self, firebase):
        # a process was started, so it is a spawn: the ceiling is what stops a
        # streamer that keeps dying at start from being relaunched without end.
        proc = FakeProc()
        proc.write_bundle = MagicMock(side_effect=OSError('the pipe is closed'))
        backend = FakeSpawn(proc=proc)
        manager = make_manager(backend, firebase)

        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1
                        and manager.status()['state'] == swoop_manager.STATE_IDLE)
        assert len(manager._spawn_times) == 1

    def test_crash_exit_keeps_its_spawn_in_the_window(self, firebase):
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager._spawn_times = [time.monotonic()]

        with manager._lock:
            manager._apply_backoff(20)
        assert len(manager._spawn_times) == 1

    def test_backoff_window_refuses(self, firebase):
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager._retry_after = time.monotonic() + 60

        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: manager.status()['lastRefusal'] == 'backoff')
        assert backend.spawned == 0


class TestBackoffLadder:
    """A crash climbs the ladder and the ladder caps; a clean exit clears it."""

    def test_backoff_grows_and_caps(self):
        manager = make_manager(FakeSpawn())
        seen = []
        for _ in range(12):
            manager._apply_backoff(swoop_spawn.EXIT_INTERNAL)
            seen.append(manager._backoff_s)

        assert seen[0] == swoop_manager.BACKOFF_BASE_S
        assert seen[1] == swoop_manager.BACKOFF_BASE_S * 2
        assert seen == sorted(seen)
        assert seen[-1] == swoop_manager.BACKOFF_MAX_S
        assert max(seen) <= swoop_manager.BACKOFF_MAX_S

    def test_clean_exit_clears_the_ladder(self):
        manager = make_manager(FakeSpawn())
        manager._apply_backoff(swoop_spawn.EXIT_INTERNAL)
        assert manager._backoff_s > 0
        manager._apply_backoff(swoop_spawn.EXIT_OK)
        assert manager._backoff_s == 0
        assert manager.status()['retryInS'] == 0


class TestSessionLifecycle:
    def test_start_spawns_and_logs_the_session(self, firebase):
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')

        assert wait_for(lambda: backend.spawned == 1)
        assert wait_for(lambda: manager.status()['state'] == swoop_manager.STATE_RUNNING)
        assert manager.status()['sid'] == 'sid_1'
        assert backend.sids == ['sid_1'], 'the spawn is told which session it serves'
        actions = [call.args[0] for call in firebase.log_event.call_args_list]
        assert 'swoop_session_start' in actions
        manager.kill('test')

    def test_second_ensure_for_the_same_sid_does_not_respawn(self, firebase):
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)

        manager.ensure_streamer('sid_1')
        time.sleep(0.2)
        assert backend.spawned == 1
        manager.kill('test')

    def test_kill_writes_the_kill_line_before_closing_the_job(self, firebase):
        proc = FakeProc()
        backend = FakeSpawn(proc=proc)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)

        manager.kill('operator')
        assert wait_for(lambda: 'close' in proc.ops)
        assert proc.ops.index('write_line') < proc.ops.index('close')
        assert proc.written == [{'type': 'kill'}]
        assert wait_for(lambda: manager.status()['state'] == swoop_manager.STATE_IDLE)
        actions = [call.args[0] for call in firebase.log_event.call_args_list]
        assert 'swoop_session_end' in actions

    def test_kill_with_no_session_is_a_no_op(self, firebase):
        manager = make_manager(FakeSpawn(), firebase)
        manager.kill('operator')
        time.sleep(0.15)
        assert manager.status()['state'] == swoop_manager.STATE_IDLE

    def test_bundle_never_appears_in_a_log_record(self, firebase, caplog):
        caplog.set_level('DEBUG')
        proc = FakeProc()
        backend = FakeSpawn(proc=proc)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)
        manager.kill('test')
        assert wait_for(lambda: 'close' in proc.ops)

        assert BUNDLE_SECRET not in caplog.text
        logged = json.dumps([
            (call.args, call.kwargs) for call in firebase.log_event.call_args_list
        ])
        assert BUNDLE_SECRET not in logged
        # and the buffer handed to the streamer was wiped
        assert proc.bundle_len and proc.bundle_len > 0


class TestKillScope:
    """A kill names the session it ends (PROTOCOL.md section 11): one for a
    session already gone must not end the one that replaced it."""

    def test_a_kill_for_another_sid_is_ignored_and_logged(self, firebase):
        proc = FakeProc()
        backend = FakeSpawn(proc=proc)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: manager.status()['state'] == swoop_manager.STATE_RUNNING)

        manager.kill('swoop_kill sid=sid_0', sid='sid_0')
        assert wait_for(lambda: any(
            call.args[0] == 'swoop_kill_ignored' for call in firebase.log_event.call_args_list))
        assert proc.written == []
        assert manager.status()['sid'] == 'sid_1'
        assert manager.status()['state'] == swoop_manager.STATE_RUNNING
        manager.kill('test')

    def test_a_kill_for_the_running_sid_names_it_on_the_kill_line(self, firebase):
        proc = FakeProc()
        backend = FakeSpawn(proc=proc)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)

        manager.kill('swoop_kill sid=sid_1', sid='sid_1')
        assert wait_for(lambda: 'close' in proc.ops)
        assert proc.written == [{'type': 'kill', 'sid': 'sid_1'}]

    def test_the_services_own_stop_says_so_on_the_kill_line(self, firebase):
        # the streamer tells viewers to come back from this one and from no other.
        proc = FakeProc()
        backend = FakeSpawn(proc=proc)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)

        manager.kill('service_stop')
        assert wait_for(lambda: 'close' in proc.ops)
        assert proc.written == [{'type': 'kill', 'reason': 'service_stop'}]


class TestEnsureOrder:
    """A new sid ends the live session only once its own bundle is in hand, and
    a sid this service already ran never does."""

    def test_a_sid_the_api_no_longer_serves_leaves_the_live_session_alone(self, firebase):
        proc = FakeProc()
        backend = FakeSpawn(proc=proc, bundle_error=swoop_spawn.SwoopSpawnError(
            swoop_spawn.REFUSAL_BUNDLE_UNAVAILABLE, 'bundle fetch failed: 404 Client Error',
        ), bundle_error_after=2)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: manager.status()['state'] == swoop_manager.STATE_RUNNING)

        manager.ensure_streamer('sid_ended')
        assert wait_for(
            lambda: manager.status()['lastRefusal'] == swoop_spawn.REFUSAL_BUNDLE_UNAVAILABLE)
        assert proc.written == [], 'the live streamer was never told to stop'
        assert backend.spawned == 1
        assert manager.status()['sid'] == 'sid_1'
        assert manager.status()['state'] == swoop_manager.STATE_RUNNING
        manager.kill('test')

    def test_a_new_sid_replaces_the_live_one_and_the_end_is_logged_once(self, firebase):
        first = FakeProc()
        backend = FakeSpawn(proc=first)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)

        backend.proc = FakeProc()
        manager.ensure_streamer('sid_2')
        assert wait_for(lambda: backend.spawned == 2)
        assert first.written == [{'type': 'kill'}]
        assert manager.status()['sid'] == 'sid_2'
        time.sleep(0.2)  # the old reader has had its turn at the end too
        assert session_ends(firebase) == ['sid=sid_1 reason=session_change exit=0']
        manager.kill('test')

    def test_a_late_request_for_a_served_sid_leaves_the_live_session_alone(self, firebase):
        # the polled command for a tab's previous session, landing after the
        # ring for its next: the api still serves that sid, but it is not new.
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_A')
        assert wait_for(lambda: backend.spawned == 1)

        live = FakeProc()
        backend.proc = live
        manager.ensure_streamer('sid_B')
        assert wait_for(lambda: manager.status()['sid'] == 'sid_B'
                        and manager.status()['state'] == swoop_manager.STATE_RUNNING)
        fetched = backend.fetched

        manager.ensure_streamer('sid_A')
        assert wait_for(lambda: any(
            call.args[0] == 'swoop_session_ignored' for call in firebase.log_event.call_args_list))
        ignored = [call.kwargs.get('details') for call in firebase.log_event.call_args_list
                   if call.args[0] == 'swoop_session_ignored']
        assert ignored == ['sid=sid_A reason=served running=sid_B']
        assert backend.fetched == fetched, 'no bundle was fetched for the old sid'
        assert backend.spawned == 2
        assert live.written == [], 'the live streamer was never told to stop'
        assert manager.status()['sid'] == 'sid_B'
        assert manager.status()['state'] == swoop_manager.STATE_RUNNING
        manager.kill('test')


class TestSessionEnd:
    """One end per process, in the streamer's own words when it said any."""

    def test_a_natural_exit_logs_the_streamers_own_reason(self, firebase):
        proc = FakeProc(lines=['{"type":"exiting","sid":"sid_1","code":0,"reason":"idle"}'])
        backend = FakeSpawn(proc=proc)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)

        proc._released.set()  # the streamer closed its stdout
        assert wait_for(lambda: manager.status()['state'] == swoop_manager.STATE_IDLE)
        assert session_ends(firebase) == ['sid=sid_1 reason=idle exit=0']

    A6000 = ('nvenc: driver too old (nvenc api 11.0, needs 12.1: driver 531.61 or newer); '
             'display \\\\.\\DISPLAY1 5120x1440@60 on NVIDIA RTX A6000, driver 472.12')

    def _end_with(self, firebase, exiting, exit_code):
        proc = FakeProc(lines=[json.dumps(exiting)], exit_code=exit_code)
        backend = FakeSpawn(proc=proc)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)
        proc._released.set()  # the streamer closed its stdout
        assert wait_for(lambda: manager.status()['state'] == swoop_manager.STATE_IDLE)
        assert wait_for(lambda: backend.posted)
        ended = [e for events, _, _ in backend.posted for e in events if e['type'] == 'session_ended']
        return manager, ended

    def test_a_failure_carries_the_streamers_detail_to_the_log_and_the_record(self, firebase):
        manager, ended = self._end_with(firebase, {
            'type': 'exiting', 'sid': 'sid_1', 'code': 13, 'reason': 'error', 'detail': self.A6000,
        }, 13)
        assert session_ends(firebase) == [f'sid=sid_1 reason=no_encoder exit=13 {self.A6000}']
        assert ended == [{'type': 'session_ended', 'sid': 'sid_1', 'reason': 'no_encoder',
                          'detail': self.A6000}]
        assert manager.status()['lastExit']['detail'] == self.A6000

    def test_an_older_host_with_no_detail_logs_the_code_alone(self, firebase):
        manager, ended = self._end_with(firebase, {
            'type': 'exiting', 'sid': 'sid_1', 'code': 13, 'reason': 'error',
        }, 13)
        assert session_ends(firebase) == ['sid=sid_1 reason=no_encoder exit=13']
        assert ended == [{'type': 'session_ended', 'sid': 'sid_1', 'reason': 'no_encoder'}]
        assert manager.status()['lastExit'] == {'reason': 'no_encoder', 'code': 13}

    def test_a_detail_is_kept_to_one_bounded_line(self, firebase):
        _, ended = self._end_with(firebase, {
            'type': 'exiting', 'sid': 'sid_1', 'code': 12, 'reason': 'error',
            'detail': 'capture: lost\r\nfake: line ' + 'x' * 600,
        }, 12)
        detail = ended[0]['detail']
        assert detail.startswith('capture: lost  fake: line x')
        assert '\n' not in detail and '\r' not in detail
        assert len(detail) == swoop_manager.EXIT_DETAIL_MAX

    def test_a_detail_that_is_not_text_is_dropped(self, firebase):
        _, ended = self._end_with(firebase, {
            'type': 'exiting', 'sid': 'sid_1', 'code': 13, 'reason': 'error', 'detail': {'x': 1},
        }, 13)
        assert ended == [{'type': 'session_ended', 'sid': 'sid_1', 'reason': 'no_encoder'}]

    def test_a_process_is_finished_once_and_a_late_finish_leaves_the_next_alone(self, firebase):
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        # a start ends with the token timer, after the process is assigned and
        # the state is running. finishing before that leaves the worker to arm
        # sid_1's timer after the finish cleared it, and sid_2's wait below
        # would then snapshot the stale one. under load the gap is real.
        assert wait_for(lambda: manager._proc is not None and manager._token_timer is not None)
        old = manager._proc

        # the reader and the kill both reach the end of the same process.
        manager._finish_session(old, 'sid_1', 'idle', 0)
        manager._finish_session(old, 'sid_1', 'normal', 0)
        assert session_ends(firebase) == ['sid=sid_1 reason=idle exit=0']

        backend.proc = FakeProc()
        manager.ensure_streamer('sid_2')
        assert wait_for(lambda: manager.status()['sid'] == 'sid_2'
                        and manager.status()['state'] == swoop_manager.STATE_RUNNING
                        and manager._token_timer is not None)
        timer = manager._token_timer
        spawns = list(manager._spawn_times)

        # and a reader that arrives after the next streamer is up touches nothing of it.
        manager._finish_session(old, 'sid_1', 'normal', 0)
        assert manager.status()['sid'] == 'sid_2'
        assert manager.status()['state'] == swoop_manager.STATE_RUNNING
        assert manager._token_timer is timer and not timer.finished.is_set()
        assert manager._spawn_times == spawns
        assert session_ends(firebase) == ['sid=sid_1 reason=idle exit=0']
        manager.kill('test')


class TestStdoutEvents:
    """Every event named in PROTOCOL.md section 6 is parsed and queued."""

    def test_every_event_type_is_parsed(self):
        manager = make_manager(FakeSpawn())
        lines = [
            '{"type":"ready","sid":"s","pid":9,"version":"3.3.5"}',
            '{"type":"viewer_joined","sid":"s","viewer":"v1","ctl":true}',
            '{"type":"viewer_joined","sid":"s","viewer":"v2","ctl":false}',
            '{"type":"status","sid":"s","viewers":2,"fps":60,"path":"direct"}',
            '{"type":"sas_request","sid":"s","viewer":"v1"}',
            '{"type":"token_needed","sid":"s"}',
            '{"type":"host_event","sid":"s","kind":"input_not_permitted","viewer":"v2"}',
            '{"type":"viewer_left","sid":"s","viewer":"v2","reason":"bye"}',
            '{"type":"exiting","sid":"s","code":0,"reason":"idle"}',
        ]
        for line in lines:
            manager._handle_line(line)

        events = manager.drain_events()
        assert [e['type'] for e in events] == [
            'ready', 'viewer_joined', 'viewer_joined', 'status',
            'sas_request', 'token_needed', 'host_event', 'viewer_left', 'exiting',
        ]
        status = manager.status()
        assert status['viewers'] == 1
        assert status['controllers'] == 1
        assert status['streamer']['fps'] == 60

    def test_a_host_event_reaches_the_audit_route_in_the_routes_own_shape(self, firebase):
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager._handle_line(json.dumps({
            'type': 'host_event', 'sid': 'sid_1', 'kind': 'jwt_rejected',
            'viewer': 'viewer_1', 'reason': 'unknown_kid',
        }))

        assert wait_for(lambda: backend.posted)
        events, site_id, machine_id = backend.posted[0]
        assert site_id == 'site_1'
        assert machine_id == 'machine_1'
        # the streamer's `kind` is the route's `type`; `viewer` is its `viewerId`.
        assert events == [{
            'type': 'jwt_rejected', 'sid': 'sid_1',
            'viewerId': 'viewer_1', 'reason': 'unknown_kid',
        }]

    def test_a_host_event_missing_a_required_field_is_dropped_here(self, firebase):
        """The route refuses the whole batch on one bad entry."""
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager._handle_line('{"type":"host_event","sid":"sid_1"}')
        manager._handle_line('{"type":"host_event","kind":"jwt_rejected"}')
        manager._handle_line(json.dumps({
            'type': 'host_event', 'sid': 'sid_1', 'kind': 'join_refused',
        }))

        assert wait_for(lambda: backend.posted)
        events, _, _ = backend.posted[0]
        assert events == [{'type': 'join_refused', 'sid': 'sid_1'}]

    def test_a_failed_post_is_not_retried_and_does_not_stop_the_drain(self, firebase):
        backend = FakeSpawn(post_error=RuntimeError('503'))
        manager = make_manager(backend, firebase)
        manager._handle_line(json.dumps({
            'type': 'host_event', 'sid': 'sid_1', 'kind': 'fp_mismatch',
        }))
        assert wait_for(lambda: backend.post_attempts == 1)
        assert backend.posted == [], 'the batch was lost, not retried'

        # and the thread is still draining, so the next event still goes.
        backend.post_error = None
        manager._handle_line(json.dumps({
            'type': 'host_event', 'sid': 'sid_1', 'kind': 'lease_expired',
        }))
        assert wait_for(lambda: any(
            event['type'] == 'lease_expired'
            for batch, _, _ in backend.posted for event in batch
        ))

    def test_the_audit_queue_is_bounded_and_keeps_the_newest(self, firebase):
        manager = make_manager(FakeSpawn(), firebase)
        # nothing drains, so the bound is the only thing holding it back.
        manager._start_auditor = lambda: None
        overflow = swoop_manager.AUDIT_QUEUE_MAX + 10
        for i in range(overflow):
            manager._queue_host_event({
                'type': 'host_event', 'sid': f'sid_{i}', 'kind': 'join_refused',
            })

        assert manager._audit.qsize() == swoop_manager.AUDIT_QUEUE_MAX
        rows = [manager._audit.get_nowait() for _ in range(swoop_manager.AUDIT_QUEUE_MAX)]
        assert rows[-1]['sid'] == f'sid_{overflow - 1}', 'the newest row survived'

    def test_malformed_and_unknown_lines_are_dropped(self):
        manager = make_manager(FakeSpawn())
        manager._handle_line('not json')
        manager._handle_line('[1,2,3]')
        manager._handle_line('{"type":"exec","cmd":"whoami"}')
        assert manager.drain_events() == []

    def test_event_queue_is_bounded(self):
        manager = make_manager(FakeSpawn())
        for i in range(swoop_manager.EVENT_QUEUE_MAX + 50):
            manager._handle_line(json.dumps({'type': 'status', 'sid': 's', 'n': i}))
        events = manager.drain_events(max_items=10_000)
        assert len(events) == swoop_manager.EVENT_QUEUE_MAX
        assert events[-1]['n'] == swoop_manager.EVENT_QUEUE_MAX + 49

    def test_reader_thread_ends_the_session_when_the_streamer_exits(self, firebase):
        proc = FakeProc(lines=['{"type":"exiting","sid":"sid_1","code":20}'], exit_code=20)
        backend = FakeSpawn(proc=proc)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)

        proc._released.set()  # the streamer closed its stdout
        assert wait_for(lambda: manager.status()['state'] == swoop_manager.STATE_IDLE)
        assert manager.status()['lastExit']['code'] == 20
        assert manager.status()['retryInS'] > 0  # a crash arms the ladder

    def test_a_crash_with_a_viewer_in_does_not_refuse_the_next_session(self, firebase):
        # a display mode change ended the streamer under a viewer (exit 12), whose
        # page asked again two seconds later and was refused for the backoff.
        proc = FakeProc(
            lines=[
                '{"type":"viewer_joined","sid":"sid_1","viewer":"viewer_1","ctl":true}',
                '{"type":"exiting","sid":"sid_1","code":12}',
            ],
            exit_code=12,
        )
        backend = FakeSpawn(proc=proc)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)

        proc._released.set()
        assert wait_for(lambda: manager.status()['state'] == swoop_manager.STATE_IDLE)
        assert manager.status()['lastExit']['code'] == 12
        assert manager.status()['retryInS'] == 0

        second = FakeProc(lines=['{"type":"exiting","sid":"sid_2","code":12}'], exit_code=12)
        backend.proc = second
        manager.ensure_streamer('sid_2')
        assert wait_for(lambda: backend.spawned == 2)
        assert manager.status()['lastRefusal'] is None
        # still a spawn in the window: one that keeps dying late meets the ceiling
        assert len(manager._spawn_times) == 2

        # the next streamer starts with no viewer in: dying at start climbs the ladder
        second._released.set()
        assert wait_for(lambda: manager.status()['retryInS'] > 0)


class TestNonBlocking:
    """Nothing here may sit on the service's 5-second loop."""

    def test_every_method_returns_immediately(self, firebase):
        backend = FakeSpawn(delay=1.0)  # a slow gate must not reach the caller
        manager = make_manager(backend, firebase, on_refresh=lambda: None)

        for call in (
            lambda: manager.ensure_streamer('sid_1'),
            lambda: manager.kill('test'),
            manager.on_session_change,
            manager.status,
            manager.drain_events,
        ):
            started = time.monotonic()
            call()
            assert time.monotonic() - started < 0.2, call

    def test_work_queue_full_drops_instead_of_blocking(self, firebase):
        manager = make_manager(FakeSpawn(), firebase)
        manager._start_worker = lambda: None  # nothing drains the queue
        for _ in range(swoop_manager.WORK_QUEUE_MAX + 5):
            started = time.monotonic()
            manager.ensure_streamer('sid_1')
            assert time.monotonic() - started < 0.2


class TestRefreshCallback:
    """Spike 0.6: on_session_change is swoop_refresh's only route to the doorbell."""

    def test_on_session_change_invokes_on_refresh(self):
        calls = []
        manager = make_manager(FakeSpawn(), on_refresh=lambda: calls.append(1))
        manager.on_session_change()
        assert calls == [1]

    def test_on_session_change_without_a_callback_is_safe(self):
        make_manager(FakeSpawn()).on_session_change()

    def test_a_raising_callback_never_escapes(self):
        def boom():
            raise RuntimeError('doorbell down')

        manager = make_manager(FakeSpawn(), on_refresh=boom)
        manager.on_session_change()  # no raise


class TestSpawnCleanup:
    """A streamer that never received its bundle must not be left running."""

    def test_failed_bundle_write_closes_the_streamer(self, firebase):
        proc = FakeProc()

        def boom(_buf):
            raise OSError('broken pipe')

        proc.write_bundle = boom
        backend = FakeSpawn(proc=proc)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')

        assert wait_for(lambda: 'close' in proc.ops)
        assert manager.status()['state'] == swoop_manager.STATE_IDLE
        assert manager.status()['lastRefusal'] == swoop_spawn.REFUSAL_SPAWN_FAILED


@pytest.mark.skipif(os.name == 'nt', reason='the POSIX arm of the worker and the side effects')
class TestOffWindows:
    """Off Windows the leftovers of an earlier run are swept once, before the
    first spawn, and the two Windows side effects are never attempted."""

    def test_the_worker_sweeps_once_before_its_first_spawn(self, firebase, monkeypatch):
        import swoop_spawn_posix

        order = []
        monkeypatch.setattr(swoop_spawn_posix, 'sweep_stale', lambda: order.append('sweep'))
        backend = FakeSpawn()
        verify = backend.verify_install
        backend.verify_install = lambda: (order.append('verify'), verify())[1]
        manager = make_manager(backend, firebase)

        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)
        backend.proc = FakeProc()
        manager.ensure_streamer('sid_2')
        assert wait_for(lambda: backend.spawned == 2)
        manager.kill('test')

        assert order == ['sweep', 'verify', 'verify']

    def test_the_side_effects_are_never_attempted(self, monkeypatch):
        calls = []
        for name in ('_read_side_effect_state', '_run_powershell', '_read_sas_value',
                     '_write_sas_value', '_delete_sas_value'):
            monkeypatch.setattr(swoop_manager, name,
                                lambda *args, _name=name, **kwargs: calls.append(_name))
        manager = make_manager(FakeSpawn())

        manager._do_side_effects(True)
        manager._do_side_effects(False)

        assert calls == []


class TestSas:
    """ctrl+alt+del: SendSAS honours a caller in session 0 only, so the
    streamer asks on stdout and the manager calls it and answers on stdin."""

    def _live(self, firebase, monkeypatch, raised=True):
        calls = []

        def send_sas():
            calls.append(threading.current_thread().name)
            return raised

        monkeypatch.setattr(swoop_manager, '_send_sas', send_sas)
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)
        return manager, backend.proc, calls

    @staticmethod
    def _answers(proc):
        return [w for w in proc.written if w.get('type') == 'sas_result']

    def test_a_request_raises_it_off_the_callers_thread_and_answers(self, firebase, monkeypatch):
        manager, proc, calls = self._live(firebase, monkeypatch)
        manager._handle_line('{"type":"sas_request","sid":"sid_1","viewer":"v1"}')
        assert wait_for(lambda: self._answers(proc))
        assert self._answers(proc) == [{'type': 'sas_result', 'ok': True}]
        assert calls == ['swoop-manager']
        manager.kill()

    def test_a_failed_call_is_answered_false(self, firebase, monkeypatch):
        manager, proc, _ = self._live(firebase, monkeypatch, raised=False)
        manager._handle_line('{"type":"sas_request","sid":"sid_1","viewer":"v1"}')
        assert wait_for(lambda: self._answers(proc))
        assert self._answers(proc) == [{'type': 'sas_result', 'ok': False}]
        manager.kill()

    def test_a_second_request_inside_the_floor_is_refused(self, firebase, monkeypatch):
        monkeypatch.setattr(swoop_manager, 'SAS_MIN_INTERVAL_S', 0.5)
        manager, proc, calls = self._live(firebase, monkeypatch)
        manager._handle_line('{"type":"sas_request","sid":"sid_1","viewer":"v1"}')
        manager._handle_line('{"type":"sas_request","sid":"sid_1","viewer":"v1"}')
        assert wait_for(lambda: len(self._answers(proc)) == 2)
        assert [a['ok'] for a in self._answers(proc)] == [True, False]
        assert len(calls) == 1

        time.sleep(0.5)
        manager._handle_line('{"type":"sas_request","sid":"sid_1","viewer":"v1"}')
        assert wait_for(lambda: len(self._answers(proc)) == 3)
        assert self._answers(proc)[-1]['ok'] is True
        assert len(calls) == 2
        manager.kill()

    def test_a_request_for_another_session_is_ignored(self, firebase, monkeypatch):
        manager, proc, calls = self._live(firebase, monkeypatch)
        manager._handle_line('{"type":"sas_request","sid":"sid_other","viewer":"v1"}')
        time.sleep(0.2)
        assert calls == []
        assert self._answers(proc) == []
        manager.kill()

    @pytest.mark.parametrize('policy', [swoop_manager.SAS_ABSENT, 0, 2, None])
    def test_send_sas_refuses_without_a_policy_that_allows_services(self, monkeypatch, policy):
        monkeypatch.setattr(swoop_manager, '_read_sas_value', lambda: policy)
        assert swoop_manager._send_sas() is False


class TestHostTokenRefresh:
    """The host's room token lives 300 s and the streamer cannot mint one: the
    manager re-mints a minute ahead and hands it over on stdin."""

    def _fast(self, monkeypatch, ttl=2, lead=1, retry=20):
        import swoop_manager
        monkeypatch.setattr(swoop_manager, 'TOKEN_TTL_DEFAULT_S', ttl)
        monkeypatch.setattr(swoop_manager, 'TOKEN_REFRESH_LEAD_S', lead)
        monkeypatch.setattr(swoop_manager, 'TOKEN_REFRESH_RETRY_S', retry)

    def test_a_fresh_token_reaches_the_streamer_ahead_of_expiry(self, firebase, monkeypatch):
        self._fast(monkeypatch)
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: any(w.get('type') == 'token' for w in backend.proc.written))
        line = next(w for w in backend.proc.written if w.get('type') == 'token')
        # the second mint's token, not the one the bundle carried
        assert line == {'type': 'token', 'host_token': 'host-token-2'}
        actions = [call.args[0] for call in firebase.log_event.call_args_list]
        assert 'swoop_token_refreshed' in actions
        manager.kill()

    def test_a_token_needed_from_the_streamer_mints_at_once_and_is_floored(self, firebase, monkeypatch):
        # the scheduled refresh is far away; the streamer lost its room and asks.
        self._fast(monkeypatch, ttl=300, lead=60, retry=20)
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)
        import swoop_manager
        monkeypatch.setattr(swoop_manager, 'TOKEN_ASK_MIN_INTERVAL_S', 0.5)

        manager._handle_line('{"type":"token_needed","sid":"sid_1"}')
        assert wait_for(lambda: any(w.get('type') == 'token' for w in backend.proc.written))
        written = [w for w in backend.proc.written if w.get('type') == 'token']
        assert written == [{'type': 'token', 'host_token': 'host-token-2'}]

        # a second ask inside the floor is dropped; one after it mints again.
        manager._handle_line('{"type":"token_needed","sid":"sid_1"}')
        time.sleep(0.2)
        assert len([w for w in backend.proc.written if w.get('type') == 'token']) == 1
        time.sleep(0.5)
        manager._handle_line('{"type":"token_needed","sid":"sid_1"}')
        assert wait_for(lambda: len([w for w in backend.proc.written if w.get('type') == 'token']) == 2)

        # an ask for a session that is not the live one is ignored.
        manager._handle_line('{"type":"token_needed","sid":"sid_other"}')
        time.sleep(0.2)
        assert len([w for w in backend.proc.written if w.get('type') == 'token']) == 2
        manager.kill()

    def test_a_kill_cancels_the_refresh(self, firebase, monkeypatch):
        self._fast(monkeypatch)
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.spawned == 1)
        manager.kill()
        assert wait_for(lambda: manager.status()['state'] == 'idle')
        time.sleep(1.5)
        assert backend.fetched == 1
        assert not any(w.get('type') == 'token' for w in backend.proc.written)

    def test_a_failed_mint_with_no_time_left_is_logged_not_retried_forever(self, firebase, monkeypatch):
        self._fast(monkeypatch, ttl=2, lead=1, retry=20)
        backend = FakeSpawn(bundle_error=RuntimeError('api down'), bundle_error_after=2)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: any(
            call.args[0] == 'swoop_token_refresh_failed' for call in firebase.log_event.call_args_list))
        assert not any(w.get('type') == 'token' for w in backend.proc.written)
        manager.kill()

    def test_a_failed_mint_with_time_left_retries(self, firebase, monkeypatch):
        self._fast(monkeypatch, ttl=4, lead=3, retry=1)
        backend = FakeSpawn(bundle_error=RuntimeError('blip'), bundle_error_after=2)
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: backend.fetched >= 2)
        # the second fetch failed; let it recover for the third
        backend.bundle_error = None
        assert wait_for(lambda: any(w.get('type') == 'token' for w in backend.proc.written), timeout=4.0)
        manager.kill()


class TestEndReasonsReachTheRecord:
    """A refusal or a crash ends the session record with its reason, so the
    viewer can say it and stop asking (elm-fort laptop, 2026-10-15: five
    `no_capture_source` deaths, then `spawn_rate_ceiling`, shown as
    "connecting" for as long as the tab was open)."""

    @staticmethod
    def posted_rows(backend):
        return [row for events, _, _ in backend.posted for row in events]

    def test_a_refusal_ends_the_record_with_the_refusal(self, firebase):
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager._spawn_times = [time.monotonic()] * swoop_manager.SPAWN_CEILING

        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: self.posted_rows(backend))
        assert self.posted_rows(backend) == [
            {'type': 'session_ended', 'sid': 'sid_1', 'reason': 'spawn_rate_ceiling'},
        ]

    def test_a_bundle_refusal_names_the_sid_it_was_for(self, firebase):
        backend = FakeSpawn(bundle_error=swoop_spawn.SwoopSpawnError(
            swoop_spawn.REFUSAL_BUNDLE_UNAVAILABLE, 'bundle fetch failed: 404'))
        manager = make_manager(backend, firebase)

        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: self.posted_rows(backend))
        assert self.posted_rows(backend) == [
            {'type': 'session_ended', 'sid': 'sid_1', 'reason': 'bundle_unavailable'},
        ]

    def test_a_crash_ends_the_record_with_the_exit_reason(self, firebase):
        backend = FakeSpawn(proc=FakeProc(exit_code=swoop_spawn.EXIT_NO_CAPTURE_SOURCE))
        manager = make_manager(backend, firebase)

        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: manager._proc is not None)
        backend.proc.close()  # the streamer is gone; the reader finds exit 12
        assert wait_for(lambda: self.posted_rows(backend))
        assert self.posted_rows(backend) == [
            {'type': 'session_ended', 'sid': 'sid_1', 'reason': 'no_capture_source'},
        ]

    def test_a_kill_ends_the_record_as_a_kill(self, firebase):
        backend = FakeSpawn()
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: manager._proc is not None)

        manager.kill('kill')
        assert wait_for(lambda: self.posted_rows(backend))
        assert self.posted_rows(backend) == [
            {'type': 'session_ended', 'sid': 'sid_1', 'reason': 'kill'},
        ]

    @pytest.mark.parametrize('logged, reason', [
        ('swoop_session_end', 'no_capture_source'),
        ('swoop_spawn_refused', 'spawn_rate_ceiling'),
    ])
    def test_the_record_does_not_wait_for_the_site_log(self, firebase, logged, reason):
        # a site log line is a network write of its own. on a loaded mac it held
        # the end back ten seconds, and the page's retry joined the dead session
        # in that gap (tec-mba, 2026-12-26).
        log_written = threading.Event()
        firebase.log_event.side_effect = (
            lambda action, *args, **kwargs: action == logged and log_written.wait(5.0))
        backend = FakeSpawn(proc=FakeProc(exit_code=swoop_spawn.EXIT_NO_CAPTURE_SOURCE))
        manager = make_manager(backend, firebase)
        if logged == 'swoop_spawn_refused':
            manager._spawn_times = [time.monotonic()] * swoop_manager.SPAWN_CEILING

        manager.ensure_streamer('sid_1')
        if logged == 'swoop_session_end':
            assert wait_for(lambda: manager._proc is not None)
            backend.proc.close()
        try:
            assert wait_for(lambda: self.posted_rows(backend))
            assert self.posted_rows(backend) == [
                {'type': 'session_ended', 'sid': 'sid_1', 'reason': reason},
            ]
        finally:
            log_written.set()

    def _crash(self, backend, firebase):
        manager = make_manager(backend, firebase)
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: manager._proc is not None)
        backend.proc.close()
        assert wait_for(lambda: backend.post_attempts == 1)
        return manager

    @staticmethod
    def ignored(firebase):
        return [call for call in firebase.log_event.call_args_list
                if call.args[0] == 'swoop_session_ignored']

    def test_a_request_for_a_gone_session_posts_the_end_its_record_missed(self, firebase):
        backend = FakeSpawn(proc=FakeProc(exit_code=swoop_spawn.EXIT_NO_CAPTURE_SOURCE),
                            post_error=RuntimeError('timed out'))
        manager = self._crash(backend, firebase)
        assert wait_for(lambda: manager._lost_ends)
        backend.post_error = None

        # the web still has the session live, so the page's retry joined it.
        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: self.posted_rows(backend))
        assert self.posted_rows(backend) == [
            {'type': 'session_ended', 'sid': 'sid_1', 'reason': 'no_capture_source'},
        ]
        assert backend.spawned == 1, 'a dead sid is answered for, never run again'

    def test_an_end_the_record_has_is_not_posted_again(self, firebase):
        backend = FakeSpawn(proc=FakeProc(exit_code=swoop_spawn.EXIT_NO_CAPTURE_SOURCE))
        manager = self._crash(backend, firebase)

        manager.ensure_streamer('sid_1')
        assert wait_for(lambda: self.ignored(firebase))
        assert backend.post_attempts == 1
        assert len(self.posted_rows(backend)) == 1
