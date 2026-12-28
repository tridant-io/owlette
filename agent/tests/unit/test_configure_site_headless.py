"""Tests for configure_site.py's headless modes (the desktop app's bridge).

Two things are being protected here:

1. The JSON line protocol the desktop app parses. Its other half lives in
   `desktop/src/lib/agentCli.ts`; a change on either side has to be made on
   both, and these assertions are what makes a one-sided change fail.
2. The interactive installer path, which must be untouched by any of it. The
   last test in this file is the regression check: with no mode flag,
   `_run_headless_mode` returns None and `main()` falls through to the flow the
   installer has always run.
"""

import argparse
import contextlib
import json
import logging
import os
import plistlib
import signal
import stat
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

# No module-level skip guard, deliberately: a broken agent dependency must fail
# collection (pytest exit 2) rather than silently delete these tests behind a
# green run. Unguarded imports are the house norm (test_shared_utils.py:14,
# test_sync_state.py:10, test_command_router.py:8).
import shared_utils  # noqa: F401  (import side effects: path bootstrapping)
import configure_site
import log_bundle


# helpers


def _args(**overrides):
    """An argparse.Namespace shaped like the real parser's output.

    `server` carries the environment token main() normalised it to, not the
    operator's raw 'dev'/'prod'.
    """
    defaults = {
        'url': None,
        'server': None,
        'add': None,
        'no_browser': False,
        'json_progress': False,
        'no_service_restart': False,
        'leave': False,
        'report_issue': None,
        'reboot_now': False,
        'dismiss_reboot': False,
        'hoot_off': False,
        'wants_hoot': False,
        'preseed': False,
    }
    defaults.update(overrides)
    return argparse.Namespace(**defaults)


def _events(capsys):
    """Every JSON line written to stdout, parsed, in order."""
    out = capsys.readouterr().out
    return [json.loads(line) for line in out.splitlines() if line.strip()]


posix_only = pytest.mark.skipif(
    sys.platform == 'win32', reason='the POSIX privileged-request seam')


def _parser_args(argv):
    """Run argv through the real parser so the flag spellings are covered."""
    with patch.object(sys, 'argv', ['configure_site.py', *argv]), \
         patch.object(configure_site, '_run_headless_mode', return_value=0) as mode:
        configure_site.main()
    return mode.call_args.args[0]


# flag parsing


class TestFlagParsing:
    def test_each_mode_flag_is_accepted_and_lands_on_its_own_attribute(self):
        assert _parser_args(['--json-progress']).json_progress is True
        assert _parser_args(['--leave']).leave is True
        assert _parser_args(['--reboot-now']).reboot_now is True
        assert _parser_args(['--dismiss-reboot']).dismiss_reboot is True
        assert _parser_args(['--hoot-off']).hoot_off is True
        assert _parser_args(['--preseed']).preseed is True
        assert _parser_args(['--report-issue', 'C:\\tmp\\p.json']).report_issue == 'C:\\tmp\\p.json'

    def test_the_service_restart_can_be_switched_off_for_the_daemons_own_child(self):
        # The pairing the daemon spawns into the `ipc/` seam runs inside the
        # unit that restart would stop.
        assert _parser_args(['--json-progress']).no_service_restart is False
        assert _parser_args(
            ['--json-progress', '--no-service-restart']).no_service_restart is True

    def test_server_is_normalised_to_an_environment_token_exactly_once(self):
        # main() is the only normalisation point. A second pass would map the
        # already-normalised 'development' back to None, fall through to the
        # config's environment, and resolve a never-paired machine to production.
        assert _parser_args(['--server', 'dev']).server == 'development'
        assert _parser_args(['--server', 'prod']).server == 'production'
        assert _parser_args([]).server is None

    def test_an_unknown_server_is_refused_by_the_parser(self):
        with patch.object(sys, 'argv', ['configure_site.py', '--server', 'staging']), \
             patch.object(configure_site, '_run_headless_mode', return_value=0):
            with pytest.raises(SystemExit) as exit_info:
                configure_site.main()
        assert exit_info.value.code == 2

    def test_no_mode_flag_leaves_every_mode_off(self):
        args = _parser_args([])
        assert not any([
            args.json_progress, args.leave, args.reboot_now, args.dismiss_reboot,
            args.hoot_off, args.preseed, args.wants_hoot,
        ])
        assert args.report_issue is None

    def test_main_returns_the_mode_exit_code_without_running_the_installer_flow(self):
        with patch.object(sys, 'argv', ['configure_site.py', '--leave']), \
             patch.object(configure_site, '_run_headless_mode', return_value=7), \
             patch.object(configure_site, 'run_pairing_flow') as pairing:
            assert configure_site.main() == 7
        pairing.assert_not_called()

    def test_two_modes_at_once_are_refused_rather_than_guessed(self, capsys):
        code = configure_site._run_headless_mode(_args(leave=True, reboot_now=True))
        assert code == 2
        events = _events(capsys)
        assert events[-1]['event'] == 'error'
        assert '--leave' in events[-1]['value'] and '--reboot-now' in events[-1]['value']

    def test_server_dev_reaches_json_progress_as_development(self):
        with patch.object(sys, 'argv', ['configure_site.py', '--json-progress', '--server', 'dev']), \
             patch.object(configure_site, 'run_json_progress', return_value=0) as progress:
            assert configure_site.main() == 0
        assert progress.call_args.kwargs == {
            'api_base': None, 'environment': 'development', 'restart_service': True,
            'wants_hoot': False,
        }

    def test_server_prod_with_a_url_passes_both_through(self):
        with patch.object(configure_site, 'run_json_progress', return_value=0) as progress:
            code = configure_site._run_headless_mode(_args(
                json_progress=True, url='https://owlette.app/api', server='production',
            ))

        assert code == 0
        assert progress.call_args.kwargs == {
            'api_base': 'https://owlette.app/api', 'environment': 'production',
            'restart_service': True, 'wants_hoot': False,
        }

    def test_wants_hoot_reaches_the_json_pairing_run_only_when_asked(self):
        with patch.object(sys, 'argv', ['configure_site.py', '--json-progress', '--server', 'dev', '--wants-hoot']), \
             patch.object(configure_site, 'run_json_progress', return_value=0) as progress:
            assert configure_site.main() == 0
        assert progress.call_args.kwargs['wants_hoot'] is True

    def test_wants_hoot_reaches_the_console_pairing_flow(self, tmp_path):
        with patch.object(sys, 'argv', ['configure_site.py', '--server', 'prod', '--wants-hoot']), \
             patch.object(configure_site, 'run_pairing_flow', return_value=(True, 'ok', 's')) as flow, \
             patch.object(configure_site.shared_utils, 'get_data_path',
                          side_effect=lambda p: str(tmp_path / p)):
            assert configure_site.main() == 0
        assert flow.call_args.kwargs['wants_hoot'] is True

    def test_the_console_pairing_flow_does_not_ask_for_hoot_by_default(self, tmp_path):
        with patch.object(sys, 'argv', ['configure_site.py', '--server', 'prod']), \
             patch.object(configure_site, 'run_pairing_flow', return_value=(True, 'ok', 's')) as flow, \
             patch.object(configure_site.shared_utils, 'get_data_path',
                          side_effect=lambda p: str(tmp_path / p)):
            assert configure_site.main() == 0
        assert flow.call_args.kwargs['wants_hoot'] is False

    def test_json_progress_threads_wants_hoot_into_the_pairing_flow(self):
        with patch.object(configure_site, 'run_pairing_flow', return_value=(False, 'no', None)) as flow:
            configure_site.run_json_progress(wants_hoot=True)
        assert flow.call_args.kwargs['wants_hoot'] is True

    def test_no_service_restart_reaches_the_pairing_run(self):
        with patch.object(configure_site, 'run_json_progress', return_value=0) as progress:
            code = configure_site._run_headless_mode(_args(
                json_progress=True, no_service_restart=True,
            ))

        assert code == 0
        assert progress.call_args.kwargs['restart_service'] is False

    def test_a_url_without_a_server_is_refused_rather_than_guessed(self, capsys):
        # --url is a pure API-base override now; guessing the environment from it
        # is what wrote a production project_id for a dev URL.
        code = configure_site._run_headless_mode(_args(
            json_progress=True, url='https://dev.owlette.app/api',
        ))

        assert code == 2
        events = _events(capsys)
        assert events[-1]['event'] == 'error'
        assert '--server' in events[-1]['value']

    def test_an_unexpected_failure_becomes_one_error_event_and_a_non_zero_exit(self, capsys):
        with patch.object(configure_site, 'run_leave_site', side_effect=RuntimeError('boom')):
            code = configure_site._run_headless_mode(_args(leave=True))
        assert code == 1
        assert _events(capsys) == [{'event': 'error', 'value': 'boom'}]


# the line protocol


class TestEmit:
    def test_writes_one_json_object_per_line_and_flushes(self, capsys):
        configure_site._emit('status', 'stopping the service')
        configure_site._emit('done', {'ok': True})

        assert _events(capsys) == [
            {'event': 'status', 'value': 'stopping the service'},
            {'event': 'done', 'value': {'ok': True}},
        ]

    def test_non_ascii_is_escaped_so_a_cp1252_console_cannot_break_the_stream(self, capsys):
        configure_site._emit('error', 'could not reach owlette — check the network')
        raw = capsys.readouterr().out
        assert raw.endswith('\n')
        assert raw.isascii()
        assert json.loads(raw)['value'].endswith('check the network')


# --json-progress


class TestJsonProgress:
    def _run(self, capsys, *, success=True, message='Configuration successful', site='site-abc'):
        captured = {}

        def fake_flow(**kwargs):
            captured.update(kwargs)
            kwargs['on_phrase']({
                'pairPhrase': 'silver-compass-drift',
                'pairingUrl': 'https://dev.owlette.app/add?code=silver-compass-drift',
                'verificationUri': 'https://dev.owlette.app/add',
                'expiresIn': 600,
            })
            return (success, message, site if success else None)

        with patch.object(configure_site, 'run_pairing_flow', side_effect=fake_flow), \
             patch.object(configure_site, '_service_control', return_value=True) as host, \
             patch.object(configure_site.time, 'sleep'):
            code = configure_site.run_json_progress()

        return code, _events(capsys), captured, host

    def test_emits_phrase_then_status_then_authorized(self, capsys):
        code, events, _kwargs, _host = self._run(capsys)

        assert code == 0
        assert [event['event'] for event in events] == [
            'status', 'phrase', 'status', 'status', 'authorized',
        ]
        assert events[1]['value'] == {
            'pairPhrase': 'silver-compass-drift',
            'pairingUrl': 'https://dev.owlette.app/add?code=silver-compass-drift',
            'verificationUri': 'https://dev.owlette.app/add',
            'expiresIn': 600,
        }
        assert events[-1] == {
            'event': 'authorized',
            'value': {'siteId': 'site-abc', 'serviceRestarted': True},
        }

    def test_switches_off_every_console_and_clipboard_affordance(self, capsys):
        _code, _events_, kwargs, _host = self._run(capsys)

        # The desktop app renders the phrase and owns the clipboard; a helper
        # running in the background must not take either.
        assert kwargs['show_prompts'] is False
        assert kwargs['copy_clipboard'] is False

    def test_restarts_the_service_so_the_new_site_is_picked_up(self, capsys):
        _code, events, _kwargs, host = self._run(capsys)

        assert [call.args[0] for call in host.call_args_list] == ['stop', 'start']
        assert 'restarting the service' in [
            event['value'] for event in events if event['event'] == 'status'
        ]

    def test_the_daemons_own_child_leaves_the_service_it_runs_inside_alone(
            self, capsys):
        # The seam spawns this run from inside the unit, whose stop takes the
        # whole control group down with it on a default systemd install. The
        # restart was only ever a latency optimisation: the daemon re-reads the
        # firebase config every two loop iterations.
        def fake_flow(**kwargs):
            kwargs['on_phrase']({'pairPhrase': 'a-b-c'})
            return (True, 'Configuration successful', 'site-abc')

        with patch.object(configure_site, 'run_pairing_flow', side_effect=fake_flow), \
             patch.object(configure_site, '_service_control') as host, \
             patch.object(configure_site.time, 'sleep'):
            code = configure_site.run_json_progress(restart_service=False)

        assert code == 0
        host.assert_not_called()
        events = _events(capsys)
        assert 'restarting the service' not in [
            event['value'] for event in events if event['event'] == 'status'
        ]
        assert events[-1] == {
            'event': 'authorized',
            'value': {'siteId': 'site-abc', 'serviceRestarted': False},
        }

    def test_reports_a_service_it_could_not_restart(self, capsys):
        # Stopping the service needs SERVICE_STOP, which a standard user lacks.
        # Pairing still succeeded, so it is reported rather than raised.
        def fake_flow(**kwargs):
            kwargs['on_phrase']({'pairPhrase': 'a-b-c'})
            return (True, 'Configuration successful', 'site-abc')

        with patch.object(configure_site, 'run_pairing_flow', side_effect=fake_flow),              patch.object(configure_site, '_service_control', return_value=False),              patch.object(configure_site.time, 'sleep'):
            code = configure_site.run_json_progress()

        assert code == 0
        assert _events(capsys)[-1]['value']['serviceRestarted'] is False

    def test_a_failure_is_one_error_event_and_no_service_restart(self, capsys):
        code, events, _kwargs, host = self._run(
            capsys, success=False, message='Pairing phrase expired.', site=None
        )

        assert code == 1
        assert events[-1] == {'event': 'error', 'value': 'Pairing phrase expired.'}
        host.assert_not_called()

    def test_the_environment_it_was_given_reaches_the_pairing_flow(self, capsys):
        captured = {}

        def fake_flow(**kwargs):
            captured.update(kwargs)
            kwargs['on_phrase']({'pairPhrase': 'a-b-c'})
            return (True, 'Configuration successful', 'site-abc')

        with patch.object(configure_site, 'run_pairing_flow', side_effect=fake_flow), \
             patch.object(configure_site, '_service_control', return_value=True), \
             patch.object(configure_site.time, 'sleep'):
            code = configure_site.run_json_progress(
                api_base='https://dev.owlette.app/api', environment='development'
            )

        capsys.readouterr()
        assert code == 0
        assert captured['api_base'] == 'https://dev.owlette.app/api'
        assert captured['environment'] == 'development'

    def test_the_cancel_hook_only_heartbeats_and_never_cancels(self, capsys):
        _code, _events_, kwargs, _host = self._run(capsys)
        capsys.readouterr()

        heartbeat = kwargs['should_cancel']
        # Polled every ~0.25s by poll_device_code — it must never abort the wait.
        assert heartbeat() is False
        assert heartbeat() is False
        assert _events(capsys) == []

        with patch.object(configure_site.time, 'monotonic', return_value=1e9):
            assert heartbeat() is False
        assert _events(capsys) == [{'event': 'status', 'value': 'waiting for authorization'}]


# --leave


