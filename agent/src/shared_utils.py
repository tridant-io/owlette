import os
import errno
import stat
import json
import functools
import logging
from logging.handlers import RotatingFileHandler
import socket
from packaging import version
import psutil
import platform
import re
import subprocess
import sys
import threading
from collections import namedtuple
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
import time
from urllib.parse import quote

import osadapter
import acl_hardening
# these live in agent_basics, which costs nothing to import, for the script
# that must answer before this module could load; they keep their names here
from agent_basics import _without_trailing_slash, api_base_url, get_app_version, is_owlette_api_base

# GLOBAL VARS

APP_VERSION = get_app_version()
CONFIG_VERSION = '1.7.0'  # Added temperature.enabled (PawnIO migration)
SERVICE_NAME = 'OwletteService'


# OS
_IS_WINDOWS = sys.platform == 'win32'
# The two POSIX arms answer the shelling metric probes differently: macOS has
# no /proc and no iproute2, and its ping counts -W in milliseconds.
_IS_MACOS = sys.platform == 'darwin'

# Windows' "no console flash" flag, and nothing at all where there are no
# console windows to flash: every creationflags site in this module passes it,
# so it has to be spellable on all three platforms.
_NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)

json_lock = threading.Lock()

# Cross-process mutex for JSON file access (service + desktop app coordination)
_json_file_mutex = None

_JSON_MUTEX_NAME = "Global\\OwletteJsonFileMutex"

# Explicit DACL required. A LocalSystem-created object with a NULL descriptor is
# reachable by SYSTEM/Administrators only, so everyone else got ACCESS_DENIED on
# both CreateMutex and OpenMutex and _CrossProcessLock silently became a no-op
# (measured 2026-08-12). Whoever creates the object sets its DACL for life.
# Authenticated Users get SYNCHRONIZE|MUTEX_MODIFY_STATE and nothing more — no
# WRITE_DAC, so a user process cannot re-permission it.
_JSON_MUTEX_SDDL = "D:(A;;0x1F0001;;;SY)(A;;0x1F0001;;;BA)(A;;0x100001;;;AU)"

# The two rights the descriptor above hands to ordinary users.
_MUTEX_OPEN_ACCESS = 0x00100000 | 0x0001  # SYNCHRONIZE | MUTEX_MODIFY_STATE

# The POSIX half of the same lock: flock(2) on one file in the data root, which
# is the identity desktop/src-tauri/src/json_io.rs takes there. The installer
# pre-creates it; created here 0660 when it has not, because the daemon runs at
# umask 022 and a 0640 lock file is one the desktop app — the console user,
# reaching it through the group — cannot take.
JSON_LOCK_FILE = 'tmp/json.lock'
_JSON_LOCK_MODE = 0o660
_JSON_LOCK_RETRY_SECONDS = 0.01


def _get_json_file_mutex():
    """Get or create the Windows named mutex for cross-process JSON file locking.

    Created with an explicit descriptor (_JSON_MUTEX_SDDL) so whichever process
    wins the race leaves the object reachable by everyone else. CreateMutex asks
    for MUTEX_ALL_ACCESS, which that descriptor withholds from ordinary users, so
    a non-elevated process falls through to OpenMutex. The desktop host does the
    same (desktop/src-tauri/src/json_io.rs::json_mutex).
    """
    global _json_file_mutex
    if _json_file_mutex is None:
        try:
            import win32event
            import win32security

            attributes = win32security.SECURITY_ATTRIBUTES()
            attributes.SECURITY_DESCRIPTOR = (
                win32security.ConvertStringSecurityDescriptorToSecurityDescriptor(
                    _JSON_MUTEX_SDDL, win32security.SDDL_REVISION_1
                )
            )
            _json_file_mutex = win32event.CreateMutex(attributes, False, _JSON_MUTEX_NAME)
        except Exception as create_error:
            try:
                import win32event
                _json_file_mutex = win32event.OpenMutex(
                    _MUTEX_OPEN_ACCESS, False, _JSON_MUTEX_NAME
                )
            except Exception as open_error:
                # Both refused: proceed unlocked. Writes are atomic (temp file
                # + os.replace), so worst case is a lost update, not a torn file.
                logging.debug(
                    f"Cross-process JSON mutex unavailable "
                    f"(create: {create_error}; open: {open_error}) — proceeding unlocked"
                )
                _json_file_mutex = False  # Fallback: skip cross-process locking
    return _json_file_mutex


def _open_json_lock_file():
    """A descriptor on the lock file, creating it at _JSON_LOCK_MODE if needed.

    The mode is set explicitly rather than left to the creating process's umask,
    which would otherwise decide whether the other writer can take the lock at
    all.
    """
    path = get_data_path(JSON_LOCK_FILE)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    try:
        fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_EXCL, _JSON_LOCK_MODE)
    except FileExistsError:
        return _open_existing_lock_file(path)
    os.fchmod(fd, _JSON_LOCK_MODE)
    return fd


def _open_existing_lock_file(path):
    """A descriptor on the lock file that is already there — the file itself.

    `tmp/` is group-writable by design, so the entry can have been swapped for a
    link to something the daemon must not open; refusing it costs the lock and
    never more than a lost update, which is what proceeding unlocked already
    risks.
    """
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    if stat.S_ISREG(os.fstat(fd).st_mode):
        return fd
    os.close(fd)
    raise OSError(errno.EINVAL, 'not a regular file', path)


class _CrossProcessLock:
    """Context manager for the cross-process JSON lock the desktop app takes for
    the same writes: a Windows named mutex, and flock(2) on POSIX.

    A lock that cannot be taken — refused outright, or still held when the
    timeout runs out — proceeds unlocked rather than failing the write. Writes
    are atomic (temp file + os.replace), so the worst case is a lost update and
    never a torn file.
    """
    def __init__(self, timeout_ms=2000):
        self.timeout_ms = timeout_ms
        self.mutex = _get_json_file_mutex() if _IS_WINDOWS else None
        self.fd = None
        self.acquired = False

    def __enter__(self):
        if _IS_WINDOWS:
            self._take_mutex()
        else:
            self._take_flock()
        return self

    def __exit__(self, *args):
        if _IS_WINDOWS:
            self._release_mutex()
        else:
            self._release_flock()

    def _take_mutex(self):
        if not self.mutex:
            return
        try:
            import win32event
            result = win32event.WaitForSingleObject(self.mutex, self.timeout_ms)
            self.acquired = result in (win32event.WAIT_OBJECT_0, win32event.WAIT_ABANDONED)
        except Exception:
            pass

    def _release_mutex(self):
        if not (self.acquired and self.mutex):
            return
        try:
            import win32event
            win32event.ReleaseMutex(self.mutex)
        except Exception:
            pass
        self.acquired = False

    def _take_flock(self):
        import fcntl

        try:
            self.fd = _open_json_lock_file()
        except OSError as e:
            logging.debug(
                f"Cross-process JSON lock unavailable ({e}) — proceeding unlocked"
            )
            return
        # LOCK_NB and retry rather than a blocking LOCK_EX: flock(2) has no
        # timeout of its own, and a writer that died holding the lock would
        # otherwise stall every later write for good.
        deadline = time.monotonic() + self.timeout_ms / 1000.0
        while True:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.acquired = True
                return
            except OSError:
                if time.monotonic() >= deadline:
                    logging.debug(
                        f"Cross-process JSON lock still held after "
                        f"{self.timeout_ms} ms — proceeding unlocked"
                    )
                    return
                time.sleep(_JSON_LOCK_RETRY_SECONDS)

    def _release_flock(self):
        if self.fd is None:
            return
        if self.acquired:
            try:
                import fcntl
                fcntl.flock(self.fd, fcntl.LOCK_UN)
            except OSError as e:
                logging.debug(f"Cross-process JSON lock release failed: {e}")
            self.acquired = False
        try:
            os.close(self.fd)
        except OSError:
            pass
        self.fd = None

def get_hostname():
    """This machine's name. On macOS the kernel hostname is whatever the
    network hands out — a router answers `Mac.localdomain` to every Mac, so two
    of them paired onto one machine doc — and LocalHostName is the name the Mac
    keeps unique on its LAN."""
    if _IS_MACOS:
        try:
            name = subprocess.check_output(
                ['scutil', '--get', 'LocalHostName'], text=True, timeout=5
            ).strip()
            if name:
                return name
        except (OSError, subprocess.SubprocessError) as e:
            logging.debug(f"scutil LocalHostName failed: {e}")
    return socket.gethostname()

# `(osFamily, arch)` the way the fleet spells them: the machine document's
# fields, the cortex CLI's pin id and the installer artefact's family all key on
# this pair, so the normalisation for the wire lives here. An unrecognised value
# travels verbatim rather than being forced into a wrong bucket.
# `destination_allowlist._os_family()` is the deliberate second reader: a
# security gate buckets an unknown platform into 'linux' rather than leaving it
# unmatched, and stays injectable so its POSIX arms drive from any host.
_OS_FAMILIES = {'win32': 'windows', 'darwin': 'macos', 'linux': 'linux'}
# Keyed case-folded: Windows reports PROCESSOR_ARCHITECTURE verbatim ('AMD64',
# 'ARM64'), POSIX reports uname's spelling ('x86_64', 'aarch64').
_ARCHITECTURES = {'amd64': 'x64', 'x86_64': 'x64', 'arm64': 'arm64', 'aarch64': 'arm64'}

_unrecognised_platform_logged = set()


def _log_unrecognised_platform(source, value):
    """Once per process — the platform is a constant for the life of it."""
    if (source, value) in _unrecognised_platform_logged:
        return
    _unrecognised_platform_logged.add((source, value))
    logging.warning(f"Unrecognized {source} '{value}' — reporting it verbatim")


def get_os_family_arch():
    """This machine as ('windows'|'macos'|'linux', 'x64'|'arm64')."""
    raw_family, raw_arch = sys.platform, platform.machine()

    family = _OS_FAMILIES.get(raw_family)
    if family is None:
        _log_unrecognised_platform('sys.platform', raw_family)
        family = raw_family

    arch = _ARCHITECTURES.get(raw_arch.lower())
    if arch is None:
        _log_unrecognised_platform('platform.machine()', raw_arch)
        arch = raw_arch

    return family, arch


def agent_user_agent(machine_id):
    """The User-Agent the agent sends to the owlette API. The machine id is
    percent-encoded: http.client sends header values as latin-1, and an id
    may hold any letter, mark or digit."""
    return f'Owlette-Agent/{APP_VERSION} ({get_os_family_arch()[0]}; {quote(machine_id, safe="")})'


# ProductName still reads 'Windows 10 …' on Windows 11 — Microsoft never
# updated the registry value — and the build number is what actually separates
# the two.
_WINDOWS_11_MIN_BUILD = 22000

# Read rather than imported from `platform` so the unit tests can point it at a
# fixture: every POSIX distribution publishes PRETTY_NAME here.
_OS_RELEASE_PATH = '/etc/os-release'

_os_version_string = None


def get_os_version_string():
    """This machine's OS the way an operator names it — 'Windows 11 Pro 24H2',
    'Ubuntu 24.04.5 LTS', 'macOS 15.6'.

    Published on the machine document as `osVersion`, where it is prose for a
    dashboard subtitle rather than a parseable version. Computed once for the
    life of the process: the platform cannot change under a running agent, and
    the Windows arm reads the registry on the path the heartbeat walks every
    tick.
    """
    global _os_version_string
    if _os_version_string is None:
        _os_version_string = _build_os_version_string()
    return _os_version_string


def _build_os_version_string():
    """One arm per platform, each falling back to `platform`'s own spelling
    rather than to an empty field."""
    if _IS_WINDOWS:
        product, display, _build = _windows_version_parts()
        if product:
            return f"{product} {display}".strip()
        # The edition and the 24H2-style release live in the registry alone;
        # platform.version() at least carries the build.
        return f"Windows {platform.version()}".strip()

    if _IS_MACOS:
        release = platform.mac_ver()[0]
        if release:
            return f"macOS {release}"
        return f"{platform.system()} {platform.release()}".strip()

    return (_read_os_release_pretty_name()
            or f"{platform.system()} {platform.release()}".strip())


def _read_os_release_pretty_name():
    """PRETTY_NAME from /etc/os-release, '' when the file or the key is absent.

    The format quotes any value with spaces, so Ubuntu arrives as
    `PRETTY_NAME="Ubuntu 24.04.5 LTS"`.
    """
    try:
        with open(_OS_RELEASE_PATH, 'r', encoding='utf-8', errors='replace') as f:
            for line in f:
                key, sep, value = line.partition('=')
                if sep and key.strip() == 'PRETTY_NAME':
                    return value.strip().strip('"\'')
    except OSError:
        return ''
    return ''


def _windows_version_parts():
    """(edition, release, build) from the registry, e.g. ('Windows 11 Pro',
    '24H2', '26100'). ('', '', '') when the edition cannot be read.

    Each value is read on its own. Windows 10 1809/LTSC 2019 and Server
    2016/2019 — machines this fleet still runs — publish no `DisplayVersion`
    and name the release `ReleaseId` instead, and one absent value must not
    cost the edition, which is the half an operator actually reads.
    """
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                            r'SOFTWARE\Microsoft\Windows NT\CurrentVersion') as key:
            product = _windows_registry_string(key, 'ProductName')
            display = (_windows_registry_string(key, 'DisplayVersion')
                       or _windows_registry_string(key, 'ReleaseId'))
            build = _windows_registry_string(key, 'CurrentBuildNumber')
    except Exception:
        return '', '', ''

    if not product:
        return '', '', ''

    return _windows_edition_for_build(product, build), display, build


def _windows_registry_string(key, name):
    """One value of an open key as text, '' when that name is absent."""
    import winreg
    try:
        return str(winreg.QueryValueEx(key, name)[0]).strip()
    except OSError:
        return ''


def _windows_edition_for_build(product, build):
    """'Windows 10 Pro' on build 22000 or newer is a Windows 11 edition."""
    try:
        is_eleven = int(build) >= _WINDOWS_11_MIN_BUILD
    except (TypeError, ValueError):
        return product
    if is_eleven and product.startswith('Windows 10'):
        return 'Windows 11' + product[len('Windows 10'):]
    return product


MACHINE_ID_FILE = 'config/machine_id'
MACHINE_ID_READ_ATTEMPTS = 3
MACHINE_ID_READ_BACKOFF = 0.1

_machine_id = None
_machine_id_lock = threading.Lock()


def get_machine_id():
    """The identity this machine is known by — its Firestore document id.

    Persisted at config/machine_id and seeded from the hostname the first time
    it is read, so a machine that is already registered keeps the document it
    has and is stable afterwards: a rename, or a DHCP-driven change to a macOS
    `Name.local`, no longer forks the document or bricks the token store.

    Only a persisted identity is cached. A file that exists but could not be
    read yields the hostname for that call alone, so a scanner holding it open
    for a few seconds cannot pin the process to an identity the machine's token
    does not cover. A token in a store only root can write outranks the file, which
    off Windows sits in a directory the console user can write.
    """
    global _machine_id
    issued = _issued_claims().get('machine_id')
    if issued:
        return issued

    if _machine_id is not None:
        return _machine_id

    with _machine_id_lock:
        if _machine_id is not None:
            return _machine_id

        machine_id, persisted = _read_or_seed_machine_id()
        if persisted:
            _machine_id = machine_id
        return machine_id


def retire_machine_id():
    """Move config/machine_id aside so the next pairing seeds a fresh identity.

    The identity belongs to the document a leave deletes. Renamed to
    `machine_id.left-<epoch>` rather than removed, so a support case can still
    read what the machine was known as; the cached identity goes with it, or
    this process would keep answering with the old one until it restarted. No
    persisted identity is nothing to move. Raises OSError when the rename fails.
    """
    global _machine_id
    path = get_data_path(MACHINE_ID_FILE)
    with _machine_id_lock:
        try:
            os.rename(path, f"{path}.left-{int(time.time())}")
        except FileNotFoundError:
            pass
        _machine_id = None


def _read_machine_id_file(path):
    """The persisted id, or None when the file is missing or empty.

    An OSError propagates: an id that is on disk but momentarily unreadable —
    an antivirus scan, a sharing violation — must never be reseeded over.
    """
    try:
        with open(path, 'r', encoding='utf-8') as f:
            return f.read().strip() or None
    except FileNotFoundError:
        return None


def _seed_machine_id_file(path, machine_id):
    """Write the seed through a temp file and rename it into place.

    A machine killed mid-seed then comes back to either no file or a complete
    one, never to the empty file every later run would read as "no identity
    yet" — which would put the hostname back in the identity's place.
    """
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temp_path = f"{path}.{os.getpid()}.tmp"
    try:
        fd = os.open(temp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640)
        try:
            os.write(fd, machine_id.encode('utf-8'))
        finally:
            os.close(fd)
        os.replace(temp_path, path)
    except OSError:
        if os.path.exists(temp_path):
            os.remove(temp_path)
        raise


def _identity_hostname():
    """The hostname an identity is taken from. macOS appends `.local`, and
    swoop's machine id rule (letters, digits, `_`, `-`) refuses the dot: a Mac
    seeded with it pairs but can never open a swoop session."""
    name = get_hostname()
    if sys.platform == 'darwin' and name.lower().endswith('.local'):
        name = name[:-len('.local')]
    return name


