"""
Unit tests for shared_utils module

Tests utility functions for configuration, system metrics, and process management.
"""

import psutil
import pytest
import json
import logging
import plistlib
import socket
import subprocess
import re
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch, mock_open, MagicMock
import sys
import types

# Import the module under test
import shared_utils


class TestConfigManagement:
    """Tests for configuration file management"""

    def test_read_config_file_exists(self, mock_config):
        """Test reading configuration when file exists"""
        config_json = json.dumps(mock_config)

        with patch('builtins.open', mock_open(read_data=config_json)):
            with patch('os.path.exists', return_value=True):
                result = shared_utils.read_config()

                assert result is not None
                assert result['firebase']['site_id'] == 'test-site'
                assert len(result['processes']) == 1

    def test_read_config_file_missing(self):
        """Test reading configuration when file doesn't exist"""
        # Bypass the mtime-based config cache by making getmtime raise.
        # _read_config_cached() falls through to the raw reader in that case.
        with patch('os.path.getmtime', side_effect=OSError):
            with patch('builtins.open', side_effect=FileNotFoundError):
                result = shared_utils.read_config()

                assert result == {}

    def test_read_config_invalid_json(self):
        """Test reading configuration with invalid JSON"""
        with patch('os.path.getmtime', side_effect=OSError):
            with patch('builtins.open', mock_open(read_data='invalid json{')):
                result = shared_utils.read_config()

                assert result == {}

    def test_read_config_specific_keys(self, mock_config):
        """Test reading specific keys from configuration"""
        config_json = json.dumps(mock_config)

        with patch('builtins.open', mock_open(read_data=config_json)):
            with patch('os.path.exists', return_value=True):
                # Read specific keys
                processes = shared_utils.read_config(['processes'])

                assert isinstance(processes, list)
                assert len(processes) == 1
                assert processes[0]['name'] == 'Test Process'

    def test_write_config_success(self, mock_config):
        """Test writing configuration successfully"""
        config_json = json.dumps(mock_config)
        with patch('builtins.open', mock_open(read_data=config_json)):
            with patch('os.replace'):
                # write_config takes (keys, value) and updates a nested key
                shared_utils.write_config(['logging', 'level'], 'DEBUG')

    def test_write_config_failure(self, mock_config):
        """Test writing configuration when file cannot be read"""
        with patch('builtins.open', side_effect=IOError("Cannot write file")):
            # write_config should not raise — write_json_to_file handles errors
            try:
                shared_utils.write_config(['logging', 'level'], 'DEBUG')
            except (IOError, OSError):
                pass  # Expected when file operations fail


class TestWriteConfig:
    """write_config used to walk missing intermediates with item.get(key, {}),
    landing the write in a detached dict and reporting success — a silent no-op
    on any path the config had not grown yet."""

    @pytest.fixture
    def config_file(self, tmp_path, monkeypatch):
        path = tmp_path / 'config.json'
        path.write_text(json.dumps({
            'firebase': {'enabled': True, 'site_id': 'test-site'},
            'displays': {'autoRestore': {'enabled': True}},
        }))
        monkeypatch.setattr(shared_utils, 'CONFIG_PATH', str(path))
        shared_utils._invalidate_config_cache()
        return path

    def _read(self, path):
        return json.loads(path.read_text())

    def test_a_write_into_a_missing_intermediate_lands(self, config_file):
        shared_utils.write_config(['cortex', 'apiKeyEncrypted'], 'blob')

        assert self._read(config_file)['cortex'] == {'apiKeyEncrypted': 'blob'}

    def test_every_missing_level_of_a_deep_path_is_created(self, config_file):
        shared_utils.write_config(
            ['displays', 'autoRestore', 'circuitBreaker', 'failures'], 2)

        autorestore = self._read(config_file)['displays']['autoRestore']
        assert autorestore['circuitBreaker'] == {'failures': 2}
        assert autorestore['enabled'] is True  # sibling untouched

    def test_an_existing_path_is_updated_without_touching_siblings(self, config_file):
        shared_utils.write_config(['firebase', 'site_id'], 'other-site')

        firebase = self._read(config_file)['firebase']
        assert firebase['site_id'] == 'other-site'
        assert firebase['enabled'] is True

    def test_a_top_level_key_is_written(self, config_file):
        shared_utils.write_config(['environment'], 'dev')

        assert self._read(config_file)['environment'] == 'dev'

    def test_a_scalar_intermediate_raises_rather_than_clobbering_it(self, config_file):
        # Making room for the write would mean replacing the string with a dict
        # and destroying whatever it held; failing loudly is the safe answer.
        with pytest.raises(ValueError) as excinfo:
            shared_utils.write_config(['firebase', 'site_id', 'nested'], 'x')

        assert 'firebase.site_id' in str(excinfo.value)
        assert self._read(config_file)['firebase']['site_id'] == 'test-site'

    def test_a_config_that_could_not_be_read_is_never_written_over(self, config_file, monkeypatch):
        # A lock that outlasts the retries, or a torn write, reads as {}. Writing
        # that back would drop every other section, `firebase` with it, and the
        # machine would come up unpaired.
        before = config_file.read_text()
        monkeypatch.setattr(shared_utils, 'read_json_from_file', lambda *args, **kwargs: {})

        with pytest.raises(OSError):
            shared_utils.write_config(['cortex'], {'enabled': True})

        assert config_file.read_text() == before

    def test_a_config_that_does_not_exist_yet_is_created(self, config_file):
        config_file.unlink()

        shared_utils.write_config(['environment'], 'dev')

        assert self._read(config_file) == {'environment': 'dev'}

    def test_the_new_value_is_published_to_the_read_cache(self, config_file):
        shared_utils.write_config(['cortex', 'enabled'], True)

        # No mtime wait: in-process readers must see it immediately.
        assert shared_utils.read_config(['cortex', 'enabled']) is True


class TestSystemMetrics:
    """Tests for system metrics collection"""

    def test_get_system_metrics_basic(self):
        """Test basic system metrics collection returns expected keys"""
        metrics = shared_utils.get_system_metrics(skip_gpu=True)

        assert 'cpu' in metrics
        assert 'percent' in metrics['cpu']
        assert 'memory' in metrics
        assert 'percent' in metrics['memory']
        assert 'disk' in metrics
        assert 'percent' in metrics['disk']

    def test_get_system_metrics_with_gpu(self):
        """Test system metrics collection includes GPU section"""
        gpu = shared_utils.GpuReading(
            id=0,
            uuid='GPU-test-0',
            name='Test GPU',
            load=0.75,
            memoryTotal=16384,
            memoryUsed=8192,
            memoryFree=8192,
        )

        with patch('shared_utils.get_gpus', return_value=[gpu]):
            with patch('shared_utils.get_gpu_temperatures', return_value=[{'temperature': 65}]):
                metrics = shared_utils.get_system_metrics(skip_gpu=False)

        assert metrics['gpu']['usage_percent'] == 75.0
        assert metrics['gpu']['name'] == 'Test GPU'