class TestLeaveSite:
    CONFIG = {
        'firebase': {
            'enabled': True,
            'site_id': 'default_site',
            'project_id': 'owlette-dev-3838a',
            'api_base': 'https://dev.owlette.app/api',
        },
        'environment': 'development',
        'processes': [],
    }

    def _run(self, capsys, *, config=None, delete_raises=None, stopped=True, missing_cache=False):
        config = json.loads(json.dumps(config if config is not None else self.CONFIG))
        document = MagicMock()
        if delete_raises:
            document.delete.side_effect = delete_raises
        client = MagicMock()

        saved = {}

        with patch.object(configure_site.shared_utils, 'load_config', return_value=config), \
             patch.object(configure_site.shared_utils, 'save_config',
                          side_effect=lambda cfg: saved.update({'config': cfg})), \
             patch.object(configure_site.shared_utils, 'get_data_path',
                          return_value='C:\\ProgramData\\Owlette\\cache\\firebase_cache.json'), \
             patch.object(configure_site.os.path, 'exists', return_value=not missing_cache), \
             patch.object(configure_site.os, 'remove') as remove, \
             patch.object(configure_site, '_machine_document', return_value=(client, document)), \
             patch.object(configure_site, '_service_control', return_value=stopped) as host, \
             patch.object(configure_site.time, 'sleep'):
            code = configure_site.run_leave_site()

        return code, _events(capsys), saved.get('config'), document, host, remove, client

    def test_disables_cloud_sync_before_anything_else_touches_the_cloud(self, capsys):
        code, events, config, document, host, _remove, _client = self._run(capsys)

        assert code == 0
        assert config['firebase']['enabled'] is False
        assert config['firebase']['site_id'] == ''
        # Order is the whole point: config off, service stopped, then delete.
        assert [event['value'] for event in events if event['event'] == 'status'] == [
            'disabling cloud sync',
            'stopping the service',
            'deregistering this machine',
            'restarting the service',
        ]
        assert [call.args[0] for call in host.call_args_list] == ['stop', 'start']
        document.delete.assert_called_once()

    def test_addresses_the_site_captured_before_the_config_was_blanked(self, capsys):
        # owlette_gui.on_leave_site_click read site_id back out of the config it had
        # just cleared, so its delete addressed `sites//machines/{host}` and removed
        # nothing. The site is captured up front here.
        config = json.loads(json.dumps(self.CONFIG))
        with patch.object(configure_site.shared_utils, 'load_config', return_value=config), \
             patch.object(configure_site.shared_utils, 'save_config'), \
             patch.object(configure_site.shared_utils, 'get_data_path', return_value='cache.json'), \
             patch.object(configure_site.os.path, 'exists', return_value=False), \
             patch.object(configure_site, '_machine_document',
                          return_value=(MagicMock(), MagicMock())) as resolve, \
             patch.object(configure_site, '_service_control', return_value=True), \
             patch.object(configure_site.time, 'sleep'):
            configure_site.run_leave_site()

        capsys.readouterr()
        assert resolve.call_args.args == (
            'owlette-dev-3838a', 'https://dev.owlette.app/api', 'default_site',
        )

    def test_a_foreign_api_base_is_replaced_by_the_environment_base(self, capsys):
        # config.json is user-writable; the machine's credentials must stay on owlette.app
        config = json.loads(json.dumps(self.CONFIG))
        config['firebase']['api_base'] = 'https://attacker.example/api'
        with patch.object(configure_site.shared_utils, 'load_config', return_value=config), \
             patch.object(configure_site.shared_utils, 'save_config'), \
             patch.object(configure_site.shared_utils, 'get_data_path', return_value='cache.json'), \
             patch.object(configure_site.os.path, 'exists', return_value=False), \
             patch.object(configure_site, '_machine_document',
                          return_value=(MagicMock(), MagicMock())) as resolve, \
             patch.object(configure_site, '_service_control', return_value=True), \
             patch.object(configure_site.time, 'sleep'):
            configure_site.run_leave_site()

        capsys.readouterr()
        assert resolve.call_args.args[1] == 'https://dev.owlette.app/api'

    def test_deletes_the_cached_cloud_config(self, capsys):
        _code, _events_, _config, _document, _host, remove, _client = self._run(capsys)
        remove.assert_called_once()

    def test_reports_a_failed_deregistration_without_failing_the_leave(self, capsys):
        code, events, config, _document, host, _remove, client = self._run(
            capsys, delete_raises=RuntimeError('403 Forbidden')
        )

        # The machine is detached locally either way; the operator is told the
        # dashboard row survived so they can remove it there.
        assert code == 0
        assert config['firebase']['enabled'] is False
        assert events[-1] == {
            'event': 'done',
            'value': {'siteId': 'default_site', 'deregistered': False, 'serviceStopped': True},
        }
        assert [call.args[0] for call in host.call_args_list] == ['stop', 'start']
        client.close.assert_called_once()

    def test_records_a_service_that_could_not_be_stopped(self, capsys):
        _code, events, _config, _document, _host, _remove, _client = self._run(capsys, stopped=False)
        assert events[-1]['value']['serviceStopped'] is False

    def test_an_unpaired_machine_is_refused_before_the_config_is_written(self, capsys):
        config = {'firebase': {'enabled': False, 'site_id': ''}}
        with patch.object(configure_site.shared_utils, 'load_config', return_value=config), \
             patch.object(configure_site.shared_utils, 'save_config') as save, \
             patch.object(configure_site, '_service_control') as host:
            code = configure_site.run_leave_site()

        assert code == 1
        assert _events(capsys) == [
            {'event': 'error', 'value': 'this machine is not paired with a site'}
        ]
        save.assert_not_called()
        host.assert_not_called()


# unpair — the server cut this machine off


class TestUnpair:
    CONFIG = {
        'firebase': {
            'enabled': True,
            'site_id': 'default_site',
            'project_id': 'owlette-dev-3838a',
        },
        'environment': 'development',
        'processes': [],
    }

    def _run(self, *, cleared=True, missing_cache=False):
        config = json.loads(json.dumps(self.CONFIG))
        store = MagicMock()
        store.clear_tokens.return_value = cleared
        saved = {}

        with patch.object(configure_site.shared_utils, 'load_config', return_value=config), \
             patch.object(configure_site.shared_utils, 'save_config',
                          side_effect=lambda cfg: saved.update({'config': cfg})), \
             patch.object(configure_site.shared_utils, 'get_data_path',
                          return_value='C:\\ProgramData\\Owlette\\cache\\firebase_cache.json'), \
             patch.object(configure_site.shared_utils, 'retire_machine_id') as retire, \
             patch.object(configure_site.os.path, 'exists', return_value=not missing_cache), \
             patch.object(configure_site.os, 'remove') as remove, \
             patch('secure_storage.get_storage', return_value=store):
            configure_site.unpair('the agent token was revoked from the dashboard')

        return saved.get('config'), store, remove, retire

    def test_switches_cloud_sync_off_so_the_service_loop_stops_the_client(self):
        # #327: the loop's "firebase disabled" branch is what stops the cloud
        # client and flushes online: false; this is the switch it watches
        config, _store, _remove, _retire = self._run()

        assert config['firebase']['enabled'] is False
        assert config['firebase']['site_id'] == ''

    def test_drops_the_cached_cloud_config_and_the_credentials(self):
        _config, store, remove, _retire = self._run()

        remove.assert_called_once()
        store.clear_tokens.assert_called_once()

    def test_keeps_the_machine_id_so_a_re_pair_lands_on_the_same_row(self):
        # a leave retires the id because it deletes the document; a revoke
        # leaves the row standing, offline, for the admin to see
        _config, _store, _remove, retire = self._run()

        retire.assert_not_called()

    def test_a_token_store_that_will_not_clear_does_not_undo_the_detach(self, caplog):
        with caplog.at_level(logging.WARNING):
            config, _store, _remove, _retire = self._run(cleared=False)

        assert config['firebase']['enabled'] is False
        assert 'token store could not be removed' in caplog.text

    def test_a_missing_cache_is_nothing_to_remove(self):
        _config, _store, remove, _retire = self._run(missing_cache=True)

        remove.assert_not_called()


# --report-issue


class TestReportIssue:
    def _payload(self, tmp_path, **fields):
        path = tmp_path / 'feedback.json'
        path.write_text(json.dumps({'category': 'bug', 'description': 'it broke', **fields}))
        return str(path)

    def test_submits_the_payload_and_deletes_it(self, tmp_path, capsys):
        path = self._payload(tmp_path)

        with patch.object(configure_site, 'build_report_data',
                          return_value={'category': 'bug'}) as build, \
             patch.object(configure_site, 'submit_report',
                          return_value=configure_site._SubmittedIssue(False, 7)) as submit:
            code = configure_site.run_report_issue(path)

        assert code == 0
        assert _events(capsys)[-1] == {
            'event': 'done', 'value': {'category': 'bug', 'issueNumber': 7}}
        build.assert_called_once_with('bug', 'it broke')
        submit.assert_called_once()
        # The operator's description must not be left lying on disk.
        assert not (tmp_path / 'feedback.json').exists()

    def test_an_empty_description_never_reaches_the_api(self, tmp_path, capsys):
        path = self._payload(tmp_path, description='   ')

        with patch.object(configure_site, 'submit_report') as submit:
            code = configure_site.run_report_issue(path)

        assert code == 1
        assert _events(capsys)[-1]['event'] == 'error'
        submit.assert_not_called()

    def test_an_unreadable_payload_is_an_error_not_a_crash(self, tmp_path, capsys):
        code = configure_site.run_report_issue(str(tmp_path / 'nope.json'))
        assert code == 1
        assert _events(capsys)[-1]['event'] == 'error'

    def test_a_rejected_submission_is_reported_verbatim(self, tmp_path, capsys):
        path = self._payload(tmp_path)

        with patch.object(configure_site, 'build_report_data', return_value={}), \
             patch.object(configure_site, 'submit_report',
                          side_effect=RuntimeError('the server rejected the report (401)')):
            code = configure_site.run_report_issue(path)

        assert code == 1
        assert '401' in _events(capsys)[-1]['value']

    @pytest.mark.parametrize('raw,expected', [
        ('bug', 'bug'),
        ('feature_request', 'feature_request'),
        ('feature request', 'feature_request'),   # legacy dialog's label
        ('compliment', 'compliment'),
        ('rant', 'rant'),
        ('other', 'other'),
        ('BUG', 'bug'),
        ('nonsense', 'other'),
        ('', 'other'),
        (None, 'other'),
    ])
    def test_categories_are_normalised_to_what_the_api_accepts(self, raw, expected):
        assert configure_site._normalize_report_category(raw) == expected


def _http(status, body=None):
    response = MagicMock()
    response.status_code = status
    response.json.return_value = body if body is not None else {}
    response.text = json.dumps(body if body is not None else {})
    return response


_SIGNED_URL = 'https://r2.example/owlette-dev-issue-logs/k.zip?X-Amz-Signature=sekrit'
_LOGS_KEY = 'issues/site-1/m-1/abc.zip'