def _read_or_seed_machine_id():
    """(identity, persisted) — config/machine_id, created from the current
    hostname when it is missing.

    `persisted` is False when the identity could be neither read nor written:
    the hostname stands in, but the caller must not keep it. The read is
    retried first, because the usual cause is another process holding the file
    open for a moment.
    """
    path = get_data_path(MACHINE_ID_FILE)

    for attempt in range(MACHINE_ID_READ_ATTEMPTS):
        try:
            persisted = _read_machine_id_file(path)
            break
        except OSError as e:
            if attempt + 1 == MACHINE_ID_READ_ATTEMPTS:
                logging.warning(
                    f"Failed to read {MACHINE_ID_FILE}: {e} — using the hostname "
                    f"for this call only"
                )
                return _identity_hostname(), False
            time.sleep(MACHINE_ID_READ_BACKOFF)

    if persisted:
        return persisted, True

    machine_id = _identity_hostname()
    try:
        _seed_machine_id_file(path, machine_id)
        logging.info(f"Machine identity seeded from the hostname: {machine_id}")
    except OSError as e:
        logging.warning(f"Failed to persist {MACHINE_ID_FILE}: {e} — using the hostname")
        return machine_id, False

    return machine_id, True


def get_machine_timezone():
    """Machine timezone as the Windows registry name (e.g. "Pacific Standard
    Time"). Diagnostics/back-compat only — the dashboard consumes the IANA form
    from get_machine_timezone_iana().
    """
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                            r'SYSTEM\CurrentControlSet\Control\TimeZoneInformation') as key:
            return winreg.QueryValueEx(key, 'TimeZoneKeyName')[0]
    except Exception:
        return None


def get_machine_timezone_iana():
    """Machine timezone as an IANA name (e.g. "America/Los_Angeles").

    zoneinfo.ZoneInfo() and Intl.DateTimeFormat({timeZone}) both require IANA
    names; the Windows registry value works with neither. tzlocal maps via the
    CLDR Windows-to-IANA table. None on failure — the dashboard degrades.
    """
    try:
        import tzlocal
        return tzlocal.get_localzone_name()
    except Exception as e:
        logging.debug(f"Could not determine machine IANA timezone: {e}")
        return None

def get_cpu_name():
    """CPU model name (e.g. "Intel(R) Core(TM) i9-9900X CPU @ 3.50GHz"), or
    "Unknown CPU" if every probe fails. Fastest/most reliable source first.
    """
    if _IS_WINDOWS:
        # 1. Registry — fast, no admin rights
        try:
            import winreg
            key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                                r'HARDWARE\DESCRIPTION\System\CentralProcessor\0')
            cpu_name = winreg.QueryValueEx(key, 'ProcessorNameString')[0].strip()
            winreg.CloseKey(key)
            if cpu_name:
                return cpu_name
        except Exception as e:
            logging.debug(f"Registry CPU detection failed: {e}")

        # 2. PowerShell CIM — Windows 11 compatible
        try:
            result = subprocess.run(
                ['powershell', '-NoProfile', '-Command',
                 'Get-CimInstance -ClassName Win32_Processor | Select-Object -ExpandProperty Name'],
                capture_output=True,
                text=True,
                timeout=5,
                creationflags=_NO_WINDOW
            )
            if result.returncode == 0 and result.stdout.strip():
                cpu_name = result.stdout.strip()
                if cpu_name:
                    return cpu_name
        except Exception as e:
            logging.debug(f"PowerShell CPU detection failed: {e}")
    else:
        # 1. What the OS itself holds — the same string the registry holds on
        #    Windows: sysctl on macOS, /proc/cpuinfo on Linux and no spawn
        try:
            cpu_name = _sysctl_cpu_name() if _IS_MACOS else _proc_cpu_name()
            if cpu_name:
                return cpu_name
        except Exception as e:
            logging.debug(f"POSIX CPU detection failed: {e}")

    # 3. platform.processor() — incomplete but always available
    try:
        cpu_name = platform.processor()
        if cpu_name:
            return cpu_name
    except Exception as e:
        logging.debug(f"platform.processor() failed: {e}")

    logging.warning("All CPU detection methods failed")
    return "Unknown CPU"


def _sysctl_cpu_name():
    """The brand string macOS keeps the CPU name in, '' when sysctl has none —
    Apple Silicon answers `Apple M2`, Intel the full Intel string."""
    return subprocess.check_output(
        ['sysctl', '-n', 'machdep.cpu.brand_string'], text=True, timeout=5
    ).strip()


def _proc_cpu_name():
    """The `model name` /proc/cpuinfo gives the first core, '' when it gives
    none — an arm64 board names its SoC elsewhere and falls through."""
    with open('/proc/cpuinfo', 'r', encoding='utf-8', errors='replace') as f:
        for line in f:
            key, separator, value = line.partition(':')
            if separator and key.strip() == 'model name':
                return value.strip()
    return ''

# Temperature read suppression. The watchdog can't kill a timed-out read (hung
# driver bind or CLR load), so latch a cooldown after any timeout, and start no
# other read while that one is still stuck: it holds temp_sensors' lock.
# CPU + GPU share both (same LHM Computer); GPU falls through to pynvml
# meanwhile. Monotonic: immune to wall-clock changes.
_TEMP_TIMEOUT_COOLDOWN_S = 600
_temp_suppressed_until = 0.0
_temp_stuck_reader = None


def _temp_read_with_timeout(label: str, fn, timeout: float = 3.0):
    """Run a temp_sensors read under a watchdog.

    temp_sensors binds the PawnIO ring-0 driver (via LibreHardwareMonitor) on
    first use. try/except catches a *failed* load but not a *hung* one, and
    these reads sit on service startup (firebase_client.start ->
    get_system_metrics) and the heartbeat thread. Bound it so a hung load
    degrades to None.
    """
    global _temp_suppressed_until, _temp_stuck_reader
    now = time.monotonic()
    if now < _temp_suppressed_until:
        return None
    if _temp_stuck_reader is not None and _temp_stuck_reader.is_alive():
        return None

    result = []

    def read():
        try:
            result.append(fn())
        except Exception as e:
            logging.debug(f"[TEMP] {label} error: {e}")

    # a daemon thread, not a ThreadPoolExecutor: python waits for an executor's
    # worker at exit, so one hung read kept the agent alive until the host
    # killed it (INF-NYC-1, 2026-12-24).
    reader = threading.Thread(target=read, name='temp-sensor-read', daemon=True)
    reader.start()
    reader.join(timeout)
    if reader.is_alive():
        _temp_stuck_reader = reader
        _temp_suppressed_until = now + _TEMP_TIMEOUT_COOLDOWN_S
        logging.warning(
            f"[TEMP] {label} timed out after {timeout}s — PawnIO driver or CLR "
            f"load may be blocked; no sensor reads for {_TEMP_TIMEOUT_COOLDOWN_S}s, "
            f"nor until this one returns"
        )
    return result[0] if result else None


def get_cpu_temperature():
    """CPU temperature in Celsius via LibreHardwareMonitor (PawnIO), or None.

    Needs admin (the service has it); unsupported hardware or an absent PawnIO
    driver yields None. Bounded by _temp_read_with_timeout so a hung driver
    load can't stall startup or the heartbeat. temperature.enabled=false in
    config disables all sensor reads; a missing key means enabled.
    """
    if read_config(['temperature', 'enabled']) is False:
        return None
    # librehardwaremonitor is a .net library over the pawnio driver, so windows
    # only: elsewhere the read spun up a worker and logged a failure every pass.
    if not _IS_WINDOWS:
        return None
    try:
        import temp_sensors

        cpu_temp = _temp_read_with_timeout("CPU_Temp", temp_sensors.read_cpu_temperature)

        if cpu_temp is not None and 0 < cpu_temp < 150:
            return float(cpu_temp)
        return None

    except ImportError:
        logging.debug("[TEMP] HardwareMonitor not available")
        return None

    except Exception as e:
        # Broad boundary: callers (hardware_profile.collect_dynamic_metrics)
        # read this unguarded, so every failure must degrade to None.
        logging.debug(f"[TEMP] sensor error: {e}")
        return None

def get_gpu_temperatures():
    """GPU temperatures in Celsius: [{'index': 0, 'temperature': 72.0}], or [].

    LibreHardwareMonitor (NVIDIA/AMD/Intel, needs admin) then pynvml (NVIDIA
    only, works unprivileged). Always Celsius — the storage standard.
    temperature.enabled=false in config disables all sensor reads; a missing
    key means enabled.
    """
    if read_config(['temperature', 'enabled']) is False:
        return []

    # 1. LibreHardwareMonitor via temp_sensors — NVIDIA, AMD, Intel. windows
    # only, as in get_cpu_temperature.
    if _IS_WINDOWS:
        try:
            import temp_sensors
            all_temps = _temp_read_with_timeout("GPU_Temps", temp_sensors.read_gpu_temperatures)

            if all_temps:
                temps = []
                for i, temp in enumerate(all_temps):
                    if temp is not None and 0 < temp < 150:
                        temps.append({
                            'index': i,
                            'temperature': float(temp)
                        })
                if temps:
                    return temps

        except ImportError:
            logging.debug("[TEMP] HardwareMonitor not available")
        except Exception as e:
            logging.debug(f"[TEMP] sensor error: {e}")

    # 2. pynvml — NVIDIA only. macos has no nvidia driver, so the read could only
    # fail there. a machine with no nvml library (linux without the nvidia
    # driver, a windows box on another gpu) shares get_gpus()'s backoff: one
    # debug line, then five minutes of silence, instead of a warning every pass
    # (26,000 lines on the kiosk vm, 2026-10-03).
    global _nvml_retry_after
    if _IS_MACOS or time.monotonic() < _nvml_retry_after:
        return []
    try:
        from pynvml import (
            nvmlInit, nvmlDeviceGetCount, nvmlDeviceGetHandleByIndex, nvmlDeviceGetTemperature,
            nvmlShutdown, NVML_TEMPERATURE_GPU, NVMLError_DriverNotLoaded, NVMLError_LibraryNotFound,
        )
    except ImportError as e:
        _nvml_retry_after = time.monotonic() + _NVML_RETRY_BACKOFF
        logging.debug(f"[TEMP] NVML unavailable: {e}")
        return []

    try:
        temps = []
        nvmlInit()
        try:
            gpu_count = nvmlDeviceGetCount()

            for i in range(gpu_count):
                try:
                    handle = nvmlDeviceGetHandleByIndex(i)
                    temp = nvmlDeviceGetTemperature(handle, NVML_TEMPERATURE_GPU)

                    if temp is not None and 0 < temp < 150:
                        temps.append({
                            'index': i,
                            'temperature': float(temp)
                        })
                except Exception as e:
                    logging.warning(f"[TEMP] pynvml failed for GPU {i}: {e}")
        finally:
            nvmlShutdown()

        if temps:
            return temps

    except (NVMLError_LibraryNotFound, NVMLError_DriverNotLoaded) as e:
        _nvml_retry_after = time.monotonic() + _NVML_RETRY_BACKOFF
        logging.debug(f"[TEMP] NVML unavailable: {e}")
    except Exception as e:
        _nvml_warn(f"[TEMP] pynvml GPU temp failed: {e}")

    return []


# the heartbeat's last network sample, (time, {nic: {'sent', 'recv'}}), as one
# tuple so two uploads on different threads never leave half an update; and
# the rates it reported, which every other caller reuses
_net_baseline: tuple = (0.0, {})
_net_last: dict = {'interfaces': {}}


def _measured_links(nic_stats):
    # speed 0 is unknown, not idle: psutil has none for wi-fi on macos and
    # linux, which is the link carrying the traffic. loopback is a flag off
    # windows (lo0, lo) and only a name on it
    return {
        name for name, s in nic_stats.items()
        if s.isup and 'loopback' not in name.lower()
        and 'loopback' not in s.flags.split(',')
    }


def _zero_rates(nic_stats, names):
    return {
        name: {
            'tx_bps': 0, 'rx_bps': 0,
            'tx_util': 0.0, 'rx_util': 0.0,
            'link_speed': nic_stats[name].speed,
        }
        for name in names
    }


def _measure_network():
    """Per-NIC throughput since the previous call, which becomes the next
    baseline. The first call returns zeros — no baseline yet.

    Returns {'interfaces': {name: {tx_bps, rx_bps (bytes/sec), tx_util, rx_util
    (% of link speed, 0-100), link_speed (Mbps)}}}. A link psutil has no speed
    for is still measured, with link_speed and utilisation 0.
    """
    global _net_baseline

    result = {'interfaces': {}}
    now = time.time()

    try:
        counters = psutil.net_io_counters(pernic=True)
        nic_stats = psutil.net_if_stats()
        measured = _measured_links(nic_stats)
        sample = (now, {
            name: {'sent': c.bytes_sent, 'recv': c.bytes_recv}
            for name, c in counters.items()
        })
        prev_time, prev_counters = _net_baseline

        if not prev_counters or prev_time == 0.0:
            # First call — baseline only
            _net_baseline = sample
            # Zeros rather than {} so the web never sees an empty result
            result['interfaces'] = _zero_rates(nic_stats, [n for n in counters if n in measured])
            return result

        elapsed = now - prev_time
        if elapsed <= 0:
            return result

        for name, c in counters.items():
            if name not in measured:
                continue

            prev = prev_counters.get(name)
            if not prev:
                continue

            # Clamp negatives — counter reset
            tx_delta = max(0, c.bytes_sent - prev['sent'])
            rx_delta = max(0, c.bytes_recv - prev['recv'])

            tx_bps = int(tx_delta / elapsed)
            rx_bps = int(rx_delta / elapsed)

            link_speed_mbps = nic_stats[name].speed  # Mbps
            link_speed_bps = link_speed_mbps * 1_000_000 / 8  # Convert to bytes/sec

            if link_speed_bps > 0:
                tx_util = round(min((tx_bps / link_speed_bps) * 100, 100.0), 1)
                rx_util = round(min((rx_bps / link_speed_bps) * 100, 100.0), 1)
            else:
                tx_util = 0.0
                rx_util = 0.0

            result['interfaces'][name] = {
                'tx_bps': tx_bps,
                'rx_bps': rx_bps,
                'tx_util': tx_util,
                'rx_util': rx_util,
                'link_speed': link_speed_mbps,
            }

        _net_baseline = sample

    except Exception as e:
        logging.error(f"Error collecting network metrics: {e}")

    return result


def get_network_metrics(advance=False):
    """The network rates the heartbeat last reported (see _measure_network).

    advance: this is the heartbeat's own sample (collect_dynamic_metrics), so
    measure since the previous heartbeat first. Every other caller (the legacy
    metrics each upload reads, hoot's tools in the service) gets a copy of that
    result and reads no counters, so nothing can shrink the heartbeat's window.
    Before any heartbeat sample (always, in a process with none: local hoot, a
    filed issue) it lists each link with its speed and zero rates.
    """
    global _net_last
    if advance:
        _net_last = _measure_network()
    elif not _net_baseline[1]:
        nic_stats = psutil.net_if_stats()
        return {'interfaces': _zero_rates(nic_stats, _measured_links(nic_stats))}
    return _copy.deepcopy(_net_last)


def _wmi_logical_disk_with_timeout(timeout: float = 10.0):
    """Query Win32_PerfFormattedData_PerfDisk_LogicalDisk under a watchdog.

    Per-call worker, not a persistent one: the `wmi` package binds proxies to
    the apartment that created them, so a cached proxy raises RPC_E_WRONG_THREAD
    (0x8001010E) on the second query. ~350ms is fine at the 120s idle cadence.

    Fields are extracted in-worker and returned as plain dicts — reading a COM
    proxy after its apartment is torn down is a dangling pointer, segfault on
    next attribute access.

    10s timeout sized for perflib LogicalDisk stalls when BITS flips state during
    Windows Update / Delivery Optimization: 2s and 5s both timed out ~3-4x/hour,
    spaced ~16 min apart matching SCM event 7040. The metrics loop has its own
    thread, so a 10s call stalls nothing else.
    """
    # The counter set is Windows'; off it the import can only fail, and this
    # sits on every metrics tick.
    if not _IS_WINDOWS:
        return None

    def _query():
        try:
            import pythoncom
            pythoncom.CoInitialize()
        except Exception:
            pass
        import wmi
        c = wmi.WMI()
        return [
            {
                'Name': str(getattr(row, 'Name', '') or ''),
                'DiskReadBytesPerSec': int(getattr(row, 'DiskReadBytesPerSec', 0) or 0),
                'DiskWriteBytesPerSec': int(getattr(row, 'DiskWriteBytesPerSec', 0) or 0),
                'DiskReadsPerSec': int(getattr(row, 'DiskReadsPerSec', 0) or 0),
                'DiskWritesPerSec': int(getattr(row, 'DiskWritesPerSec', 0) or 0),
                'PercentIdleTime': float(getattr(row, 'PercentIdleTime', 100) or 100),
            }
            for row in c.Win32_PerfFormattedData_PerfDisk_LogicalDisk()
        ]

    # Manual lifecycle (not `with`): shutdown(wait=True) would block on a hung
    # WMI worker and defeat the watchdog. A leaked thread per failed tick is
    # acceptable; stalling the metrics loop is not.
    pool = ThreadPoolExecutor(max_workers=1)
    try:
        future = pool.submit(_query)
        try:
            return future.result(timeout=timeout)
        except FuturesTimeoutError:
            logging.warning('Win32_PerfFormattedData_PerfDisk_LogicalDisk timed out — skipping sample')
            return None
        except Exception as e:
            logging.warning(f'Win32_PerfFormattedData_PerfDisk_LogicalDisk failed: {e}')
            return None
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


# Disk IO max-throughput estimation. `metrics.diskio[*].maxBps` is the
# denominator the web plots read/write against as 0-100% utilization, computed as
# max(hardware_estimate, observed_peak): the hardware estimate comes once from
# MSFT_PhysicalDisk BusType+MediaType; the peak ratchets upward in memory so a
# conservative estimate self-corrects. Cached per drive letter, cleared on
# service restart (warm-up is one WMI tick).
_disk_max_bps_cache: dict = {}        # volume_id -> int (bytes/sec)
_disk_max_bps_hw_resolved: bool = False
_disk_max_bps_lock = threading.Lock()