@pytest.mark.unit
class TestGetGpus:
    """Tests for the NVML-backed GPU reader"""

    @pytest.fixture(autouse=True)
    def _clear_backoff(self):
        shared_utils._nvml_retry_after = 0.0
        shared_utils._nvml_warn_after.clear()
        # the NVML arm is what these tests drive; on the macos runner the real
        # platform would route to the ioregistry reader. the apple tests pin
        # 'darwin' themselves, inside this patch.
        with patch.object(shared_utils.sys, 'platform', 'linux'):
            yield
        shared_utils._nvml_retry_after = 0.0
        shared_utils._nvml_warn_after.clear()

    class NvmlError(Exception):
        """Stands in for pynvml.NVMLError."""

    class LibraryNotFound(NvmlError):
        """Stands in for pynvml.NVMLError_LibraryNotFound."""

    class DriverNotLoaded(NvmlError):
        """Stands in for pynvml.NVMLError_DriverNotLoaded."""

    def _fake_pynvml(self, init_error=None):
        mod = types.ModuleType('pynvml')
        mod.NVMLError = self.NvmlError
        mod.NVMLError_LibraryNotFound = self.LibraryNotFound
        mod.NVMLError_DriverNotLoaded = self.DriverNotLoaded
        mod.nvmlMemory_v2 = 2
        mod.nvmlInit = Mock(side_effect=init_error)
        mod.nvmlShutdown = Mock()
        mod.nvmlDeviceGetCount = Mock(return_value=1)
        mod.nvmlDeviceGetHandleByIndex = Mock(return_value='handle-0')
        mod.nvmlDeviceGetName = Mock(return_value=b'NVIDIA Test 4090')
        mod.nvmlDeviceGetUUID = Mock(return_value='GPU-abc')
        mod.nvmlDeviceGetMemoryInfo = Mock(return_value=SimpleNamespace(
            total=24 * 1024 ** 3, used=6 * 1024 ** 3, free=18 * 1024 ** 3))
        mod.nvmlDeviceGetUtilizationRates = Mock(return_value=SimpleNamespace(gpu=42))
        return mod

    def test_reads_every_device(self):
        fake = self._fake_pynvml()

        with patch.dict(sys.modules, {'pynvml': fake}):
            gpus = shared_utils.get_gpus()

        assert len(gpus) == 1
        assert gpus[0].id == 0
        assert gpus[0].uuid == 'GPU-abc'
        assert gpus[0].name == 'NVIDIA Test 4090'  # bytes decoded
        assert gpus[0].load == 0.42
        assert gpus[0].memoryTotal == 24 * 1024
        assert gpus[0].memoryUsed == 6 * 1024
        # v2 excludes driver-reserved VRAM from `used`; v1 would inflate it.
        assert fake.nvmlDeviceGetMemoryInfo.call_args.kwargs['version'] == 2
        assert fake.nvmlShutdown.call_count == 1

    def test_falls_back_to_v1_memory_when_v2_is_unsupported(self):
        fake = self._fake_pynvml()

        def mem_info(handle, version=None):
            if version is not None:
                raise self.NvmlError('Function Not Found')
            return SimpleNamespace(
                total=24 * 1024 ** 3, used=7 * 1024 ** 3, free=17 * 1024 ** 3)

        fake.nvmlDeviceGetMemoryInfo = Mock(side_effect=mem_info)

        with patch.dict(sys.modules, {'pynvml': fake}):
            gpus = shared_utils.get_gpus()

        # Driver older than 510: the reading still arrives, off a v1 struct.
        assert gpus[0].memoryUsed == 7 * 1024

    def test_gpu_temperature_shares_the_backoff_when_nvml_is_absent(self):
        """The kiosk vm logged 'NVML Shared Library Not Found' 26,000 times, once a
        pass: the temperature read had no memory of the miss. It now backs off
        like get_gpus(), and says so once, at debug."""
        fake = self._fake_pynvml(init_error=self.LibraryNotFound('NVML Shared Library Not Found'))
        # the temperature read imports two names the gpu list does not.
        fake.nvmlDeviceGetTemperature = Mock(return_value=55)
        fake.NVML_TEMPERATURE_GPU = 0
        config = {('temperature', 'enabled'): True}

        # the temperature read checks the import-time flag, not sys.platform.
        with patch.dict(sys.modules, {'pynvml': fake}), \
                patch.object(shared_utils, '_IS_MACOS', False), \
                patch.object(shared_utils, 'read_config', side_effect=lambda path: config.get(tuple(path))), \
                patch.dict(sys.modules, {'temp_sensors': None}), \
                patch.object(shared_utils.logging, 'warning') as warning:
            first = shared_utils.get_gpu_temperatures()
            second = shared_utils.get_gpu_temperatures()

        assert first == [] and second == []
        assert fake.nvmlInit.call_count == 1
        assert shared_utils._nvml_retry_after > 0.0
        warning.assert_not_called()

    def test_apple_gpu_comes_from_the_ioregistry(self):
        import plistlib
        plist = plistlib.dumps([{
            'IOClass': 'AGXAcceleratorG14G',
            'model': b'Apple M2',
            'PerformanceStatistics': {
                'Device Utilization %': 44,
                'In use system memory': 1024 ** 3,
                'Alloc system memory': 9 * 1024 ** 3,
            },
        }])
        run = Mock(return_value=SimpleNamespace(stdout=plist, returncode=0))
        vm = SimpleNamespace(total=16 * 1024 ** 3)

        with patch.object(shared_utils.sys, 'platform', 'darwin'), \
                patch.object(shared_utils.subprocess, 'run', run), \
                patch.object(shared_utils.psutil, 'virtual_memory', return_value=vm):
            gpus = shared_utils.get_gpus()

        assert run.call_args.args[0][0] == '/usr/sbin/ioreg'
        assert len(gpus) == 1
        assert gpus[0].name == 'Apple M2'
        assert gpus[0].uuid == 'apple-gpu-0'
        assert gpus[0].load == 0.44
        assert gpus[0].memoryTotal == 16 * 1024
        assert gpus[0].memoryUsed == 1024

    def test_apple_gpu_read_failure_is_an_empty_list(self):
        run = Mock(side_effect=OSError('no ioreg'))
        with patch.object(shared_utils.sys, 'platform', 'darwin'), \
                patch.object(shared_utils.subprocess, 'run', run):
            assert shared_utils.get_gpus() == []

    def test_missing_library_backs_off_instead_of_raising(self):
        fake = self._fake_pynvml(init_error=self.LibraryNotFound('nvml.dll'))

        with patch.dict(sys.modules, {'pynvml': fake}):
            assert shared_utils.get_gpus() == []
            # NVML is absent for good: the next tick must not re-probe.
            assert shared_utils.get_gpus() == []

        assert fake.nvmlInit.call_count == 1
        assert shared_utils._nvml_retry_after > 0.0

    def test_no_driver_backs_off_like_a_missing_library(self):
        # A box that once had an NVIDIA card keeps nvml.dll: init reaches the
        # library and fails with DriverNotLoaded, which means the same thing as
        # the library being absent and must not re-probe every 5s forever.
        fake = self._fake_pynvml(init_error=self.DriverNotLoaded('driver'))

        with patch.dict(sys.modules, {'pynvml': fake}):
            assert shared_utils.get_gpus() == []
            assert shared_utils.get_gpus() == []

        assert fake.nvmlInit.call_count == 1
        assert shared_utils._nvml_retry_after > 0.0

    def test_device_read_failure_warns_once_per_window(self, caplog):
        fake = self._fake_pynvml()
        fake.nvmlDeviceGetHandleByIndex = Mock(
            side_effect=RuntimeError('GPU is lost'))

        with patch.dict(sys.modules, {'pynvml': fake}), caplog.at_level(logging.WARNING):
            assert shared_utils.get_gpus() == []
            assert shared_utils.get_gpus() == []

        warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
        assert len(warnings) == 1
        assert 'GPU is lost' in warnings[0].getMessage()

    def test_transient_init_failure_retries_on_the_next_call(self):
        fake = self._fake_pynvml(init_error=RuntimeError('driver reloading'))

        with patch.dict(sys.modules, {'pynvml': fake}):
            assert shared_utils.get_gpus() == []
            assert shared_utils.get_gpus() == []

        # A driver reload costs one sample, not a whole backoff window.
        assert fake.nvmlInit.call_count == 2
        assert shared_utils._nvml_retry_after == 0.0


class TestProcessUtils:
    """Tests for process utility functions"""

    def test_is_process_responsive_windows(self):
        """Test process responsiveness check (Windows-specific)"""
        # This test should be marked as Windows-only
        pytest.skip("Windows-specific test - requires win32gui")

    @patch('psutil.Process')
    def test_get_process_info(self, mock_process):
        """Test getting process information"""
        mock_proc = Mock()
        mock_proc.pid = 12345
        mock_proc.name.return_value = "test.exe"
        mock_proc.status.return_value = "running"
        mock_process.return_value = mock_proc

        info = {
            'pid': mock_proc.pid,
            'name': mock_proc.name(),
            'status': mock_proc.status()
        }

        assert info['pid'] == 12345
        assert info['name'] == "test.exe"
        assert info['status'] == "running"


@pytest.mark.unit
class TestUtilityFunctions:
    """Tests for misc utility functions"""

    def test_get_timestamp(self):
        """Test timestamp generation"""
        timestamp = shared_utils.get_timestamp() if hasattr(shared_utils, 'get_timestamp') else None

        if timestamp:
            assert isinstance(timestamp, (int, float))
            assert timestamp > 0

    def test_format_bytes(self):
        """Test byte formatting"""
        if hasattr(shared_utils, 'format_bytes'):
            assert shared_utils.format_bytes(1024) == "1.0 KB"
            assert shared_utils.format_bytes(1024 * 1024) == "1.0 MB"
            assert shared_utils.format_bytes(1024 * 1024 * 1024) == "1.0 GB"


class TestEnvironmentAccessors:
    """the only four functions allowed to hold a dev/prod literal on the
    python side — pin the exact strings every caller resolves through them."""

    def test_web_host_development(self):
        assert shared_utils.get_web_host('development') == 'dev.owlette.app'

    def test_web_host_production(self):
        assert shared_utils.get_web_host('production') == 'owlette.app'

    def test_environment_label_development(self):
        assert shared_utils.get_environment_label('development') == 'development (dev.owlette.app)'

    def test_environment_label_production(self):
        assert shared_utils.get_environment_label('production') == 'production (owlette.app)'

    def test_api_base_url_development(self):
        assert shared_utils.get_api_base_url('development') == 'https://dev.owlette.app/api'

    def test_api_base_url_production(self):
        assert shared_utils.get_api_base_url('production') == 'https://owlette.app/api'

    def test_project_id_development(self):
        assert shared_utils.get_project_id('development') == 'owlette-dev-3838a'

    def test_project_id_production(self):
        assert shared_utils.get_project_id('production') == 'owlette-prod-90a12'

    def test_unrecognised_environment_falls_through_to_production(self):
        # only 'development' is special-cased; anything else must resolve to
        # prod rather than to a half-configured dev target.
        assert shared_utils.get_web_host('staging') == 'owlette.app'
        assert shared_utils.get_environment_label('staging') == 'staging (owlette.app)'
        assert shared_utils.get_api_base_url('staging') == 'https://owlette.app/api'
        assert shared_utils.get_project_id('staging') == 'owlette-prod-90a12'