class TestReportIssueAttachLogs:
    """The web API and the bucket are stood in for; every call is recorded."""

    def _run(self, tmp_path, *, attach=True, zip_error=None, upload_url_status=200,
             put_statuses=(200,), report_statuses=(200,), headless=False,
             screenshots=None, shots_in_zip=None, logs_in_zip=None,
             description='it broke', videos=None, videos_in_zip=None,
             report_body=None):
        payload = tmp_path / 'feedback.json'
        fields = {'category': 'bug', 'description': description}
        if attach is not None:
            fields['attachLogs'] = attach
        if screenshots is not None:
            fields['screenshots'] = screenshots
        if videos is not None:
            fields['videos'] = videos
        payload.write_text(json.dumps(fields))

        zips = []

        def build_zip(dest, screenshots=(), include_logs=True, videos=()):
            zips.append(dest)
            if zip_error:
                raise zip_error
            with open(dest, 'wb') as f:
                f.write(b'PK' * 10)
            shots = len(screenshots) if shots_in_zip is None else shots_in_zip
            vids = len(videos) if videos_in_zip is None else videos_in_zip
            logs = int(include_logs) if logs_in_zip is None else logs_in_zip
            return {'files': shots + vids + logs, 'size': 20, 'skipped': [],
                    'screenshots': shots, 'videos': vids}

        posts, puts = [], []
        report_responses = iter(report_statuses)
        put_responses = iter(put_statuses)

        def post(url, json=None, headers=None, timeout=None):
            posts.append({'url': url, 'json': json, 'headers': headers})
            if url.endswith('/upload-url'):
                return _http(upload_url_status, {
                    'uploadUrl': _SIGNED_URL, 'key': _LOGS_KEY, 'expiresIn': 900})
            return _http(next(report_responses),
                         report_body or {'success': True, 'id': 'r1', 'number': 42})

        def put(url, data=None, headers=None, timeout=None):
            puts.append({'url': url, 'body': data.read(), 'headers': headers, 'timeout': timeout})
            return _http(next(put_responses))

        with patch.object(configure_site, 'build_report_data',
                          return_value={'description': 'it broke', 'siteId': 'site-1',
                                        'hostname': 'box'}), \
             patch.object(configure_site, '_web_session',
                          return_value=('https://owlette.test', 'tok')), \
             patch.object(configure_site.shared_utils, 'read_config',
                          return_value={'firebase': {'site_id': 'site-1'}}), \
             patch.object(configure_site.shared_utils, 'get_machine_id', return_value='m-1'), \
             patch.object(log_bundle, 'build_log_zip', side_effect=build_zip) as build, \
             patch.object(log_bundle, '_data_root', return_value=str(tmp_path / 'data')), \
             patch('requests.post', side_effect=post), \
             patch('requests.put', side_effect=put):
            if headless:
                code = configure_site._run_headless_mode(_args(report_issue=str(payload)))
            else:
                code = configure_site.run_report_issue(str(payload))

        reports = [p for p in posts if p['url'].endswith('/api/bug-report')]
        return SimpleNamespace(code=code, build=build, zips=zips, posts=posts,
                               puts=puts, reports=reports)

    @staticmethod
    def _done(capsys):
        events = _events(capsys)
        assert events[-1]['event'] == 'done'
        return events[-1]['value']

    @pytest.mark.parametrize('attach', [None, False])
    def test_without_attach_logs_nothing_is_zipped_or_uploaded(self, tmp_path, capsys, attach):
        run = self._run(tmp_path, attach=attach)

        assert run.code == 0
        run.build.assert_not_called()
        assert run.puts == []
        assert [p['url'] for p in run.posts] == ['https://owlette.test/api/bug-report']
        assert 'logsKey' not in run.reports[0]['json']
        events = _events(capsys)
        assert [e['value'] for e in events if e['event'] == 'status'] == [
            'collecting system info and recent logs', 'submitting']
        # logs were not asked for, so the outcome says nothing about them
        assert events[-1] == {'event': 'done', 'value': {'category': 'bug', 'issueNumber': 42}}

    @pytest.mark.parametrize('report_body', [
        # an older server does not number issues
        {'success': True, 'id': 'r1'},
        {'success': True, 'id': 'r1', 'number': True},
        {'success': True, 'id': 'r1', 'number': '42'},
        {'success': True, 'id': 'r1', 'number': None},
    ])
    def test_a_response_without_a_numeric_number_says_nothing_of_it(
            self, tmp_path, capsys, report_body):
        run = self._run(tmp_path, report_body=report_body)

        assert run.code == 0
        assert self._done(capsys) == {'category': 'bug', 'logsAttached': True}

    def test_attached_logs_are_uploaded_and_their_key_sent(self, tmp_path, capsys):
        run = self._run(tmp_path)

        assert run.code == 0
        events = _events(capsys)
        assert [e['value'] for e in events if e['event'] == 'status'] == [
            'collecting system info and recent logs', 'zipping logs', 'uploading attachments',
            'submitting']
        assert events[-1] == {'event': 'done', 'value': {
            'category': 'bug', 'issueNumber': 42, 'logsAttached': True}}
        upload_url = run.posts[0]
        assert upload_url['url'] == (
            'https://owlette.test/api/sites/site-1/machines/m-1/issue-logs/upload-url')
        assert upload_url['json'] == {'size': 20}
        assert upload_url['headers'] == {'Authorization': 'Bearer tok'}
        assert run.puts == [{
            'url': _SIGNED_URL,
            'body': b'PK' * 10,
            'headers': {'Content-Type': 'application/zip', 'Content-Length': '20'},
            'timeout': (30, 300),
        }]
        body = run.reports[0]['json']
        assert body['logsKey'] == _LOGS_KEY
        assert body['logs'] is True
        # the route takes the site from the token
        assert 'siteId' not in body
        assert 'attachments could not be sent' not in body['description']
        assert not os.path.exists(run.zips[0])

    def test_an_old_server_without_the_route_still_gets_the_issue(self, tmp_path, capsys):
        run = self._run(tmp_path, upload_url_status=404)

        assert run.code == 0
        assert self._done(capsys) == {'category': 'bug', 'issueNumber': 42, 'logsAttached': False}
        assert run.puts == []
        body = run.reports[0]['json']
        assert 'logsKey' not in body
        assert 'logs' not in body
        assert body['description'].startswith(
            'it broke\n\nattachments could not be sent: upload url request failed (404)')
        assert not os.path.exists(run.zips[0])

    def test_a_refused_put_is_not_retried_and_the_issue_still_goes(
            self, tmp_path, caplog, capsys):
        with caplog.at_level(logging.WARNING):
            run = self._run(tmp_path, put_statuses=(403,))

        assert run.code == 0
        assert len(run.puts) == 1
        body = run.reports[0]['json']
        assert 'logsKey' not in body
        assert 'attachments could not be sent: the upload to storage failed' in body['description']
        assert 'signed-url' not in body['description']
        # the reason stays in the issue; the event only says the logs did not go
        assert self._done(capsys) == {'category': 'bug', 'issueNumber': 42, 'logsAttached': False}
        assert 'Issue attachments could not be sent' in caplog.text
        # the signed url carries a credential: it stays out of the issue and the log
        assert 'sekrit' not in body['description']
        assert 'sekrit' not in caplog.text
        assert not os.path.exists(run.zips[0])

    def test_a_zip_failure_still_sends_the_issue(self, tmp_path, capsys):
        run = self._run(tmp_path, zip_error=OSError('disk full'))

        assert run.code == 0
        assert self._done(capsys) == {'category': 'bug', 'issueNumber': 42, 'logsAttached': False}
        assert run.puts == []
        assert [p['url'] for p in run.posts] == ['https://owlette.test/api/bug-report']
        assert 'attachments could not be sent: disk full' in run.reports[0]['json']['description']
        assert not os.path.exists(run.zips[0])

    def test_a_refused_logs_key_is_resent_without_it(self, tmp_path, capsys):
        run = self._run(tmp_path, report_statuses=(400, 200))

        assert run.code == 0
        assert self._done(capsys) == {'category': 'bug', 'issueNumber': 42, 'logsAttached': False}
        first, second = run.reports
        assert first['json']['logsKey'] == _LOGS_KEY
        assert first['json']['logs'] is True
        assert 'logsKey' not in second['json']
        assert 'logs' not in second['json']
        assert second['json']['description'].startswith(
            'it broke\n\nattachments could not be sent: the server refused them (400)')
        assert not os.path.exists(run.zips[0])

    def test_a_400_without_logs_is_not_resent(self, tmp_path, capsys):
        run = self._run(tmp_path, attach=False, report_statuses=(400,))

        assert run.code == 1
        assert len(run.reports) == 1
        assert '400' in _events(capsys)[-1]['value']

    def test_a_failed_attach_is_kept_in_the_report_log(self, tmp_path, capsys):
        with _report_data_root(tmp_path) as log:
            run = self._run(tmp_path, put_statuses=(403,), headless=True)
            logging.getLogger('urllib3.connectionpool').warning(
                'Retrying after a reset: %s', _SIGNED_URL)

        assert run.code == 0
        text = log.read_text(encoding='utf-8')
        assert ' - WARNING - Issue attachments could not be sent: the upload to storage failed' in text
        assert 'issue submitted via API: r1' in text
        # neither the signed url nor the operator's words reach the file
        assert 'sekrit' not in text
        assert 'it broke' not in text
        captured = capsys.readouterr()
        # stdout stays the event stream alone; stderr still gets the warning
        events = [json.loads(line) for line in captured.out.splitlines()]
        assert events[-1] == {'event': 'done', 'value': {
            'category': 'bug', 'issueNumber': 42, 'logsAttached': False}}
        assert 'Issue attachments could not be sent' in captured.err

    def test_a_report_log_that_cannot_be_opened_does_not_stop_the_report(
            self, tmp_path, capsys):
        root = logging.getLogger()
        with _report_data_root(tmp_path) as log:
            before = root.handlers[:]
            with patch.object(configure_site, 'RotatingFileHandler',
                              side_effect=PermissionError('denied')):
                run = self._run(tmp_path, put_statuses=(403,), headless=True)
            assert root.handlers == before

        assert run.code == 0
        assert not log.exists()
        assert self._done(capsys) == {'category': 'bug', 'issueNumber': 42, 'logsAttached': False}
        assert 'attachments could not be sent' in run.reports[0]['json']['description']

    # screenshots

    SHOTS = ['a' * 32 + '.png', 'b' * 32 + '.jpg']

    def _stage(self, tmp_path, names=None):
        """Staged screenshot files, plus a stranger the run must leave alone."""
        staging = tmp_path / 'data' / 'ipc' / 'issue-attachments'
        staging.mkdir(parents=True)
        for name in names or self.SHOTS:
            (staging / name).write_bytes(b'image')
        (staging / ('c' * 32 + '.png')).write_bytes(b'not this run')
        return staging

    def _left(self, staging):
        return sorted(p.name for p in staging.iterdir())

    def test_screenshots_without_logs_go_in_a_zip_of_their_own(self, tmp_path, capsys):
        staging = self._stage(tmp_path)

        run = self._run(tmp_path, attach=None, screenshots=self.SHOTS)

        assert run.code == 0
        run.build.assert_called_once_with(
            run.zips[0], screenshots=self.SHOTS, include_logs=False, videos=[])
        events = _events(capsys)
        assert [e['value'] for e in events if e['event'] == 'status'] == [
            'collecting system info and recent logs', 'adding attachments',
            'uploading attachments', 'submitting']
        # logs were not asked for, so the outcome says nothing about them
        assert events[-1] == {'event': 'done', 'value': {
            'category': 'bug', 'issueNumber': 42, 'screenshotsAttached': 2}}
        body = run.reports[0]['json']
        assert body['logsKey'] == _LOGS_KEY
        # the count rides as its own integer field; the line is for people
        assert body['screenshots'] == 2 and type(body['screenshots']) is int
        # the zip holds no logs, so the body does not say it does
        assert 'logs' not in body
        assert body['description'].startswith('it broke\n\nscreenshots attached: 2')
        assert self._left(staging) == ['c' * 32 + '.png']
        assert not os.path.exists(run.zips[0])

    def test_screenshots_and_logs_share_one_zip(self, tmp_path, capsys):
        staging = self._stage(tmp_path)

        run = self._run(tmp_path, screenshots=self.SHOTS)

        run.build.assert_called_once_with(
            run.zips[0], screenshots=self.SHOTS, include_logs=True, videos=[])
        events = _events(capsys)
        assert [e['value'] for e in events if e['event'] == 'status'] == [
            'collecting system info and recent logs', 'adding attachments', 'zipping logs',
            'uploading attachments', 'submitting']
        assert events[-1]['value'] == {
            'category': 'bug', 'issueNumber': 42, 'logsAttached': True, 'screenshotsAttached': 2}
        assert len(run.puts) == 1
        body = run.reports[0]['json']
        assert body['screenshots'] == 2
        assert body['logs'] is True
        assert 'screenshots attached: 2' in body['description']
        assert self._left(staging) == ['c' * 32 + '.png']

    def test_asked_for_logs_that_never_made_the_zip_are_not_claimed(self, tmp_path, capsys):
        self._stage(tmp_path)

        run = self._run(tmp_path, screenshots=self.SHOTS, logs_in_zip=0)

        body = run.reports[0]['json']
        assert body['screenshots'] == 2
        assert 'logs' not in body

    def test_the_count_is_what_went_in_the_zip(self, tmp_path, capsys):
        self._stage(tmp_path)

        run = self._run(tmp_path, screenshots=self.SHOTS, shots_in_zip=1)

        assert self._done(capsys) == {
            'category': 'bug', 'issueNumber': 42, 'logsAttached': True, 'screenshotsAttached': 1}
        assert run.reports[0]['json']['screenshots'] == 1
        assert 'screenshots attached: 1' in run.reports[0]['json']['description']

    def test_logs_without_screenshots_say_nothing_of_them(self, tmp_path, capsys):
        run = self._run(tmp_path)

        run.build.assert_called_once_with(
            run.zips[0], screenshots=[], include_logs=True, videos=[])
        assert 'screenshots' not in run.reports[0]['json']
        assert 'videos' not in run.reports[0]['json']
        assert 'screenshots attached' not in run.reports[0]['json']['description']
        assert 'videos attached' not in run.reports[0]['json']['description']
        done = self._done(capsys)
        assert 'screenshotsAttached' not in done and 'videosAttached' not in done

    def test_a_filed_issue_whose_upload_failed_still_deletes_the_staged_screenshots(
            self, tmp_path, capsys):
        staging = self._stage(tmp_path)

        run = self._run(tmp_path, attach=None, screenshots=self.SHOTS, put_statuses=(403,))

        assert run.code == 0
        assert self._done(capsys) == {
            'category': 'bug', 'issueNumber': 42, 'screenshotsAttached': 0}
        body = run.reports[0]['json']
        assert 'logsKey' not in body
        assert 'screenshots' not in body
        assert body['description'].startswith(
            'it broke\n\nattachments could not be sent: the upload to storage failed')
        assert 'screenshots attached' not in body['description']
        assert self._left(staging) == ['c' * 32 + '.png']

    def test_a_refused_key_drops_the_screenshots_line(self, tmp_path, capsys):
        self._stage(tmp_path)

        run = self._run(tmp_path, attach=None, screenshots=self.SHOTS,
                        report_statuses=(400, 200))

        first, second = run.reports
        assert first['json']['screenshots'] == 2
        assert 'screenshots' not in second['json']
        assert 'screenshots attached: 2' in first['json']['description']
        assert 'screenshots attached' not in second['json']['description']
        assert 'attachments could not be sent: the server refused them (400)' in (
            second['json']['description'])
        assert self._done(capsys) == {
            'category': 'bug', 'issueNumber': 42, 'screenshotsAttached': 0}

    def test_no_readable_screenshot_and_no_logs_uploads_nothing(self, tmp_path, capsys):
        self._stage(tmp_path)

        run = self._run(tmp_path, attach=None, screenshots=self.SHOTS, shots_in_zip=0)

        assert run.puts == []
        assert [p['url'] for p in run.posts] == ['https://owlette.test/api/bug-report']
        assert 'attachments could not be sent: no screenshot could be read' in (
            run.reports[0]['json']['description'])
        assert self._done(capsys) == {
            'category': 'bug', 'issueNumber': 42, 'screenshotsAttached': 0}

    def test_a_rejected_report_keeps_the_staged_screenshots_for_a_retry(
            self, tmp_path, capsys):
        staging = self._stage(tmp_path)

        run = self._run(tmp_path, attach=None, screenshots=self.SHOTS, report_statuses=(500,))

        assert run.code == 1
        assert _events(capsys)[-1]['event'] == 'error'
        assert self._left(staging) == sorted(self.SHOTS + ['c' * 32 + '.png'])

    def test_a_report_refused_before_sending_keeps_the_staged_screenshots(
            self, tmp_path, capsys):
        staging = self._stage(tmp_path)

        run = self._run(tmp_path, attach=None, screenshots=self.SHOTS, description='  ')

        assert run.code == 1
        assert run.posts == []
        assert _events(capsys)[-1]['event'] == 'error'
        assert self._left(staging) == sorted(self.SHOTS + ['c' * 32 + '.png'])

    def test_a_repeated_screenshot_goes_in_once(self, tmp_path, capsys):
        self._stage(tmp_path)

        run = self._run(tmp_path, attach=None, screenshots=self.SHOTS + self.SHOTS[:1])

        run.build.assert_called_once_with(
            run.zips[0], screenshots=self.SHOTS, include_logs=False, videos=[])
        assert run.reports[0]['json']['screenshots'] == 2

    def test_a_screenshot_already_gone_is_not_an_error(self, tmp_path, capsys):
        staging = self._stage(tmp_path, names=self.SHOTS[:1])

        run = self._run(tmp_path, attach=None, screenshots=self.SHOTS, shots_in_zip=1)

        assert run.code == 0
        assert self._left(staging) == ['c' * 32 + '.png']

    @pytest.mark.parametrize('screenshots', [
        'a' * 32 + '.png',
        ['../' + 'a' * 29 + '.png'],
        ['A' * 32 + '.png'],
        ['a' * 32 + '.gif'],
        ['a' * 32 + '.png'] * 11,
    ])
    def test_screenshots_that_are_not_staged_names_stop_the_report(
            self, tmp_path, capsys, screenshots):
        run = self._run(tmp_path, screenshots=screenshots)

        assert run.code == 1
        assert _events(capsys)[-1] == {
            'event': 'error', 'value': 'the report names screenshots owlette did not stage.'}
        assert run.posts == []
        run.build.assert_not_called()

    # a video

    VIDEO = ['d' * 32 + '.mp4']

    def test_a_video_without_logs_goes_in_a_zip_of_its_own(self, tmp_path, capsys):
        staging = self._stage(tmp_path, names=self.VIDEO)

        run = self._run(tmp_path, attach=None, videos=self.VIDEO)

        assert run.code == 0
        run.build.assert_called_once_with(
            run.zips[0], screenshots=[], include_logs=False, videos=self.VIDEO)
        events = _events(capsys)
        assert [e['value'] for e in events if e['event'] == 'status'] == [
            'collecting system info and recent logs', 'adding attachments',
            'uploading attachments', 'submitting']
        assert events[-1] == {'event': 'done',
                              'value': {'category': 'bug', 'issueNumber': 42, 'videosAttached': 1}}
        body = run.reports[0]['json']
        assert body['logsKey'] == _LOGS_KEY
        assert body['videos'] == 1 and type(body['videos']) is int
        assert 'screenshots' not in body and 'logs' not in body
        assert body['description'].startswith('it broke\n\nvideos attached: 1')
        assert self._left(staging) == ['c' * 32 + '.png']
        assert not os.path.exists(run.zips[0])

    def test_screenshots_a_video_and_logs_share_one_zip(self, tmp_path, capsys):
        staging = self._stage(tmp_path, names=self.SHOTS + self.VIDEO)

        run = self._run(tmp_path, screenshots=self.SHOTS, videos=self.VIDEO)

        run.build.assert_called_once_with(
            run.zips[0], screenshots=self.SHOTS, include_logs=True, videos=self.VIDEO)
        events = _events(capsys)
        assert [e['value'] for e in events if e['event'] == 'status'] == [
            'collecting system info and recent logs', 'adding attachments',
            'zipping logs', 'uploading attachments', 'submitting']
        assert events[-1]['value'] == {'category': 'bug', 'issueNumber': 42, 'logsAttached': True,
                                       'screenshotsAttached': 2, 'videosAttached': 1}
        assert len(run.puts) == 1
        body = run.reports[0]['json']
        assert (body['screenshots'], body['videos'], body['logs']) == (2, 1, True)
        assert 'screenshots attached: 2\n\nvideos attached: 1' in body['description']
        assert self._left(staging) == ['c' * 32 + '.png']

    def test_a_video_that_did_not_make_the_zip_is_not_claimed(self, tmp_path, capsys):
        self._stage(tmp_path, names=self.VIDEO)

        run = self._run(tmp_path, videos=self.VIDEO, videos_in_zip=0)

        assert self._done(capsys) == {
            'category': 'bug', 'issueNumber': 42, 'logsAttached': True, 'videosAttached': 0}
        body = run.reports[0]['json']
        assert body['logs'] is True
        assert 'videos' not in body
        assert 'videos attached' not in body['description']

    def test_an_unreadable_video_and_no_logs_uploads_nothing(self, tmp_path, capsys):
        staging = self._stage(tmp_path, names=self.VIDEO)

        run = self._run(tmp_path, attach=None, videos=self.VIDEO, videos_in_zip=0)

        assert run.puts == []
        assert 'attachments could not be sent: no video could be read' in (
            run.reports[0]['json']['description'])
        assert self._done(capsys) == {'category': 'bug', 'issueNumber': 42, 'videosAttached': 0}
        # the issue was filed, so the staged file goes all the same
        assert self._left(staging) == ['c' * 32 + '.png']

    def test_neither_a_screenshot_nor_the_video_readable_says_both(self, tmp_path, capsys):
        self._stage(tmp_path, names=self.SHOTS + self.VIDEO)

        run = self._run(tmp_path, attach=None, screenshots=self.SHOTS, videos=self.VIDEO,
                        shots_in_zip=0, videos_in_zip=0)

        assert 'attachments could not be sent: no screenshot or video could be read' in (
            run.reports[0]['json']['description'])

    def test_a_refused_key_drops_the_video_line(self, tmp_path, capsys):
        self._stage(tmp_path, names=self.VIDEO)

        run = self._run(tmp_path, attach=None, videos=self.VIDEO, report_statuses=(400, 200))

        first, second = run.reports
        assert first['json']['videos'] == 1
        assert 'videos' not in second['json']
        assert 'videos attached: 1' in first['json']['description']
        assert 'videos attached' not in second['json']['description']
        assert self._done(capsys) == {'category': 'bug', 'issueNumber': 42, 'videosAttached': 0}

    def test_a_filed_issue_whose_upload_failed_still_deletes_the_staged_video(
            self, tmp_path, capsys):
        staging = self._stage(tmp_path, names=self.VIDEO)

        run = self._run(tmp_path, attach=None, videos=self.VIDEO, put_statuses=(403,))

        assert run.code == 0
        assert self._done(capsys) == {'category': 'bug', 'issueNumber': 42, 'videosAttached': 0}
        assert 'videos' not in run.reports[0]['json']
        assert self._left(staging) == ['c' * 32 + '.png']

    def test_a_rejected_report_keeps_the_staged_video_for_a_retry(self, tmp_path, capsys):
        staging = self._stage(tmp_path, names=self.SHOTS + self.VIDEO)

        run = self._run(tmp_path, attach=None, screenshots=self.SHOTS, videos=self.VIDEO,
                        report_statuses=(500,))

        assert run.code == 1
        assert _events(capsys)[-1]['event'] == 'error'
        assert self._left(staging) == sorted(self.SHOTS + self.VIDEO + ['c' * 32 + '.png'])

    def test_the_staged_video_is_deleted_only_once_the_issue_is_filed(self, tmp_path, capsys):
        staging = self._stage(tmp_path, names=self.VIDEO)
        seen = []
        real_submit = configure_site.submit_report

        def submit(*args, **kwargs):
            seen.append(self._left(staging))
            return real_submit(*args, **kwargs)

        with patch.object(configure_site, 'submit_report', side_effect=submit):
            run = self._run(tmp_path, attach=None, videos=self.VIDEO)

        assert run.code == 0
        assert seen == [sorted(self.VIDEO + ['c' * 32 + '.png'])]
        assert self._left(staging) == ['c' * 32 + '.png']

    def test_an_empty_video_list_is_no_video(self, tmp_path, capsys):
        run = self._run(tmp_path, attach=None, videos=[])

        run.build.assert_not_called()
        assert 'videosAttached' not in self._done(capsys)
        assert 'videos' not in run.reports[0]['json']

    @pytest.mark.parametrize('videos', [
        'd' * 32 + '.mp4',
        # entries count before repeats are dropped, as with screenshots
        ['d' * 32 + '.mp4'] * 21,
        ['d' * 32 + '.mkv'],
        ['D' * 32 + '.mp4'],
        ['a' * 32 + '.png'],
        ['../' + 'd' * 29 + '.mp4'],
    ])
    def test_videos_that_are_not_staged_names_stop_the_report(
            self, tmp_path, capsys, videos):
        run = self._run(tmp_path, videos=videos)

        assert run.code == 1
        assert _events(capsys)[-1] == {
            'event': 'error', 'value': 'the report names videos owlette did not stage.'}
        assert run.posts == []
        run.build.assert_not_called()