# Conservative class baselines — tuned so the chart reads ~30-60% under a normal
# heavy workload, not best-case marketing numbers. The ratchet covers faster drives.
_DISK_MAX_BPS_BY_CLASS = {
    ('NVMe',  'SSD'):      3_500 * 1024 * 1024,   # ~3.5 GB/s
    ('NVMe',  'Unknown'):  3_500 * 1024 * 1024,
    ('SATA',  'SSD'):        550 * 1024 * 1024,   # ~550 MB/s
    ('SAS',   'SSD'):       1000 * 1024 * 1024,   # ~1 GB/s
    ('SATA',  'HDD'):        150 * 1024 * 1024,   # 7200rpm, ~150 MB/s
    ('SAS',   'HDD'):        200 * 1024 * 1024,   # ~200 MB/s
    ('USB',   'SSD'):        400 * 1024 * 1024,   # USB 3.2-ish
    ('USB',   'HDD'):        100 * 1024 * 1024,   # USB 3.0-ish
    ('USB',   'Unknown'):    100 * 1024 * 1024,
}
_DISK_MAX_BPS_FALLBACK = 200 * 1024 * 1024  # 200 MB/s — generic spinning-disk-class default

# WMI BusType enum (subset relevant to consumer/server storage)
_WMI_BUS_TYPE = {
    1:  'SCSI',  2: 'ATAPI', 3:  'ATA',  4: '1394', 5:  'SSA',  6: 'FibreChannel',
    7:  'USB',   8: 'RAID',  9:  'iSCSI', 10: 'SAS', 11: 'SATA',
    14: 'MMC',  15: 'Virtual', 16: 'FileBackedVirtual', 17: 'NVMe',
}
_WMI_MEDIA_TYPE = {0: 'Unknown', 3: 'HDD', 4: 'SSD', 5: 'SCM'}


def _resolve_disk_hardware_max_bps() -> dict:
    """{drive_letter: max_bytes_per_sec} from MSFT_PhysicalDisk bus + media type.

    Walks root\\Microsoft\\Windows\\Storage disk -> partition -> volume to reach
    drive letters. {} on any failure — the caller falls back to the ratchet.
    """
    def _query():
        try:
            import pythoncom
            pythoncom.CoInitialize()
        except Exception:
            pass
        import wmi
        c = wmi.WMI(namespace='root/Microsoft/Windows/Storage')
        result = {}
        try:
            disks = c.MSFT_PhysicalDisk()
        except Exception:
            return {}
        disk_class = {}
        for d in disks:
            bus = _WMI_BUS_TYPE.get(int(getattr(d, 'BusType', 0) or 0), 'Unknown')
            media = _WMI_MEDIA_TYPE.get(int(getattr(d, 'MediaType', 0) or 0), 'Unknown')
            disk_class[str(getattr(d, 'DeviceId', ''))] = (bus, media)
        # Walk Disk -> Partition -> Volume to get drive letters
        try:
            partitions = c.MSFT_Partition()
        except Exception:
            return {}
        for part in partitions:
            # DriveLetter is a uint16 ASCII char code (0 when no letter is mounted)
            letter_code = int(getattr(part, 'DriveLetter', 0) or 0)
            if letter_code < ord('A') or letter_code > ord('Z'):
                continue
            letter = chr(letter_code)
            disk_num = str(getattr(part, 'DiskNumber', ''))
            cls = disk_class.get(disk_num)
            if not cls:
                continue
            max_bps = _DISK_MAX_BPS_BY_CLASS.get(cls, _DISK_MAX_BPS_FALLBACK)
            result[f'{letter}:'] = max_bps
        return result

    pool = ThreadPoolExecutor(max_workers=1)
    try:
        future = pool.submit(_query)
        try:
            return future.result(timeout=10.0)
        except FuturesTimeoutError:
            logging.warning('MSFT_PhysicalDisk hardware-class query timed out — disk maxBps will fall back to ratchet only')
            return {}
        except Exception as e:
            logging.warning(f'MSFT_PhysicalDisk hardware-class query failed: {e}')
            return {}
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


def _disk_max_bps_for(volume_id: str, observed_bps: int) -> int:
    """max(hardware estimate for this volume, all-time observed peak).

    First call resolves the hardware map (one WMI query, ~300ms); after that it
    is cache + ratchet only.
    """
    global _disk_max_bps_hw_resolved
    with _disk_max_bps_lock:
        if not _disk_max_bps_hw_resolved:
            hw = _resolve_disk_hardware_max_bps()
            for vol, mb in hw.items():
                # Only seed if no observed peak is already higher.
                _disk_max_bps_cache[vol] = max(_disk_max_bps_cache.get(vol, 0), mb)
            _disk_max_bps_hw_resolved = True
        # Ratchet upward on a new peak.
        cached = _disk_max_bps_cache.get(volume_id, 0)
        if observed_bps > cached:
            cached = observed_bps
            _disk_max_bps_cache[volume_id] = cached
        # Floor: a 0 max would divide-by-zero downstream.
        return max(cached, _DISK_MAX_BPS_FALLBACK)


def _is_real_drive_letter(name: str) -> bool:
    """True for `C:`, `L:` — excludes WMI's `_Total` and `HarddiskVolumeN` raw
    partitions, which have no user-visible mapping.
    """
    return len(name) == 2 and name[0].isalpha() and name[1] == ':'


def get_disk_io_metrics():
    """Per-drive-letter disk IO via Win32_PerfFormattedData_PerfDisk_LogicalDisk.

    WMI perf counters need two internal samples to compute rates, so the first
    call after boot may return zeros. Only real drive letters are emitted.

    Returns {'<volume_id>': {readBps, writeBps (bytes/sec), readIops, writeIops
    (ops/sec), busyPct (100 - %IdleTime, clamped 0-100), maxBps (see
    _disk_max_bps_for)}}, or {} on WMI timeout/failure.
    """
    try:
        rows = _wmi_logical_disk_with_timeout()
        if rows is None:
            return {}

        result = {}
        for row in rows:
            name = row.get('Name', '')
            if not name or not _is_real_drive_letter(name):
                continue
            idle_pct = row.get('PercentIdleTime', 100.0)
            busy_pct = round(max(0.0, min(100.0 - idle_pct, 100.0)), 1)
            read_bps = row.get('DiskReadBytesPerSec', 0)
            write_bps = row.get('DiskWriteBytesPerSec', 0)
            max_bps = _disk_max_bps_for(name, max(read_bps, write_bps))
            result[name] = {
                'readBps': read_bps,
                'writeBps': write_bps,
                'readIops': row.get('DiskReadsPerSec', 0),
                'writeIops': row.get('DiskWritesPerSec', 0),
                'busyPct': busy_pct,
                'maxBps': max_bps,
            }
        return result

    except Exception as e:
        logging.warning(f"Error collecting disk IO metrics: {e}")
        return {}


# --- Network quality (ping-based) ---
_cached_gateway: str = ''
_cached_gateway_time: float = 0.0
_cached_ping_result: dict = {}
_ping_thread: threading.Thread = None


def _detect_default_gateway() -> str:
    """Detect default gateway IP: ipconfig on Windows, `route -n get default` on
    macOS, `ip route` on Linux."""
    global _cached_gateway, _cached_gateway_time
    now = time.time()
    # Cache gateway for 5 minutes
    if _cached_gateway and now - _cached_gateway_time < 300:
        return _cached_gateway
    try:
        if _IS_WINDOWS:
            ip = _ipconfig_gateway()
        elif _IS_MACOS:
            ip = _route_get_gateway()
        else:
            ip = _ip_route_gateway()
    except Exception:
        return ''
    if ip:
        _cached_gateway = ip
        _cached_gateway_time = now
    return ip


def _ipconfig_gateway() -> str:
    """The first usable gateway ipconfig lists, '' when it lists none."""
    output = subprocess.check_output(
        ['ipconfig'], text=True, timeout=5, creationflags=_NO_WINDOW
    )
    for line in output.splitlines():
        if 'Default Gateway' in line:
            parts = line.split(':')
            if len(parts) >= 2:
                ip = parts[-1].strip()
                if ip and not ip.startswith('fe80'):  # skip IPv6 link-local
                    return ip
    return ''


def _ip_route_gateway() -> str:
    """`default via 192.168.1.1 dev eth0 proto dhcp metric 100` — iproute2
    prints the default routes best first, so the first `via` is the one the
    traffic this measures actually takes."""
    output = subprocess.check_output(
        ['ip', 'route', 'show', 'default'], text=True, timeout=5
    )
    for line in output.splitlines():
        fields = line.split()
        for index, field in enumerate(fields[:-1]):
            if field == 'via':
                return fields[index + 1]
    return ''


def _route_get_gateway() -> str:
    """`route -n get default` prints the route macOS would actually take as
    indented `key: value` lines; `gateway` is the hop this measures."""
    output = subprocess.check_output(
        ['route', '-n', 'get', 'default'], text=True, timeout=5
    )
    for line in output.splitlines():
        key, separator, value = line.partition(':')
        if separator and key.strip() == 'gateway':
            return value.strip()
    return ''


def _run_ping(target: str) -> dict:
    """Run ping and parse results. Returns {latency_ms, packet_loss_pct}.

    Four echoes with a one-second wait for each on every platform; a ping that
    loses every packet exits non-zero and comes back unmeasured rather than as
    100% loss, which is the reading the Windows agent has always reported.
    """
    try:
        if _IS_WINDOWS:
            output = subprocess.check_output(
                ['ping', '-n', '4', '-w', '1000', target],
                text=True, timeout=10, creationflags=_NO_WINDOW
            )
            return _parse_windows_ping(output)
        # `-W` is the wait for one reply and the unit is the ping's:
        # seconds on iputils, milliseconds on the BSD ping macOS ships — where
        # `1` waits a millisecond and reports the whole link as lost.
        wait = '1000' if _IS_MACOS else '1'
        output = subprocess.check_output(
            ['ping', '-c', '4', '-W', wait, target], text=True, timeout=10
        )
        return _parse_posix_ping(output)
    except subprocess.TimeoutExpired:
        return {'latency_ms': None, 'packet_loss_pct': 100.0}
    except Exception:
        return {'latency_ms': None, 'packet_loss_pct': None}


def _parse_windows_ping(output: str) -> dict:
    """Windows prints the loss as "(0% loss)" and the latency as "Average = 5ms"."""
    packet_loss = 100.0
    for line in output.splitlines():
        if '% loss' in line or '% lost' in line:
            m = re.search(r'\((\d+)%', line)
            if m:
                packet_loss = float(m.group(1))
            break

    latency = -1.0
    for line in output.splitlines():
        if 'Average' in line or 'average' in line:
            m = re.search(r'(\d+)ms', line)
            if m:
                latency = float(m.group(1))
            break

    return {
        'latency_ms': latency if latency >= 0 else None,
        'packet_loss_pct': packet_loss
    }


def _parse_posix_ping(output: str) -> dict:
    """POSIX prints "4 packets transmitted, 4 received, 0% packet loss" and
    "rtt min/avg/max/mdev = 0.3/0.5/0.9/0.2 ms" — the average is the second
    field, and macOS spells that line round-trip min/avg/max/stddev."""
    packet_loss = 100.0
    latency = None
    for line in output.splitlines():
        loss = re.search(r'([\d.]+)% packet loss', line)
        if loss:
            packet_loss = float(loss.group(1))
            continue
        rtt = re.search(r'min/avg/max[^=]*=\s*[\d.]+/([\d.]+)/', line)
        if rtt:
            latency = float(rtt.group(1))

    return {'latency_ms': latency, 'packet_loss_pct': packet_loss}


def _ping_background():
    """Background thread that runs ping and caches result."""
    global _cached_ping_result
    try:
        gateway = _detect_default_gateway()
        if not gateway:
            _cached_ping_result = {'gateway_ip': None, 'latency_ms': None, 'packet_loss_pct': None}
            return
        result = _run_ping(gateway)
        _cached_ping_result = {
            'gateway_ip': gateway,
            'latency_ms': result.get('latency_ms'),
            'packet_loss_pct': result.get('packet_loss_pct'),
        }
    except Exception as e:
        logging.debug(f"Network quality ping failed: {e}")
        _cached_ping_result = {'gateway_ip': None, 'latency_ms': None, 'packet_loss_pct': None}


def get_network_quality() -> dict:
    """Get network quality metrics (latency + packet loss via ping to gateway).

    Runs ping in a background thread to avoid blocking the metrics loop (~4s for 4 pings).
    Returns cached result from previous ping cycle.
    """
    global _ping_thread
    if _ping_thread is None or not _ping_thread.is_alive():
        _ping_thread = threading.Thread(target=_ping_background, daemon=True)
        _ping_thread.start()
    return dict(_cached_ping_result) if _cached_ping_result else {
        'gateway_ip': None, 'latency_ms': None, 'packet_loss_pct': None
    }


def get_path(filename=None):
    """Path relative to this script (install dir) — icons, scripts, executables.
    For application data (config, logs, cache) use get_data_path().
    """
    path = os.path.dirname(os.path.realpath(__file__))

    if filename is not None:
        path = os.path.join(path, filename)

    path = os.path.normpath(path)

    return path

def get_install_root():
    """The install root: src lives at <install>/agent/src, two levels down."""
    return os.path.dirname(os.path.dirname(get_path()))

# Where the bundled interpreter lives on each POSIX platform. Windows resolves
# its own from the install root so a relocated install still works; the macOS
# and Linux payloads install to a fixed prefix and there is nothing to relocate.
_POSIX_PYTHON_PATHS = {
    'darwin': '/Library/Application Support/Owlette/runtime/python/bin/python3',
    'linux': '/opt/owlette/python/bin/python3',
}

def get_python_exe_path():
    """The bundled interpreter for this OS. Raises FileNotFoundError if absent.

    Windows prefers pythonw.exe (no console window) and falls back to
    python.exe; the POSIX payloads ship a single python3.
    """
    if not _IS_WINDOWS:
        candidate = _POSIX_PYTHON_PATHS.get(sys.platform)
        if candidate is None:
            raise FileNotFoundError(
                f"No bundled python interpreter is packaged for '{sys.platform}'")
        if os.path.exists(candidate):
            return candidate
        raise FileNotFoundError(f"Python interpreter not found at {candidate}")

    install_root = get_install_root()

    pythonw_path = os.path.join(install_root, 'python', 'pythonw.exe')
    if os.path.exists(pythonw_path):
        return pythonw_path

    python_path = os.path.join(install_root, 'python', 'python.exe')
    if os.path.exists(python_path):
        return python_path

    raise FileNotFoundError(
        f"Python interpreter not found. Searched in: {os.path.join(install_root, 'python')}"
    )

def get_data_path(filename=None):
    """Absolute path under the agent's data root — where a Windows service is
    supposed to keep runtime data. OWLETTE_DATA_ROOT relocates the whole tree.

    get_data_path() -> C:\ProgramData\Owlette
    get_data_path('config/config.json') -> C:\ProgramData\Owlette\config\config.json
    """
    return osadapter.data_root(filename)

_SYSTEM_SID = 'S-1-5-18'


@functools.lru_cache(maxsize=None)
def _process_user_sid():
    """This process's token user as a string SID, or None if it cannot be read.

    Read once: a process token's user never changes for the life of the process.
    """
    try:
        import win32api
        import win32security

        token = win32security.OpenProcessToken(
            win32api.GetCurrentProcess(), win32security.TOKEN_QUERY
        )
        try:
            user_sid, _attributes = win32security.GetTokenInformation(
                token, win32security.TokenUser
            )
        finally:
            token.Close()
        return win32security.ConvertSidToStringSid(user_sid)
    except Exception as e:
        if _IS_WINDOWS:
            logging.warning(f"Could not read this process's token user: {e}")
        return None


def is_system_process():
    """True when this process runs as LocalSystem. An unreadable token counts as
    not SYSTEM, which creates and writes everything as a user process would."""
    return _process_user_sid() == _SYSTEM_SID


def ensure_data_directories():
    """Create every required data-root directory. True if all exist after.

    On Windows the cortex IPC trio is service-owned: only a SYSTEM process
    creates it, fail-closed, and a user-session process skips it. Off Windows
    it is an ordinary data-root directory the mode table opens to the group.
    """
    directories = [
        get_data_path(),
        get_data_path('config'),
        get_data_path('logs'),
        get_data_path('logs/swoop'),
        get_data_path('cache'),
        get_data_path('tmp'),
        get_data_path('ipc'),
        get_data_path('ipc/jobs'),
        get_data_path('ipc/results'),
        get_data_path('ipc/swoop'),
        get_data_path('ipc/requests'),
        get_data_path('ipc/issue-attachments'),
    ]
    if not _IS_WINDOWS:
        # off windows the trio is an ordinary data-root directory; on windows
        # _create_cortex_ipc_dirs is its only creator.
        directories += [
            get_data_path('ipc/cortex_commands'),
            get_data_path('ipc/cortex_results'),
            get_data_path('ipc/cortex_events'),
            # hoot is the console user, who cannot write logs/ itself
            get_data_path('logs/cortex'),
        ]

    try:
        for directory in directories:
            os.makedirs(directory, exist_ok=True)
    except Exception as e:
        logging.error(f"Failed to create data directories: {e}")
        return False

    if _IS_WINDOWS:
        if is_system_process():
            _create_cortex_ipc_dirs()
    else:
        # The tree is shared with a desktop app that runs as the console user,
        # so the POSIX arm opens what that app writes into to the daemon's
        # group and closes everything else.
        from osadapter import posix

        posix.harden_data_root(get_data_path(), directories)
    return True


