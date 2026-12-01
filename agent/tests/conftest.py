"""
Pytest Configuration and Shared Fixtures

This file contains shared fixtures and configuration for all tests.
"""

import copy
import functools
import ipaddress
import os
import pytest
import shutil
import socket
import sys
import tempfile
import threading
import traceback
from pathlib import Path
from unittest.mock import Mock, MagicMock

# Add src directory to path so tests can import modules
src_path = Path(__file__).parent.parent / 'src'
sys.path.insert(0, str(src_path))

# Sandbox the agent data root for the whole run, here rather than in a fixture:
# shared_utils freezes CONFIG_PATH and its siblings off the root at import, and
# test modules are imported before any fixture runs. Modules resolve paths under
# the root while merely being constructed — the persisted machine identity among
# them — so without this a test that forgets a stub writes into
# %PROGRAMDATA%\Owlette and can re-key the agent paired on the machine running
# the suite.
_OWNED_DATA_ROOT = None
if not os.environ.get('OWLETTE_DATA_ROOT'):
    _OWNED_DATA_ROOT = tempfile.mkdtemp(prefix='owlette-tests-')
    os.environ['OWLETTE_DATA_ROOT'] = _OWNED_DATA_ROOT


# No test reaches the network: run on b4a, the suite posted swoop host events to
# https://owlette.app (2026-11-28). A name lookup or a connect for anything but
# this machine is refused with an OSError, so the code under test sees an
# offline network, and recorded, so the test fails at teardown with the
# caller's stack even when the code swallowed the error. A background thread's
# attempt lands on whichever test is running then; its thread and stack name
# the real caller. Child processes are outside this guard.
_OWN_CODE = tuple(os.path.normcase(str(Path(__file__).resolve().parent.parent / part)) + os.sep
                  for part in ('src', 'tests'))
_network_attempts = []  # (nodeid or None, address, thread name, stack)
_current_test = None


class NetworkBlockedError(OSError):
    """A test tried to reach a host that is not this machine."""


def _is_local_host(host):
    if isinstance(host, bytes):
        host = host.decode('ascii', 'replace')
    if host is None or host == 'localhost':
        return True
    try:
        ip = ipaddress.ip_address(str(host).split('%')[0])
    except ValueError:
        return False  # a name other than localhost is looked up off this machine
    return ip.is_loopback or ip.is_unspecified


def _record_attempt(address):
    frames = traceback.extract_stack()[:-2]
    own = [f for f in frames if os.path.normcase(f.filename).startswith(_OWN_CODE)]
    stack = ''.join(traceback.format_list(own or frames))
    _network_attempts.append((_current_test, address, threading.current_thread().name, stack))


def _guard_connect(real_connect):
    def connect(sock, address):
        if (sock.family in (socket.AF_INET, socket.AF_INET6)
                and not _is_local_host(address[0])):
            _record_attempt(address)
            raise NetworkBlockedError(f'tests may not reach the network: {address!r}')
        return real_connect(sock, address)
    return connect


def _guard_getaddrinfo(real_getaddrinfo):
    def getaddrinfo(host, port, *args, **kwargs):
        if not _is_local_host(host):
            _record_attempt((host, port))
            raise socket.gaierror(socket.EAI_NONAME, f'tests may not reach the network: {host!r}')
        return real_getaddrinfo(host, port, *args, **kwargs)
    return getaddrinfo


socket.socket.connect = _guard_connect(socket.socket.connect)
socket.socket.connect_ex = _guard_connect(socket.socket.connect_ex)
socket.getaddrinfo = _guard_getaddrinfo(socket.getaddrinfo)


def _describe_attempts(attempts):
    return '\n'.join(f'{address!r} on thread {thread}, from\n{stack}'
                     for _, address, thread, stack in attempts)


@pytest.fixture(autouse=True)
def _no_network(request):
    """Fail the test during which a host other than this machine was asked for."""
    global _current_test
    _current_test = request.node.nodeid
    start = len(_network_attempts)
    yield
    _current_test = None
    attempts = _network_attempts[start:]
    if attempts:
        pytest.fail('tried to reach the network:\n' + _describe_attempts(attempts), pytrace=False)


def pytest_sessionfinish(session, exitstatus):
    """Fail on an attempt no test owned; remove the sandboxed data root, if this run made it."""
    unowned = [attempt for attempt in _network_attempts if attempt[0] is None]
    if unowned:
        sys.stderr.write('\nthe network was asked for outside any test:\n' + _describe_attempts(unowned))
        session.exitstatus = pytest.ExitCode.TESTS_FAILED
    if _OWNED_DATA_ROOT:
        shutil.rmtree(_OWNED_DATA_ROOT, ignore_errors=True)


@pytest.fixture(scope='session', autouse=True)
def _macos_tmp_is_an_extract_root(tmp_path_factory):
    """Let the suite's own temp tree serve as a roost extract root on macOS.

    pytest hands out `tmp_path` under `/private/var/folders`, which
    destination_allowlist refuses as a macOS system path — correctly, and that
    is shipped policy. The carve-out belongs to the tests, so it is injected
    here for this session's base temp only and never to the shipped table.
    """
    if sys.platform != 'darwin':
        yield
        return

    import destination_allowlist

    base = tmp_path_factory.getbasetemp()
    original = destination_allowlist._POSIX_SYSTEM_PATH_EXCEPTIONS['macos']
    destination_allowlist._POSIX_SYSTEM_PATH_EXCEPTIONS['macos'] = original | {
        str(base), str(base.resolve()),
    }
    try:
        yield
    finally:
        destination_allowlist._POSIX_SYSTEM_PATH_EXCEPTIONS['macos'] = original