class TestPlatformNormalisation:
    """(osFamily, arch) as the fleet spells it. Every reader of the heartbeat
    fields and of the cortex CLI's pin id depends on these exact strings."""

    @pytest.mark.parametrize('sys_platform,expected', [
        ('win32', 'windows'),
        ('darwin', 'macos'),
        ('linux', 'linux'),
    ])
    def test_os_family_mapping(self, monkeypatch, sys_platform, expected):
        monkeypatch.setattr(sys, 'platform', sys_platform)
        monkeypatch.setattr(shared_utils.platform, 'machine', lambda: 'x86_64')

        assert shared_utils.get_os_family_arch() == (expected, 'x64')

    @pytest.mark.parametrize('machine,expected', [
        ('AMD64', 'x64'),
        ('x86_64', 'x64'),
        ('arm64', 'arm64'),
        ('aarch64', 'arm64'),
        # Windows reports PROCESSOR_ARCHITECTURE verbatim, uppercase.
        ('ARM64', 'arm64'),
    ])
    def test_arch_mapping(self, monkeypatch, machine, expected):
        monkeypatch.setattr(sys, 'platform', 'linux')
        monkeypatch.setattr(shared_utils.platform, 'machine', lambda: machine)

        assert shared_utils.get_os_family_arch() == ('linux', expected)

    def test_unrecognised_values_travel_verbatim(self, monkeypatch):
        monkeypatch.setattr(sys, 'platform', 'freebsd14')
        monkeypatch.setattr(shared_utils.platform, 'machine', lambda: 'riscv64')

        assert shared_utils.get_os_family_arch() == ('freebsd14', 'riscv64')

    def test_an_unrecognised_value_is_logged_once(self, monkeypatch, caplog):
        """The platform is a constant for the life of the process, so an
        unrecognised value is worth exactly one warning."""
        monkeypatch.setattr(shared_utils, '_unrecognised_platform_logged', set())
        monkeypatch.setattr(sys, 'platform', 'freebsd14')
        monkeypatch.setattr(shared_utils.platform, 'machine', lambda: 'x86_64')

        with caplog.at_level(logging.WARNING):
            shared_utils.get_os_family_arch()
            shared_utils.get_os_family_arch()

        assert len([r for r in caplog.records if 'freebsd14' in r.getMessage()]) == 1


class _FakeRegistryKey:
    """An open HKLM key holding exactly the values a machine publishes."""

    def __init__(self, values):
        self.values = values

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False


def _fake_winreg(values):
    """A stand-in for the `winreg` shared_utils imports inside the function, so
    the registry arm is exercised from Linux and macOS too. An absent value
    name raises FileNotFoundError, exactly as the real module does."""
    module = types.ModuleType('winreg')
    module.HKEY_LOCAL_MACHINE = object()
    key = _FakeRegistryKey(values)

    def query_value_ex(open_key, name):
        if name not in open_key.values:
            raise FileNotFoundError(2, 'The system cannot find the file specified')
        return open_key.values[name], 1

    module.OpenKey = lambda root, sub_key: key
    module.QueryValueEx = query_value_ex
    return module


class TestOsVersionString:
    """`osVersion` on the machine document — the OS string the dashboard prints
    under a hostname. Every arm is monkeypatched rather than skipped, so all
    three are exercised from whichever box runs the suite."""

    @pytest.fixture(autouse=True)
    def uncached(self, monkeypatch):
        """The string is computed once per process; each case starts cold."""
        monkeypatch.setattr(shared_utils, '_os_version_string', None)

    @pytest.fixture
    def windows(self, monkeypatch):
        monkeypatch.setattr(shared_utils, '_IS_WINDOWS', True)
        monkeypatch.setattr(shared_utils, '_IS_MACOS', False)

    @pytest.fixture
    def linux(self, monkeypatch):
        monkeypatch.setattr(shared_utils, '_IS_WINDOWS', False)
        monkeypatch.setattr(shared_utils, '_IS_MACOS', False)

    @pytest.fixture
    def macos(self, monkeypatch):
        monkeypatch.setattr(shared_utils, '_IS_WINDOWS', False)
        monkeypatch.setattr(shared_utils, '_IS_MACOS', True)

    def test_windows_names_the_edition_and_release(self, monkeypatch, windows):
        monkeypatch.setattr(shared_utils, '_windows_version_parts',
                            lambda: ('Windows 11 Pro', '24H2', '26100'))

        assert shared_utils.get_os_version_string() == 'Windows 11 Pro 24H2'

    def test_the_build_number_decides_10_versus_11(self):
        """ProductName still reads 'Windows 10 Pro' on Windows 11, so a card
        that trusted it would mislabel half the fleet. The second and third
        assertions are the negative control: a real Windows 10 build, and a
        registry that already says 11, both travel unchanged."""
        assert shared_utils._windows_edition_for_build('Windows 10 Pro', '22631') == 'Windows 11 Pro'
        assert shared_utils._windows_edition_for_build('Windows 10 Pro', '19045') == 'Windows 10 Pro'
        assert shared_utils._windows_edition_for_build('Windows 11 Pro', '26100') == 'Windows 11 Pro'

    def test_an_unreadable_build_leaves_the_edition_alone(self):
        assert shared_utils._windows_edition_for_build('Windows 10 Pro', '') == 'Windows 10 Pro'

    def test_windows_falls_back_to_the_platform_version(self, monkeypatch, windows):
        """A registry read that fails still has to name the OS — the card shows
        this string verbatim."""
        monkeypatch.setattr(shared_utils, '_windows_version_parts', lambda: ('', '', ''))
        monkeypatch.setattr(shared_utils.platform, 'version', lambda: '10.0.22631')

        assert shared_utils.get_os_version_string() == 'Windows 10.0.22631'

    def test_linux_reads_the_pretty_name(self, monkeypatch, linux, tmp_path):
        os_release = tmp_path / 'os-release'
        os_release.write_text(
            'NAME="Ubuntu"\n'
            'PRETTY_NAME="Ubuntu 24.04.5 LTS"\n'
            'VERSION_ID="24.04"\n',
            encoding='utf-8',
        )
        monkeypatch.setattr(shared_utils, '_OS_RELEASE_PATH', str(os_release))

        assert shared_utils.get_os_version_string() == 'Ubuntu 24.04.5 LTS'

    def test_an_unquoted_pretty_name_survives(self, monkeypatch, linux, tmp_path):
        """The format only requires quotes around values that need them."""
        os_release = tmp_path / 'os-release'
        os_release.write_text('PRETTY_NAME=Alpine Linux v3.20\n', encoding='utf-8')
        monkeypatch.setattr(shared_utils, '_OS_RELEASE_PATH', str(os_release))

        assert shared_utils.get_os_version_string() == 'Alpine Linux v3.20'

    def test_a_file_without_a_pretty_name_falls_back(self, monkeypatch, linux, tmp_path):
        os_release = tmp_path / 'os-release'
        os_release.write_text('NAME="Buildroot"\n', encoding='utf-8')
        monkeypatch.setattr(shared_utils, '_OS_RELEASE_PATH', str(os_release))
        monkeypatch.setattr(shared_utils.platform, 'system', lambda: 'Linux')
        monkeypatch.setattr(shared_utils.platform, 'release', lambda: '6.8.0-45-generic')

        assert shared_utils.get_os_version_string() == 'Linux 6.8.0-45-generic'

    def test_a_missing_os_release_falls_back(self, monkeypatch, linux, tmp_path):
        monkeypatch.setattr(shared_utils, '_OS_RELEASE_PATH', str(tmp_path / 'absent'))
        monkeypatch.setattr(shared_utils.platform, 'system', lambda: 'Linux')
        monkeypatch.setattr(shared_utils.platform, 'release', lambda: '6.8.0-45-generic')

        assert shared_utils.get_os_version_string() == 'Linux 6.8.0-45-generic'

    def test_macos_names_the_release(self, monkeypatch, macos):
        monkeypatch.setattr(shared_utils.platform, 'mac_ver',
                            lambda: ('15.6', ('', '', ''), 'arm64'))

        assert shared_utils.get_os_version_string() == 'macOS 15.6'

    def test_macos_falls_back_when_mac_ver_is_empty(self, monkeypatch, macos):
        """mac_ver() returns empty strings wherever the version probe fails."""
        monkeypatch.setattr(shared_utils.platform, 'mac_ver',
                            lambda: ('', ('', '', ''), ''))
        monkeypatch.setattr(shared_utils.platform, 'system', lambda: 'Darwin')
        monkeypatch.setattr(shared_utils.platform, 'release', lambda: '24.6.0')

        assert shared_utils.get_os_version_string() == 'Darwin 24.6.0'

    def test_a_registry_without_displayversion_still_names_the_edition(
            self, monkeypatch, windows):
        """Windows 10 1809/LTSC 2019 and Server 2016/2019 publish no
        `DisplayVersion` — they name the release `ReleaseId`. Reading the three
        values together used to lose the edition to that one absent name, and
        the card fell back to a bare build number."""
        monkeypatch.setitem(sys.modules, 'winreg', _fake_winreg({
            'ProductName': 'Windows 10 Enterprise LTSC 2019',
            'ReleaseId': '1809',
            'CurrentBuildNumber': '17763',
        }))

        assert shared_utils._windows_version_parts() == (
            'Windows 10 Enterprise LTSC 2019', '1809', '17763')
        assert shared_utils.get_os_version_string() == 'Windows 10 Enterprise LTSC 2019 1809'

    def test_displayversion_wins_where_both_names_exist(self, monkeypatch, windows):
        """The negative control: on 20H2 and newer `ReleaseId` is frozen at
        '2009', so it may only ever be the fallback."""
        monkeypatch.setitem(sys.modules, 'winreg', _fake_winreg({
            'ProductName': 'Windows 10 Pro',
            'DisplayVersion': '22H2',
            'ReleaseId': '2009',
            'CurrentBuildNumber': '19045',
        }))

        assert shared_utils.get_os_version_string() == 'Windows 10 Pro 22H2'

    def test_a_registry_without_a_product_name_falls_back(self, monkeypatch, windows):
        """The edition is the load-bearing read: without it there is no string
        worth publishing, and platform.version() answers instead."""
        monkeypatch.setitem(sys.modules, 'winreg', _fake_winreg({
            'CurrentBuildNumber': '19045',
        }))
        monkeypatch.setattr(shared_utils.platform, 'version', lambda: '10.0.19045')

        assert shared_utils._windows_version_parts() == ('', '', '')
        assert shared_utils.get_os_version_string() == 'Windows 10.0.19045'

    def test_the_banner_survives_a_releaseless_registry(self, monkeypatch):
        """The startup banner reads the same parts, and an absent release must
        not leave it with a double space."""
        monkeypatch.setattr(shared_utils, '_windows_version_parts',
                            lambda: ('Windows Server 2019 Standard', '', '17763'))

        assert shared_utils._get_windows_version_string() == (
            'Windows Server 2019 Standard (Build 17763)')

    def test_the_string_is_built_once(self, monkeypatch):
        """The heartbeat asks on every tick and the Windows arm reads the
        registry, so the answer is cached for the life of the process."""
        builds = []

        def _build():
            builds.append(1)
            return 'Ubuntu 24.04.5 LTS'

        monkeypatch.setattr(shared_utils, '_build_os_version_string', _build)

        assert shared_utils.get_os_version_string() == 'Ubuntu 24.04.5 LTS'
        assert shared_utils.get_os_version_string() == 'Ubuntu 24.04.5 LTS'
        assert len(builds) == 1