def grant_data_group(path):
    """Give a file the daemon wrote in the data root, by path or by the
    descriptor it holds open, to the group that reaches it. A no-op on Windows,
    where the tree is ACL'd rather than grouped."""
    if _IS_WINDOWS:
        return
    from osadapter import posix

    posix.adopt_into_group(path)


def _create_cortex_ipc_dirs():
    """Create the cortex IPC trio with acl_hardening's console-user DACL.

    Windows only, and the trio's only creator there. An existing directory is
    adopted only when SYSTEM or Administrators owns it and it is not a reparse
    point; any other is logged and left alone.
    """
    if not _IS_WINDOWS:
        return
    aces = {os.path.normcase(entry.path): entry.aces for entry in acl_hardening.specs()}
    for path in (CORTEX_IPC_CMD_DIR, CORTEX_IPC_RESULT_DIR, CORTEX_IPC_EVENTS_DIR):
        try:
            acl_hardening.create_private_dir(path, aces[os.path.normcase(path)])
        except acl_hardening.UntrustedDirectory as e:
            logging.warning(
                f"Cortex IPC: {e} (its owner is not SYSTEM or Administrators, or "
                f"it is a reparse point); the service's start-up repair sets the "
                f"DACL either way, but a directory keeps the owner that created it"
            )
        except Exception as e:
            logging.error(f"Cortex IPC: could not create {path}: {e}")

def _store_is_authoritative():
    """Whether this process is the daemon off Windows: root, reading a token store
    only root can write, beside a config.json the console user can."""
    return not _IS_WINDOWS and os.geteuid() == 0


def _issued_claims():
    """What the server last issued this machine, where that outranks config.json.

    The console user can edit config.json and replace config/machine_id, and a
    server refusing a refresh token clears it: a paired machine asking the other
    server, or under another id, would be talked out of its site. Nothing is
    written for this, so a store from any earlier version already answers. Empty
    with no store or no readable token, which leaves the files deciding, as they
    must on a machine that has not paired.
    """
    if not _store_is_authoritative():
        return {}
    try:
        import secure_storage
        return secure_storage.get_storage().issued_claims()
    except Exception as e:
        logging.debug(f"Could not read the token store's claims: {e}")
        return {}


def _issued_environment():
    """The environment whose project issued this machine's token, or None."""
    audience = _issued_claims().get('aud')
    for environment in ('production', 'development'):
        if audience == get_project_id(environment):
            return environment
    return None


def get_environment():
    """'production' or 'development' from config; 'production' by default."""
    issued = _issued_environment()
    if issued:
        return issued
    config = read_config()
    if config:
        return config.get('environment', 'production')
    return 'production'

def get_api_base_url(environment=None):
    """API base URL, e.g. 'https://owlette.app/api'. environment defaults to config."""
    if environment is None:
        environment = get_environment()

    return api_base_url(environment)

# one https session for the calls the service makes to the web api while someone
# waits on a swoop session. a request on a new connection loads the ca bundle
# again: 185 ms of the bundle fetch's 375 on TEC-B4A (2026-12-07). the doorbell's
# token mint, every three or four minutes, is what keeps it open between rings.
_api_session = None
_api_session_lock = threading.Lock()

# tcp keepalive under the kept connection. a nat or middlebox that drops an idle
# mapping sends no reset: the socket still looks open, and a post on it waits out
# its read timeout where a new connection would have answered. a probe after 30 s
# idle keeps the mapping, and when three go unanswered 5 s apart the os closes
# the socket, so the next request finds it gone and opens another.
_KEEPALIVE_IDLE_S = 30
_KEEPALIVE_INTERVAL_S = 5
_KEEPALIVE_PROBES = 3


def _keepalive_options():
    """The keepalive socket options this platform has and accepts: SO_KEEPALIVE at least."""
    options = [(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)]
    wanted = (
        # macos names the idle option TCP_KEEPALIVE
        (getattr(socket, 'TCP_KEEPIDLE', None) or getattr(socket, 'TCP_KEEPALIVE', None),
         _KEEPALIVE_IDLE_S),
        (getattr(socket, 'TCP_KEEPINTVL', None), _KEEPALIVE_INTERVAL_S),
        (getattr(socket, 'TCP_KEEPCNT', None), _KEEPALIVE_PROBES),
    )
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    except OSError:
        return options
    with probe:
        for name, value in wanted:
            if name is None:
                continue
            try:
                # tried here first: urllib3 fails the connection on an option the
                # os turns down, and an os can be older than the python constant
                probe.setsockopt(socket.IPPROTO_TCP, name, value)
            except OSError:
                continue
            options.append((socket.IPPROTO_TCP, name, value))
    return options


def _keepalive_adapter():
    from requests.adapters import HTTPAdapter
    from urllib3.connection import HTTPConnection

    socket_options = HTTPConnection.default_socket_options + _keepalive_options()

    class KeepaliveAdapter(HTTPAdapter):
        def init_poolmanager(self, *args, **pool_kwargs):
            pool_kwargs['socket_options'] = socket_options
            super().init_poolmanager(*args, **pool_kwargs)

        def proxy_manager_for(self, proxy, **proxy_kwargs):
            proxy_kwargs['socket_options'] = socket_options
            return super().proxy_manager_for(proxy, **proxy_kwargs)

    return KeepaliveAdapter()


def _get_api_session():
    global _api_session
    with _api_session_lock:
        if _api_session is None:
            import http.cookiejar
            import requests
            session = requests.Session()
            # a cookie the edge sets is not carried: what leaves is what a one-off request sent
            session.cookies.set_policy(http.cookiejar.DefaultCookiePolicy(allowed_domains=[]))
            session.mount('https://', _keepalive_adapter())
            session.mount('http://', _keepalive_adapter())
            _api_session = session
        return _api_session


def _drop_api_session(session):
    global _api_session
    with _api_session_lock:
        if _api_session is session:
            _api_session = None
    session.close()


def api_post(url, **kwargs):
    """POST to the web api on the kept connection: requests.post's arguments and result.

    Only for a request that is safe to send twice. When the kept connection is
    found gone as the request leaves, it is sent once more, on a new one.
    """
    import requests
    for attempt in (1, 2):
        session = _get_api_session()
        try:
            return session.post(url, **kwargs)
        except requests.exceptions.Timeout:
            # the far end not answering, and waiting twice helps nobody. the path
            # under every kept connection may be gone without a reset, so the
            # next call starts on new ones.
            _drop_api_session(session)
            raise
        except requests.exceptions.ConnectionError:
            if attempt == 2:
                raise

def get_configured_api_base(config=None):
    """firebase.api_base when it is an owlette API base, else the environment's.

    Local users can edit config.json, so any other host there would receive this
    machine's refresh token. Reads from disk when config is None.
    """
    issued = _issued_environment()
    if issued:
        return get_api_base_url(issued)
    if config is None:
        config = read_config()
    configured = (config.get('firebase') or {}).get('api_base')
    if is_owlette_api_base(configured):
        # canonical form, so a caller's f'{base}/machines' keeps one slash.
        return _without_trailing_slash(configured)
    api_base = get_api_base_url(config.get('environment'))
    if configured:
        logging.warning(f"Ignoring firebase.api_base {configured!r}: not an owlette API base, using {api_base}")
    return api_base

def get_project_id(environment=None):
    """Firebase project ID. environment defaults to config."""
    if environment is None:
        environment = get_environment()

    if environment == 'development':
        return 'owlette-dev-3838a'
    else:
        return 'owlette-prod-90a12'

def get_configured_project_id():
    """firebase.project_id, else the environment's: the project the cloud client
    reads its commands from, so it follows the token where the token decides."""
    issued = _issued_environment()
    if issued:
        return get_project_id(issued)
    return read_config(['firebase', 'project_id']) or get_project_id()


def get_web_host(environment=None):
    """Bare web host, e.g. 'owlette.app'. environment defaults to config."""
    if environment is None:
        environment = get_environment()

    if environment == 'development':
        return 'dev.owlette.app'
    else:
        return 'owlette.app'

def get_environment_label(environment=None):
    """Operator-facing environment name, e.g. 'production (owlette.app)'."""
    if environment is None:
        environment = get_environment()

    return f"{environment} ({get_web_host(environment)})"

# PATHS
CONFIG_PATH = get_data_path('config/config.json')
RESULT_FILE_PATH = get_data_path('tmp/app_states.json')

# DESKTOP APP (Tauri) — replaces owlette_tray.py and owlette_gui.py. Installed at
# {app}\app\owlette-desktop.exe. Two pid markers tell the service what the
# operator has open (writer: desktop/src-tauri/src/pid_file.rs):
#   tmp/tray.pid — whole process lifetime (tray icon present)
#   tmp/gui.pid  — only while the main window is on screen
DESKTOP_EXE_NAME = 'owlette-desktop.exe'
DESKTOP_TRAY_ARG = '--tray'
DESKTOP_RESTART_PROMPT_ARG = '--restart-prompt'
TRAY_PID_PATH = get_data_path('tmp/tray.pid')
GUI_PID_PATH = get_data_path('tmp/gui.pid')


def get_desktop_exe_path():
    """Full path to the desktop app, or None when not installed. Resolved from
    the install root like get_python_exe_path(), so a relocated install works.
    """
    install_root = os.path.dirname(os.path.dirname(get_path()))
    candidate = os.path.join(install_root, 'app', DESKTOP_EXE_NAME)
    return candidate if os.path.exists(candidate) else None


def build_detached_launch_command(exe_path, args=()):
    """Command line that launches exe_path *outside* the service's process tree.

    Under 2.x NSSM stopped the service by killing its whole process tree, which
    took the operator's tray icon with it — and NSSM 2.24 ignored the
    AppKillProcessTree=0 the installer set. ``cmd.exe /c start`` breaks the link:
    cmd exits immediately, so the recorded parent is gone before anything walks
    the tree. The empty ``""`` is the window title ``start`` would otherwise take
    the quoted path for.

    owlette-host (3.0.0) never kills descendants, but this stays: a manual
    ``taskkill /T`` or a remote-management tool still walks the tree.

    The PID is lost in the handoff (the caller gets cmd's), so callers must read
    it back from ``read_desktop_pid(TRAY_PID_PATH)``.
    """
    quoted = ' '.join(f'"{argument}"' for argument in args)
    return f'cmd.exe /c start "" "{exe_path}"{" " + quoted if quoted else ""}'


def read_desktop_pid(pid_path):
    """PID from pid_path, but only if it is a live desktop-app process.

    A python-image cmdline scan can't be used — it only matches "python" image names.
    Checking the image name as well as the PID is what stops a recycled PID from
    reading as a live UI. None when the marker is absent, stale or foreign.
    """
    try:
        with open(pid_path, 'r') as f:
            pid = int(f.read().strip())
    except (OSError, ValueError):
        return None

    if pid <= 0 or not psutil.pid_exists(pid):
        return None

    try:
        if (psutil.Process(pid).name() or '').lower() == osadapter.desktop_process_name():
            return pid
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        pass
    return None


def is_desktop_window_open():
    """True while the operator has the desktop app's main window on screen."""
    return read_desktop_pid(GUI_PID_PATH) is not None

# NVML is probed lazily. The verdicts that mean "no NVIDIA GPU on this box" —
# the library is absent, or it is present but no driver is loaded, which is what
# a machine that once had an NVIDIA card reports — are cached for
# _NVML_RETRY_BACKOFF, so the 5s monitor loop stops re-probing on every tick; a
# driver install still recovers on its own. Every other failure (a driver
# reload, a TDR) retries on the next tick, so a transient error costs one sample
# rather than minutes of blank GPU data.
_nvml_retry_after = 0.0  # monotonic seconds; 0 = probe immediately
_NVML_RETRY_BACKOFF = 300.0  # 5 min between retries once NVML is known absent
_nvml_warn_after = {}  # message -> monotonic seconds; throttles _nvml_warn()

GpuReading = namedtuple(
    'GpuReading',
    ['id', 'uuid', 'name', 'load', 'memoryTotal', 'memoryUsed', 'memoryFree'],
)


def _nvml_str(value):
    """NVML text is str on nvidia-ml-py 12.x and bytes on older builds."""
    return value.decode('utf-8', 'replace') if isinstance(value, bytes) else value


def _nvml_warn(message):
    """WARNING at most once per _NVML_RETRY_BACKOFF per distinct message.

    A driver fault has to be tellable from 'no NVIDIA GPU here' at the default
    log level, but get_gpus() runs every 5s on three threads, so an unthrottled
    line per GPU per tick would bury service.log.
    """
    now = time.monotonic()
    if now < _nvml_warn_after.get(message, 0.0):
        return
    _nvml_warn_after[message] = now + _NVML_RETRY_BACKOFF
    logging.warning(message)


def _get_gpus_darwin():
    """Apple GPUs from the IORegistry: name, utilisation, memory in use.

    There is no NVML on a Mac and no VRAM either -- the GPU shares the
    machine's memory, so `memoryTotal` is the unified pool and `memoryUsed`
    is what the accelerator driver holds of it. `ioreg` needs no privilege
    and the counters are the ones Activity Monitor's GPU history draws.
    """
    import plistlib
    try:
        out = subprocess.run(
            ['/usr/sbin/ioreg', '-r', '-d', '1', '-c', 'IOAccelerator', '-a'],
            capture_output=True, timeout=5, check=True,
        ).stdout
        entries = plistlib.loads(out) if out.strip() else []
    except Exception as e:
        logging.debug(f"[GPU] ioreg unavailable: {e}")
        return []

    total_mb = psutil.virtual_memory().total / (1024 ** 2)
    gpus = []
    for i, entry in enumerate(e for e in entries if isinstance(e, dict)):
        stats = entry.get('PerformanceStatistics') or {}
        name = entry.get('model') or entry.get('IOClass') or 'Apple GPU'
        if isinstance(name, bytes):
            name = name.decode('utf-8', 'replace').rstrip('\x00')
        try:
            load = float(stats.get('Device Utilization %', 0)) / 100.0
        except (TypeError, ValueError):
            load = 0.0
        try:
            used_mb = float(stats.get('In use system memory', 0)) / (1024 ** 2)
        except (TypeError, ValueError):
            used_mb = 0.0
        gpus.append(GpuReading(
            id=i,
            # stable across ticks and reboots, which is all the profile join needs
            uuid=f'apple-gpu-{i}',
            name=str(name),
            load=max(0.0, min(load, 1.0)),
            memoryTotal=total_mb,
            memoryUsed=used_mb,
            memoryFree=max(0.0, total_mb - used_mb),
        ))
    return gpus


def get_gpus():
    """Live per-GPU readings, or [] when no GPU is visible.

    NVIDIA through NVML everywhere it runs; Apple GPUs through the IORegistry.
    `load` is 0.0-1.0 and the three memory values are MB. Never raises: callers
    read it inline in the metrics path.
    """
    global _nvml_retry_after
    if sys.platform == 'darwin':
        return _get_gpus_darwin()
    if time.monotonic() < _nvml_retry_after:
        return []
    try:
        from pynvml import (
            nvmlInit, nvmlShutdown, nvmlDeviceGetCount,
            nvmlDeviceGetHandleByIndex, nvmlDeviceGetName, nvmlDeviceGetUUID,
            nvmlDeviceGetMemoryInfo, nvmlDeviceGetUtilizationRates,
            nvmlMemory_v2, NVMLError, NVMLError_DriverNotLoaded,
            NVMLError_LibraryNotFound,
        )
    except ImportError as e:
        _nvml_retry_after = time.monotonic() + _NVML_RETRY_BACKOFF
        logging.debug(f"[GPU] NVML unavailable: {e}")
        return []

    try:
        nvmlInit()
    except (NVMLError_LibraryNotFound, NVMLError_DriverNotLoaded) as e:
        _nvml_retry_after = time.monotonic() + _NVML_RETRY_BACKOFF
        logging.debug(f"[GPU] NVML unavailable: {e}")
        return []
    except Exception as e:
        _nvml_warn(f"[GPU] NVML init failed: {e}")
        return []

    gpus = []
    try:
        for i in range(nvmlDeviceGetCount()):
            try:
                handle = nvmlDeviceGetHandleByIndex(i)
                try:
                    # v2 leaves driver-reserved VRAM out of `used`, the number
                    # nvidia-smi reports and the fleet's history is built on; v1
                    # counts it. v2 needs driver 510+, so the fallback stands.
                    mem = nvmlDeviceGetMemoryInfo(handle, version=nvmlMemory_v2)
                except NVMLError:
                    mem = nvmlDeviceGetMemoryInfo(handle)
                try:
                    load = nvmlDeviceGetUtilizationRates(handle).gpu / 100.0
                except Exception:
                    load = 0.0
                gpus.append(GpuReading(
                    id=i,
                    uuid=_nvml_str(nvmlDeviceGetUUID(handle)),
                    name=_nvml_str(nvmlDeviceGetName(handle)),
                    load=load,
                    memoryTotal=mem.total / (1024 ** 2),
                    memoryUsed=mem.used / (1024 ** 2),
                    memoryFree=mem.free / (1024 ** 2),
                ))
            except Exception as e:
                _nvml_warn(f"[GPU] NVML read failed for GPU {i}: {e}")
    except Exception as e:
        _nvml_warn(f"[GPU] NVML enumeration failed: {e}")
    finally:
        try:
            nvmlShutdown()
        except Exception:
            pass

    return gpus