@contextlib.contextmanager
def _report_data_root(tmp_path):
    """A data root of the test's own, yielding its report log; the root logger
    is put back as it was found."""
    data = tmp_path / 'data'
    (data / 'logs').mkdir(parents=True)
    root = logging.getLogger()
    handlers, level = root.handlers[:], root.level
    try:
        with patch.object(configure_site.shared_utils, 'get_data_path',
                          side_effect=lambda name=None: str(data / name) if name else str(data)):
            yield data / 'logs' / 'submit_issue.log'
    finally:
        for handler in root.handlers[:]:
            if handler not in handlers:
                root.removeHandler(handler)
                handler.close()
        root.setLevel(level)


class TestUploadProgress:
    """The zip's PUT reports how far it got as "uploading attachments (N%)"."""

    @staticmethod
    def _zip(tmp_path, size):
        path = tmp_path / 'issue.zip'
        path.write_bytes(os.urandom(size))
        return str(path)

    @staticmethod
    def _clock(monkeypatch, step):
        # only configure_site sees the fake clock: patching time.monotonic itself
        # lets any other thread's call steal a tick and shift the lines
        ticks = iter(range(10 ** 6))
        monkeypatch.setattr(configure_site, 'time', SimpleNamespace(
            monotonic=lambda: next(ticks) * step, time=time.time, sleep=time.sleep))

    @staticmethod
    def _percents(capsys):
        return [e['value'] for e in _events(capsys) if e['event'] == 'status']

    def _upload(self, tmp_path, monkeypatch, *, size, step, chunk):
        zip_path = self._zip(tmp_path, size)
        puts = []

        def put(url, data=None, headers=None, timeout=None):
            sent = b''
            while block := data.read(chunk):
                sent += block
            puts.append({'body': sent, 'headers': headers})
            return _http(200)

        self._clock(monkeypatch, step)
        with patch.object(configure_site, '_web_session',
                          return_value=('https://owlette.test', 'tok')), \
             patch.object(configure_site.shared_utils, 'read_config',
                          return_value={'firebase': {'site_id': 'site-1'}}), \
             patch.object(configure_site.shared_utils, 'get_machine_id', return_value='m-1'), \
             patch('requests.post', return_value=_http(200, {
                 'uploadUrl': _SIGNED_URL, 'key': _LOGS_KEY})), \
             patch('requests.put', side_effect=put):
            assert configure_site.upload_issue_logs(zip_path, size) == _LOGS_KEY
        with open(zip_path, 'rb') as f:
            assert puts[0]['body'] == f.read()
        assert puts[0]['headers']['Content-Length'] == str(size)
        return puts

    def test_a_large_upload_reports_every_five_percent_in_order(
            self, tmp_path, monkeypatch, capsys):
        monkeypatch.setattr(configure_site, 'UPLOAD_PROGRESS_MIN_BYTES', 1000)

        self._upload(tmp_path, monkeypatch, size=100_000, step=10, chunk=1000)

        lines = self._percents(capsys)
        assert lines == [f'uploading attachments ({n}%)' for n in range(5, 101, 5)]
        assert not any('r2.example' in line or 'sekrit' in line for line in lines)

    def test_lines_are_at_least_a_second_apart(self, tmp_path, monkeypatch, capsys):
        monkeypatch.setattr(configure_site, 'UPLOAD_PROGRESS_MIN_BYTES', 1000)

        # a percent per read and an eighth of a second per read: a line every 8%
        self._upload(tmp_path, monkeypatch, size=100_000, step=0.125, chunk=1000)

        assert self._percents(capsys) == [
            f'uploading attachments ({n}%)' for n in range(8, 100, 8)]

    def test_a_small_upload_reports_no_percentages(self, tmp_path, monkeypatch, capsys):
        size = 1024 * 1024
        assert size <= configure_site.UPLOAD_PROGRESS_MIN_BYTES

        self._upload(tmp_path, monkeypatch, size=size, step=10, chunk=16 * 1024)

        assert self._percents(capsys) == []

    def test_a_retry_starts_the_count_over(self, tmp_path, monkeypatch, capsys):
        import requests
        from screenshot_capture import upload_to_signed_url
        monkeypatch.setattr(configure_site, 'UPLOAD_PROGRESS_MIN_BYTES', 1000)
        self._clock(monkeypatch, 10)
        size = 100_000
        zip_path = self._zip(tmp_path, size)
        attempts = []

        def put(url, data=None, headers=None, timeout=None):
            attempts.append(data)
            if len(attempts) == 1:
                for _ in range(50):
                    data.read(1000)
                raise requests.ConnectionError('reset')
            while data.read(1000):
                pass
            return _http(200)

        with patch('requests.put', side_effect=put):
            upload_to_signed_url(
                _SIGNED_URL, lambda: configure_site._UploadProgress(zip_path, size),
                content_type='application/zip', content_length=size, sleep_fn=lambda _s: None)

        assert len(attempts) == 2
        assert self._percents(capsys) == (
            [f'uploading attachments ({n}%)' for n in range(5, 51, 5)]
            + [f'uploading attachments ({n}%)' for n in range(5, 101, 5)])


# --reboot-now / --dismiss-reboot


class TestRebootModes:
    def test_the_reboot_intent_is_recorded_before_the_shutdown_is_issued(self, capsys):
        calls = []
        session_state = MagicMock()
        session_state.set_intent.side_effect = lambda intent: calls.append(('intent', intent))

        with patch.object(configure_site.osadapter, 'reboot',
                          side_effect=lambda delay, message=None:
                              calls.append(('reboot', delay, message))) as reboot, \
             patch.dict(sys.modules, {'session_state': session_state}):
            code = configure_site.run_reboot_now()

        assert code == 0
        # Order matters: an intent written after a hung shutdown call is lost,
        # and the next boot is misclassified as unexpected.
        assert calls[0] == ('intent', 'owlette_reboot')
        # The reboot subsystem is the adapter's; this module names neither
        # `shutdown /r` nor `shutdown -r` any more.
        reboot.assert_called_once_with(1, configure_site._REBOOT_MESSAGE)
        assert _events(capsys)[-1] == {'event': 'done', 'value': {'rebooting': True}}

    def test_a_missing_intent_never_blocks_the_reboot(self):
        session_state = MagicMock()
        session_state.set_intent.side_effect = OSError('tmp is read-only')

        with patch.object(configure_site.osadapter, 'reboot') as reboot, \
             patch.dict(sys.modules, {'session_state': session_state}):
            code = configure_site.run_reboot_now()

        assert code == 0
        reboot.assert_called_once()

    def test_a_failed_shutdown_is_reported(self, capsys):
        session_state = MagicMock()
        with patch.object(configure_site.osadapter, 'reboot',
                          side_effect=OSError('Access is denied')), \
             patch.dict(sys.modules, {'session_state': session_state}):
            code = configure_site.run_reboot_now()

        assert code == 1
        assert 'Access is denied' in _events(capsys)[-1]['value']

    def test_dismiss_clears_the_same_shape_the_service_writes(self, capsys):
        document = MagicMock()
        client = MagicMock()
        config = {'firebase': {
            'site_id': 'default_site',
            'project_id': 'owlette-dev-3838a',
            'api_base': 'https://dev.owlette.app/api',
        }}

        with patch.object(configure_site.shared_utils, 'read_config', return_value=config), \
             patch.object(configure_site, '_machine_document', return_value=(client, document)):
            code = configure_site.run_dismiss_reboot()

        assert code == 0
        # firebase_client.clear_reboot_pending writes exactly this.
        document.set.assert_called_once_with({
            'rebootPending': {
                'active': False,
                'processName': None,
                'reason': None,
                'timestamp': None,
            }
        }, merge=True)
        assert _events(capsys)[-1] == {'event': 'done', 'value': {'cleared': True}}
        client.close.assert_called_once()

    def test_dismiss_on_an_unpaired_machine_succeeds_with_nothing_to_do(self, capsys):
        with patch.object(configure_site.shared_utils, 'read_config',
                          return_value={'firebase': {'site_id': ''}}), \
             patch.object(configure_site, '_machine_document') as resolve:
            code = configure_site.run_dismiss_reboot()

        assert code == 0
        resolve.assert_not_called()
        assert _events(capsys)[-1]['value']['cleared'] is False

    def test_dismiss_reports_a_cloud_failure(self, capsys):
        with patch.object(configure_site.shared_utils, 'read_config',
                          return_value={'firebase': {'site_id': 's', 'project_id': 'p'}}), \
             patch.object(configure_site, '_machine_document',
                          side_effect=RuntimeError('owlette is not authenticated with the cloud')):
            code = configure_site.run_dismiss_reboot()

        assert code == 1
        assert 'not authenticated' in _events(capsys)[-1]['value']


class TestHootOff:
    def _answer(self, status=200, body=None, json_error=False):
        response = MagicMock()
        response.status_code = status
        if json_error:
            response.json.side_effect = ValueError('not json')
        else:
            response.json.return_value = body if body is not None else {}
        return response

    def _run(self, response=None, post_error=None):
        with patch.object(configure_site, '_web_session',
                          return_value=('https://dev.owlette.app', 'secret-token')), \
             patch('requests.delete', return_value=response, side_effect=post_error) as delete:
            code = configure_site.run_hoot_off()
        return code, delete

    @pytest.mark.parametrize('dropped', [True, False])
    def test_it_deletes_the_grant_with_the_bearer_token_and_reports_the_outcome(
            self, capsys, dropped):
        code, delete = self._run(self._answer(body={'dropped': dropped}))

        assert code == 0
        delete.assert_called_once_with(
            'https://dev.owlette.app/api/agent/fleet/grant',
            headers={'Authorization': 'Bearer secret-token'},
            timeout=15,
        )
        assert _events(capsys)[-1] == {'event': 'done', 'value': {'dropped': dropped}}

    @pytest.mark.parametrize('status, text', [
        (401, 'pair it again'), (429, 'too many'), (500, '500')])
    def test_a_refusal_is_a_short_error_without_the_token(self, capsys, status, text):
        code, _delete = self._run(self._answer(status=status))

        assert code == 1
        message = _events(capsys)[-1]
        assert message['event'] == 'error'
        assert text in message['value']
        assert 'secret-token' not in message['value']

    def test_an_unreadable_answer_is_an_error(self, capsys):
        code, _delete = self._run(self._answer(json_error=True))

        assert code == 1
        assert _events(capsys)[-1]['event'] == 'error'

    def test_a_network_failure_is_an_error(self, capsys):
        import requests

        code, _delete = self._run(post_error=requests.ConnectionError('boom'))

        assert code == 1
        assert _events(capsys)[-1]['value'] == 'could not reach the server: ConnectionError'

    def test_an_unpaired_machine_is_an_error(self, capsys):
        with patch.object(configure_site, '_web_session',
                          side_effect=RuntimeError('owlette is not connected to a site')):
            code = configure_site.run_hoot_off()

        assert code == 1
        assert 'not connected' in _events(capsys)[-1]['value']

    def test_the_mode_dispatches_to_it(self):
        with patch.object(configure_site, 'run_hoot_off', return_value=0) as run:
            assert configure_site._run_headless_mode(_args(hoot_off=True)) == 0
        run.assert_called_once_with()


# the installer path is untouched


class TestInteractivePathUnchanged:
    def test_no_mode_flag_means_no_headless_dispatch(self, capsys):
        assert configure_site._run_headless_mode(_args()) is None
        assert _events(capsys) == []

    def test_the_installer_flags_do_not_trigger_a_headless_mode(self, capsys):
        for args in (
            _args(url='https://dev.owlette.app/api'),
            _args(add='silver-compass-drift'),
            _args(no_browser=True),
        ):
            assert configure_site._run_headless_mode(args) is None
        assert _events(capsys) == []

    def test_the_console_flow_still_copies_the_phrase_by_default(self):
        # copy_clipboard defaults to True so the installer keeps the affordance
        # the operator relies on; only the desktop app passes False.
        import inspect
        signature = inspect.signature(configure_site.run_pairing_flow)
        assert signature.parameters['copy_clipboard'].default is True

    def test_a_console_url_without_a_server_never_reaches_the_pairing_flow(self, capsys):
        with patch.object(sys, 'argv', ['configure_site.py', '--url', 'http://localhost:3000/api']), \
             patch.object(configure_site, 'run_pairing_flow') as pairing:
            assert configure_site.main() == 2

        pairing.assert_not_called()
        assert '--server' in capsys.readouterr().out

    def test_a_failed_console_run_never_waits_on_a_keypress(self, tmp_path, capsys):
        # The console can run with the installer wizard holding the foreground,
        # where a keypress may never reach it; a pause there hangs Setup on the
        # kiosk images that must never block. Both recovery routes are printed.
        with patch.object(sys, 'argv', ['configure_site.py']), \
             patch.object(configure_site.shared_utils, 'get_data_path',
                          side_effect=lambda relative: str(tmp_path / relative)), \
             patch.object(configure_site, 'run_pairing_flow',
                          return_value=(False, 'Authorization failed', None)), \
             patch('builtins.input', side_effect=AssertionError('the console must never block')):
            assert configure_site.main() == 1

        out = capsys.readouterr().out
        assert 'Press Enter to continue' not in out
        assert 'join a site' in out
        assert '--server <dev|prod>' in out


# service control


class TestServiceControl:
    def test_the_verb_and_the_agent_service_go_to_the_adapter(self):
        # `owlette-host.exe` was the Windows spelling of this; the unit name on
        # Linux and the launchctl label on macOS are the adapter's to know.
        with patch.object(configure_site.osadapter, 'service_control',
                          return_value=True) as control:
            assert configure_site._service_control('stop') is True

        control.assert_called_once_with('stop', shared_utils.SERVICE_NAME)

    def test_a_control_that_did_not_reach_the_state_is_reported(self):
        with patch.object(configure_site.osadapter, 'service_control',
                          return_value=False):
            assert configure_site._service_control('start') is False

    def test_an_adapter_that_raises_never_breaks_a_leave(self):
        # A standard user is not granted SERVICE_STOP and off Windows the unit
        # is the init system's; leaving a site must complete either way, with
        # the caller told which half happened.
        with patch.object(configure_site.osadapter, 'service_control',
                          side_effect=OSError('access is denied')):
            assert configure_site._service_control('stop') is False

    def test_a_platform_with_no_adapter_is_a_refusal_not_a_crash(self):
        with patch.object(configure_site.osadapter, 'service_control',
                          side_effect=NotImplementedError('no osadapter for aix')):
            assert configure_site._service_control('stop') is False


# --preseed