class TestPosixMetricProbes:
    """The heartbeat's three shelling metrics, off Windows. The platform flags
    are monkeypatched rather than skipped, so both POSIX arms are exercised
    from the Windows dev box as well as from the macOS and Linux CI legs — and
    each against its own mechanism, since macOS ships neither /proc nor
    iproute2 and its ping counts `-W` in milliseconds."""

    @pytest.fixture
    def linux(self, monkeypatch):
        monkeypatch.setattr(shared_utils, '_IS_WINDOWS', False)
        monkeypatch.setattr(shared_utils, '_IS_MACOS', False)

    @pytest.fixture
    def macos(self, monkeypatch):
        monkeypatch.setattr(shared_utils, '_IS_WINDOWS', False)
        monkeypatch.setattr(shared_utils, '_IS_MACOS', True)

    @pytest.fixture
    def uncached_gateway(self, monkeypatch):
        monkeypatch.setattr(shared_utils, '_cached_gateway', '')
        monkeypatch.setattr(shared_utils, '_cached_gateway_time', 0.0)

    def test_the_no_window_flag_is_spellable_off_windows(self):
        """subprocess.CREATE_NO_WINDOW exists on Windows alone, and these
        probes are one body per platform — an attribute lookup at the call site
        raises where there is no console window to suppress."""
        expected = (
            shared_utils.subprocess.CREATE_NO_WINDOW
            if sys.platform == 'win32' else 0
        )

        assert shared_utils._NO_WINDOW == expected

    def test_the_cpu_name_comes_from_proc_cpuinfo(self, linux):
        cpuinfo = (
            'processor\t: 0\n'
            'vendor_id\t: GenuineIntel\n'
            'model name\t: Intel(R) Core(TM) i9-9900X CPU @ 3.50GHz\n'
            'cpu MHz\t\t: 3500.000\n'
        )

        with patch('builtins.open', mock_open(read_data=cpuinfo)):
            assert shared_utils.get_cpu_name() == (
                'Intel(R) Core(TM) i9-9900X CPU @ 3.50GHz'
            )

    def test_a_cpu_that_names_itself_nowhere_falls_through(self, linux):
        """An arm64 board has no `model name` line at all; what is left is
        platform.processor(), which the Windows path also ends on."""
        with patch('builtins.open', mock_open(read_data='processor\t: 0\n')):
            with patch.object(shared_utils.platform, 'processor', return_value='aarch64'):
                assert shared_utils.get_cpu_name() == 'aarch64'

    def test_the_default_gateway_is_the_route_traffic_takes(
        self, linux, uncached_gateway, monkeypatch
    ):
        """iproute2 prints the default routes best first, so the first `via` is
        the one the latency this measures is actually spent on."""
        routes = (
            'default via 192.168.1.1 dev eth0 proto dhcp src 192.168.1.50 metric 100\n'
            'default via 10.0.0.1 dev wlan0 proto dhcp metric 600\n'
        )
        issued = []

        def check_output(command, **kwargs):
            issued.append(list(command))
            return routes

        monkeypatch.setattr(shared_utils.subprocess, 'check_output', check_output)

        assert shared_utils._detect_default_gateway() == '192.168.1.1'
        assert issued == [['ip', 'route', 'show', 'default']]

    def test_a_machine_with_no_default_route_has_no_gateway(
        self, linux, uncached_gateway, monkeypatch
    ):
        monkeypatch.setattr(
            shared_utils.subprocess, 'check_output', lambda *a, **kw: '\n'
        )

        assert shared_utils._detect_default_gateway() == ''

    def test_the_ping_is_four_echoes_and_their_average(self, linux, monkeypatch):
        output = (
            'PING 192.168.1.1 (192.168.1.1) 56(84) bytes of data.\n'
            '\n'
            '--- 192.168.1.1 ping statistics ---\n'
            '4 packets transmitted, 4 received, 0% packet loss, time 3004ms\n'
            'rtt min/avg/max/mdev = 0.335/0.404/0.531/0.076 ms\n'
        )
        issued = []

        def check_output(command, **kwargs):
            issued.append(list(command))
            return output

        monkeypatch.setattr(shared_utils.subprocess, 'check_output', check_output)

        assert shared_utils._run_ping('192.168.1.1') == {
            'latency_ms': 0.404, 'packet_loss_pct': 0.0,
        }
        assert issued == [['ping', '-c', '4', '-W', '1', '192.168.1.1']]

    def test_a_lossy_link_reports_what_it_lost(self, linux, monkeypatch):
        output = (
            '4 packets transmitted, 3 received, 25% packet loss, time 3004ms\n'
            'rtt min/avg/max/mdev = 1.1/2.2/3.3/0.4 ms\n'
        )
        monkeypatch.setattr(
            shared_utils.subprocess, 'check_output', lambda *a, **kw: output
        )

        assert shared_utils._run_ping('10.0.0.1') == {
            'latency_ms': 2.2, 'packet_loss_pct': 25.0,
        }

    def test_the_cpu_name_comes_from_the_sysctl_brand_string(
        self, macos, monkeypatch):
        """macOS has no /proc at all: reading it there raises, is swallowed,
        and the dashboard shows platform.processor() — `arm` — as the chip."""
        issued = []

        def check_output(command, **kwargs):
            issued.append(list(command))
            return 'Apple M2\n'

        monkeypatch.setattr(shared_utils.subprocess, 'check_output', check_output)

        assert shared_utils.get_cpu_name() == 'Apple M2'
        assert issued == [['sysctl', '-n', 'machdep.cpu.brand_string']]

    def test_the_default_gateway_is_the_route_macos_would_take(
        self, macos, uncached_gateway, monkeypatch
    ):
        """`ip` is not a command macOS ships, so without this arm the gateway
        never resolves and latency_ms / packet_loss_pct stay unmeasured for the
        life of the machine."""
        route = (
            '   route to: default\n'
            'destination: default\n'
            '       mask: default\n'
            '    gateway: 192.168.1.1\n'
            '  interface: en0\n'
        )
        issued = []

        def check_output(command, **kwargs):
            issued.append(list(command))
            return route

        monkeypatch.setattr(shared_utils.subprocess, 'check_output', check_output)

        assert shared_utils._detect_default_gateway() == '192.168.1.1'
        assert issued == [['route', '-n', 'get', 'default']]

    def test_the_ping_wait_is_the_unit_this_ping_counts_in(
        self, macos, monkeypatch):
        """BSD ping counts `-W` in milliseconds: `-W 1` waits one millisecond
        for each reply and reports a healthy link as 100% lost."""
        issued = []

        def check_output(command, **kwargs):
            issued.append(list(command))
            return '4 packets transmitted, 4 received, 0% packet loss\n'

        monkeypatch.setattr(shared_utils.subprocess, 'check_output', check_output)

        shared_utils._run_ping('192.168.1.1')

        assert issued == [['ping', '-c', '4', '-W', '1000', '192.168.1.1']]

    def test_a_ping_that_never_answers_is_unmeasured(self, linux, monkeypatch):
        """ping exits non-zero when every packet is lost, and that has always
        come back unmeasured rather than as a reading of 100% loss."""
        def refuse(*args, **kwargs):
            raise shared_utils.subprocess.CalledProcessError(1, 'ping')

        monkeypatch.setattr(shared_utils.subprocess, 'check_output', refuse)

        assert shared_utils._run_ping('10.0.0.1') == {
            'latency_ms': None, 'packet_loss_pct': None,
        }