# mtime-invalidated config cache: read_config() runs several times per 5s tick
# across three threads. Semantics are unchanged — external edits land as soon as
# the OS publishes the new mtime, in-process writes invalidate directly.
import copy as _copy
_config_cache_lock = threading.Lock()
_config_cache_mtime = 0.0
_config_cache_data = None

def _read_config_cached():
    """Return the parsed config.json, using an mtime-invalidated cache.

    Returns a deep copy so callers can safely mutate the result without
    corrupting the shared cache entry.
    """
    global _config_cache_mtime, _config_cache_data
    try:
        mtime = os.path.getmtime(CONFIG_PATH)
    except OSError:
        # Missing — the raw reader has its own not-found and retry handling.
        return read_json_from_file(CONFIG_PATH)

    with _config_cache_lock:
        if _config_cache_data is not None and mtime == _config_cache_mtime:
            return _copy.deepcopy(_config_cache_data)

    data = read_json_from_file(CONFIG_PATH)
    with _config_cache_lock:
        _config_cache_mtime = mtime
        _config_cache_data = data
    return _copy.deepcopy(data)

def _invalidate_config_cache(new_data=None):
    """Reset the config cache. Call after any in-process write to config.json."""
    global _config_cache_mtime, _config_cache_data
    with _config_cache_lock:
        _config_cache_mtime = 0.0
        _config_cache_data = _copy.deepcopy(new_data) if new_data is not None else None

# Cortex (local AI agent) paths
CORTEX_PID_PATH = get_data_path('tmp/cortex.pid')
CORTEX_IPC_CMD_DIR = get_data_path('ipc/cortex_commands')
CORTEX_IPC_RESULT_DIR = get_data_path('ipc/cortex_results')
CORTEX_IPC_EVENTS_DIR = get_data_path('ipc/cortex_events')
# off windows logs/ is the daemon's alone, so hoot logs into a directory the
# data-root mode table opens to the group
CORTEX_LOG_DIR = get_data_path('logs' if _IS_WINDOWS else 'logs/cortex')
# off windows the token store is the daemon's alone too: it publishes its
# access token here for hoot (auth_manager.PublishedToken)
CORTEX_TOKEN_PATH = get_data_path('ipc/cortex_token.json')


def is_cortex_enabled(config=None):
    """True if cortex.enabled is truthy. Reads from disk when config is None."""
    if config is None:
        config = read_config()
    return bool(config.get('cortex', {}).get('enabled', False))

# Swoop (remote KVM streamer) paths. On Windows the streamer is installed at
# {app}\swoop\owlette-swoop.exe by the installer and spawned by the service;
# elsewhere it is the desktop app's sidecar, launched by the app.
SWOOP_EXE_NAME = 'owlette-swoop.exe' if _IS_WINDOWS else 'owlette-swoop'
# The streamer rotates this directory itself; cleanup_old_logs() is
# deliberately non-recursive and must stay that way.
SWOOP_LOG_DIR = get_data_path('logs/swoop')
SWOOP_IPC_DIR = get_data_path('ipc/swoop')

# Where the streamer is installed on each POSIX platform: inside the app bundle
# on macOS, which is what lets the app launch it as its own child. Fixed
# prefixes, like _POSIX_PYTHON_PATHS.
_POSIX_SWOOP_PATHS = {
    'darwin': '/Applications/owlette.app/Contents/MacOS/owlette-swoop',
    'linux': '/opt/owlette/swoop/owlette-swoop',
}


def get_swoop_dir():
    """Install directory of the swoop streamer — <install root>\\swoop on
    Windows, the directory of the platform's fixed path elsewhere (None where
    there is none).

    Never creates it, and must not be made to. The installer lays it down as
    SYSTEM with a protected DACL, and that ownership is what the spawn path
    trusts; creating it here would hand that trust to whatever already sits at
    the path. Absent means swoop is not installed.
    """
    if not _IS_WINDOWS:
        candidate = _POSIX_SWOOP_PATHS.get(sys.platform)
        return os.path.dirname(candidate) if candidate else None
    install_root = os.path.dirname(os.path.dirname(get_path()))
    return os.path.join(install_root, 'swoop')


def get_swoop_exe_path():
    """Full path to the swoop streamer, or None when not installed. Resolved
    from the install root like get_desktop_exe_path() on Windows, so a
    relocated install works. None is how "swoop unavailable" reaches the
    capability heartbeat.
    """
    if _IS_WINDOWS:
        candidate = os.path.join(get_swoop_dir(), SWOOP_EXE_NAME)
    else:
        candidate = _POSIX_SWOOP_PATHS.get(sys.platform)
    return candidate if candidate and os.path.exists(candidate) else None

# LOGGING
def get_log_level_from_config():
    """logging.* level constant from config.json; INFO if missing or invalid."""
    try:
        level_str = read_config(['logging', 'level'])
        if not level_str:
            return logging.INFO

        level_map = {
            'DEBUG': logging.DEBUG,
            'INFO': logging.INFO,
            'WARNING': logging.WARNING,
            'ERROR': logging.ERROR,
            'CRITICAL': logging.CRITICAL
        }

        return level_map.get(level_str.upper(), logging.INFO)
    except Exception as e:
        return logging.INFO

def cleanup_old_logs(max_age_days=90):
    """Delete log files older than max_age_days. Returns the count deleted."""
    try:
        import time
        log_dir = get_data_path('logs')

        if not os.path.exists(log_dir):
            return 0

        cutoff_time = time.time() - (max_age_days * 24 * 60 * 60)
        deleted_count = 0
        total_size_freed = 0

        for filename in os.listdir(log_dir):
            file_path = os.path.join(log_dir, filename)

            if not os.path.isfile(file_path):
                continue

            if not (filename.endswith('.log') or '.log.' in filename):
                continue

            file_mtime = os.path.getmtime(file_path)
            if file_mtime < cutoff_time:
                try:
                    file_size = os.path.getsize(file_path)
                    os.remove(file_path)
                    deleted_count += 1
                    total_size_freed += file_size
                    logging.debug(f"Deleted old log file: {filename} ({round(file_size / 1024 / 1024, 2)} MB)")
                except Exception as e:
                    logging.warning(f"Could not delete old log file {filename}: {e}")

        if deleted_count > 0:
            mb_freed = round(total_size_freed / 1024 / 1024, 2)
            logging.info(f"[OK] Log cleanup complete: {deleted_count} file(s) deleted, {mb_freed} MB freed")

        return deleted_count

    except Exception as e:
        logging.error(f"Error during log cleanup: {e}")
        return 0

# 2 MB is generous for one installer run and caps the on-disk worst case
# (current + .1) at ~4 MB.
EXTERNAL_LOG_MAX_BYTES = 2 * 1024 * 1024


def rotate_log_if_oversized(log_path, max_bytes=EXTERNAL_LOG_MAX_BYTES):
    """Rotate ONCE (``<name>`` -> ``<name>.1``) when the file exceeds max_bytes.

    For logs an external process appends to forever — the Inno Setup installer's
    ``/LOG=`` file — which our RotatingFileHandler doesn't cover and
    cleanup_old_logs never ages out (every update refreshes the mtime).

    Deliberately dumb: one rename, no handlers, no locks — this log must survive
    the upgrade it documents. Never raises. True if a rotation happened.
    """
    try:
        if not os.path.exists(log_path):
            return False
        size = os.path.getsize(log_path)
        if size <= max_bytes:
            return False
        # os.replace overwrites .1 atomically — exactly one generation, never a chain.
        os.replace(log_path, f"{log_path}.1")
        logging.info(
            f"Rotated oversized log {os.path.basename(log_path)} "
            f"({round(size / 1024 / 1024, 2)} MB) to .1"
        )
        return True
    except Exception as e:
        # An unrotated log is a disk-space annoyance; failing the caller (an
        # in-progress agent update) would be far worse.
        logging.warning(f"Could not rotate log {log_path}: {e}")
        return False


def get_log_tail(log_name='service', lines=100):
    """Read the last N lines from a log file. Returns empty string on failure."""
    try:
        log_path = get_data_path(f'logs/{log_name}.log')
        if not os.path.exists(log_path):
            return ''
        with open(log_path, 'r', encoding='utf-8', errors='replace') as f:
            all_lines = f.readlines()
            return ''.join(all_lines[-lines:])
    except Exception as e:
        logging.warning(f"Failed to read log tail: {e}")
        return ''


def initialize_logging(log_file_name, level=logging.INFO):
    # the handler opens its file at once, so logs\ comes first; the other
    # directories are created after it so what their creation logs (an
    # untrusted cortex ipc directory) lands in this file, not on stderr.
    os.makedirs(get_data_path('logs'), exist_ok=True)

    log_file_path = get_data_path(f'logs/{log_file_name}.log')

    log_formatter = logging.Formatter('%(asctime)s - %(levelname)s - %(message)s')

    # mode='a': never truncate — history is what crash triage runs on.
    # 60 MB retention (current + 5 x 10 MB). encoding='utf-8' because Windows
    # defaults to cp1252 and non-ASCII log content (the '→' in several status
    # messages) would raise UnicodeEncodeError; errors='backslashreplace' makes
    # the handler uncrashable. Matches get_log_tail() and the cortex.log handler.
    log_handler = RotatingFileHandler(log_file_path, mode='a', maxBytes=10*1024*1024, backupCount=5, encoding='utf-8', errors='backslashreplace', delay=0)

    log_handler.setFormatter(log_formatter)

    logger = logging.getLogger()
    logger.setLevel(level)
    logger.addHandler(log_handler)

    _log_startup_banner(level, log_file_path)
    ensure_data_directories()


def _get_windows_version_string():
    """Return friendly Windows version e.g. 'Windows 11 Pro 23H2 (Build 22631)'.
    Falls back to platform.version() if registry read fails."""
    product, display, build = _windows_version_parts()
    if not product:
        return platform.version()
    edition = f"{product} {display}".strip()
    return f"{edition} (Build {build})" if build else edition


def _log_startup_banner(level, log_file_path):
    """Rich startup banner logged immediately after logging is configured."""
    import sys
    sep = "=" * 70
    logging.info(sep)
    logging.info(f"  OWLETTE AGENT STARTING - v{APP_VERSION}")
    logging.info(sep)
    logging.info(f"  Hostname     : {get_hostname()}")
    logging.info(f"  Timezone     : {get_machine_timezone() or 'unknown'}")
    logging.info(f"  Environment  : {get_environment()}")
    logging.info(f"  API base     : {get_api_base_url()}")
    logging.info(f"  Python       : {sys.version.split()[0]}  ({sys.executable})")
    logging.info(f"  Windows      : {_get_windows_version_string()}")
    logging.info(f"  Install path : {get_path()}")
    logging.info(f"  Data path    : {get_data_path()}")
    logging.info(f"  Log file     : {log_file_path}")
    logging.info(f"  Log level    : {logging.getLevelName(level)}")
    logging.info(sep)


def log_startup_system_snapshot():
    """Log CPU, RAM, disk, GPU, and IP info at startup. Non-fatal if anything fails."""
    try:
        cpu_name = get_cpu_name()
        cpu_logical = psutil.cpu_count(logical=True)
        cpu_physical = psutil.cpu_count(logical=False)
        mem_gb = round(psutil.virtual_memory().total / (1024 ** 3), 1)

        try:
            sys_disk = psutil.disk_usage('C:\\')
            disk_str = f"{round(sys_disk.free / (1024**3), 1)} GB free of {round(sys_disk.total / (1024**3), 1)} GB"
        except Exception:
            disk_str = "unavailable"

        ips = _get_primary_ips()

        sep = "-" * 70
        logging.info(sep)
        logging.info("  SYSTEM SNAPSHOT")
        logging.info(sep)
        logging.info(f"  CPU          : {cpu_name}")
        logging.info(f"  Cores        : {cpu_physical} physical / {cpu_logical} logical")
        logging.info(f"  RAM          : {mem_gb} GB total")
        logging.info(f"  Disk (C:\\)   : {disk_str}")
        try:
            gpus = get_gpus()
            if gpus:
                for i, gpu in enumerate(gpus):
                    vram_gb = round(gpu.memoryTotal / 1024, 1)
                    logging.info(f"  GPU {i}         : {gpu.name}  ({vram_gb} GB VRAM)")
            else:
                logging.info("  GPU           : none detected")
        except Exception:
            logging.info("  GPU           : detection failed")
        logging.info(f"  IP address(es): {', '.join(ips) if ips else 'unavailable'}")
        logging.info(sep)
    except Exception as e:
        logging.warning(f"System snapshot failed (non-fatal): {e}")


def _get_primary_ips():
    """Return list of non-loopback IPv4 addresses."""
    ips = []
    try:
        for _iface, addrs in psutil.net_if_addrs().items():
            for addr in addrs:
                if addr.family == socket.AF_INET and not addr.address.startswith('127.'):
                    ips.append(addr.address)
    except Exception:
        pass
    return ips


def log_watchdog_restart_block(snapshot: dict):
    """Log a visually distinct banner when the self-restart watchdog fires.

    Tagged [WATCHDOG-RESTART] for easy grep across rotated log files. Also
    emits a single [WATCHDOG-JSON] line with the full snapshot for machine
    parsing (jq / Loki / ELK).
    """
    try:
        sep = "=" * 70
        logging.info(sep)
        logging.info("  [WATCHDOG-RESTART] INITIATING PROCESS EXIT FOR SELF-RECOVERY")
        logging.info(sep)
        logging.info(f"  Reason code        : {snapshot.get('reason_code', 'unknown')}")
        logging.info(f"  Seconds since OK   : {snapshot.get('seconds_since_last_success', 'n/a')}")
        logging.info(f"  Consecutive fails  : {snapshot.get('consecutive_failures', 'n/a')}")
        logging.info(f"  Internet (TCP)     : {snapshot.get('internet_check_tcp', 'n/a')}")
        logging.info(f"  Last error         : {snapshot.get('last_error', 'n/a')}")
        logging.info(f"  Process uptime (s) : {snapshot.get('process_uptime_s', 'n/a')}")
        logging.info(f"  Restarts in window : {snapshot.get('restart_count_in_window', 'n/a')}")
        logging.info(f"  Restart ID         : {snapshot.get('restart_id', 'n/a')}")
        logging.info(f"  Timestamp (UTC)    : {snapshot.get('timestamp_utc', 'n/a')}")
        logging.info(sep)
        logging.info("[WATCHDOG-JSON] " + json.dumps(snapshot, default=str))
    except Exception as e:
        logging.error(f"log_watchdog_restart_block failed: {e}")


def log_watchdog_restart_replay(snapshot: dict):
    """Log a block on startup when the previous process exited via watchdog."""
    try:
        sep = "-" * 70
        logging.info(sep)
        logging.info("  [WATCHDOG-RESTART REPLAY] previous process exited via self-restart watchdog")
        logging.info(sep)
        logging.info(f"  Reason code        : {snapshot.get('reason_code', 'unknown')}")
        logging.info(f"  Restart ID         : {snapshot.get('restart_id', 'n/a')}")
        logging.info(f"  Timestamp (UTC)    : {snapshot.get('timestamp_utc', 'n/a')}")
        logging.info(f"  Seconds since OK   : {snapshot.get('seconds_since_last_success', 'n/a')}")
        logging.info(f"  Last error         : {snapshot.get('last_error', 'n/a')}")
        logging.info(f"  Submitted          : {'yes' if snapshot.get('submitted_at') else 'pending firestore submission'}")
        logging.info(sep)
    except Exception as e:
        logging.warning(f"log_watchdog_restart_replay failed (non-fatal): {e}")


def log_startup_config_summary():
    """Log key config values at startup. Non-fatal if config unreadable."""
    try:
        config = read_config()
        if not config:
            logging.warning("Config summary: config.json not readable")
            return
        fb = config.get('firebase', {})
        lg = config.get('logging', {})
        sep = "-" * 70
        logging.info(sep)
        logging.info("  CONFIG SUMMARY")
        logging.info(sep)
        logging.info(f"  Firebase enabled : {fb.get('enabled', False)}")
        logging.info(f"  Site ID          : {fb.get('site_id', 'not set')}")
        logging.info(f"  Log level (cfg)  : {lg.get('level', 'INFO')}")
        logging.info(f"  Processes        : {len(config.get('processes', []))} configured")
        logging.info(f"  Cortex enabled   : {config.get('cortex', {}).get('enabled', False)}")
        logging.info(sep)
    except Exception as e:
        logging.warning(f"Config summary failed (non-fatal): {e}")


class FirebaseLogHandler(logging.Handler):
    """Ships log records to Firestore for centralized multi-agent monitoring."""
    def __init__(self, firebase_client, errors_only=True):
        """errors_only: ship only ERROR and CRITICAL."""
        super().__init__()
        self.firebase_client = firebase_client
        self.errors_only = errors_only
        self.buffer = []
        self.max_buffer_size = 50

    def emit(self, record):
        """Buffer a log record for shipping to Firebase."""
        try:
            if self.errors_only and record.levelno < logging.ERROR:
                return

            log_entry = {
                'timestamp': record.created,
                'level': record.levelname,
                'message': self.format(record),
                'logger': record.name,
                'filename': record.filename,
                'line': record.lineno
            }

            self.buffer.append(log_entry)

            # CRITICAL ships immediately; everything else batches.
            if record.levelno >= logging.CRITICAL or len(self.buffer) >= self.max_buffer_size:
                self.flush()

        except Exception:
            # A logging failure must never crash the app.
            self.handleError(record)

    def flush(self):
        """Ship buffered logs to Firebase."""
        if not self.buffer or not self.firebase_client:
            return

        try:
            self.firebase_client.ship_logs(self.buffer.copy())
            self.buffer.clear()
        except Exception:
            # A logging failure must never crash the app.
            pass