class TestPreseed:
    """The POSIX analogue of `/ADD=<phrase> /SILENT`.

    `postinst` / `postinstall` writes the preseed and runs `--preseed`; the
    decision order is `owlette_installer.iss`'s ShouldConfigureSite, and the
    file is spent the moment a pairing succeeds.
    """

    @pytest.fixture
    def data_root(self, tmp_path, monkeypatch):
        monkeypatch.setenv('OWLETTE_DATA_ROOT', str(tmp_path))
        monkeypatch.setattr(configure_site, 'CONFIG_PATH',
                            tmp_path / 'config' / 'config.json')
        # The packaged case: an image built before anyone has logged in.
        monkeypatch.setattr(configure_site.osadapter, 'console_user', lambda: None)
        (tmp_path / 'config').mkdir()
        return tmp_path

    def _seed(self, data_root, **fields):
        path = data_root / 'config' / 'pairing.json'
        path.write_text(json.dumps(fields))
        return path

    def _paired(self, data_root, site_id='site-abc'):
        (data_root / 'config' / 'config.json').write_text(json.dumps({
            'firebase': {'enabled': True, 'site_id': site_id},
        }))

    def test_the_preseed_phrase_pairs_and_is_spent(self, data_root, capsys):
        seed = self._seed(data_root, phrase='silver-compass-drift', kiosk_user='kiosk')

        with patch.object(configure_site, 'run_pairing_flow',
                          return_value=(True, 'Configuration successful', 'site-abc')) as flow:
            assert configure_site.run_preseed() == 0

        assert flow.call_args.kwargs['add_phrase'] == 'silver-compass-drift'
        assert not seed.exists()
        assert (data_root / 'config' / 'pairing.json.used').exists()
        assert _events(capsys)[-1] == {'event': 'done', 'value': {
            'paired': True, 'siteId': 'site-abc', 'kioskUser': 'kiosk',
        }}

    def test_a_spent_preseed_never_pairs_again(self, data_root, capsys):
        # Device codes are single-use server-side: re-running the maintainer
        # script must not spend a phrase the server has already consumed.
        self._seed(data_root, phrase='silver-compass-drift')
        with patch.object(configure_site, 'run_pairing_flow',
                          return_value=(True, 'ok', 'site-abc')):
            configure_site.run_preseed()
        capsys.readouterr()

        with patch.object(configure_site, 'run_pairing_flow') as flow:
            assert configure_site.run_preseed() == 0

        flow.assert_not_called()
        assert _events(capsys)[-1]['value']['reason'] == 'no pairing preseed'

    def test_a_machine_that_already_carries_a_site_is_skipped(self, data_root, capsys):
        seed = self._seed(data_root, phrase='silver-compass-drift')
        self._paired(data_root)

        with patch.object(configure_site, 'run_pairing_flow') as flow:
            assert configure_site.run_preseed() == 0

        flow.assert_not_called()
        assert _events(capsys)[-1]['value']['reason'] == 'already paired'
        # An upgrade leaves the preseed alone — nothing was spent.
        assert seed.exists()

    def test_a_half_written_config_is_not_a_paired_machine(self, data_root, capsys):
        # `"site_id": ""` with the flag already flipped is the case
        # ShouldConfigureSite guards against: pairing must still run.
        self._seed(data_root, phrase='silver-compass-drift')
        (data_root / 'config' / 'config.json').write_text(json.dumps({
            'firebase': {'enabled': True, 'site_id': ''},
        }))

        with patch.object(configure_site, 'run_pairing_flow',
                          return_value=(True, 'ok', 'site-abc')) as flow:
            assert configure_site.run_preseed() == 0

        capsys.readouterr()
        flow.assert_called_once()

    def test_a_config_that_is_not_an_object_never_breaks_the_install(
            self, data_root, capsys):
        # A maintainer script must survive whatever is on disk: anything but a
        # config carrying a site reads as unpaired and pairing runs.
        self._seed(data_root, phrase='silver-compass-drift')
        (data_root / 'config' / 'config.json').write_text('[]')

        with patch.object(configure_site, 'run_pairing_flow',
                          return_value=(True, 'ok', 'site-abc')) as flow:
            assert configure_site.run_preseed() == 0

        capsys.readouterr()
        flow.assert_called_once()

    def test_owlette_add_re_pairs_a_machine_that_already_carries_a_site(
            self, data_root, monkeypatch, capsys):
        self._paired(data_root)
        monkeypatch.setenv('OWLETTE_ADD', 'silver-compass-drift')

        with patch.object(configure_site, 'run_pairing_flow',
                          return_value=(True, 'ok', 'site-xyz')) as flow:
            assert configure_site.run_preseed() == 0

        capsys.readouterr()
        assert flow.call_args.kwargs['add_phrase'] == 'silver-compass-drift'

    def test_the_environment_variable_wins_over_the_file(
            self, data_root, monkeypatch, capsys):
        self._seed(data_root, phrase='from-the-file')
        monkeypatch.setenv('OWLETTE_ADD', 'from-the-environment')

        with patch.object(configure_site, 'run_pairing_flow',
                          return_value=(True, 'ok', 'site-abc')) as flow:
            assert configure_site.run_preseed() == 0

        capsys.readouterr()
        assert flow.call_args.kwargs['add_phrase'] == 'from-the-environment'

    def test_a_failed_pairing_leaves_the_preseed_for_a_retry(self, data_root, capsys):
        seed = self._seed(data_root, phrase='silver-compass-drift')

        with patch.object(configure_site, 'run_pairing_flow',
                          return_value=(False, 'Pairing phrase expired.', None)):
            assert configure_site.run_preseed() == 1

        assert seed.exists()
        assert _events(capsys)[-1] == {
            'event': 'error', 'value': 'Pairing phrase expired.'}

    @pytest.mark.parametrize('token,expected', [
        ('dev', 'development'),
        ('prod', 'production'),
        ('PROD', 'production'),
        ('', None),
        ('staging', None),
    ])
    def test_the_server_token_chooses_the_environment(
            self, data_root, capsys, token, expected):
        self._seed(data_root, phrase='silver-compass-drift', server=token)

        with patch.object(configure_site, 'run_pairing_flow',
                          return_value=(True, 'ok', 'site-abc')) as flow:
            assert configure_site.run_preseed() == 0

        capsys.readouterr()
        assert flow.call_args.kwargs['environment'] == expected

    def test_a_server_token_that_is_neither_is_named_in_the_log(
            self, data_root, capsys, caplog):
        # An unrecognised token resolves a never-paired machine to production,
        # so a dev phrase written `"server": "development"` would be spent
        # against owlette.app. The log has to say which environment was used.
        self._seed(data_root, phrase='silver-compass-drift', server='development')

        with caplog.at_level(logging.WARNING), \
             patch.object(configure_site, 'run_pairing_flow',
                          return_value=(True, 'ok', 'site-abc')):
            assert configure_site.run_preseed() == 0

        capsys.readouterr()
        assert "'development'" in caplog.text
        assert 'production' in caplog.text

    def test_the_kiosk_user_falls_back_to_the_graphical_session(
            self, data_root, monkeypatch, capsys):
        monkeypatch.setattr(configure_site.osadapter, 'console_user', lambda: 'kiosk')
        self._seed(data_root, phrase='silver-compass-drift')

        with patch.object(configure_site, 'run_pairing_flow',
                          return_value=(True, 'ok', 'site-abc')):
            assert configure_site.run_preseed() == 0

        assert _events(capsys)[-1]['value']['kioskUser'] == 'kiosk'

    def test_a_corrupt_preseed_never_fails_the_install(self, data_root, capsys):
        (data_root / 'config' / 'pairing.json').write_text('{not json')

        with patch.object(configure_site, 'run_pairing_flow') as flow:
            assert configure_site.run_preseed() == 0

        flow.assert_not_called()
        assert _events(capsys)[-1]['value']['reason'] == 'no pairing preseed'

    @posix_only
    def test_a_preseed_swapped_for_a_link_is_not_read_through(
            self, data_root, capsys):
        """`config/` is group-writable, so the file `postinst` hands to
        `--preseed` as root is one the session can replace — with a link at a
        root-only JSON file whose fields would reach the log and the postinst's
        stdout, or with a fifo that stalls the maintainer script."""
        secret = data_root / 'secret.json'
        secret.write_text(json.dumps({'kiosk_user': 'root-only-secret'}),
                          encoding='utf-8')
        (data_root / 'config' / 'pairing.json').symlink_to(secret)

        with patch.object(configure_site, 'run_pairing_flow') as flow:
            assert configure_site.run_preseed() == 0

        flow.assert_not_called()
        assert 'root-only-secret' not in capsys.readouterr().out

    @posix_only
    def test_an_unresolvable_kiosk_user_prints_the_group_step(self, data_root, capsys):
        # Never guessed: the operator is told which account to add to the group
        # the seam runs through, because without it the app cannot reach the
        # daemon at all. The command is this OS's own — macOS has no usermod.
        from osadapter import posix

        self._seed(data_root, phrase='silver-compass-drift')

        with patch.object(configure_site, 'run_pairing_flow',
                          return_value=(True, 'ok', 'site-abc')):
            assert configure_site.run_preseed() == 0

        events = _events(capsys)
        assert any(posix.GROUP_ADD in event['value']
                   for event in events if event['event'] == 'status')
        assert posix.GROUP_ADD.startswith(
            'dseditgroup' if sys.platform == 'darwin' else 'usermod')
        assert events[-1]['value']['kioskUser'] is None

    @posix_only
    def test_a_pairing_leaves_config_json_writable_by_the_desktop_app(self, data_root):
        # config.json is 0660 root:<group> in the mode table so the app can
        # write it too, and `_save_config` is a temp file plus os.replace: a
        # replacement written at the daemon's umask is 0644 root:root, and the
        # mode table is only re-applied at the next service start — which a
        # preseed, and the seam's `pair`, deliberately never trigger.
        config = data_root / 'config' / 'config.json'
        config.write_text(json.dumps({'firebase': {}}))
        os.chmod(config, 0o660)
        before = config.stat()

        configure_site._save_config('site-abc', 'development', 'https://x/api', 'proj')

        after = config.stat()
        assert stat.S_IMODE(after.st_mode) == 0o660
        assert after.st_gid == before.st_gid


# the privileged-request seam


def _other_account():
    """A local account that is not the one running the suite."""
    import pwd

    mine = os.getuid()
    for entry in pwd.getpwall():
        if entry.pw_uid != mine:
            return entry.pw_name
    return None