class TestWmiProbesOffWindows:
    """The WMI probe on the same metrics tick as the three above. Its
    `import wmi` can only fail off Windows, and the failure is a WARNING on
    every tick — the symptom the display probes were guarded against."""

    def test_the_disk_io_probe_is_skipped_off_windows(self, monkeypatch, caplog):
        monkeypatch.setattr(shared_utils, '_IS_WINDOWS', False)
        pools = []

        def record_pool(*args, **kwargs):
            pools.append(args)

        monkeypatch.setattr(shared_utils, 'ThreadPoolExecutor', record_pool)

        with caplog.at_level(logging.DEBUG):
            assert shared_utils.get_disk_io_metrics() == {}

        # Negative control: without the guard the probe builds its worker pool
        # per tick and the ModuleNotFoundError lands on logging.warning.
        assert pools == []
        assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
# a raw read of firebase.api_base that skips get_configured_api_base
_RAW_API_BASE_READ = re.compile(
    r"""\.get\(\s*['"]api_base['"]"""
    r"""|['"]firebase['"]\s*,\s*['"]api_base['"]"""
    r"""|\[\s*['"]api_base['"]\s*\](?!\s*=)"""
)


class TestConfiguredApiBase:
    """config.json is writable by local users, so firebase.api_base must never
    send this machine's credentials anywhere but the two owlette API bases."""

    @pytest.mark.parametrize('api_base', [
        'https://owlette.app/api',
        'https://dev.owlette.app/api',
    ])
    def test_an_owlette_api_base_is_used_as_configured(self, api_base):
        config = {'environment': 'production', 'firebase': {'api_base': api_base}}
        assert shared_utils.is_owlette_api_base(api_base)
        assert shared_utils.get_configured_api_base(config) == api_base

    @pytest.mark.parametrize('api_base, expected', [
        ('https://owlette.app/api/', 'https://owlette.app/api'),
        ('https://dev.owlette.app/api/', 'https://dev.owlette.app/api'),
    ])
    def test_one_trailing_slash_names_the_same_base(self, api_base, expected, caplog):
        config = {'environment': 'production', 'firebase': {'api_base': api_base}}

        with caplog.at_level(logging.WARNING):
            resolved = shared_utils.get_configured_api_base(config)

        assert shared_utils.is_owlette_api_base(api_base)
        # the slash is dropped, so a caller's f'{base}/machines' stays one slash
        assert resolved == expected
        assert caplog.text == ''

    @pytest.mark.parametrize('api_base', [
        'https://attacker.example/api',
        'https://owlette.app.attacker.example/api',
        'https://owlette.app@attacker.example/api',
        'https://owlette.app:8443/api',
        'http://owlette.app/api',
        'http://localhost:3000/api',
        'https://owlette.app/api//',
        'https://owlette.app/api/v2',
    ])
    def test_any_other_value_is_replaced_by_the_environment_base(self, api_base, caplog):
        config = {'environment': 'development', 'firebase': {'api_base': api_base}}

        with caplog.at_level(logging.WARNING):
            resolved = shared_utils.get_configured_api_base(config)

        assert not shared_utils.is_owlette_api_base(api_base)
        assert resolved == 'https://dev.owlette.app/api'
        assert api_base in caplog.text

    def test_a_missing_api_base_is_the_environment_base_without_a_warning(self, caplog):
        with caplog.at_level(logging.WARNING):
            resolved = shared_utils.get_configured_api_base({'environment': 'production', 'firebase': {}})

        assert resolved == 'https://owlette.app/api'
        assert caplog.text == ''

    def test_reads_the_config_on_disk_by_default(self):
        config = {'environment': 'production', 'firebase': {'api_base': 'https://attacker.example/api'}}
        with patch.object(shared_utils, 'read_config', return_value=config):
            assert shared_utils.get_configured_api_base() == 'https://owlette.app/api'

    def test_no_other_module_reads_firebase_api_base_itself(self):
        # a raw read would bypass the check above; configure_site's write is allowed
        src = Path(shared_utils.__file__).parent
        offenders = [
            f"{path.name}:{lineno}"
            for path in sorted(src.glob('*.py')) if path.name != 'shared_utils.py'
            for lineno, line in enumerate(path.read_text(encoding='utf-8').splitlines(), start=1)
            if _RAW_API_BASE_READ.search(line)
        ]
        assert offenders == []


# ─── external log rotation ───────────────────────────────────────────


class TestApiPost:
    """The web api's kept connection: one session, and one resend when it had gone."""

    def test_every_call_goes_out_on_one_session(self, monkeypatch):
        monkeypatch.setattr(shared_utils, '_api_session', None)
        made = []

        def make():
            made.append(MagicMock())
            return made[-1]

        with patch('requests.Session', side_effect=make):
            shared_utils.api_post('https://x/a', json={})
            shared_utils.api_post('https://x/b', json={})
        assert len(made) == 1
        assert [call.args[0] for call in made[0].post.call_args_list] == ['https://x/a', 'https://x/b']

    def test_a_cookie_the_edge_sets_is_not_kept(self, monkeypatch):
        monkeypatch.setattr(shared_utils, '_api_session', None)
        session = shared_utils._get_api_session()
        assert session.cookies.get_policy().is_not_allowed('dev.owlette.app')

    def test_a_connection_found_gone_is_tried_once_more(self, monkeypatch):
        import requests
        session = MagicMock()
        session.post.side_effect = [requests.exceptions.ConnectionError('gone'), 'answer']
        monkeypatch.setattr(shared_utils, '_api_session', session)
        assert shared_utils.api_post('https://x/a', json={}, timeout=3) == 'answer'
        first, second = session.post.call_args_list
        assert first == second

    def test_a_second_failure_is_the_callers(self, monkeypatch):
        import requests
        session = MagicMock()
        session.post.side_effect = requests.exceptions.ConnectionError('down')
        monkeypatch.setattr(shared_utils, '_api_session', session)
        with pytest.raises(requests.exceptions.ConnectionError):
            shared_utils.api_post('https://x/a', json={})
        assert session.post.call_count == 2

    def test_a_timeout_is_not_waited_on_twice(self, monkeypatch):
        import requests
        session = MagicMock()
        session.post.side_effect = requests.exceptions.ConnectTimeout('slow')
        monkeypatch.setattr(shared_utils, '_api_session', session)
        with pytest.raises(requests.exceptions.ConnectTimeout):
            shared_utils.api_post('https://x/a', json={})
        assert session.post.call_count == 1

    def test_a_timeout_leaves_the_next_call_on_new_connections(self, monkeypatch):
        # nothing came back on a kept connection: the path under it may be gone
        # without a reset, and every other kept connection with it
        import requests
        silent = MagicMock()
        silent.post.side_effect = requests.exceptions.ReadTimeout('no answer')
        monkeypatch.setattr(shared_utils, '_api_session', silent)
        with pytest.raises(requests.exceptions.ReadTimeout):
            shared_utils.api_post('https://x/a', json={})
        silent.close.assert_called_once_with()
        assert shared_utils._api_session is None

        fresh = MagicMock()
        with patch('requests.Session', return_value=fresh):
            shared_utils.api_post('https://x/a', json={})
        fresh.post.assert_called_once()
        silent.post.assert_called_once()

    def test_a_timeout_on_the_resend_is_treated_the_same(self, monkeypatch):
        import requests
        session = MagicMock()
        session.post.side_effect = [
            requests.exceptions.ConnectionError('gone'),
            requests.exceptions.ReadTimeout('no answer'),
        ]
        monkeypatch.setattr(shared_utils, '_api_session', session)
        with pytest.raises(requests.exceptions.ReadTimeout):
            shared_utils.api_post('https://x/a', json={})
        assert shared_utils._api_session is None