def add_firebase_log_handler(firebase_client):
    """Attach the Firestore log handler to the root logger, if config enables it."""
    try:
        shipping_config = read_config(['logging', 'firebase_shipping'])
        if not shipping_config or not shipping_config.get('enabled', False):
            return

        errors_only = shipping_config.get('ship_errors_only', True)

        firebase_handler = FirebaseLogHandler(firebase_client, errors_only=errors_only)
        firebase_handler.setFormatter(logging.Formatter('%(asctime)s - %(levelname)s - %(message)s'))

        logger = logging.getLogger()
        logger.addHandler(firebase_handler)

        logging.info(f"[OK] Firebase log shipping enabled (errors_only: {errors_only})")

    except Exception as e:
        logging.warning(f"Could not enable Firebase log shipping: {e}")

# CONFIG JSON

def load_config():
    try:
        config = read_json_from_file(CONFIG_PATH)
        return config
        
    except FileNotFoundError as e:
        logging.error(f"Failed to load config: {e}")
        return generate_config_file()

def save_config(config=None):
    if config is None:
        config = read_json_from_file(CONFIG_PATH)

    # Strip runtime-only fields before persisting — these belong in app_states.json, not config
    for process in config.get('processes', []):
        process.pop('status', None)

    write_json_to_file(config, CONFIG_PATH)
  
# Migrate config.json forward from any version < CONFIG_VERSION.
def upgrade_config():
    config = read_json_from_file(CONFIG_PATH)
    if config:
        current_version = config.get('version', '0.0.0')

        if version.parse(current_version) < version.parse(CONFIG_VERSION):
            config['version'] = CONFIG_VERSION

            for process in config['processes']:
                if 'autostart_process' in process:
                    process['autolaunch'] = process.pop('autostart_process')
                elif 'autolaunch_process' in process:
                    process['autolaunch'] = process.pop('autolaunch_process')

                # Ensure all necessary keys are in each process object
                for key in ['id', 'name', 'exe_path', 'file_path', 'cwd', 'time_delay', 'time_to_init', 'relaunch_attempts', 'autolaunch', 'visibility', 'priority']:
                    if key == 'visibility':
                        process.setdefault(key, 'Show')
                    elif key == 'priority':
                        process.setdefault(key, 'Normal')
                    elif key == 'cwd':
                        process.setdefault(key, None)
                    else:
                        process.setdefault(key, '')

            # Add logging configuration if missing (v1.4.0+)
            if 'logging' not in config:
                config['logging'] = {
                    "level": "INFO",
                    "max_age_days": 90,
                    "firebase_shipping": {
                        "enabled": False,
                        "ship_errors_only": True
                    }
                }
                logging.info("Added logging configuration to config.json (v1.4.0)")

            # Add environment if missing (v1.5.0+), inferred from api_base
            if 'environment' not in config:
                existing_api_base = config.get('firebase', {}).get('api_base', '')
                if 'dev.owlette.app' in existing_api_base:
                    config['environment'] = 'development'
                else:
                    config['environment'] = 'production'
                logging.info(f"Added environment configuration to config.json (v1.5.0): {config['environment']}")

            # Migrate autolaunch → launch_mode (v1.6.0+)
            for process in config.get('processes', []):
                if 'launch_mode' not in process:
                    if process.get('autolaunch', False):
                        process['launch_mode'] = 'always'
                    else:
                        process['launch_mode'] = 'off'
                    logging.info(f"Migrated process '{process.get('name', '?')}' autolaunch={process.get('autolaunch')} -> launch_mode={process['launch_mode']}")
                # Always derive autolaunch for backward compat with older agents
                process['autolaunch'] = process.get('launch_mode', 'off') != 'off'
                if 'schedules' not in process:
                    process['schedules'] = None

            # 'version' first
            ordered_config = {'version': config['version']}
            for key in config:
                if key != 'version':
                    ordered_config[key] = config[key]

            write_json_to_file(ordered_config, CONFIG_PATH)

        # Temperature toggle backfill (v1.7.0) — deliberately OUTSIDE the
        # version gate: a remote config pull wholesale-replaces config.json
        # (owlette_service.handle_config_update) and can drop the section
        # until the cloud doc carries it. Readers treat a missing key as
        # enabled (`is False` sentinel) so behavior never changes; this just
        # keeps the toggle visible/editable and lets startup sync push it to
        # Firestore. Idempotent — one dict lookup per boot once present.
        if 'temperature' not in config:
            config['temperature'] = {"enabled": True}
            ordered_config = {'version': config['version']}
            for key in config:
                if key != 'version':
                    ordered_config[key] = config[key]
            write_json_to_file(ordered_config, CONFIG_PATH)
            logging.info("Added temperature configuration to config.json (v1.7.0)")

    else:
        # CRITICAL: an existing-but-unreadable config (file lock) must NOT be
        # regenerated — that wipes the firebase section and unregisters the agent.
        if os.path.exists(CONFIG_PATH):
            logging.warning(f"Config file exists but couldn't be read (file lock?). Skipping upgrade.")
            logging.warning("If this persists, check file permissions and locks.")
            return

        logging.info("Config file doesn't exist, generating default...")
        new_config = generate_config_file()
        write_json_to_file(new_config, CONFIG_PATH)

# Schedule utility for launch_mode='scheduled'
def is_within_schedule(schedules, timezone_str=None):
    """True if now falls in ANY schedule block's window, or if schedules is
    empty (safety fallback). timezone_str is IANA; local time when None.
    """
    if not schedules or not isinstance(schedules, (list, tuple)):
        return True  # No schedules = always active (safety fallback)

    from datetime import datetime, time as dt_time
    try:
        from zoneinfo import ZoneInfo
    except ImportError:
        from backports.zoneinfo import ZoneInfo

    try:
        tz = ZoneInfo(timezone_str) if timezone_str else None
    except (KeyError, Exception):
        logging.warning(f"Invalid timezone '{timezone_str}', falling back to local time")
        tz = None
    now = datetime.now(tz)
    day_names = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    current_day = day_names[now.weekday()]
    current_time = now.time()

    prev_day = day_names[(day_names.index(current_day) - 1) % 7]

    # a malformed block or range is skipped, never raised: a raise here leaves
    # the main loop, and owlette-host (launchd, systemd) relaunches the agent
    # into the same config
    for block in schedules:
        if not isinstance(block, dict):
            continue
        days = block.get('days', day_names)
        ranges = block.get('ranges', [])
        if not isinstance(days, (list, tuple)) or not isinstance(ranges, (list, tuple)):
            continue
        for time_range in ranges:
            try:
                start_h, start_m = map(int, time_range['start'].split(':'))
                stop_h, stop_m = map(int, time_range['stop'].split(':'))
                start = dt_time(start_h, start_m)
                stop = dt_time(stop_h, stop_m)
            except (ValueError, KeyError, TypeError, AttributeError):
                continue
            if start <= stop:
                if current_day in days and start <= current_time <= stop:
                    return True
            else:
                # Overnight (e.g. 22:00-01:00). Before midnight: today scheduled.
                if current_day in days and current_time >= start:
                    return True
                # After midnight: the *previous* day must be scheduled.
                if prev_day in days and current_time <= stop:
                    return True
    return False


def compute_scheduled_instant(date_obj, time_str, timezone_str=None):
    """Timezone-aware datetime for date_obj + time_str ("HH:MM", 24h).

    The reboot scheduler uses this to compare an entry's {date, time} against now
    and boot_time. timezone_str is IANA; local time when None. None if time_str is
    malformed. Across a DST forward jump the result is the closest valid post-gap
    instant (zoneinfo default) — the entry fires just after the gap.
    """
    from datetime import datetime, time as dt_time
    try:
        from zoneinfo import ZoneInfo
    except ImportError:
        from backports.zoneinfo import ZoneInfo

    try:
        h, m = map(int, time_str.split(':'))
        wall_time = dt_time(h, m)
    except (ValueError, AttributeError):
        return None

    try:
        tz = ZoneInfo(timezone_str) if timezone_str else None
    except (KeyError, Exception):
        logging.warning(f"Invalid timezone '{timezone_str}', falling back to local time")
        tz = None

    naive = datetime.combine(date_obj, wall_time)
    return naive.replace(tzinfo=tz) if tz else naive.astimezone()


def read_json_from_file(file_path, max_retries=3, initial_delay=0.1):
    """Read JSON, retrying past cross-process file locks.

    initial_delay doubles per attempt. Returns {} on any error or missing file —
    never None, because callers index the result unguarded.
    """
    with _CrossProcessLock(), json_lock:
        for attempt in range(max_retries):
            try:
                with open(file_path, 'r') as f:
                    content = f.read().strip()
                    if not content:
                        logging.debug(f"{file_path} is empty, returning empty dict")
                        return {}
                    data = json.loads(content)
                    return data

            except FileNotFoundError:
                logging.debug(f"{file_path} not found, returning empty dict")
                return {}

            except json.JSONDecodeError as e:
                logging.error(f"Failed to decode JSON from {file_path}: {e}")
                return {}

            except PermissionError as e:
                # Locked by another process — back off and retry.
                if attempt < max_retries - 1:
                    delay = initial_delay * (2 ** attempt)  # 0.1s, 0.2s, 0.4s
                    logging.warning(f"File locked during read, retrying in {delay}s... (attempt {attempt + 1}/{max_retries}): {e}")
                    time.sleep(delay)
                else:
                    logging.error(f"Failed to read after {max_retries} attempts (file locked): {e}")
                    return {}

            except Exception as e:
                logging.error(f"An error occurred while reading the file {file_path}: {e}")
                return {}

        return {}  # All retries exhausted

def open_new_file(temp_path, mode=0o600):
    """A descriptor on a temp file this process created itself.

    Off Windows `config/` and `tmp/` are group-writable, so a fixed temp name
    the daemon is about to write is one the kiosk session can occupy first: a
    plain open would follow a symlink and hand a root-owned file outside the
    tree the write, the mode and the group that follow, and os.replace would
    then move the link over the destination. A stale temp from a killed write
    is removed, O_EXCL refuses anything still under the name, and O_NOFOLLOW
    refuses a link planted in the race.
    """
    try:
        os.unlink(temp_path)
    except FileNotFoundError:
        pass
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    return os.open(temp_path, flags, mode)


def _carry_file_identity(destination, temp_fd):
    """Carry the destination's mode and group onto its replacement.

    POSIX only, and onto the descriptor rather than the name: the temp file
    sits in a group-writable directory, so a path-based chmod is one more thing
    that can be redirected between the write and the replace. A destination
    that is not a file of its own — missing, or a link planted in that same
    directory — has no identity to carry and takes its directory's instead.

    The write is a temp file plus os.replace, so a file the data-root mode table
    opened to the desktop app — config.json is 0660 root:<group> — would
    otherwise come back at the daemon's umask and lock that writer out until the
    next service start.
    """
    if _IS_WINDOWS:
        return
    try:
        existing = os.lstat(destination)
    except OSError:
        existing = None
    if existing is None or stat.S_ISLNK(existing.st_mode):
        _seed_file_identity(destination, temp_fd)
        return
    try:
        # 0o777 and not 0o7777: a setuid or setgid bit sitting on the
        # destination is not one to carry onto a file the daemon wrote as root.
        os.fchmod(temp_fd, existing.st_mode & 0o777)
        if os.fstat(temp_fd).st_gid != existing.st_gid:
            os.fchown(temp_fd, -1, existing.st_gid)
    except OSError as e:
        logging.debug(
            f"Could not carry {destination}'s mode onto its replacement: {e}"
        )


def _seed_file_identity(destination, temp_fd):
    """Give a file written for the first time the access its directory grants.

    There is no mode to carry yet, and the daemon's umask would leave the file
    0600 root inside a directory the mode table opened to the group — config.json
    on a machine paired before the next service start is exactly that file.
    """
    try:
        directory = os.stat(os.path.dirname(destination) or '.')
        if not directory.st_mode & stat.S_IWGRP:
            return
        os.fchmod(temp_fd, 0o660)
        if os.fstat(temp_fd).st_gid != directory.st_gid:
            os.fchown(temp_fd, -1, directory.st_gid)
    except OSError as e:
        logging.debug(
            f"Could not open {destination} to the group of the directory "
            f"holding it: {e}"
        )


# app_states.json is also replaced by user-session writers (the desktop app,
# owlette_scout), so its dacl keeps modify for the console user. config.json
# keeps its directory's inherited acl: the console user edits it (desktop app,
# pairing) by replacing the file, which a read-only dacl would refuse. both are
# the import-time paths, so a test that redirects the module constants writes
# as it always did.
_CONSOLE_WRITABLE_JSON = os.path.normcase(RESULT_FILE_PATH)
_USER_EDITED_JSON = os.path.normcase(CONFIG_PATH)

# files whose dacl step has already failed once; later failures log at debug.
_json_dacl_failures = set()


def _json_file_dacl(file_path):
    """The protected DACL a writer gives file_path, or None to leave the file
    its directory's inherited ACL.

    A SYSTEM writer protects every file but config.json: SYSTEM and
    Administrators full, Users read, and the console user modify on
    app_states.json. A user-session writer protects app_states.json only, with
    modify for itself (it is the console user), so its write does not reopen the
    file to every local account.
    """
    path = os.path.normcase(file_path)
    if path == _USER_EDITED_JSON:
        return None
    console_writable = path == _CONSOLE_WRITABLE_JSON
    if is_system_process():
        modify_sid = acl_hardening.console_user_sid() if console_writable else None
    elif console_writable and _process_user_sid() is not None:
        import win32security
        modify_sid = win32security.ConvertStringSidToSid(_process_user_sid())
    else:
        return None

    import ntsecuritycon as ntc
    dacl = [
        (acl_hardening.SID_SYSTEM, ntc.FILE_ALL_ACCESS, 0),
        (acl_hardening.SID_ADMINISTRATORS, ntc.FILE_ALL_ACCESS, 0),
        (acl_hardening.SID_USERS, ntc.FILE_GENERIC_READ, 0),
    ]
    if modify_sid is not None:
        modify = (
            ntc.FILE_GENERIC_READ | ntc.FILE_GENERIC_WRITE
            | ntc.FILE_GENERIC_EXECUTE | ntc.DELETE
        )
        dacl.append((modify_sid, modify, 0))
    return dacl


