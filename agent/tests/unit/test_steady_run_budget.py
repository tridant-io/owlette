"""An hour of steady running gives a process its relaunch budget back.

The budget is there to catch a crash loop. With no reset, ten crashes spread
over weeks spent it just the same, and the tenth rebooted a show machine that
had run for days between them.
"""

import datetime
import os
from types import SimpleNamespace

import osadapter
import shared_utils


def _daemon_running_it_for(monkeypatch, ran_for, attempts):
    monkeypatch.setattr(osadapter, 'watch_exit', lambda pid: None)
    monkeypatch.setattr(
        shared_utils, 'update_process_status_in_json', lambda *args, **kwargs: None)
    now = datetime.datetime.now()
    svc = SimpleNamespace(
        install_locks={},
        first_start=False,
        current_time=now,
        last_started={'kiosk': {'pid': os.getpid(), 'time': now - ran_for}},
        relaunch_attempts={'Kiosk': attempts},
        firebase_client=None,
        launch_python_script_as_user=lambda *args: None,
        handle_unresponsive_process=lambda pid, process: None,
    )
    from owlette_service import OwletteService

    return OwletteService.handle_process.__get__(svc, OwletteService), svc


def test_an_hour_up_since_its_last_launch_starts_the_budget_over(monkeypatch):
    handle, svc = _daemon_running_it_for(
        monkeypatch, datetime.timedelta(hours=1), attempts=4)

    handle({'id': 'kiosk', 'name': 'Kiosk'})

    assert svc.relaunch_attempts == {}


def test_a_shorter_run_keeps_what_it_spent(monkeypatch):
    handle, svc = _daemon_running_it_for(
        monkeypatch, datetime.timedelta(minutes=59), attempts=4)

    handle({'id': 'kiosk', 'name': 'Kiosk'})

    assert svc.relaunch_attempts == {'Kiosk': 4}