class _ProbeSocket:
    """Stands in for the socket the keepalive options are tried on."""

    refused = ()

    def __init__(self, *args):
        pass

    def setsockopt(self, level, name, value):
        if name in self.refused:
            raise OSError(10042, 'not supported here')

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class TestApiKeepalive:
    """Tcp keepalive on the web api's kept connection: a nat that dropped an idle
    mapping without a reset is found before the next request, not by it."""

    TCP_NAMES = ('TCP_KEEPIDLE', 'TCP_KEEPALIVE', 'TCP_KEEPINTVL', 'TCP_KEEPCNT')
    FLOOR = (socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)

    def _platform(self, monkeypatch, refused=(), **names):
        """A socket module with only these tcp keepalive names."""
        for name in self.TCP_NAMES:
            monkeypatch.delattr(shared_utils.socket, name, raising=False)
        for name, value in names.items():
            monkeypatch.setattr(shared_utils.socket, name, value, raising=False)
        monkeypatch.setattr(
            shared_utils.socket, 'socket', type('Probe', (_ProbeSocket,), {'refused': refused}))

    def test_this_platforms_options_are_all_ones_it_accepts(self):
        options = shared_utils._keepalive_options()
        assert options[0] == self.FLOOR
        named = [n for n in ('TCP_KEEPINTVL', 'TCP_KEEPCNT') if hasattr(socket, n)]
        idle = hasattr(socket, 'TCP_KEEPIDLE') or hasattr(socket, 'TCP_KEEPALIVE')
        assert len(options) == 1 + len(named) + int(idle)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            for option in options:
                sock.setsockopt(*option)

    def test_linux_and_windows_names(self, monkeypatch):
        self._platform(monkeypatch, TCP_KEEPIDLE=4, TCP_KEEPINTVL=5, TCP_KEEPCNT=6)
        tcp = socket.IPPROTO_TCP
        assert shared_utils._keepalive_options() == [self.FLOOR, (tcp, 4, 30), (tcp, 5, 5), (tcp, 6, 3)]

    def test_macos_names_the_idle_option_tcp_keepalive(self, monkeypatch):
        self._platform(monkeypatch, TCP_KEEPALIVE=0x10, TCP_KEEPINTVL=0x101, TCP_KEEPCNT=0x102)
        tcp = socket.IPPROTO_TCP
        assert shared_utils._keepalive_options() == [
            self.FLOOR, (tcp, 0x10, 30), (tcp, 0x101, 5), (tcp, 0x102, 3)]

    def test_a_platform_with_none_of_them_keeps_so_keepalive(self, monkeypatch):
        self._platform(monkeypatch)
        assert shared_utils._keepalive_options() == [self.FLOOR]

    def test_an_option_the_os_refuses_is_left_out(self, monkeypatch):
        # the constant is the python build's, the answer is the os's: urllib3
        # would fail every connection on an option the os turns down
        self._platform(monkeypatch, refused=(4,), TCP_KEEPIDLE=4, TCP_KEEPINTVL=5, TCP_KEEPCNT=6)
        tcp = socket.IPPROTO_TCP
        assert shared_utils._keepalive_options() == [self.FLOOR, (tcp, 5, 5), (tcp, 6, 3)]

    def test_no_socket_to_try_them_on_keeps_so_keepalive(self, monkeypatch):
        monkeypatch.setattr(shared_utils.socket, 'socket', MagicMock(side_effect=OSError('no sockets')))
        assert shared_utils._keepalive_options() == [self.FLOOR]

    def test_the_session_hands_them_to_every_pool(self, monkeypatch):
        monkeypatch.setattr(shared_utils, '_api_session', None)
        session = shared_utils._get_api_session()
        try:
            for url in ('https://dev.owlette.app/api', 'http://127.0.0.1:3000/api'):
                adapter = session.get_adapter(url)
                options = adapter.poolmanager.connection_pool_kw['socket_options']
                assert self.FLOOR in options
                # urllib3's own default stays
                assert (socket.IPPROTO_TCP, socket.TCP_NODELAY, 1) in options
                proxied = adapter.proxy_manager_for('http://127.0.0.1:3128')
                assert self.FLOOR in proxied.connection_pool_kw['socket_options']
        finally:
            session.close()

    def test_a_real_connection_carries_them(self, monkeypatch):
        # against the installed requests and urllib3: the hook is theirs, and a
        # release that stopped honouring it would pass every test above
        import http.server

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def do_GET(self):
                self.send_response(200)
                self.send_header('Content-Length', '2')
                self.end_headers()
                self.wfile.write(b'ok')

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        monkeypatch.setattr(shared_utils, '_api_session', None)
        session = shared_utils._get_api_session()
        session.trust_env = False
        url = f'http://127.0.0.1:{server.server_address[1]}/'
        try:
            assert session.get(url, timeout=5).text == 'ok'
            pools = session.get_adapter(url).poolmanager.pools
            (key,) = pools.keys()
            kept = pools[key].pool.get_nowait()
            try:
                assert kept.sock.getsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE)
                for option in shared_utils._keepalive_options()[1:]:
                    level, name, value = option
                    assert kept.sock.getsockopt(level, name) == value
            finally:
                kept.close()
        finally:
            session.close()
            server.shutdown()
            server.server_close()

    def test_requirements_pins_urllib3_directly(self):
        # shared_utils imports it and uses its socket_options hook: left to
        # requests' range, pip picks whatever the rest of the tree allows
        requirements = (
            Path(__file__).resolve().parents[2] / 'requirements.txt'
        ).read_text(encoding='utf-8')
        assert re.search(r'^urllib3==\d', requirements, re.MULTILINE)


class TestRotateLogIfOversized:
    """
    guards the installer's /LOG file, which Inno Setup appends to forever and
    which cleanup_old_logs never ages out (each update refreshes its mtime).
    """

    def test_small_log_is_left_alone(self, tmp_path):
        log = tmp_path / 'installer_update.log'
        log.write_bytes(b'x' * 100)

        assert shared_utils.rotate_log_if_oversized(str(log), max_bytes=1024) is False
        assert log.read_bytes() == b'x' * 100
        assert not (tmp_path / 'installer_update.log.1').exists()

    def test_oversized_log_is_rotated_once(self, tmp_path):
        log = tmp_path / 'installer_update.log'
        log.write_bytes(b'x' * 4096)

        assert shared_utils.rotate_log_if_oversized(str(log), max_bytes=1024) is True
        assert not log.exists()  # next writer starts from empty
        assert (tmp_path / 'installer_update.log.1').read_bytes() == b'x' * 4096

    def test_rotation_keeps_exactly_one_generation(self, tmp_path):
        """a second rotation replaces .1 — no growing .1/.2/.3 chain."""
        log = tmp_path / 'installer_update.log'
        rotated = tmp_path / 'installer_update.log.1'

        log.write_bytes(b'first' * 1000)
        shared_utils.rotate_log_if_oversized(str(log), max_bytes=1024)
        log.write_bytes(b'second' * 1000)
        shared_utils.rotate_log_if_oversized(str(log), max_bytes=1024)

        assert rotated.read_bytes() == b'second' * 1000
        assert not (tmp_path / 'installer_update.log.2').exists()

    def test_missing_log_is_not_an_error(self, tmp_path):
        assert shared_utils.rotate_log_if_oversized(
            str(tmp_path / 'never-written.log')
        ) is False

    def test_failure_never_raises(self, tmp_path, monkeypatch):
        """an update must not fail because its log could not be rotated."""
        log = tmp_path / 'installer_update.log'
        log.write_bytes(b'x' * 4096)

        def _boom(*a, **kw):
            raise OSError('file locked by the installer')

        monkeypatch.setattr(shared_utils.os, 'replace', _boom)
        assert shared_utils.rotate_log_if_oversized(str(log), max_bytes=1024) is False
        assert log.exists()