def _write_new_file_with_dacl(path, payload, dacl, dacl_first=False):
    """Create path, which must not exist yet, write payload and set dacl as its
    protected DACL, all through one handle that shares nothing.

    No other process can open the file between its creation and the DACL, and
    an open handle keeps the access it was granted, so the DACL is set on this
    handle rather than by name after the close. A link at path counts as an
    existing file, so nothing is ever created where a link points. Raises
    OSError as open() would when the file cannot be created, and AclApplyError
    when only the DACL step failed (the file exists either way).

    dacl_first sets the DACL before the first byte, so a DACL failure leaves an
    empty file and the payload nowhere on disk — what the token store needs.
    Without it the payload stands and only the DACL step is reported, which is
    what the status files need: their write must not depend on it.
    """
    import pywintypes
    import win32con
    import win32file
    import win32security

    try:
        handle = win32file.CreateFile(
            path, win32file.GENERIC_WRITE | win32con.WRITE_DAC, 0, None,
            win32file.CREATE_NEW,
            win32file.FILE_ATTRIBUTE_NORMAL | win32file.FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
    except pywintypes.error as e:
        # the winerror picks the OSError subclass, so a sharing violation
        # retries like any other lock.
        raise OSError(0, e.strerror, path, e.winerror) from e
    try:
        if not dacl_first:
            win32file.WriteFile(handle, payload)
        try:
            acl = win32security.ACL()
            for sid, mask, flags in dacl:
                acl.AddAccessAllowedAceEx(win32security.ACL_REVISION, flags, mask, sid)
            win32security.SetSecurityInfo(
                handle, win32security.SE_FILE_OBJECT,
                win32security.DACL_SECURITY_INFORMATION
                | win32security.PROTECTED_DACL_SECURITY_INFORMATION,
                None, None, acl, None,
            )
        except Exception as e:
            raise acl_hardening.AclApplyError(
                f"failed to apply DACL to {path}: {e}"
            ) from e
        if dacl_first:
            win32file.WriteFile(handle, payload)
    finally:
        handle.Close()


def _write_protected_temp(temp_path, file_path, data, dacl):
    """Write data to temp_path as a file this process creates, carrying dacl.

    A leftover or planted temp file is removed first: whoever created a file
    owns it, and its owner can rewrite any DACL set on it. A DACL failure is
    non-fatal: the write stands with the inherited ACL, logged once per file.
    """
    # the bytes open(..., 'w') + json.dump write: ascii, platform line endings.
    payload = json.dumps(data, indent=4).replace('\n', os.linesep).encode('ascii')
    try:
        os.remove(temp_path)
    except FileNotFoundError:
        pass
    try:
        _write_new_file_with_dacl(temp_path, payload, dacl)
    except acl_hardening.AclApplyError as e:
        if file_path in _json_dacl_failures:
            logging.debug(f"{e}; {file_path} keeps its inherited permissions")
        else:
            _json_dacl_failures.add(file_path)
            logging.warning(f"{e}; {file_path} keeps its inherited permissions")


def write_json_to_file(data, file_path, max_retries=3, initial_delay=0.1):
    """Atomically write JSON (temp file + replace), retrying past file locks.

    initial_delay doubles per attempt. A caller that passes max_retries=1
    retries on its own schedule, so its lock is logged at debug, not error.
    When _json_file_dacl gives the file a DACL, the temp file carries it before
    the rename, so the replaced file never inherits its directory's
    user-writable ACL.
    """
    with _CrossProcessLock(), json_lock:
        temp_path = file_path + '.tmp'
        dacl = _json_file_dacl(file_path)

        for attempt in range(max_retries):
            try:
                if dacl is not None:
                    _write_protected_temp(temp_path, file_path, data, dacl)
                else:
                    with os.fdopen(open_new_file(temp_path), 'w') as f:
                        json.dump(data, f, indent=4)
                        _carry_file_identity(file_path, f.fileno())

                # os.replace is atomic on Windows; os.rename is not.
                os.replace(temp_path, file_path)

                return

            except PermissionError as e:
                # Locked by another process — back off and retry.
                if attempt < max_retries - 1:
                    delay = initial_delay * (2 ** attempt)  # 0.1s, 0.2s, 0.4s
                    logging.warning(f"File locked, retrying in {delay}s... (attempt {attempt + 1}/{max_retries}): {e}")
                    time.sleep(delay)
                else:
                    # a single-attempt caller tries again on its next tick.
                    log = logging.debug if max_retries == 1 else logging.error
                    log(f"Failed to write after {max_retries} attempts (file locked): {e}")
                    if os.path.exists(temp_path):
                        try:
                            os.remove(temp_path)
                        except Exception:
                            pass

            except Exception as e:
                # Not a lock — retrying won't help.
                if os.path.exists(temp_path):
                    try:
                        os.remove(temp_path)
                    except Exception:
                        pass
                logging.error(f"An error occurred while writing to the file: {e}")
                break


def harden_existing_json(file_path):
    """Give a file that already exists the DACL a SYSTEM write would give it,
    without touching its contents.

    A file an earlier version created carries the ACL it was created under until
    something writes it, and on an idle machine that can be never. Only a SYSTEM
    process does this, only for a file whose DACL the writer would set, and only
    when acl_hardening.is_trusted_owner accepts it — SYSTEM or Administrators
    owns it, and it is neither a link nor a reparse point. Never raises: a
    failure is logged and the caller carries on.
    """
    try:
        if not is_system_process() or not os.path.exists(file_path):
            return
        dacl = _json_file_dacl(file_path)
        if dacl is None:
            return
        if not acl_hardening.is_trusted_owner(file_path):
            logging.warning(
                f"Leaving the permissions on {file_path} alone: it is not owned "
                f"by SYSTEM or Administrators, or it is a link"
            )
            return
        if acl_hardening.matches(file_path, dacl):
            return
        acl_hardening.apply(file_path, dacl)
        logging.info(f"Re-asserted the permissions on {file_path}")
    except Exception as e:
        logging.warning(f"Could not re-assert the permissions on {file_path}: {e}")

# Default config, optionally merged into an existing one.
def generate_config_file(existing_config=None):
    # Carry the firebase section across — losing it unregisters the agent.
    preserved_firebase = None
    if existing_config is None and os.path.exists(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, 'r') as f:
                file_config = json.load(f)
                if 'firebase' in file_config:
                    preserved_firebase = file_config['firebase']
                    logging.debug("Preserving firebase section from existing config file")
        except Exception as e:
            logging.debug(f"Could not read existing config to preserve firebase: {e}")
            pass

    default_config = {
        "version": CONFIG_VERSION,
        "environment": "production",
        "processes": [],
        "logging": {
            "level": "INFO",
            "max_age_days": 90,
            "firebase_shipping": {
                "enabled": False,
                "ship_errors_only": True
            }
        },
        "sentry": {
            "enabled": False,
            "dsn": ""
        },
        "displays": {
            "enabled": True,
            "assigned": None,
            "remoteApplyEnabled": False
        },
        "temperature": {
            "enabled": True
        },
        "watchdog": {
            "enabled": True,
            "thresholds": {
                "failure_seconds": 360,
                "boot_grace_seconds": 180
            },
            "budget": {
                "max_per_window": 3,
                "window_seconds": 3600
            },
            "preconditions": {
                "require_internet": True,
                "fatal_error_suppression_seconds": 3600
            }
        }
    }

    if existing_config is None:
        if preserved_firebase:
            default_config['firebase'] = preserved_firebase
            logging.debug("Added preserved firebase section to generated config")
        return default_config

    # Update only missing keys
    for key, value in default_config.items():
        if key not in existing_config:
            existing_config[key] = value

    return existing_config

# Whole config, a key path within it, or one process entry by its ID.
def read_config(keys=None, process_list_id=None):
    config = _read_config_cached()

    if process_list_id:
        for process in config['processes']:
            if process['id'] == process_list_id:
                if keys:
                    item = process
                    for key in keys:
                        item = item.get(key, None)
                        if item is None:
                            return None
                    return item
                else:
                    return process

    elif keys:
        item = config
        for key in keys:
            item = item.get(key, None)
            if item is None:
                return None
        return item

    return config

def write_config(keys, value):
    """Set one nested key path in config.json, creating missing intermediates.

    `item.get(key, {})` used to walk into a detached dict whenever an
    intermediate was absent, so the write landed nowhere and was reported as a
    success — a silent no-op on any path the config had not grown yet.

    Raises ValueError when an intermediate exists but is not a dict: overwriting
    a scalar with a dict to make room would destroy whatever it held.

    Raises OSError when config.json exists but could not be read: a lock or a
    torn write reads as {}, and writing that back would drop every other
    section, `firebase` with it, and unpair the machine (upgrade_config guards
    the same way).
    """
    config = read_json_from_file(CONFIG_PATH)
    if not config and os.path.exists(CONFIG_PATH):
        raise OSError(
            f"Cannot write config path {'.'.join(map(str, keys))}: "
            f"{CONFIG_PATH} exists but could not be read"
        )

    item = config
    for depth, key in enumerate(keys[:-1]):
        child = item.get(key)
        if child is None:
            child = {}
            item[key] = child
        elif not isinstance(child, dict):
            raise ValueError(
                f"Cannot write config path {'.'.join(map(str, keys))}: "
                f"{'.'.join(map(str, keys[:depth + 1]))} holds "
                f"{type(child).__name__}, not an object"
            )
        item = child

    item[keys[-1]] = value

    write_json_to_file(config, CONFIG_PATH)
    # Publish to the cache so in-process reads see it without waiting on mtime.
    _invalidate_config_cache(config)

# PROCESS TERMINATION

def find_windows_by_pid(pid):
    """Find all top-level window handles (HWNDs) owned by a given PID."""
    import win32gui
    import win32process
    windows = []
    def enum_callback(hwnd, _):
        try:
            _, window_pid = win32process.GetWindowThreadProcessId(hwnd)
            if window_pid == pid and win32gui.IsWindowVisible(hwnd):
                windows.append(hwnd)
        except Exception:
            pass
    try:
        win32gui.EnumWindows(enum_callback, None)
    except Exception:
        pass
    return windows


def _reap_orphaned_descendants(snapshot, pid):
    """Kill descendants that outlived the process they belonged to.

    `snapshot` must predate the parent's exit — afterwards the parent/child link
    is gone and survivors are unattributable. Only called once the parent is
    confirmed dead. Matches (pid, create_time), not pid alone: Windows recycles
    pids fast and a bare match could kill an unrelated process.
    """
    reaped = []
    for child_pid, created in snapshot:
        try:
            child = psutil.Process(child_pid)
            if child.create_time() != created:
                continue  # pid was recycled — not our child
            name = child.name()
            child.terminate()
            try:
                child.wait(timeout=3)
            except psutil.TimeoutExpired:
                child.kill()
            reaped.append(f'{name} ({child_pid})')
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    if reaped:
        logging.info(
            f"Reaped {len(reaped)} orphaned child process(es) of {pid}: "
            f"{', '.join(reaped)}")
    return reaped


def graceful_terminate(pid, timeout=5, exe_path=None):
    """WM_CLOSE on Windows, then hard terminate. True if killed, False if gone.

    `exe_path` only decides whether to reap children. A .bat/.cmd target runs
    behind a cmd.exe wrapper (process_launcher.build_hidden_batch_command), so
    the tracked pid is the wrapper: killing it leaves the real process alive and
    untracked, still holding its port/GPU/files while the supervisor reports a
    clean restart. Children are snapshotted before the kill, reaped after.

    Do not make this unconditional — for a plain .exe the children are the app's
    own business (TouchDesigner tears down TouchEngine.exe during WM_CLOSE) and
    reaping would race that cleanup.
    """
    try:
        proc = psutil.Process(pid)
    except psutil.NoSuchProcess:
        return False

    # Snapshot while the parent lives — afterwards orphans are unattributable.
    wrapper_target = normalize_exe_path(exe_path).endswith(('.bat', '.cmd'))
    child_snapshot = []
    if wrapper_target:
        try:
            child_snapshot = [
                (c.pid, c.create_time()) for c in proc.children(recursive=True)
            ]
        except (psutil.NoSuchProcess, psutil.AccessDenied) as e:
            logging.debug(f"Could not enumerate children of {pid}: {e}")

    def _finish(result):
        # Reap even on result=False: the wrapper exiting on its own between the
        # snapshot and the kill orphans its children just the same.
        if wrapper_target:
            _reap_orphaned_descendants(child_snapshot, pid)
        return result

    # Graceful: WM_CLOSE every visible window. Windows only - there is no
    # POSIX analogue of a close request to a window, and terminate() below
    # already sends the SIGTERM a POSIX application is asked to exit on.
    if _IS_WINDOWS:
        import win32con
        import win32gui

        windows = find_windows_by_pid(pid)
        if windows:
            for hwnd in windows:
                try:
                    win32gui.PostMessage(hwnd, win32con.WM_CLOSE, 0, 0)
                except Exception:
                    pass

            try:
                proc.wait(timeout=timeout)
                logging.info(f"Process {pid} exited gracefully after WM_CLOSE")
                return _finish(True)
            except psutil.TimeoutExpired:
                logging.info(f"Process {pid} did not exit after WM_CLOSE ({timeout}s), forcing terminate")

    # Fall back to hard terminate
    try:
        proc.terminate()
        proc.wait(timeout=3)
        return _finish(True)
    except psutil.NoSuchProcess:
        return _finish(False)
    except psutil.TimeoutExpired:
        try:
            proc.kill()
            return _finish(True)
        except psutil.NoSuchProcess:
            return _finish(False)


# PROCESSES

def normalize_exe_path(path):
    """One spelling for the executable paths owlette compares.

    Windows is case-insensitive and accepts either separator, so a comparison
    there has to fold both. POSIX filesystems are case-sensitive and `/` is the
    only separator, so the path is compared exactly as the kernel reports it:
    folding it made /usr/bin/Foo and /usr/bin/foo the same file, and the
    separator swap stored "\\usr\\bin\\sleep" in every Linux identity record.
    """
    text = str(path or '')
    if sys.platform != 'win32':
        return text
    return text.replace('/', '\\').lower()


# A macOS application bundle names the directory LaunchServices opens, not the
# image the kernel runs: `/Applications/TouchDesigner.app` executes
# `Contents/MacOS/TouchDesigner`, and that inner path is what psutil reports.
_APP_BUNDLE_SUFFIX = '.app'
# A property list is read the way everything owlette opens out of a tree it did
# not build is — Info.plist belongs to whoever can write the bundle: bounded,
# off a descriptor on the entry itself, never through a link.
_PLIST_LIMIT = 1 << 20
# Windows has neither O_NOFOLLOW nor O_NONBLOCK, and needs O_BINARY for the
# bytes to arrive untranslated; the property lists read here are macOS's, but
# the suite reads them on every leg.
_PLIST_OPEN_FLAGS = (
    os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    | getattr(os, 'O_BINARY', 0)
)


def resolve_exec_target(exe_path):
    """The executable a configured path runs.

    On macOS an application bundle resolves to the binary its Info.plist names
    under Contents/MacOS — the image the kernel runs, and so the one every
    identity comparison sees. Every other path, and every path on every other
    platform, is returned as given. So is a bundle that does not resolve: a
    comparison against the bundle directory matches no live image, and a launch
    of it is refused as a path that is not an executable.

    Nothing below the bundle is followed through a link: the executable must be
    the bundle's own file, not whatever a planted `Contents` or `MacOS` entry
    points at.
    """
    text = str(exe_path or '')
    bundle = text.rstrip('/')
    if not _IS_MACOS or not bundle.endswith(_APP_BUNDLE_SUFFIX):
        return text
    executable = _bundle_executable(bundle)
    if executable is None:
        return text
    target = os.path.join(bundle, 'Contents', 'MacOS', executable)
    inside = os.path.join(os.path.realpath(bundle), 'Contents', 'MacOS', executable)
    if os.path.realpath(target) != inside or not os.path.isfile(target):
        logging.debug(f"{bundle} names {executable!r}, which is not its own file")
        return text
    return target


def read_plist(path):
    """The property list at `path`; None when there is none to read.

    A regular file of plausible size, opened without following a link and
    without blocking on a fifo planted in its place.
    """
    import plistlib
    from xml.parsers.expat import ExpatError

    try:
        fd = os.open(path, _PLIST_OPEN_FLAGS)
    except OSError as e:
        logging.debug(f"No readable property list at {path}: {e}")
        return None
    try:
        with os.fdopen(fd, 'rb') as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                logging.debug(f"{path} is not a regular file")
                return None
            data = f.read(_PLIST_LIMIT + 1)
        if len(data) > _PLIST_LIMIT:
            logging.debug(f"{path} is larger than a property list should be")
            return None
        return plistlib.loads(data)
    except (OSError, ValueError, ExpatError) as e:
        logging.debug(f"Could not read {path}: {e}")
        return None


def read_bundle_info(bundle):
    """A bundle's Contents/Info.plist as a dict; None when there is none to read."""
    info = read_plist(os.path.join(bundle, 'Contents', 'Info.plist'))
    return info if isinstance(info, dict) else None


def _bundle_executable(bundle):
    """The CFBundleExecutable a bundle's Info.plist names; None when it names
    nothing that could be a file inside Contents/MacOS."""
    info = read_bundle_info(bundle)
    executable = info.get('CFBundleExecutable') if info is not None else None
    if (not isinstance(executable, str) or executable in ('', '.', '..')
            or '/' in executable or '\0' in executable):
        return None
    return executable


def read_process_identity(pid):
    """Snapshot a live process's identity: {pid, create_time, exe}.

    The record half of the managed-or-inherited rule: owlette operations touch
    only processes owlette launched or deliberately inherited, and both cases
    are later proven by comparing this snapshot against the live process
    (identity_matches). The exe is stored through normalize_exe_path, so the
    record one run writes compares against the live process on the next
    without re-normalising on every check -- and on POSIX it is the path the
    kernel reports, not a Windows spelling of it.

    Returns None on ANY failure (dead pid, access denied, zombie) -- a caller
    that cannot read an identity must treat the process as unmanaged.
    """
    try:
        proc = psutil.Process(int(pid))
        # oneshot caches the underlying process handle/queries so create_time
        # and exe come from one consistent view of the process.
        with proc.oneshot():
            create_time = proc.create_time()
            exe = proc.exe() or ''
        return {
            'pid': int(pid),
            'create_time': create_time,
            'exe': normalize_exe_path(exe),
        }
    except Exception as e:
        logging.debug(f"read_process_identity({pid}) failed: {e}")
        return None


def identity_matches(record, pid):
    """True iff the live process at `pid` is the one `record` describes.

    Every destructive operation under the managed-or-inherited rule must prove
    the pid it is about to touch still belongs to the process owlette recorded;
    anything else is a refusal. create_time is compared EXACTLY, never with a
    tolerance: psutil returns the kernel-stamped creation time verbatim, two
    reads of the same process yield the identical float, and the JSON round
    trip through app_states.json preserves it bit-for-bit (repr-based float
    serialisation round-trips). Any difference therefore means the pid was
    recycled -- the same idiom _reap_orphaned_descendants relies on to avoid
    killing a stranger behind a reused pid. A tolerance window would reopen
    exactly that hole.

    exe is a sanity check only: with equal (pid, create_time) a differing exe
    means the record itself is corrupt, which earns a warning -- and is still
    a refusal. Missing/None/malformed record -> False. Never raises.
    """
    if not isinstance(record, dict):
        return False
    try:
        recorded_pid = int(record['pid'])
        recorded_create_time = record['create_time']
    except (KeyError, TypeError, ValueError):
        return False
    try:
        if int(pid) != recorded_pid:
            return False
    except (TypeError, ValueError):
        return False
    live = read_process_identity(pid)
    if live is None:
        return False
    if live['create_time'] != recorded_create_time:
        return False  # pid recycled -- a different process wears this pid now
    recorded_exe = record.get('exe')
    if recorded_exe:
        # Records written by read_process_identity are already normalised;
        # normalise again anyway so a hand-written or legacy record compares
        # fairly. Off Windows the path IS the identity, so one differing in
        # case or separator is a different file and the refusal is right.
        recorded_exe_normalised = normalize_exe_path(recorded_exe)
        if recorded_exe_normalised != live['exe']:
            logging.warning(
                f"identity_matches: pid {recorded_pid} create_time matches but "
                f"exe does not (recorded {recorded_exe_normalised!r}, live "
                f"{live['exe']!r}) -- corrupt record, refusing")
            return False
    return True


def update_process_status_in_json(pid, new_status, firebase_client=None, process_id=None, extra=None):
    """Write a process status to app_states.json; the metrics loop syncs it to
    Firebase. firebase_client is deprecated, kept for signature compatibility.

    `extra`, when a dict, is merged into the pid's row alongside status/id --
    row-level only, because the desktop parser prunes non-numeric top-level
    keys and would persist the pruned document. Per-row extras are established
    precedent (owlette_scout writes responsive/responsive_prev/hung_since the
    same way); this is how identity records reach app_states.json.
    """
    # A None pid would be written as the literal key "None" and corrupt the file.
    if pid is None:
        logging.debug(f"Skipping status update for None PID (status={new_status}, process_id={process_id})")
        return

    data = read_json_from_file(RESULT_FILE_PATH)

    if data is None:
        data = {}

    if str(pid) not in data:
        data[str(pid)] = {}

    previous = dict(data[str(pid)]) if isinstance(data[str(pid)], dict) else None

    data[str(pid)]['status'] = new_status
    if process_id:
        data[str(pid)]['id'] = process_id
    if isinstance(extra, dict):
        data[str(pid)].update(extra)
    # The 5-second loop stamps RUNNING on every managed process on every
    # tick, so a machine whose processes are all up rewrote the same bytes
    # ~17,000 times a day: the content-signature skip service_status.json
    # already applies, covering that stamp. It covers this writer only.
    # owlette_scout -- launched per running managed process per tick on
    # Windows -- rewrites the same responsive row through write_json_to_file
    # on every call, as does every other caller of that function. Nothing
    # reads this file's mtime -- the desktop app watches the directory for
    # the atomic replace and re-reads the content -- so an identical
    # document is not worth a write.
    if data[str(pid)] == previous:
        return
    write_json_to_file(data, RESULT_FILE_PATH)

def _cmdline_key(text):
    # argv parsing consumes quotes, so a configured `--name "a b"` runs as
    # `--name a b` and a live command line never shows them.
    return normalize_exe_path(text).replace('"', '')


def _normalized_cmdline(proc):
    """A live command line in the spelling the configured paths compare in."""
    return _cmdline_key(' '.join(proc.cmdline()))

def find_running_process_by_exe(exe_path, file_path=None, strict=False,
                                expected_cmdline=None):
    """Find a running process by its executable path -- unambiguously, or not
    at all.

    Matches on exe basename so a file-association launch of a different build
    still resolves as a candidate. .bat/.cmd targets run behind cmd.exe, so a
    script exe_path matches a cmd.exe whose command line references it.

    Only unambiguous evidence returns a pid:
      1. file_path found in a candidate's command line -- unambiguous even
         with several instances of the exe (TouchDesigner: one process per
         .toe).
      2. an exact exe-path match that is unique on the machine (for scripts:
         a unique cmd.exe wrapper referencing the script).
      3. expected_cmdline -- a launch command line the caller RECORDED
         (space-joined argv) -- equal, after path normalisation, to exactly
         one candidate's live cmdline. This is the only cmdline tier: with no
         file_path there is nothing CONFIGURED to compare a live cmdline
         against, so bare cmdlines are never ranked or guessed from; only
         recorded launch evidence counts. It is consulted only after tiers
         1-2 fail, i.e. it disambiguates, it never vetoes.

    Everything else returns None in BOTH modes: several instances with
    nothing to tell them apart, several cmd.exe wrappers for one script, or
    (non-strict) processes sharing only the image name. For the non-strict
    adoption callers None deliberately means "launch fresh" (D3): a duplicate
    instance is recoverable and converges once identity is recorded, while
    adopting -- and later killing -- a stranger is not.

    strict=True additionally refuses bare image-name candidates outright.
    Anything that kills or restarts MUST pass strict=True.

    Every comparison runs through normalize_exe_path, the same spelling
    read_process_identity records: Windows folds case and separators, POSIX
    compares the path exactly as the kernel reports it. Folding it there turned
    the configured /usr/bin/app into \\usr\\bin\\app, whose basename is the whole
    string, so no candidate could ever match and every adoption tier was
    unreachable on Linux. A configured macOS application bundle is compared as
    the binary it runs (resolve_exec_target), for the same reason: the kernel
    reports that path and never the bundle's.
    """
    try:
        exe_key = normalize_exe_path(resolve_exec_target(exe_path))
        exe_basename = os.path.basename(exe_key)
        file_path_key = _cmdline_key(file_path) if file_path else None
        # Same normalisation as the live cmdlines below, so recorded evidence
        # compares exactly regardless of slash direction or case.
        expected_key = (_cmdline_key(expected_cmdline)
                        if expected_cmdline else None)
        is_script = exe_key.endswith(('.bat', '.cmd'))
        candidates = []      # (pid, full_match, cmdline-or-None) -- exe targets
        script_matches = []  # (pid, cmdline) -- cmd.exe wrappers for a script
        for proc in psutil.process_iter(['pid', 'exe']):
            try:
                if not proc.info['exe']:
                    continue
                proc_exe = normalize_exe_path(proc.info['exe'])
                if is_script:
                    # The wrapper is cmd.exe; identify it by its command line.
                    if os.path.basename(proc_exe) != 'cmd.exe':
                        continue
                    try:
                        cmdline = _normalized_cmdline(proc)
                    except (psutil.NoSuchProcess, psutil.AccessDenied):
                        continue
                    if exe_key not in cmdline:
                        continue
                    if file_path_key and file_path_key not in cmdline:
                        continue
                    # Collect instead of returning first: several wrappers for
                    # one script are ambiguous and must refuse (D3).
                    script_matches.append((proc.info['pid'], cmdline))
                    continue
                full_match = proc_exe == exe_key
                basename_match = os.path.basename(proc_exe) == exe_basename
                if not (full_match or basename_match):
                    continue
                # Strict: a bare basename match is never enough.
                if strict and not full_match and not file_path_key:
                    continue
                if file_path_key:
                    try:
                        cmdline = _normalized_cmdline(proc)
                        if file_path_key not in cmdline:
                            continue  # wrong instance
                    except (psutil.NoSuchProcess, psutil.AccessDenied):
                        continue  # unverifiable cmdline -- don't risk a false match
                    return proc.info['pid']  # cmdline-corroborated
                cmdline = None
                if expected_key:
                    # Reading a cmdline is a per-process syscall -- only pay
                    # for it when there is recorded evidence to compare with.
                    try:
                        cmdline = _normalized_cmdline(proc)
                    except (psutil.NoSuchProcess, psutil.AccessDenied):
                        cmdline = None  # unreadable -> can never corroborate
                candidates.append((proc.info['pid'], full_match, cmdline))
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue
        if is_script:
            if len(script_matches) == 1:
                return script_matches[0][0]
            if expected_key:
                exact = [pid for pid, cmdline in script_matches
                         if cmdline == expected_key]
                if len(exact) == 1:
                    return exact[0]
            if script_matches:
                # Ambiguous wrappers refuse in BOTH modes: binding one at
                # random risks watching -- and later killing -- a cmd.exe
                # owlette never launched (D3).
                logging.warning(
                    f"find_running_process_by_exe: {len(script_matches)} "
                    f"cmd.exe wrappers reference {exe_path} and nothing "
                    f"distinguishes them -- refusing to guess"
                    + ("" if strict else "; the caller will launch fresh"))
            return None
        # An exact exe-path match that is unique on the machine is the only
        # self-sufficient evidence left; several instances of one image are
        # normal here (every TouchDesigner project is the same
        # TouchDesigner.exe), so uniqueness, not rank order, is what counts.
        full_matches = [pid for pid, is_full, _ in candidates if is_full]
        if len(full_matches) == 1:
            return full_matches[0]
        # Cmdline tier: exact equality with the RECORDED launch cmdline, and
        # exactly one winner. Zero exact matches is a mismatch, several is
        # still ambiguity -- both refuse, because a wrong guess here is
        # precisely the disease D3 cures.
        if expected_key:
            exact = [pid for pid, _, cmdline in candidates
                     if cmdline == expected_key]
            if len(exact) == 1:
                return exact[0]
        if candidates:
            # Ambiguous, so BOTH modes refuse: strict discovery backs kill and
            # restart and must never touch a stranger; non-strict adoption
            # falls through to a fresh launch, which is safe by design -- the
            # duplicate converges once identity is recorded, an adopted
            # stranger never does (D3). Operators grep these warnings.
            if full_matches:
                what = (f"{len(full_matches)} instances of {exe_path} are "
                        f"running and no file_path is configured to tell "
                        f"them apart")
            else:
                what = (f"{len(candidates)} process(es) match {exe_basename} "
                        f"only by image name, not the configured path "
                        f"{exe_path}")
            logging.warning(
                "find_running_process_by_exe: " + what + " -- refusing to "
                "guess"
                + ("" if strict else "; the caller will launch fresh. Set the "
                   "file path on this process entry to make matching "
                   "unambiguous"))
        return None
    except Exception:
        # The silent pass that lived here hid real psutil/OS faults
        # (observability sweep finding). Log the traceback; still report
        # not-found so the monitor loop survives and callers take their
        # normal launch-fresh path.
        logging.exception(
            f"find_running_process_by_exe({exe_path!r}) failed unexpectedly "
            f"-- treating as not found")
    return None


def fetch_process_id_by_name(name, data):
    process = next((process for process in data['processes'] if process['name'] == name), None)
    return process['id'] if process else None


def state_rows_by_process(runtime_state):
    """The app_states row that speaks for each process, as {process id: (pid, row)}.

    The last row in the file wins: a restart leaves the terminated pid's row there
    until the next cleanup_stale_tracking_data, ahead of the relaunch's row.
    The dashboard's metrics and hoot's get_process_list both ask here, so they
    cannot disagree about which row that is.
    """
    rows = {}
    for pid, row in (runtime_state or {}).items():
        # "None" keys come from failed launches.
        try:
            pid_int = int(pid)
        except (ValueError, TypeError):
            continue
        if isinstance(row, dict) and row.get('id'):
            rows[row['id']] = (pid_int, row)
    return rows

# METRICS
def get_system_info():
    cpu_info = get_cpu_name()
    if not cpu_info:
        cpu_info = platform.processor()
    cpu_usage = psutil.cpu_percent()
    memory_info = psutil.virtual_memory()
    disk_info = psutil.disk_usage('/')
    gpus = get_gpus()
    gpu_info = gpus[0] if gpus else "No GPU detected"

    bytes_to_gb = lambda x: round(x / (1024 ** 3), 2)

    return {
        'cpu_model': cpu_info,
        'cpu_usage': cpu_usage,
        'memory_used': bytes_to_gb(memory_info.used),
        'memory_total': bytes_to_gb(memory_info.total),
        'disk_used': bytes_to_gb(disk_info.used),
        'disk_total': bytes_to_gb(disk_info.total),
        'gpu_model': gpu_info.name if gpu_info else 'N/A',
        'gpu_info': gpu_info.memoryUsed if gpu_info else 'N/A',
        'gpu_total': gpu_info.memoryTotal if gpu_info else 'N/A'
    }

def get_system_metrics(skip_gpu=False):
    """System metrics for Firebase: CPU model/%, memory and disk in GB, GPU
    usage % and VRAM GB, plus per-process config + runtime state.

    skip_gpu: skip the GPU load and temperature probes.
    """
    # mtime-cached read; returns a deep copy, safe to pass down.
    config = read_config()
    return get_system_metrics_with_config(config, skip_gpu)


def get_system_metrics_with_config(config=None, skip_gpu=False):
    """Legacy snake_case metrics (cpu/memory/disk/gpu/network/processes) for
    in-process consumers: mcp_tools and configure_site's feedback report.
    firebase_client reads only `memory` and `processes` — the v2 heartbeat
    sources per-device metrics from hardware_profile.collect_dynamic_metrics()
    instead.

    config: reuse a dict to skip a disk read; None goes through the mtime cache.
    skip_gpu: skip the NVML and temperature sensor probes.
    """
    if config is None:
        config = read_config()
    try:
        cpu_name = get_cpu_name()
        cpu_percent = round(psutil.cpu_percent(interval=0.1), 1)
        cpu_temp = get_cpu_temperature()

        # GB, emitted in both snake_case and camelCase for v1 + v2 readers.
        mem = psutil.virtual_memory()
        # total - available, not psutil's `used`: on macos and linux `used`
        # leaves out inactive and cached pages while `percent` counts them,
        # so the pair the card draws (a bar and a figure) disagreed by half.
        # on windows the two are the same number.
        mem_used_gb = round((mem.total - mem.available) / (1024**3), 2)
        mem_total_gb = round(mem.total / (1024**3), 2)
        mem_percent = round(mem.percent, 1)

        # System drive only.
        try:
            disk = psutil.disk_usage('/')
            disk_used_gb = round(disk.used / (1024**3), 2)
            disk_total_gb = round(disk.total / (1024**3), 2)
            disk_percent = round(disk.percent, 1)
        except Exception:
            disk_used_gb = 0.0
            disk_total_gb = 0.0
            disk_percent = 0.0

        # First GPU only.
        gpu_usage_percent = 0
        gpu_vram_used_gb = 0
        gpu_vram_total_gb = 0
        gpu_name = "N/A"
        gpu_temp = None
        if not skip_gpu:
            try:
                gpus = get_gpus()
                if gpus:
                    g0 = gpus[0]
                    gpu_usage_percent = round(g0.load * 100, 1)
                    gpu_vram_used_gb = round(g0.memoryUsed / 1024, 2)
                    gpu_vram_total_gb = round(g0.memoryTotal / 1024, 2)
                    gpu_name = g0.name
                    gpu_temps = get_gpu_temperatures()
                    if gpu_temps:
                        gpu_temp = gpu_temps[0].get('temperature')
            except Exception:
                pass

        # Network (legacy shape — v1 consumers)
        try:
            network_metrics = get_network_metrics() or {}
        except Exception:
            network_metrics = {}
        try:
            quality = get_network_quality() or {}
        except Exception:
            quality = {}
        network_metrics.setdefault('interfaces', {})
        if 'latency_ms' in quality:
            network_metrics['latency_ms'] = quality.get('latency_ms')
        if 'packet_loss_pct' in quality:
            network_metrics['packet_loss_pct'] = quality.get('packet_loss_pct')
        if 'gateway_ip' in quality:
            network_metrics['gateway_ip'] = quality.get('gateway_ip')

        # Config + runtime state. Uses the passed-in config, not a fresh read —
        # re-reading here races the caller's snapshot.
        processes_data = {}
        try:
            runtime_state = read_json_from_file(RESULT_FILE_PATH)

            if config and 'processes' in config:
                pid_to_runtime = {
                    process_id: {
                        'pid': pid,
                        'status': state_info.get('status', 'UNKNOWN'),
                        'responsive': state_info.get('responsive', True),
                        'timestamp': state_info.get('timestamp', 0)
                    }
                    for process_id, (pid, state_info) in state_rows_by_process(runtime_state).items()
                }

                for index, process in enumerate(config['processes']):
                    process_id = process.get('id')
                    if process_id:
                        process_data = {
                            'name': process.get('name', ''),
                            'exe_path': process.get('exe_path', ''),
                            'file_path': process.get('file_path', ''),
                            'cwd': process.get('cwd', ''),
                            'autolaunch': process.get('autolaunch', False),
                            'launch_mode': process.get('launch_mode', 'always' if process.get('autolaunch', False) else 'off'),
                            'schedules': process.get('schedules', None),
                            'priority': process.get('priority', 'Normal'),
                            'visibility': process.get('visibility', 'Show'),
                            'time_delay': process.get('time_delay', 0),
                            'time_to_init': process.get('time_to_init', 10),
                            'relaunch_attempts': process.get('relaunch_attempts', 5),
                            'index': index  # config order, for web display
                        }

                        if process_id in pid_to_runtime:
                            runtime = pid_to_runtime[process_id]
                            process_data['pid'] = runtime['pid']
                            process_data['status'] = runtime['status']
                            process_data['responsive'] = runtime['responsive']
                            process_data['last_updated'] = runtime['timestamp']
                        else:
                            process_data['pid'] = None
                            mode = process.get('launch_mode', 'always' if process.get('autolaunch', False) else 'off')
                            process_data['status'] = 'INACTIVE' if mode == 'off' else 'STOPPED'
                            process_data['responsive'] = True
                            process_data['last_updated'] = 0

                        processes_data[process_id] = process_data
        except Exception as e:
            logging.error(f"Error collecting process data: {e}")

        cpu_metrics = {
            'name': cpu_name,
            'percent': cpu_percent,
            'unit': '%',
        }
        if cpu_temp is not None:
            cpu_metrics['temperature'] = round(cpu_temp, 1)

        gpu_metrics = {
            'name': gpu_name,
            'usage_percent': gpu_usage_percent,
            'vram_used_gb': gpu_vram_used_gb,
            'vram_total_gb': gpu_vram_total_gb,
            'unit': '%',
        }
        if gpu_temp is not None:
            gpu_metrics['temperature'] = round(gpu_temp, 1)

        return {
            'cpu': cpu_metrics,
            'memory': {
                'percent': mem_percent,
                'used_gb': mem_used_gb,
                'total_gb': mem_total_gb,
                'usedGb': mem_used_gb,
                'unit': 'GB',
            },
            'disk': {
                'percent': disk_percent,
                'used_gb': disk_used_gb,
                'total_gb': disk_total_gb,
                'unit': 'GB',
            },
            'gpu': gpu_metrics,
            'network': network_metrics,
            'processes': processes_data,
        }
    except Exception as e:
        logging.error(f"Error getting system metrics: {e}")
        return {
            'cpu': {'name': 'Unknown', 'percent': 0.0, 'unit': '%'},
            'memory': {'percent': 0.0, 'used_gb': 0.0, 'total_gb': 0.0, 'usedGb': 0.0, 'unit': 'GB'},
            'disk': {'percent': 0.0, 'used_gb': 0.0, 'total_gb': 0.0, 'unit': 'GB'},
            'gpu': {'name': 'N/A', 'usage_percent': 0, 'vram_used_gb': 0, 'vram_total_gb': 0, 'unit': '%'},
            'network': {'interfaces': {}},
            'processes': {},
        }