@posix_only
class TestRequestSeam:
    """`ipc/requests/` is a privilege boundary, not a queue.

    The directory is group-writable so the desktop app — the console user — can
    ask the daemon for the three things only root can do. Every other writer,
    and every request the app did not write just now, has to be refused.
    """

    @pytest.fixture
    def seam(self, tmp_path, monkeypatch):
        import pwd
        import secure_storage

        monkeypatch.setenv('OWLETTE_DATA_ROOT', str(tmp_path))
        (tmp_path / 'ipc' / 'requests').mkdir(parents=True)
        (tmp_path / 'logs').mkdir()
        monkeypatch.setattr(configure_site.osadapter, 'console_user',
                            lambda: pwd.getpwuid(os.getuid()).pw_name)
        # The in-flight pairing is module state that outlives one test.
        monkeypatch.setattr(configure_site, '_pairing_child', None)
        # An unpaired machine until a test says otherwise: both are read at
        # import or once per process, so neither follows the data root above.
        monkeypatch.setattr(configure_site, 'CONFIG_PATH', tmp_path / 'config' / 'config.json')
        monkeypatch.setattr(secure_storage, 'get_storage',
                            lambda: SimpleNamespace(is_cleared=lambda: True))
        return tmp_path

    def _request(self, seam, verb, nonce, *, name='req', mode=0o600, **fields):
        path = seam / 'ipc' / 'requests' / f'{name}.json'
        path.write_text(json.dumps({'verb': verb, 'nonce': nonce, **fields}))
        os.chmod(path, mode)
        return path

    def _reply(self, seam, name='req'):
        return seam / 'ipc' / 'requests' / f'{name}.result'

    def _answer(self, seam, name='req'):
        """Every line of one answer, parsed."""
        path = self._reply(seam, name)
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

    def _events(self, seam, name='req'):
        return [line['event'] for line in self._answer(seam, name)]

    def _audit(self, seam):
        path = seam / 'logs' / 'privileged_requests.log'
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

    def _backdate_executed(self, seam, seconds):
        path = seam / 'logs' / 'privileged_requests.log'
        rows = self._audit(seam)
        for row in rows:
            if row['outcome'] == 'executed':
                row['at'] -= seconds
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows))

    # the gate the service loop calls

    def test_the_gate_publishes_a_nonce_so_a_first_request_is_possible(self, seam):
        # The app has to quote a nonce the daemon already issued, so the daemon
        # issues one as soon as there is a seam to issue it into.
        assert configure_site.poll_request_seam() is False

        nonce_path = seam / 'ipc' / 'request_nonce'
        assert nonce_path.read_text().strip()
        assert stat.S_IMODE(nonce_path.stat().st_mode) == 0o640

    def test_the_gate_reports_a_waiting_request(self, seam):
        self._request(seam, 'restart', configure_site._request_nonce())
        assert configure_site.poll_request_seam() is True

    def test_an_answer_file_is_not_mistaken_for_a_request(self, seam):
        (seam / 'ipc' / 'requests' / 'req.result').write_text('{}\n')
        assert configure_site.poll_request_seam() is False

    # what is honoured

    def test_a_well_formed_restart_is_executed_and_audited(self, seam, monkeypatch):
        controls = []

        def control(verb):
            # A restart that works ends this process before it can write
            # another line, so the app's terminal event is already there.
            controls.append((verb, self._events(seam)))
            return True

        monkeypatch.setattr(configure_site, '_service_control', control)
        request = self._request(seam, 'restart', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests()

        assert controls == [('restart', ['status', 'done'])]
        assert [(row['verb'], row['outcome']) for row in rows] == [('restart', 'executed')]
        assert rows[0]['uid'] == os.getuid()
        assert self._audit(seam) == rows
        assert not request.exists()
        assert stat.S_IMODE(self._reply(seam).stat().st_mode) == 0o640

    def test_a_service_that_would_not_restart_is_reported(self, seam, monkeypatch):
        monkeypatch.setattr(configure_site, '_service_control', lambda verb: False)
        self._request(seam, 'restart', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests()

        assert [row['outcome'] for row in rows] == ['failed']
        assert [row['outcome'] for row in self._audit(seam)] == ['executed', 'failed']
        # The answer is a line protocol appended to, not a file overwritten:
        # what the app was already shown survives the outcome.
        answer = self._reply(seam).read_text().splitlines()
        assert [json.loads(line)['event'] for line in answer] == ['status', 'done', 'error']
        assert 'could not restart the service' in answer[-1]

    def test_a_pair_request_spawns_the_headless_run_into_the_answer(
            self, seam, monkeypatch):
        spawned = {}

        def fake_popen(argv, **kwargs):
            spawned['argv'] = argv
            os.write(kwargs['stdout'], b'{"event": "phrase", "value": {}}\n')
            return MagicMock()

        monkeypatch.setattr(shared_utils, 'get_python_exe_path',
                            lambda: '/opt/owlette/python/bin/python3')
        monkeypatch.setattr(configure_site.subprocess, 'Popen', fake_popen)
        self._request(seam, 'pair', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests()

        assert rows[0]['outcome'] == 'executed'
        assert spawned['argv'] == [
            '/opt/owlette/python/bin/python3',
            shared_utils.get_path('configure_site.py'),
            '--json-progress',
            '--no-service-restart',
        ]
        # Off Windows only the daemon can write the token store, so the pairing
        # run is root's and its phrase reaches the app through the seam.
        assert self._reply(seam).read_text().startswith('{"event": "phrase"')

    def test_a_second_pair_is_refused_while_the_first_is_still_polling(
            self, seam, monkeypatch):
        # A pairing polls for ten minutes and writes the token store when it
        # lands. Two of them — a second click, or a loop in the kiosk session —
        # would race each other over `.tokens.enc` and the site this machine
        # ends up bound to.
        child = MagicMock()
        child.poll.return_value = None
        monkeypatch.setattr(shared_utils, 'get_python_exe_path',
                            lambda: '/opt/owlette/python/bin/python3')
        monkeypatch.setattr(configure_site.subprocess, 'Popen',
                            lambda argv, **kwargs: child)

        self._request(seam, 'pair', configure_site._request_nonce(), name='a')
        assert configure_site.drain_privileged_requests()[0]['outcome'] == 'executed'

        self._request(seam, 'pair', configure_site._request_nonce(), name='b')
        rows = configure_site.drain_privileged_requests()

        assert rows[0]['outcome'] == 'in_progress'
        assert 'already pairing' in self._reply(seam, 'b').read_text()
        assert child.poll.called

        # Once it has finished, the next request pairs.
        child.poll.return_value = 0
        self._request(seam, 'pair', configure_site._request_nonce(), name='c')
        assert configure_site.drain_privileged_requests()[0]['outcome'] == 'executed'

    def test_a_reboot_request_records_the_intent_before_the_call(self, seam, monkeypatch):
        calls = []
        session_state = MagicMock()
        session_state.set_intent.side_effect = lambda intent: calls.append(('intent', intent))
        monkeypatch.setattr(configure_site.osadapter, 'reboot',
                            lambda delay, message=None: calls.append(('reboot', delay, message)))
        self._request(seam, 'reboot', configure_site._request_nonce())

        with patch.dict(sys.modules, {'session_state': session_state}):
            rows = configure_site.drain_privileged_requests()

        assert calls == [
            ('intent', 'owlette_reboot'),
            ('reboot', 1, configure_site._REBOOT_MESSAGE),
        ]
        assert rows[0]['outcome'] == 'executed'
        # The shutdown is scheduled rather than immediate, so there is time to
        # tell the app it was.
        assert self._events(seam) == ['status', 'done']

    def test_a_pair_request_may_name_the_server_it_pairs_against(self, seam, monkeypatch):
        # The installer opens the app with `--pair --server <dev|prod>`; off
        # Windows that choice reaches the pairing run through the request.
        spawned = {}
        monkeypatch.setattr(shared_utils, 'get_python_exe_path',
                            lambda: '/opt/owlette/python/bin/python3')
        monkeypatch.setattr(configure_site.subprocess, 'Popen',
                            lambda argv, **kwargs: spawned.update(argv=argv) or MagicMock())
        self._request(seam, 'pair', configure_site._request_nonce(), server='dev')

        assert configure_site.drain_privileged_requests()[0]['outcome'] == 'executed'
        assert spawned['argv'][2:] == [
            '--json-progress', '--no-service-restart', '--server', 'dev']

    @pytest.mark.parametrize('verb, server', [
        ('pair', 'staging'),
        ('pair', '--leave'),
        ('pair', ['dev']),
        ('restart', 'dev'),
    ])
    def test_a_server_that_is_not_one_of_the_two_never_reaches_an_argv(
            self, seam, monkeypatch, verb, server):
        monkeypatch.setattr(configure_site.subprocess, 'Popen',
                            lambda argv, **kwargs: pytest.fail(f'spawned {argv}'))
        monkeypatch.setattr(configure_site, '_service_control',
                            lambda verb: pytest.fail('ran a request it should have refused'))
        request = self._request(seam, verb, configure_site._request_nonce(), server=server)

        assert configure_site.drain_privileged_requests() == []
        assert not request.exists()
        assert self._events(seam) == ['error']

    def test_cancelling_a_pairing_ends_it_and_answers_the_run_it_ended(
            self, seam, monkeypatch):
        # On Windows the app's cancel kills its own pairing child. Off it the
        # child is root's, so the cancel is a request too — without one a
        # cancelled phrase stayed live, and the next join was refused as
        # already pairing for the ten minutes it polled.
        child = MagicMock()
        child.poll.return_value = None
        monkeypatch.setattr(shared_utils, 'get_python_exe_path',
                            lambda: '/opt/owlette/python/bin/python3')
        monkeypatch.setattr(configure_site.subprocess, 'Popen',
                            lambda argv, **kwargs: child)
        self._request(seam, 'pair', configure_site._request_nonce(), name='pair')
        configure_site.drain_privileged_requests()

        self._request(seam, 'cancel_pair', configure_site._request_nonce(), name='cancel')
        rows = configure_site.drain_privileged_requests()

        child.terminate.assert_called_once()
        assert rows[0]['outcome'] == 'executed'
        assert self._answer(seam, 'pair')[-1] == {
            'event': 'error', 'value': 'pairing was canceled'}
        assert self._answer(seam, 'cancel') == [
            {'event': 'done', 'value': {'cancelled': True}}]

    def test_cancelling_with_no_pairing_in_flight_says_so(self, seam):
        self._request(seam, 'cancel_pair', configure_site._request_nonce())

        configure_site.drain_privileged_requests()

        assert self._answer(seam) == [{'event': 'done', 'value': {'cancelled': False}}]

    def test_a_dismiss_reboot_request_runs_the_dismissal_into_the_answer(
            self, seam, monkeypatch):
        # Clearing the cloud flag reads the token store, which off Windows is
        # root's alone, so the app's own `--dismiss-reboot` could never do it.
        spawned = {}

        def fake_popen(argv, **kwargs):
            spawned['argv'] = argv
            os.write(kwargs['stdout'], b'{"event": "done", "value": {"cleared": true}}\n')
            return MagicMock()

        monkeypatch.setattr(shared_utils, 'get_python_exe_path',
                            lambda: '/opt/owlette/python/bin/python3')
        monkeypatch.setattr(configure_site.subprocess, 'Popen', fake_popen)
        self._request(seam, 'dismiss_reboot', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests()

        assert rows[0]['outcome'] == 'executed'
        assert spawned['argv'][1:] == [
            shared_utils.get_path('configure_site.py'), '--dismiss-reboot']
        assert self._events(seam) == ['done']

    def test_a_hoot_off_request_runs_the_drop_into_the_answer(self, seam, monkeypatch):
        spawned = {}

        def fake_popen(argv, **kwargs):
            spawned['argv'] = argv
            os.write(kwargs['stdout'], b'{"event": "done", "value": {"dropped": true}}\n')
            return MagicMock()

        monkeypatch.setattr(shared_utils, 'get_python_exe_path',
                            lambda: '/opt/owlette/python/bin/python3')
        monkeypatch.setattr(configure_site.subprocess, 'Popen', fake_popen)
        self._request(seam, 'hoot_off', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests()

        assert rows[0]['outcome'] == 'executed'
        assert spawned['argv'][1:] == [
            shared_utils.get_path('configure_site.py'), '--hoot-off']
        assert self._events(seam) == ['done']

    def test_a_report_request_files_the_report_from_a_root_only_copy(
            self, seam, monkeypatch):
        # Building the report reads root's logs and posting it takes the
        # machine's token, so the app's own `--report-issue` could do neither.
        spawned = {}

        def fake_popen(argv, **kwargs):
            spawned['argv'] = argv
            staged = argv[-1]
            spawned['mode'] = stat.S_IMODE(os.stat(staged).st_mode)
            with open(staged, encoding='utf-8') as f:
                spawned['report'] = json.load(f)
            os.unlink(staged)  # what the real run does once it has read it
            os.write(kwargs['stdout'], b'{"event": "done", "value": {"category": "bug"}}\n')
            return MagicMock()

        monkeypatch.setattr(shared_utils, 'get_python_exe_path',
                            lambda: '/opt/owlette/python/bin/python3')
        monkeypatch.setattr(configure_site.subprocess, 'Popen', fake_popen)
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description='the kiosk froze at noon')

        rows = configure_site.drain_privileged_requests()

        assert rows[0]['outcome'] == 'executed'
        assert spawned['argv'][1:3] == [
            shared_utils.get_path('configure_site.py'), '--report-issue']
        assert spawned['mode'] == 0o600
        assert spawned['report'] == {'category': 'bug',
                                     'description': 'the kiosk froze at noon'}
        assert self._events(seam) == ['done']
        audit = (seam / 'logs' / 'privileged_requests.log').read_text()
        assert 'kiosk froze' not in audit

    def test_a_report_field_that_is_not_text_is_refused(self, seam, monkeypatch):
        monkeypatch.setattr(configure_site.subprocess, 'Popen',
                            lambda *a, **k: pytest.fail('filed a report it could not read'))
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description={'text': 'nested'})

        assert configure_site.drain_privileged_requests() == []
        assert self._events(seam) == ['error']

    def _staged_report(self, monkeypatch):
        """The report each accepted request stages for `--report-issue`."""
        staged = []

        def fake_spawn(reply, *flags):
            with open(flags[-1], encoding='utf-8') as f:
                staged.append(json.load(f))
            os.unlink(flags[-1])

        monkeypatch.setattr(configure_site, '_spawn_into_reply', fake_spawn)
        return staged

    @pytest.mark.parametrize('attach_logs', [True, False])
    def test_a_report_carries_attach_logs_through(self, seam, monkeypatch, attach_logs):
        staged = self._staged_report(monkeypatch)
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description='it froze', attachLogs=attach_logs)

        configure_site.drain_privileged_requests()

        assert staged == [{'category': 'bug', 'description': 'it froze',
                           'attachLogs': attach_logs}]

    def test_a_report_without_attach_logs_stages_none(self, seam, monkeypatch):
        staged = self._staged_report(monkeypatch)
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description='it froze')

        configure_site.drain_privileged_requests()

        assert staged == [{'category': 'bug', 'description': 'it froze'}]

    @pytest.mark.parametrize('attach_logs', ['yes', 'true', 1, 0])
    def test_an_attach_logs_that_is_not_a_bool_is_refused(
            self, seam, monkeypatch, attach_logs):
        monkeypatch.setattr(configure_site.subprocess, 'Popen',
                            lambda *a, **k: pytest.fail('filed a report it could not read'))
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description='it froze', attachLogs=attach_logs)

        assert configure_site.drain_privileged_requests() == []
        assert self._events(seam) == ['error']

    @pytest.mark.parametrize('count', [0, 1, 5])
    def test_a_report_carries_its_screenshots_through(self, seam, monkeypatch, count):
        staged = self._staged_report(monkeypatch)
        names = [f'{i:032x}.{ext}' for i, ext in zip(range(count), ['png', 'jpg', 'webp'] * 2)]
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description='it froze', screenshots=names)

        configure_site.drain_privileged_requests()

        assert staged == [{'category': 'bug', 'description': 'it froze', 'screenshots': names}]

    def test_a_repeated_screenshot_is_passed_on_once(self, seam, monkeypatch):
        staged = self._staged_report(monkeypatch)
        a, b = 'a' * 32 + '.png', 'b' * 32 + '.jpg'
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description='it froze', screenshots=[b, a, b])

        configure_site.drain_privileged_requests()

        assert staged == [{'category': 'bug', 'description': 'it froze', 'screenshots': [b, a]}]

    @pytest.mark.parametrize('screenshots', [
        'a' * 32 + '.png',
        {'name': 'a' * 32 + '.png'},
        [7],
        ['a' * 32 + '.png'] * 11,
        ['a' * 31 + '.png'],
        ['a' * 32 + '.PNG'],
        ['a' * 32 + '.png\n'],
        ['g' * 32 + '.png'],
        ['a' * 32 + '.jpeg'],
        ['../../.tokens.enc'],
        ['/etc/' + 'a' * 32 + '.png'],
    ])
    def test_screenshots_that_are_not_staged_names_are_refused(
            self, seam, monkeypatch, screenshots):
        monkeypatch.setattr(configure_site.subprocess, 'Popen',
                            lambda *a, **k: pytest.fail('filed a report it could not read'))
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description='it froze', screenshots=screenshots)

        assert configure_site.drain_privileged_requests() == []
        assert self._events(seam) == ['error']

    def test_five_screenshots_and_the_apps_cap_fit_the_request_bound(self, seam, monkeypatch):
        monkeypatch.setattr(configure_site, '_spawn_into_reply',
                            lambda reply, *flags: os.unlink(flags[-1]))
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='performance', description='\u0001' * 1000,
                      attachLogs=True, screenshots=[f'{i:032x}.webp' for i in range(5)])

        rows = configure_site.drain_privileged_requests()

        assert [row['outcome'] for row in rows] == ['executed']

    @pytest.mark.parametrize('ext', ['mp4', 'mov', 'webm'])
    def test_a_report_carries_its_video_through(self, seam, monkeypatch, ext):
        staged = self._staged_report(monkeypatch)
        name = f'{"d" * 32}.{ext}'
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description='it froze', videos=[name])

        configure_site.drain_privileged_requests()

        assert staged == [{'category': 'bug', 'description': 'it froze', 'videos': [name]}]

    def test_an_empty_video_list_is_passed_on(self, seam, monkeypatch):
        staged = self._staged_report(monkeypatch)
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description='it froze', videos=[])

        configure_site.drain_privileged_requests()

        assert staged == [{'category': 'bug', 'description': 'it froze', 'videos': []}]

    @pytest.mark.parametrize('videos', [
        'd' * 32 + '.mp4',
        {'name': 'd' * 32 + '.mp4'},
        [7],
        [f'{i:032x}.mp4' for i in range(21)],
        ['d' * 32 + '.MP4'],
        ['d' * 32 + '.mkv'],
        ['d' * 32 + '.mp4\n'],
        # a screenshot's id is not a video's
        ['a' * 32 + '.png'],
        ['../../.tokens.enc'],
    ])
    def test_videos_that_are_not_staged_names_are_refused(self, seam, monkeypatch, videos):
        monkeypatch.setattr(configure_site.subprocess, 'Popen',
                            lambda *a, **k: pytest.fail('filed a report it could not read'))
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description='it froze', videos=videos)

        assert configure_site.drain_privileged_requests() == []
        assert self._events(seam) == ['error']

    def test_a_video_id_is_refused_as_a_screenshot(self, seam, monkeypatch):
        monkeypatch.setattr(configure_site.subprocess, 'Popen',
                            lambda *a, **k: pytest.fail('filed a report it could not read'))
        self._request(seam, 'report_issue', configure_site._request_nonce(),
                      category='bug', description='it froze', screenshots=['d' * 32 + '.mp4'])

        assert configure_site.drain_privileged_requests() == []
        assert self._events(seam) == ['error']

    def test_every_attachment_and_the_apps_cap_fit_the_request_bound(self, seam, monkeypatch):
        monkeypatch.setattr(configure_site, '_spawn_into_reply',
                            lambda reply, *flags: os.unlink(flags[-1]))
        path = self._request(seam, 'report_issue', configure_site._request_nonce(),
                             category='performance', description='\u0001' * 1000,
                             attachLogs=True, screenshots=[f'{i:032x}.webp' for i in range(10)],
                             videos=[f'{i:032x}.webm' for i in range(20)])
        assert path.stat().st_size < configure_site.REQUEST_MAX_BYTES

        rows = configure_site.drain_privileged_requests()

        assert [row['outcome'] for row in rows] == ['executed']

    def test_a_report_at_the_apps_cap_fits_the_request_bound(self, seam, monkeypatch):
        # 1000 UTF-16 units, each escaped to the six bytes JSON can make of one.
        monkeypatch.setattr(configure_site, '_spawn_into_reply',
                            lambda reply, *flags: os.unlink(flags[-1]))
        path = self._request(seam, 'report_issue', configure_site._request_nonce(),
                             category='performance', description='\u0001' * 1000)
        assert path.stat().st_size > 6000

        rows = configure_site.drain_privileged_requests()

        assert [row['outcome'] for row in rows] == ['executed']

    # leave

    LEAVE_STEPS = ('disable', 'cache', 'detach', 'deregister', 'tokens', 'machine_id')

    @pytest.fixture
    def paired(self, seam, monkeypatch):
        """A paired machine in the scratch tree, its cloud and credentials faked.

        `trail` records what reached the cloud, the token store and the service,
        in order, with the local state each found — the order is the contract.
        """
        import secure_storage

        config = seam / 'config' / 'config.json'
        config.parent.mkdir()
        config.write_text(json.dumps(TestLeaveSite.CONFIG))
        monkeypatch.setattr(shared_utils, 'CONFIG_PATH', str(config))
        (seam / 'cache').mkdir()
        (seam / 'cache' / 'firebase_cache.json').write_text('{}')
        (seam / 'config' / 'machine_id').write_text('TEC-MBA.local')
        monkeypatch.setattr(shared_utils, '_machine_id', None)
        monkeypatch.setattr(configure_site, 'LEAVE_DETACH_POLL_SECONDS', 0.01)

        state = SimpleNamespace(trail=[], resolved=[], detaches=True, tokens=True)

        def detached():
            firebase = json.loads(config.read_text())['firebase']
            cache = (seam / 'cache' / 'firebase_cache.json').exists()
            state.trail.append(('detached', firebase['enabled'], cache))
            return state.detaches

        def resolve(project_id, api_base, site_id):
            state.resolved.append((project_id, api_base, site_id))
            return state.client, state.document

        def clear_tokens():
            state.trail.append(('cleared', (seam / 'config' / 'machine_id').exists()))
            state.tokens = False
            return True

        def control(verb):
            state.trail.append((verb, self._events(seam)))
            return True

        state.client = MagicMock()
        state.document = MagicMock()
        state.document.delete.side_effect = lambda: state.trail.append(
            ('deleted', state.tokens))
        state.storage = SimpleNamespace(clear_tokens=clear_tokens,
                                        is_cleared=lambda: not state.tokens)
        state.detached = detached
        state.config = config
        monkeypatch.setattr(configure_site, '_machine_document', resolve)
        monkeypatch.setattr(secure_storage, 'get_storage', lambda: state.storage)
        monkeypatch.setattr(configure_site, '_service_control', control)
        # An administrator's leave: the console user's is refused further down.
        monkeypatch.setattr(configure_site, '_requester_is_admin', lambda uid: True)
        return state

    def _ran(self, seam, paired):
        """Which leave steps, and whether the restart, went through."""
        reached = {entry[0] for entry in paired.trail}
        ran = [step for step, mark in (('detach', 'detached'), ('deregister', 'deleted'),
                                       ('tokens', 'cleared')) if mark in reached]
        if list((seam / 'config').glob('machine_id.left-*')):
            ran.append('machine_id')
        if 'restart' in reached:
            ran.append('restart')
        return ran

    def test_a_leave_unpairs_in_an_order_that_never_leaves_a_half_state(
            self, seam, paired):
        self._request(seam, 'leave', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests(paired.detached)

        assert [(row['verb'], row['outcome']) for row in rows] == [('leave', 'executed')]
        # Config off and the cache gone before the daemon's own cloud client is
        # waited out; that client gone before the document is deleted, or its
        # next heartbeat writes the row back; the document deleted while the
        # credentials still work; the restart only once the app has its answer.
        assert paired.trail[:3] == [
            ('detached', False, False),
            ('deleted', True),
            ('cleared', True),
        ]
        assert paired.trail[3] == ('restart', ['status'] * 7 + ['done'])
        assert len(paired.trail) == 4
        assert [line['value'] for line in self._answer(seam)
                if line['event'] == 'status'] == [
            'disabling cloud sync',
            'removing the cached cloud config',
            'stopping the cloud connection',
            'deregistering this machine',
            'clearing the credentials',
            'retiring the machine id',
            'restarting the service',
        ]
        assert self._answer(seam)[-1] == {
            'event': 'done', 'value': {'siteId': 'default_site', 'deregistered': True}}
        # The site captured before the config was blanked is the one deleted.
        assert paired.resolved == [
            ('owlette-dev-3838a', 'https://dev.owlette.app/api', 'default_site')]
        paired.client.close.assert_called_once()
        firebase = json.loads(paired.config.read_text())['firebase']
        assert (firebase['enabled'], firebase['site_id']) == (False, '')

    def test_the_machine_id_is_moved_aside_never_deleted(self, seam, paired):
        self._request(seam, 'leave', configure_site._request_nonce())

        configure_site.drain_privileged_requests(paired.detached)

        assert not (seam / 'config' / 'machine_id').exists()
        assert [path.read_text() for path in
                (seam / 'config').glob('machine_id.left-*')] == ['TEC-MBA.local']

    def test_every_leave_is_audited_with_the_uid_that_asked(self, seam, paired):
        self._request(seam, 'leave', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests(paired.detached)

        assert self._audit(seam) == rows
        assert [(row['verb'], row['outcome'], row['uid']) for row in rows] == [
            ('leave', 'executed', os.getuid())]

    @pytest.mark.parametrize('step, failure', [
        ('disable', 'could not disable cloud sync'),
        ('cache', 'could not remove the cached cloud config'),
        ('detach', 'the cloud connection did not stop'),
        ('deregister', 'could not deregister this machine'),
        ('tokens', 'could not clear the credentials'),
        ('machine_id', 'could not retire the machine id'),
    ])
    def test_a_step_that_fails_stops_the_leave_there_and_says_which(
            self, seam, paired, monkeypatch, step, failure):
        if step == 'disable':
            # write_json_to_file logs a failed write and returns, so the step
            # has to read its own write back to know.
            monkeypatch.setattr(shared_utils, 'save_config', lambda config=None: None)
        elif step == 'cache':
            cache = seam / 'cache' / 'firebase_cache.json'
            cache.unlink()
            cache.mkdir()
        elif step == 'detach':
            monkeypatch.setattr(configure_site, 'LEAVE_DETACH_TIMEOUT_SECONDS', 0.05)
            paired.detaches = False
        elif step == 'deregister':
            paired.document.delete.side_effect = RuntimeError('403 Forbidden')
        elif step == 'tokens':
            paired.storage.clear_tokens = lambda: False
        else:
            monkeypatch.setattr(shared_utils, 'retire_machine_id',
                                MagicMock(side_effect=PermissionError(13, 'Permission denied')))
        self._request(seam, 'leave', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests(paired.detached)

        answer = self._answer(seam)
        assert answer[-1]['event'] == 'error'
        assert answer[-1]['value'].startswith(f'{failure}: ')
        assert [row['outcome'] for row in self._audit(seam)] == ['executed', 'failed']
        assert rows[-1]['detail'].startswith(f'{failure}: ')
        later = set(self.LEAVE_STEPS[self.LEAVE_STEPS.index(step) + 1:]) | {'restart'}
        assert not later & set(self._ran(seam, paired))
        if step != 'machine_id':
            assert (seam / 'config' / 'machine_id').read_text() == 'TEC-MBA.local'

    def test_leaving_an_unpaired_machine_is_refused_before_anything_is_touched(
            self, seam, paired):
        paired.config.write_text(json.dumps({'firebase': {'enabled': False, 'site_id': ''}}))
        self._request(seam, 'leave', configure_site._request_nonce())

        configure_site.drain_privileged_requests(paired.detached)

        assert self._answer(seam) == [
            {'event': 'error', 'value': 'this machine is not paired with a site'}]
        assert paired.trail == []
        assert (seam / 'cache' / 'firebase_cache.json').exists()

    def test_a_leave_is_refused_while_a_pairing_is_polling(self, seam, paired, monkeypatch):
        # The pairing would write the token store and the config the leave has
        # just cleared, the moment someone approved its phrase.
        child = MagicMock()
        child.poll.return_value = None
        monkeypatch.setattr(configure_site, '_pairing_child', child)
        self._request(seam, 'leave', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests(paired.detached)

        assert rows[0]['outcome'] == 'in_progress'
        assert 'pairing' in self._answer(seam)[-1]['value']
        assert json.loads(paired.config.read_text())['firebase']['enabled'] is True

    def test_a_console_users_leave_is_refused_and_touches_nothing(
            self, seam, paired, monkeypatch):
        monkeypatch.setattr(configure_site, '_requester_is_admin', lambda uid: False)
        self._request(seam, 'leave', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests(paired.detached)

        assert [(row['verb'], row['outcome'], row['uid']) for row in rows] == [
            ('leave', 'refused', os.getuid())]
        assert paired.trail == []
        assert json.loads(paired.config.read_text())['firebase']['enabled'] is True
        assert self._answer(seam)[-1]['event'] == 'error'
        assert 'administrator' in self._answer(seam)[-1]['value']

    def test_a_console_users_pair_on_a_paired_machine_spawns_nothing(
            self, seam, paired, monkeypatch):
        spawned = MagicMock()
        monkeypatch.setattr(configure_site.subprocess, 'Popen', spawned)
        monkeypatch.setattr(configure_site, '_requester_is_admin', lambda uid: False)
        self._request(seam, 'pair', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests(paired.detached)

        assert [(row['verb'], row['outcome']) for row in rows] == [('pair', 'refused')]
        spawned.assert_not_called()
        assert 'administrator' in self._answer(seam)[-1]['value']

    def test_blanking_the_group_writable_config_does_not_make_a_machine_fresh(
            self, seam, paired, monkeypatch):
        # config.json is the console user's to edit; the token store is root's.
        spawned = MagicMock()
        monkeypatch.setattr(configure_site.subprocess, 'Popen', spawned)
        monkeypatch.setattr(configure_site, '_requester_is_admin', lambda uid: False)
        paired.config.write_text(json.dumps({'firebase': {'enabled': False, 'site_id': ''}}))
        self._request(seam, 'pair', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests(paired.detached)

        assert [row['outcome'] for row in rows] == ['refused']
        spawned.assert_not_called()

    def test_an_administrators_pair_on_a_paired_machine_runs(
            self, seam, paired, monkeypatch):
        spawned = MagicMock()
        monkeypatch.setattr(shared_utils, 'get_python_exe_path',
                            lambda: '/opt/owlette/python/bin/python3')
        monkeypatch.setattr(configure_site.subprocess, 'Popen', spawned)
        self._request(seam, 'pair', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests(paired.detached)

        assert [row['outcome'] for row in rows] == ['executed']
        spawned.assert_called_once()

    def test_one_leave_per_nonce(self, seam, paired):
        nonce = configure_site._request_nonce()
        self._request(seam, 'leave', nonce, name='a')
        self._request(seam, 'leave', nonce, name='b')

        rows = configure_site.drain_privileged_requests(paired.detached)

        assert [(row['verb'], row['outcome']) for row in rows] == [('leave', 'executed')]
        assert 'nonce' in self._answer(seam, 'b')[-1]['value']

    def test_a_drain_with_nothing_to_wait_the_cloud_client_out_goes_no_further(
            self, seam, paired):
        # Only the service can say its own client has wound down; a drain run
        # without that answer must not delete a document a live client is
        # about to write back.
        self._request(seam, 'leave', configure_site._request_nonce())

        configure_site.drain_privileged_requests()

        assert self._answer(seam)[-1]['value'].startswith('the cloud connection did not stop')
        assert self._ran(seam, paired) == []

    @pytest.mark.parametrize('verb', ['leave', 'dismiss_reboot', 'hoot_off', 'cancel_pair'])
    def test_the_new_verbs_answer_to_the_same_three_rules(
            self, seam, monkeypatch, verb):
        monkeypatch.setattr(configure_site, '_execute_request',
                            lambda *args, **kwargs: pytest.fail(f'ran a {verb} it should refuse'))
        stale = self._request(seam, verb, 'a-nonce-from-an-earlier-session', name='stale')
        loose = self._request(seam, verb, configure_site._request_nonce(), name='loose',
                              mode=0o660)

        assert configure_site.drain_privileged_requests() == []
        assert not stale.exists() and not loose.exists()

        other = _other_account()
        if other is None:
            pytest.skip('no second local account to stand in for another user')
        monkeypatch.setattr(configure_site.osadapter, 'console_user', lambda: other)
        foreign = self._request(seam, verb, configure_site._request_nonce(), name='foreign')

        assert configure_site.drain_privileged_requests() == []
        assert not foreign.exists()

    # what is refused

    def test_a_group_writable_request_is_refused_and_logged(
            self, seam, monkeypatch, caplog):
        # What the app wrote has to be what the daemon read.
        monkeypatch.setattr(configure_site, '_service_control',
                            lambda verb: pytest.fail('ran a group-writable request'))
        request = self._request(seam, 'restart', configure_site._request_nonce(),
                                mode=0o660)

        with caplog.at_level(logging.WARNING):
            assert configure_site.drain_privileged_requests() == []

        assert not request.exists()
        assert 'group- or world-writable' in caplog.text
        # The file is the console user's own — Ubuntu ships pam_umask with
        # USERGROUPS_ENAB, so a graphical session's default umask is 002 and an
        # app that does not set the mode itself writes 0664 every time — so the
        # writer is told why rather than left waiting on an answer.
        assert 'group- or world-writable' in self._reply(seam).read_text(
            encoding='utf-8')

    def test_a_request_owned_by_anyone_else_is_refused_and_logged(
            self, seam, monkeypatch, caplog):
        other = _other_account()
        if other is None:
            pytest.skip('no second local account to stand in for another user')
        monkeypatch.setattr(configure_site.osadapter, 'console_user', lambda: other)
        monkeypatch.setattr(configure_site, '_service_control',
                            lambda verb: pytest.fail("ran another account's request"))
        request = self._request(seam, 'restart', configure_site._request_nonce())

        with caplog.at_level(logging.WARNING):
            assert configure_site.drain_privileged_requests() == []

        assert not request.exists()
        assert 'not the console user' in caplog.text

    def test_a_stale_nonce_is_refused_and_logged(self, seam, monkeypatch, caplog):
        monkeypatch.setattr(configure_site, '_service_control',
                            lambda verb: pytest.fail('replayed an old request'))
        request = self._request(seam, 'restart', 'a-nonce-from-an-earlier-session')

        with caplog.at_level(logging.WARNING):
            assert configure_site.drain_privileged_requests() == []

        assert not request.exists()
        assert 'nonce' in caplog.text

    def test_the_nonce_is_one_shot(self, seam, monkeypatch):
        # A batch written against one nonce yields one execution; the app reads
        # a fresh nonce for every request it makes.
        monkeypatch.setattr(configure_site, '_service_control', lambda verb: True)
        nonce = configure_site._request_nonce()
        self._request(seam, 'restart', nonce, name='a')
        self._request(seam, 'restart', nonce, name='b')

        rows = configure_site.drain_privileged_requests()

        assert [row['outcome'] for row in rows] == ['executed']
        assert configure_site._request_nonce() != nonce

    def test_a_symlink_into_the_tree_is_refused_rather_than_followed(
            self, seam, monkeypatch, caplog):
        monkeypatch.setattr(configure_site, '_service_control',
                            lambda verb: pytest.fail('followed a symlink out of the seam'))
        target = seam / 'planted.json'
        target.write_text(json.dumps(
            {'verb': 'restart', 'nonce': configure_site._request_nonce()}))
        link = seam / 'ipc' / 'requests' / 'req.json'
        os.symlink(target, link)

        with caplog.at_level(logging.WARNING):
            assert configure_site.drain_privileged_requests() == []

        assert not link.is_symlink()
        assert target.exists()

    def test_an_entry_the_daemon_cannot_unlink_is_removed_whole(self, seam, caplog):
        # A directory named like a request cannot be unlinked, and the poll gate
        # counts it: left there it would start a drain thread on every 5s tick
        # for as long as the agent ran.
        planted = seam / 'ipc' / 'requests' / 'x.json'
        planted.mkdir()

        with caplog.at_level(logging.WARNING):
            assert configure_site.drain_privileged_requests() == []

        assert not planted.exists()
        assert configure_site.poll_request_seam() is False

    def test_a_request_bigger_than_a_request_is_refused_rather_than_read(
            self, seam, monkeypatch, caplog):
        # A verb and a nonce are a few hundred bytes. The directory is
        # group-writable, so an unbounded read of whatever was named `.json`
        # there is the drain thread's memory to lose.
        monkeypatch.setattr(configure_site, '_service_control',
                            lambda verb: pytest.fail('ran a request nobody could read'))
        path = seam / 'ipc' / 'requests' / 'req.json'
        path.write_text(json.dumps({
            'verb': 'restart',
            'nonce': 'x' * configure_site.REQUEST_MAX_BYTES,
        }))
        os.chmod(path, 0o600)

        with caplog.at_level(logging.WARNING):
            assert configure_site.drain_privileged_requests() == []

        assert not path.exists()
        assert 'longer than' in caplog.text

    def test_a_nonce_the_daemon_did_not_write_is_replaced(self, seam, caplog):
        # `ipc/` is group-writable, so the entry can be removed and re-created
        # by anyone in the group; quoting that value back would defeat the
        # one-shot nonce entirely.
        nonce_path = seam / 'ipc' / 'request_nonce'
        nonce_path.write_text('a-nonce-nobody-issued')
        os.chmod(nonce_path, 0o666)

        with caplog.at_level(logging.WARNING):
            issued = configure_site._request_nonce()

        assert issued and issued != 'a-nonce-nobody-issued'
        assert nonce_path.read_text().strip() == issued
        assert stat.S_IMODE(nonce_path.stat().st_mode) == 0o640
        assert 'Replacing the request nonce' in caplog.text

    def test_a_symlink_at_the_nonce_path_does_not_wedge_the_seam(
            self, seam, monkeypatch, caplog):
        # O_NOFOLLOW made every re-issue fail against a planted link, and an
        # empty nonce refuses every request there is — for good.
        monkeypatch.setattr(configure_site, '_service_control', lambda verb: True)
        target = seam / 'planted'
        target.write_text('a-nonce-nobody-issued')
        os.symlink(target, seam / 'ipc' / 'request_nonce')

        with caplog.at_level(logging.WARNING):
            nonce = configure_site._request_nonce()
        self._request(seam, 'restart', nonce)

        assert nonce and nonce != 'a-nonce-nobody-issued'
        assert not (seam / 'ipc' / 'request_nonce').is_symlink()
        assert target.read_text() == 'a-nonce-nobody-issued'
        assert [row['outcome'] for row in
                configure_site.drain_privileged_requests()] == ['executed']

    def test_an_answer_the_daemon_did_not_create_is_not_written_through(
            self, seam, monkeypatch):
        # The directory is the app's to write, so the answer's name can be
        # taken first. A hard link would otherwise have the daemon append the
        # answer into whatever it points at and chmod that file to 0640.
        monkeypatch.setattr(configure_site, '_service_control', lambda verb: True)
        elsewhere = seam / 'config.json'
        elsewhere.write_text('{"firebase": {}}')
        os.chmod(elsewhere, 0o660)
        os.link(elsewhere, self._reply(seam))
        self._request(seam, 'restart', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests()

        assert rows[0]['outcome'] == 'executed'
        assert elsewhere.read_text() == '{"firebase": {}}'
        assert stat.S_IMODE(elsewhere.stat().st_mode) == 0o660
        assert self._reply(seam).stat().st_nlink == 1
        assert json.loads(
            self._reply(seam).read_text().splitlines()[0])['event'] == 'status'

    @pytest.mark.parametrize('seam_file', ['ipc/requests/req.result', 'ipc/request_nonce'])
    def test_the_group_goes_to_the_file_the_daemon_wrote_not_its_name(
            self, seam, monkeypatch, seam_file):
        # Both live in a group-writable directory, so their name can be taken
        # over once the daemon has closed the file: the group handover has to
        # land on what was written, not on whatever the name points at by then.
        from osadapter import posix

        monkeypatch.setattr(configure_site, '_service_control', lambda verb: True)
        elsewhere = seam / 'elsewhere'
        elsewhere.write_text('')
        target = seam / seam_file
        self._request(seam, 'restart', configure_site._request_nonce())
        written = []
        real_close = os.close

        def close(fd):
            info = os.fstat(fd)
            real_close(fd)
            if not written and stat.S_ISREG(info.st_mode) and target.exists() \
                    and os.lstat(target).st_ino == info.st_ino:
                written.append(info.st_ino)
                os.unlink(target)
                os.link(elsewhere, target)

        handed = []
        monkeypatch.setattr(posix, '_group_gid', lambda: os.getgid() + 4242)
        with monkeypatch.context() as patched:
            patched.setattr(os, 'chown', lambda path, uid, gid, **kw: handed.append(
                os.fstat(path).st_ino if isinstance(path, int) else os.lstat(path).st_ino))
            patched.setattr(os, 'fchown', lambda fd, uid, gid: handed.append(
                os.fstat(fd).st_ino))
            patched.setattr(os, 'close', close)

            configure_site.drain_privileged_requests()

        assert written, f'{seam_file} was never written'
        assert elsewhere.stat().st_ino not in handed
        assert written[0] in handed

    def test_nothing_is_honoured_with_nobody_at_a_graphical_session(
            self, seam, monkeypatch, caplog):
        monkeypatch.setattr(configure_site.osadapter, 'console_user', lambda: None)
        monkeypatch.setattr(configure_site, '_service_control',
                            lambda verb: pytest.fail('ran a request with no session'))
        request = self._request(seam, 'restart', configure_site._request_nonce())

        with caplog.at_level(logging.WARNING):
            assert configure_site.drain_privileged_requests() == []

        assert not request.exists()
        assert 'nobody at a graphical session' in caplog.text

    # the rate limit

    def test_a_second_restart_inside_five_minutes_is_refused(self, seam, monkeypatch):
        controls = []
        monkeypatch.setattr(configure_site, '_service_control',
                            lambda verb: controls.append(verb) or True)
        self._request(seam, 'restart', configure_site._request_nonce(), name='a')
        configure_site.drain_privileged_requests()
        self._request(seam, 'restart', configure_site._request_nonce(), name='b')

        rows = configure_site.drain_privileged_requests()

        assert controls == ['restart']
        assert rows[0]['outcome'] == 'rate_limited'
        assert 'less than five minutes ago' in self._reply(seam, 'b').read_text()

    def test_the_window_reopens_once_it_has_passed(self, seam, monkeypatch):
        controls = []
        monkeypatch.setattr(configure_site, '_service_control',
                            lambda verb: controls.append(verb) or True)
        self._request(seam, 'reboot', configure_site._request_nonce(), name='a')
        monkeypatch.setattr(configure_site.osadapter, 'reboot',
                            lambda delay, message=None: controls.append('reboot'))
        configure_site.drain_privileged_requests()

        self._backdate_executed(seam, configure_site.REQUEST_RATE_LIMIT_SECONDS + 1)
        self._request(seam, 'reboot', configure_site._request_nonce(), name='b')
        rows = configure_site.drain_privileged_requests()

        assert rows[0]['outcome'] == 'executed'

    def test_a_refused_request_does_not_extend_the_window(self, seam, monkeypatch):
        # The window is read off executed rows only: one rate-limited request
        # must not buy the block another five minutes.
        monkeypatch.setattr(configure_site, '_service_control', lambda verb: True)
        self._request(seam, 'restart', configure_site._request_nonce(), name='a')
        configure_site.drain_privileged_requests()
        self._request(seam, 'restart', configure_site._request_nonce(), name='b')
        configure_site.drain_privileged_requests()

        self._backdate_executed(seam, configure_site.REQUEST_RATE_LIMIT_SECONDS + 1)
        self._request(seam, 'restart', configure_site._request_nonce(), name='c')
        rows = configure_site.drain_privileged_requests()

        assert [row['outcome'] for row in self._audit(seam)] == [
            'executed', 'rate_limited', 'executed']
        assert rows[0]['outcome'] == 'executed'

    # the negative control

    def test_a_verb_the_daemon_does_not_execute_is_refused(self, seam, monkeypatch, caplog):
        monkeypatch.setattr(configure_site, '_execute_request',
                            lambda *args, **kwargs: pytest.fail('ran a verb nobody defined'))
        request = self._request(seam, 'uninstall', configure_site._request_nonce())

        with caplog.at_level(logging.WARNING):
            assert configure_site.drain_privileged_requests() == []

        assert not request.exists()
        assert "asks for 'uninstall'" in caplog.text


    def test_a_fifo_at_the_answer_does_not_wedge_the_drain(self, seam):
        """The answer's name is derived from the request's and the directory is
        the app's to write, so a fifo can be left under it — and opening one
        for writing waits for a reader. The drain runs on its own thread behind
        a single-flight gate, so one that blocked would take `pair`, `restart`
        and `reboot` out for the life of the process.

        The wait is the assertion: without O_NONBLOCK this never returns.
        """
        self._request(seam, 'restart', 'not-the-nonce-the-daemon-issued')
        os.mkfifo(self._reply(seam))
        finished = threading.Event()

        def drain():
            configure_site.drain_privileged_requests()
            finished.set()

        thread = threading.Thread(target=drain, daemon=True)
        thread.start()

        assert finished.wait(10) is True

    def test_the_audit_is_rotated_rather_than_grown_forever(
            self, seam, monkeypatch):
        """An accepted request appends a row every tick an app asks on, and
        nothing ages the file out — cleanup_old_logs deletes by mtime, which one
        being appended to never reaches. It is rotated at the same cap the
        installer log is."""
        controls = []
        monkeypatch.setattr(configure_site, '_service_control',
                            lambda verb: controls.append(verb) or True)
        audit = seam / 'logs' / 'privileged_requests.log'
        audit.write_text('x' * (shared_utils.EXTERNAL_LOG_MAX_BYTES + 1),
                         encoding='utf-8')

        self._request(seam, 'restart', configure_site._request_nonce())
        configure_site.drain_privileged_requests()

        assert (seam / 'logs' / 'privileged_requests.log.1').exists()
        assert audit.stat().st_size < configure_site.REQUEST_MAX_BYTES
        assert controls == ['restart']

    def test_the_window_survives_the_rotation_that_carries_it_away(
            self, seam, monkeypatch):
        """The rate limit's only memory is the audit, and the audit is rotated:
        an executed row can be one generation behind by the time the next
        request asks, and a window read off the live file alone would reopen."""
        monkeypatch.setattr(configure_site, '_service_control',
                            lambda verb: pytest.fail('ran a rate-limited restart'))
        (seam / 'logs' / 'privileged_requests.log.1').write_text(
            json.dumps({'at': time.time(), 'verb': 'restart',
                        'outcome': 'executed', 'detail': ''}) + '\n',
            encoding='utf-8')
        self._request(seam, 'restart', configure_site._request_nonce())

        rows = configure_site.drain_privileged_requests()

        assert rows[0]['outcome'] == 'rate_limited'


class TestSiteChangeNeedsAnAdministrator:
    """Who may move a paired machine, at the one function every request passes.

    Holds on every OS: the seam's file checks are POSIX, this decision is not.
    """

    CONSOLE_UID = 501

    @pytest.fixture
    def gate(self, monkeypatch):
        import secure_storage

        state = SimpleNamespace(paired=True, cleared=False, admin=False, replies=[],
                                started=[], left=[])

        def storage():
            if state.cleared is None:
                raise RuntimeError('no key material')
            return SimpleNamespace(is_cleared=lambda: state.cleared)

        monkeypatch.setattr(configure_site, '_pairing_child', None)
        monkeypatch.setattr(configure_site, '_is_paired', lambda: state.paired)
        monkeypatch.setattr(secure_storage, 'get_storage', storage)
        monkeypatch.setattr(configure_site, '_requester_is_admin',
                            lambda uid: state.admin)
        monkeypatch.setattr(configure_site, '_write_reply',
                            lambda path, *events: state.replies.extend(events))
        monkeypatch.setattr(configure_site, '_audit',
                            lambda verb, outcome, detail, uid: {
                                'verb': verb, 'outcome': outcome, 'uid': uid})
        monkeypatch.setattr(configure_site, '_start_pairing',
                            lambda reply, server: state.started.append(server))
        monkeypatch.setattr(configure_site, '_leave_from_seam',
                            lambda reply, detached: state.left.append(reply))
        return state

    def _run(self, verb, uid=CONSOLE_UID):
        return configure_site._execute_request(
            {'verb': verb, 'server': None, 'report': None}, 'reply', uid, None)

    @pytest.mark.parametrize('verb', ['pair', 'leave'])
    def test_a_console_user_is_refused_on_a_paired_machine(self, gate, verb):
        row = self._run(verb)

        assert row == {'verb': verb, 'outcome': 'refused', 'uid': self.CONSOLE_UID}
        assert gate.started == [] and gate.left == []
        assert [event for event, _ in gate.replies] == ['error']
        assert 'administrator' in gate.replies[0][1]

    @pytest.mark.parametrize('verb', ['pair', 'leave'])
    def test_a_token_store_on_disk_is_a_paired_machine_whatever_the_config_says(
            self, gate, verb):
        gate.paired = False

        assert self._run(verb)['outcome'] == 'refused'
        assert gate.started == [] and gate.left == []

    def test_a_store_that_cannot_be_checked_is_a_paired_machine(self, gate):
        gate.paired = False
        gate.cleared = None

        assert self._run('pair')['outcome'] == 'refused'
        assert gate.started == []

    def test_a_config_that_says_paired_is_a_paired_machine_with_no_store(self, gate):
        gate.cleared = True

        assert self._run('pair')['outcome'] == 'refused'

    def test_a_fresh_machine_pairs_for_the_console_user(self, gate):
        gate.paired = False
        gate.cleared = True

        assert self._run('pair')['outcome'] == 'executed'
        assert gate.started == [None]

    def test_leaving_a_fresh_machine_reaches_the_answer_it_always_had(self, gate):
        gate.paired = False
        gate.cleared = True

        self._run('leave')

        assert gate.left == ['reply']

    @pytest.mark.parametrize('verb, ran', [('pair', 'started'), ('leave', 'left')])
    def test_an_administrator_may_on_a_paired_machine(self, gate, verb, ran):
        gate.admin = True

        assert self._run(verb)['outcome'] == 'executed'
        assert getattr(gate, ran)

    @pytest.mark.parametrize('verb', ['restart', 'dismiss_reboot', 'hoot_off', 'cancel_pair'])
    def test_the_other_verbs_are_not_this_gates_business(self, gate, monkeypatch, verb):
        monkeypatch.setattr(configure_site, '_service_control', lambda verb: True)
        monkeypatch.setattr(configure_site, '_seconds_since_last', lambda verb: None)
        monkeypatch.setattr(configure_site, '_spawn_into_reply', lambda *args: None)

        assert self._run(verb)['outcome'] == 'executed'


class TestStopFromTheApp:
    """Quitting owlette on a Mac ends the daemon too, and it stays down until
    owlette is opened: launchd reads the file, so nothing of ours keeps running."""

    @pytest.fixture
    def mac(self, tmp_path, monkeypatch):
        monkeypatch.setenv('OWLETTE_DATA_ROOT', str(tmp_path))
        (tmp_path / 'ipc').mkdir()
        state = SimpleNamespace(stopped=tmp_path / 'ipc' / 'stopped', order=[], replies=[])
        monkeypatch.setattr(configure_site.sys, 'platform', 'darwin')
        monkeypatch.setattr(configure_site, '_audit',
                            lambda verb, outcome, detail, uid: {'verb': verb, 'outcome': outcome})

        def reply(path, *events):
            state.replies += events
            state.order.append('answered')

        monkeypatch.setattr(configure_site, '_write_reply', reply)
        monkeypatch.setattr(
            configure_site.os, 'kill',
            lambda pid, signum: state.order.append(
                (pid, signum, state.stopped.exists())))
        return state

    def _run(self):
        return configure_site._execute_request(
            {'verb': 'stop', 'server': None, 'report': None}, 'reply', 501, None)

    def test_the_app_is_answered_and_the_daemon_ends_with_the_file_in_place(self, mac):
        assert self._run() == {'verb': 'stop', 'outcome': 'executed'}
        assert [event for event, _ in mac.replies] == ['status', 'done']
        assert mac.order == ['answered', (os.getpid(), signal.SIGTERM, True)]

    def test_a_file_that_cannot_be_written_leaves_the_daemon_running(self, mac):
        # launchd would start the daemon straight back up, so ending it is no stop
        mac.stopped.mkdir()

        assert self._run()['outcome'] == 'failed'
        assert [event for event, _ in mac.replies] == ['error']
        assert mac.order == ['answered']

    def test_a_daemon_that_starts_takes_the_file_away(self, mac):
        # at boot launchd starts it whatever the file says
        mac.stopped.touch()
        configure_site.clear_stopped()
        assert not mac.stopped.exists()
        configure_site.clear_stopped()

    def test_launchd_watches_the_same_file(self):
        plist = (Path(__file__).parents[2] / 'packaging' / 'macos'
                 / 'app.owlette.agent.plist')
        with open(plist, 'rb') as f:
            job = plistlib.load(f)
        assert job['KeepAlive'] == {'PathState': {
            f'/Library/Application Support/Owlette/{configure_site.STOPPED_PATH}': False}}
        assert job['RunAtLoad'] is True


class TestRequesterIsAdmin:
    """Root, or an account in the group that holds sudo on this OS family."""

    ACCOUNTS = {501: ('kiosk', 20), 502: ('owner', 20)}
    GROUPLISTS = {'kiosk': [20, 777], 'owner': [20, 80]}

    @pytest.fixture
    def accounts(self, monkeypatch):
        def getpwuid(uid):
            if uid not in self.ACCOUNTS:
                raise KeyError(uid)
            name, gid = self.ACCOUNTS[uid]
            return SimpleNamespace(pw_name=name, pw_gid=gid)

        def getgrnam(name):
            if name not in accounts_groups:
                raise KeyError(name)
            return SimpleNamespace(gr_gid=accounts_groups[name])

        accounts_groups = {'admin': 80, 'staff': 20}
        monkeypatch.setitem(sys.modules, 'pwd', SimpleNamespace(getpwuid=getpwuid))
        monkeypatch.setitem(sys.modules, 'grp', SimpleNamespace(getgrnam=getgrnam))
        monkeypatch.setattr(os, 'getgrouplist',
                            lambda name, gid: self.GROUPLISTS[name], raising=False)
        return accounts_groups

    def test_root_is(self):
        assert configure_site._requester_is_admin(0) is True

    def test_a_member_of_the_admin_group_is(self, accounts):
        assert configure_site._requester_is_admin(502) is True

    def test_the_sudo_group_counts_where_it_exists(self, accounts):
        accounts.clear()
        accounts.update({'sudo': 777})
        assert configure_site._requester_is_admin(501) is True

    def test_the_wheel_group_counts_where_it_exists(self, accounts):
        accounts.clear()
        accounts.update({'wheel': 777})
        assert configure_site._requester_is_admin(501) is True

    def test_a_console_user_in_neither_is_not(self, accounts):
        assert configure_site._requester_is_admin(501) is False

    def test_an_account_that_cannot_be_read_is_not(self, accounts):
        assert configure_site._requester_is_admin(999) is False


class TestRequestSeamVerbs:
    def test_the_verbs_are_exactly_what_the_app_may_ask_root_for(self):
        """The negative control for the seam: what the console user can make
        root do. Widening it fails here first, so a new verb is a decision
        rather than a drift."""
        assert set(configure_site.REQUEST_VERBS) == {
            'pair', 'cancel_pair', 'restart', 'reboot', 'leave', 'dismiss_reboot',
            'hoot_off', 'report_issue', 'stop'}

    @pytest.mark.skipif(sys.platform != 'win32',
                        reason='the Windows half of the seam gate')
    def test_windows_has_no_request_seam(self, tmp_path, monkeypatch):
        # The app there controls the service through the SCM and elevates on a
        # deliberate click; a request file is not a path into the service.
        monkeypatch.setenv('OWLETTE_DATA_ROOT', str(tmp_path))
        requests = tmp_path / 'ipc' / 'requests'
        requests.mkdir(parents=True)
        (requests / 'req.json').write_text('{"verb": "restart"}')

        assert configure_site.poll_request_seam() is False
        assert configure_site.drain_privileged_requests() == []