class TestPerOsProcessHelpers:
    """The two helpers whose answer is a different thing on each OS."""

    @pytest.mark.skipif(
        sys.platform == 'win32', reason='Windows posts WM_CLOSE to the windows first')
    def test_a_posix_terminate_never_reaches_the_window_branch(self):
        """There is no WM_CLOSE analogue off Windows, and win32gui is imported
        inside that branch — so reaching it at all would be an ImportError
        rather than a slow path. POSIX is terminate -> wait -> kill.
        """
        child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
        try:
            assert shared_utils.graceful_terminate(child.pid, timeout=1) is True
            assert child.wait(10) is not None
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(10)

    @pytest.mark.skipif(
        sys.platform == 'win32', reason='the Windows arm resolves from the install root')
    def test_the_posix_interpreter_comes_from_the_package_prefix(
            self, tmp_path, monkeypatch):
        """The POSIX payloads install to a fixed prefix, so the interpreter is
        the package's own and never whichever python happens to be running."""
        packaged = tmp_path / 'python3'
        packaged.write_text('', encoding='utf-8')
        monkeypatch.setitem(
            shared_utils._POSIX_PYTHON_PATHS, sys.platform, str(packaged))

        assert shared_utils.get_python_exe_path() == str(packaged)

        packaged.unlink()
        with pytest.raises(FileNotFoundError, match='python3'):
            shared_utils.get_python_exe_path()


class TestIdentityPathNormalisation:
    """The spelling an identity record stores, and what a match compares.

    One normaliser, and it is platform-aware: the Windows fold is the whole of
    what it was, and on POSIX the path is the one the kernel reports.
    """

    @pytest.mark.windows(reason='the fold is the Windows comparison')
    def test_windows_folds_separators_and_case(self):
        assert shared_utils.normalize_exe_path(
            'C:/Program Files/Owlette/Show.EXE'
        ) == 'c:\\program files\\owlette\\show.exe'

    @pytest.mark.skipif(
        sys.platform == 'win32', reason='POSIX paths are what is stored here')
    def test_a_posix_record_stores_the_path_the_kernel_reports(self):
        """Every Linux row stored the path backslash-separated and folded —
        harmless to the matcher, which mangled both sides equally, and wrong
        for everything else that reads the record."""
        child = _sleeping_child()
        try:
            record = shared_utils.read_process_identity(child.pid)
            live_exe = psutil.Process(child.pid).exe()
        finally:
            _stop(child)

        assert record['exe'] == live_exe
        assert '\\' not in record['exe']

    @pytest.mark.skipif(
        sys.platform == 'win32', reason='POSIX paths are what is stored here')
    def test_a_recorded_row_still_matches_after_a_restart(self, tmp_path, monkeypatch):
        """What recovery has once `last_started` is empty: the row one run
        wrote, read back by the next and held to the live process."""
        monkeypatch.setattr(
            shared_utils, 'RESULT_FILE_PATH', str(tmp_path / 'app_states.json'))
        child = _sleeping_child()
        try:
            identity = shared_utils.read_process_identity(child.pid)
            shared_utils.update_process_status_in_json(
                child.pid, 'LAUNCHING', process_id='kiosk',
                extra={'create_time': identity['create_time'],
                       'exe': identity['exe']})

            row = shared_utils.read_json_from_file(
                shared_utils.RESULT_FILE_PATH)[str(child.pid)]

            assert shared_utils.identity_matches(
                {'pid': child.pid, 'create_time': row['create_time'],
                 'exe': row['exe']},
                child.pid) is True
        finally:
            _stop(child)

    @pytest.mark.skipif(
        sys.platform == 'win32',
        reason='the Windows ladder is pinned by test_process_lookup')
    def test_the_lookup_compares_the_path_the_kernel_reports(
            self, private_executable):
        """The third comparison of a configured path against a live image, and
        the one that folded on every platform: `/usr/bin/app` became
        `\\usr\\bin\\app`, whose basename is the whole string, so neither the
        full match nor the basename match could ever be true and every tier
        below it — adoption, kill, restart — was unreachable on Linux.
        """
        exe = private_executable('kiosk-app')
        child = subprocess.Popen([str(exe), '30'])
        try:
            found = shared_utils.find_running_process_by_exe(str(exe))
            strict = shared_utils.find_running_process_by_exe(
                str(exe), strict=True)
        finally:
            _stop(child)

        assert found == child.pid
        assert strict == child.pid

    @pytest.mark.skipif(
        sys.platform == 'win32', reason='Windows paths are case-insensitive')
    def test_two_paths_that_differ_only_in_case_are_two_files(self):
        """/usr/bin/Foo and /usr/bin/foo are different executables off Windows,
        so folding the case let a record describing one match the other."""
        child = _sleeping_child()
        try:
            record = shared_utils.read_process_identity(child.pid)
            shouted = record['exe'].upper()
            assert shouted != record['exe']

            assert shared_utils.identity_matches(
                {**record, 'exe': shouted}, child.pid) is False
        finally:
            _stop(child)


@pytest.mark.skipif(
    sys.platform == 'win32', reason='an application bundle is a macOS layout')
class TestApplicationBundles:
    """A configured macOS application bundle is the binary inside it.

    The kernel runs `Contents/MacOS/<CFBundleExecutable>` and psutil reports
    that path, so a bundle path compared as given matched no live process:
    adoption launched a duplicate, a kill found nothing, and a launch refused
    the directory as an executable that does not exist.
    """

    @pytest.fixture(autouse=True)
    def _on_macos(self, monkeypatch):
        # Resolution is plain file reading, so every POSIX leg holds it to the
        # same rules rather than the Mac alone.
        monkeypatch.setattr(shared_utils, '_IS_MACOS', True)

    @staticmethod
    def _bundle(root, info, executable='Kiosk', fmt=plistlib.FMT_XML):
        bundle = root / 'Kiosk.app'
        macos = bundle / 'Contents' / 'MacOS'
        macos.mkdir(parents=True)
        (macos / executable).write_bytes(b'')
        (bundle / 'Contents' / 'Info.plist').write_bytes(plistlib.dumps(info, fmt=fmt))
        return bundle

    @pytest.mark.parametrize('fmt', [plistlib.FMT_XML, plistlib.FMT_BINARY])
    def test_a_bundle_is_the_binary_its_info_plist_names(self, tmp_path, fmt):
        bundle = self._bundle(
            tmp_path, {'CFBundleExecutable': 'KioskBinary'}, 'KioskBinary', fmt)
        inner = str(bundle / 'Contents' / 'MacOS' / 'KioskBinary')

        assert shared_utils.resolve_exec_target(str(bundle)) == inner
        assert shared_utils.resolve_exec_target(f'{bundle}/') == inner

    def test_anything_that_is_not_a_bundle_is_returned_as_given(
            self, tmp_path, monkeypatch):
        bundle = self._bundle(tmp_path, {'CFBundleExecutable': 'Kiosk'})

        assert shared_utils.resolve_exec_target('/usr/bin/true') == '/usr/bin/true'
        assert shared_utils.resolve_exec_target(None) == ''

        # The negative control: off macOS a directory named .app is a directory.
        monkeypatch.setattr(shared_utils, '_IS_MACOS', False)
        assert shared_utils.resolve_exec_target(str(bundle)) == str(bundle)

    @pytest.mark.parametrize('executable', ['../../../bin/sh', '..', '', 'MacOS/Kiosk', 7])
    def test_a_name_that_is_not_a_file_of_the_bundle_does_not_resolve(
            self, tmp_path, executable):
        """Info.plist is the bundle writer's to fill in, and a name that
        climbs out of Contents/MacOS would launch whatever it reaches."""
        bundle = self._bundle(tmp_path, {'CFBundleExecutable': executable})

        assert shared_utils.resolve_exec_target(str(bundle)) == str(bundle)

    def test_a_bundle_whose_info_plist_is_missing_or_broken_does_not_resolve(
            self, tmp_path):
        bundle = self._bundle(tmp_path, {'CFBundleName': 'Kiosk'})
        assert shared_utils.resolve_exec_target(str(bundle)) == str(bundle)

        (bundle / 'Contents' / 'Info.plist').write_bytes(b'<plist><dict><key>')
        assert shared_utils.resolve_exec_target(str(bundle)) == str(bundle)

        (bundle / 'Contents' / 'Info.plist').unlink()
        assert shared_utils.resolve_exec_target(str(bundle)) == str(bundle)

    def test_nothing_below_the_bundle_is_followed_through_a_link(self, tmp_path):
        outside = tmp_path / 'outside'
        outside.mkdir()
        (outside / 'Kiosk').write_bytes(b'')
        (outside / 'Info.plist').write_bytes(
            plistlib.dumps({'CFBundleExecutable': 'Kiosk'}))

        linked_macos = tmp_path / 'one' / 'Kiosk.app' / 'Contents'
        linked_macos.mkdir(parents=True)
        (linked_macos / 'Info.plist').write_bytes(
            plistlib.dumps({'CFBundleExecutable': 'Kiosk'}))
        (linked_macos / 'MacOS').symlink_to(outside)

        linked_binary = self._bundle(tmp_path, {'CFBundleExecutable': 'Kiosk'})
        (linked_binary / 'Contents' / 'MacOS' / 'Kiosk').unlink()
        (linked_binary / 'Contents' / 'MacOS' / 'Kiosk').symlink_to(outside / 'Kiosk')

        linked_plist = tmp_path / 'two' / 'Kiosk.app'
        (linked_plist / 'Contents' / 'MacOS').mkdir(parents=True)
        (linked_plist / 'Contents' / 'MacOS' / 'Kiosk').write_bytes(b'')
        (linked_plist / 'Contents' / 'Info.plist').symlink_to(outside / 'Info.plist')

        for bundle in (linked_macos.parent, linked_binary, linked_plist):
            assert shared_utils.resolve_exec_target(str(bundle)) == str(bundle)

    def test_a_managed_bundle_is_opened_through_launch_services(self, tmp_path):
        """Exec'ing the binary inside a bundle from a launchd job had macOS
        kill its own applications outright (a launch constraint admits Launch
        Services alone) and left any other without the activation and
        document handling an application launch gets. The bundle is opened as
        Finder opens it, and the binary is the image the launch then finds."""
        from osadapter import posix

        bundle = self._bundle(tmp_path, {'CFBundleExecutable': 'Kiosk'})
        binary = str(bundle / 'Contents' / 'MacOS' / 'Kiosk')
        document = tmp_path / 'show plan.toe'
        document.write_bytes(b'')

        assert posix._managed_command({'exe_path': str(bundle)}) == (
            ['/usr/bin/open', '-a', str(bundle)], binary)
        # one file is a document to open, never split on its spaces.
        assert posix._managed_command(
            {'exe_path': str(bundle), 'file_path': str(document)}
        ) == (['/usr/bin/open', '-a', str(bundle), str(document)], binary)
        assert posix._managed_command(
            {'exe_path': f'{bundle}/', 'file_path': '--fullscreen --display 2'}
        ) == (['/usr/bin/open', '-a', str(bundle), '--args', '--fullscreen', '--display', '2'],
              binary)

        # The negative control: a bundle naming no binary of its own is still
        # refused, and never opened.
        (bundle / 'Contents' / 'MacOS' / 'Kiosk').unlink()
        with pytest.raises(FileNotFoundError):
            posix._managed_command({'exe_path': str(bundle)})

    def test_a_target_that_is_no_bundle_is_its_own_command(self, tmp_path):
        """Scripts and plain binaries are exec'd as they always were: the
        process the spawn reports is the program."""
        from osadapter import posix

        program = tmp_path / 'player'
        program.write_bytes(b'')

        assert posix._managed_command(
            {'exe_path': str(program), 'file_path': '--fullscreen'}
        ) == ([str(program), '--fullscreen'], None)

    def test_a_running_bundle_is_found_by_the_path_the_operator_configured(
            self, tmp_path, monkeypatch, private_executable):
        bundle = tmp_path / 'Kiosk.app'
        (bundle / 'Contents' / 'MacOS').mkdir(parents=True)
        (bundle / 'Contents' / 'Info.plist').write_bytes(
            plistlib.dumps({'CFBundleExecutable': 'Kiosk'}))
        inner = private_executable('Kiosk').rename(
            bundle / 'Contents' / 'MacOS' / 'Kiosk')
        child = subprocess.Popen([str(inner), '30'])
        try:
            found = shared_utils.find_running_process_by_exe(str(bundle), strict=True)
            monkeypatch.setattr(shared_utils, '_IS_MACOS', False)
            unresolved = shared_utils.find_running_process_by_exe(
                str(bundle), strict=True)
        finally:
            _stop(child)

        assert found == child.pid
        # The negative control: the bundle path as given names no live image.
        assert unresolved is None