@pytest.fixture
def mock_firebase_credentials():
    """Mock Firebase service account credentials"""
    return {
        "type": "service_account",
        "project_id": "test-project",
        "private_key_id": "test-key-id",
        "private_key": "-----BEGIN PRIVATE KEY-----\ntest-key\n-----END PRIVATE KEY-----\n",
        "client_email": "test@test-project.iam.gserviceaccount.com",
        "client_id": "123456789",
        "auth_uri": "https://accounts.google.com/o/oauth2/auth",
        "token_uri": "https://oauth2.googleapis.com/token",
        "auth_provider_x509_cert_url": "https://www.googleapis.com/oauth2/v1/certs"
    }


@pytest.fixture
def mock_config():
    """Mock configuration dict"""
    return {
        "firebase": {
            "enabled": True,
            "site_id": "test-site"
        },
        "processes": [
            {
                "id": "test-process-1",
                "name": "Test Process",
                "exe_path": "C:\\test\\app.exe",
                "file_path": "",
                "cwd": "C:\\test",
                "autolaunch": True,
                "priority": "Normal",
                "visibility": "Show",
                "time_delay": "0",
                "time_to_init": "10",
                "relaunch_attempts": "3"
            }
        ]
    }


@pytest.fixture
def mock_firestore_db():
    """Mock Firestore database client"""
    mock_db = MagicMock()

    # Mock collection/document chain
    mock_db.collection.return_value = MagicMock()
    mock_db.collection().document.return_value = MagicMock()

    return mock_db


@pytest.fixture
def mock_firebase_app():
    """Mock Firebase app instance"""
    return MagicMock()


@pytest.fixture
def mock_system_metrics():
    """Mock system metrics data"""
    return {
        'cpu': {
            'percent': 45.5,
            'count': 8
        },
        'memory': {
            'percent': 60.0,
            'used_gb': 12.5,
            'total_gb': 32.0
        },
        'disk': {
            'percent': 70.0,
            'used_gb': 350.0,
            'total_gb': 500.0
        },
        'gpu': {
            'percent': 0.0,
            'memory_percent': 0.0
        },
        'processes': {
            'test-process-1': {
                'name': 'Test Process',
                'status': 'RUNNING',
                'pid': 12345,
                'responsive': True,
                'last_updated': 1234567890
            }
        }
    }


@pytest.fixture(autouse=True)
def reset_environment(monkeypatch):
    """Reset environment variables before each test"""
    # This fixture automatically runs before each test
    # Add any environment cleanup here if needed
    yield
    # Cleanup after test
    pass


@pytest.fixture(autouse=True)
def _invalidate_shared_utils_caches():
    """Reset shared_utils caches before each test.

    shared_utils has an mtime-based config cache and a TTL cache for
    is_script_running(). These can cause cross-test pollution where a
    mocked file-read in one test contaminates a "file missing" test
    in another. Clear both before each test runs.
    """
    try:
        import shared_utils
        if hasattr(shared_utils, '_invalidate_config_cache'):
            shared_utils._invalidate_config_cache()
        if hasattr(shared_utils, '_script_running_cache'):
            shared_utils._script_running_cache.clear()
    except ImportError:
        pass
    yield


@pytest.fixture(autouse=True)
def _no_real_display_change(monkeypatch):
    """Fail a test that would change the displays of the machine it runs on.

    The suite runs on developer and lab machines whose screens are in use, so
    the two ways out of display_manager are refused: the in-process
    SetDisplayConfig, and the helper spawned into the console session. A test
    of the write path stubs them itself, and its stub replaces this guard. On
    a Mac the way out is a CoreGraphics display configuration, which starts
    with CGBeginDisplayConfiguration.
    """
    def refusing(name):
        def refuse(*args, **kwargs):
            raise AssertionError(f'a test reached the real {name}; stub it')
        return refuse

    if sys.platform == 'darwin':
        import display_macos

        frameworks = display_macos._frameworks

        def guarded():
            quartz = copy.copy(frameworks())
            quartz.CGBeginDisplayConfiguration = refusing('CGBeginDisplayConfiguration')
            return quartz

        monkeypatch.setattr(display_macos, '_frameworks', guarded)
    if sys.platform != 'win32':
        return
    import display_manager

    monkeypatch.setattr(
        display_manager, '_SetDisplayConfig', refusing('display_manager._SetDisplayConfig'))
    # wrapped, so the tests that read the helper's source still find it
    monkeypatch.setattr(
        display_manager, '_spawn_user_session_helper',
        functools.wraps(display_manager._spawn_user_session_helper)(
            refusing('display_manager._spawn_user_session_helper')))


# Platform-specific markers
def pytest_configure(config):
    """Configure custom markers"""
    config.addinivalue_line(
        "markers", "windows: mark test as Windows-only"
    )
    config.addinivalue_line(
        "markers", "unit: mark test as a unit test"
    )
    config.addinivalue_line(
        "markers", "integration: mark test as an integration test"
    )


def pytest_collection_modifyitems(config, items):
    """Skip what this platform cannot run: @pytest.mark.windows off Windows.

    The windows marker carries its own reason when the test has one to give
    (@pytest.mark.windows(reason='...')); otherwise the skip reads
    'windows-only'.
    """
    if sys.platform == 'win32':
        return

    for item in items:
        marker = item.get_closest_marker('windows')
        if marker is None:
            continue
        item.add_marker(pytest.mark.skip(reason=marker.kwargs.get('reason', 'windows-only')))