class TestAppStateWrites:
    """What reaches tmp/app_states.json, and what no longer does.

    The five-second loop stamps RUNNING on every running managed process on
    every tick, so a machine whose processes are all up rewrote the same
    bytes ~17,000 times a day — measured on the Ubuntu kiosk, mtime advancing
    every five seconds against an md5-identical file. Nothing reads this
    file's mtime: the desktop app watches the directory for the atomic
    replace and re-reads the content, and the agent's own readers read the
    content too.
    """

    def test_an_unchanged_row_is_not_written_again(self, tmp_path, monkeypatch):
        states = tmp_path / 'app_states.json'
        monkeypatch.setattr(shared_utils, 'RESULT_FILE_PATH', str(states))
        shared_utils.update_process_status_in_json(
            4242, 'RUNNING', process_id='kiosk')

        written = []
        real_write = shared_utils.write_json_to_file

        def _write(data, file_path, **kwargs):
            written.append(file_path)
            return real_write(data, file_path, **kwargs)

        monkeypatch.setattr(shared_utils, 'write_json_to_file', _write)
        for _ in range(3):
            shared_utils.update_process_status_in_json(
                4242, 'RUNNING', process_id='kiosk')

        # The negative control: every one of those three rewrote the file.
        assert written == []
        assert json.loads(states.read_text(encoding='utf-8')) == {
            '4242': {'status': 'RUNNING', 'id': 'kiosk'}}

    def test_a_row_that_changes_is_written(self, tmp_path, monkeypatch):
        """The half that must not be skipped: a status, an id or a row extra
        the file does not already carry is the whole point of the write."""
        states = tmp_path / 'app_states.json'
        monkeypatch.setattr(shared_utils, 'RESULT_FILE_PATH', str(states))

        shared_utils.update_process_status_in_json(
            4242, 'LAUNCHING', process_id='kiosk')
        shared_utils.update_process_status_in_json(4242, 'RUNNING')
        shared_utils.update_process_status_in_json(
            4242, 'RUNNING', extra={'exe': '/usr/bin/kiosk'})
        shared_utils.update_process_status_in_json(4343, 'LAUNCHING')

        assert json.loads(states.read_text(encoding='utf-8')) == {
            '4242': {'status': 'RUNNING', 'id': 'kiosk', 'exe': '/usr/bin/kiosk'},
            '4343': {'status': 'LAUNCHING'},
        }


def _sleeping_child():
    # wait for the interpreter to say it is up before handing the pid back:
    # the macos framework python's bin/python3.11 is a stub that re-execs
    # Python.app's binary, so an identity read taken during that window
    # records the stub as `exe` and the live read after it disagrees.
    child = subprocess.Popen(
        [sys.executable, '-c',
         'import time; print("up", flush=True); time.sleep(30)'],
        stdout=subprocess.PIPE)
    child.stdout.readline()
    return child


def _stop(child):
    child.terminate()
    child.wait(10)
    if child.stdout is not None:
        child.stdout.close()
# windows-only: the lock under test is a handle opened without delete sharing,
# which has no posix analogue; the class body imports win32file.
@pytest.mark.windows(reason='delete-sharing locks are windows semantics')
class TestWriteJsonToFileLocks:
    """A target held open without delete sharing cannot be replaced. A
    single-attempt caller (the service's 5-second status write) tries again on
    its own next tick, so that lock is debug; a multi-attempt call still
    reports it at error once its retries run out."""

    @staticmethod
    def _hold(path):
        import win32file
        return win32file.CreateFile(
            str(path), win32file.GENERIC_READ,
            win32file.FILE_SHARE_READ | win32file.FILE_SHARE_WRITE,
            None, win32file.OPEN_EXISTING, 0, None)

    @staticmethod
    def _lock_records(caplog):
        return [r for r in caplog.records if 'ile locked' in r.getMessage()]

    def test_a_single_attempt_lock_logs_debug_and_never_error(
            self, tmp_path, monkeypatch, caplog):
        import logging
        target = tmp_path / 'service_status.json'
        target.write_text('{}')
        sleeps = []
        monkeypatch.setattr(shared_utils.time, 'sleep', sleeps.append)

        held = self._hold(target)
        try:
            with caplog.at_level(logging.DEBUG):
                shared_utils.write_json_to_file({'a': 1}, str(target), max_retries=1)
        finally:
            held.Close()

        assert [r.levelno for r in self._lock_records(caplog)] == [logging.DEBUG]
        assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
        assert sleeps == []
        assert json.loads(target.read_text()) == {}
        assert not (tmp_path / 'service_status.json.tmp').exists()

    def test_a_multi_attempt_lock_still_logs_error_after_the_last_retry(
            self, tmp_path, monkeypatch, caplog):
        import logging
        target = tmp_path / 'app_states.json'
        target.write_text('{}')
        sleeps = []
        monkeypatch.setattr(shared_utils.time, 'sleep', sleeps.append)

        held = self._hold(target)
        try:
            with caplog.at_level(logging.DEBUG):
                shared_utils.write_json_to_file({'a': 1}, str(target))
        finally:
            held.Close()

        assert [r.levelno for r in self._lock_records(caplog)] == [
            logging.WARNING, logging.WARNING, logging.ERROR]
        assert sleeps == [0.1, 0.2]
        assert json.loads(target.read_text()) == {}
