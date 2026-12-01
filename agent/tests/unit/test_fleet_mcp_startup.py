"""
How soon fleet_mcp answers the client that started it.

An MCP client writes its first request the moment it starts the script and
waits only so long for the answer: Claude Code's version probe gives a stdio
server 3 seconds (2.1.332, measured 2026-11-30) and then falls back to slower
paths that fail on a busy machine. Loading the mcp package before answering
took 1.6 s of that on an idle developer PC, and with sixteen sessions starting
at once even the agent's own shared modules and asyncio (0.15 s idle) made
seven of them miss it. These tests keep the first answer cheap: nothing heavy
is loaded for it, and it lands within a few interpreter starts.

Nothing here needs the mcp package, so these run wherever the agent's tests do.
"""

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[2] / 'src'
SCRIPT = SRC / 'fleet_mcp.py'

# claude code's version probe, written to a stdio server's stdin as it starts
PROBE = {
    'jsonrpc': '2.0', 'id': 'server-discover-probe-1', 'method': 'server/discover',
    'params': {'_meta': {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': {'name': 'claude-code', 'version': '2.1.332'},
        'io.modelcontextprotocol/clientCapabilities': {'roots': {'listChanged': True}},
    }},
}
# what a client that does not probe opens with
INITIALIZE = {
    'jsonrpc': '2.0', 'id': 0, 'method': 'initialize',
    'params': {
        'protocolVersion': '2025-06-18', 'capabilities': {},
        'clientInfo': {'name': 'a-client', 'version': '1.0'},
    },
}

# what a client that only connects never makes the script load: the mcp
# package and what it brings, and requests
NEVER_TO_CONNECT = ('mcp', 'mcp_types', 'pydantic', 'pydantic_core', 'anyio', 'requests', 'urllib3')
# what is loaded only after the first answer, besides: the event loop, and the
# agent's shared modules with what they bring (pywin32's modules are told by name)
NOT_FOR_THE_FIRST_ANSWER = (
    *NEVER_TO_CONNECT, 'asyncio', 'shared_utils', 'osadapter', 'acl_hardening', 'psutil', 'packaging',
    'pywintypes', 'winerror', 'pythoncom', 'servicemanager',
)
# runs the script as a client would, and says on stderr which of those modules
# were loaded when it wrote its first answer and which by the time it stopped
REPORTING = '''
import json, runpy, sys
sys.path.insert(0, {src!r})


def loaded(names):
    modules = {{name.partition('.')[0] for name in sys.modules}}
    return sorted(name for name in modules if name in names or name.startswith('win32'))


class Wire:
    """stdout, noting what is loaded at the first write to it."""

    def __init__(self, buffer):
        self.buffer, self.wire, self.at_first_answer = self, buffer, None

    def write(self, data):
        if self.at_first_answer is None:
            self.at_first_answer = loaded({first!r})
        return self.wire.write(data)

    def flush(self):
        return self.wire.flush()


sys.stdout = wire = Wire(sys.stdout.buffer)
try:
    runpy.run_path({script!r}, run_name='__main__')
finally:
    sys.stderr.write('LOADED ' + json.dumps([wire.at_first_answer, loaded({ever!r})]) + '\\n')
'''.format(src=str(SRC), script=str(SCRIPT), first=NOT_FOR_THE_FIRST_ANSWER, ever=NEVER_TO_CONNECT)
# the least a python process can do to answer one line with one line
BARE = "import sys; sys.stdin.readline(); sys.stdout.write('{}\\n'); sys.stdout.flush()"

# the script may take this many times a bare interpreter's answer: a coarse
# guard beside the list of modules above. while it loaded mcp first it took 28
# times (windows), 51 (macos) and 72 (linux); now about 2, 2 and 4, and 8 on a
# busy machine
STARTS_ALLOWED = 15

ADMIN_URL = 'https://dev.owlette.app/admin/hoot?site=site-1&machine=machine-1'
SESSION = {'token': 'owf_a-session-token', 'apiBase': 'https://dev.owlette.app/api', 'siteId': 'site-1', 'machineId': 'machine-1'}
GRANT = {'maxTier': 2, 'wholeSite': False, 'machineIds': ['machine-2'], 'adminUrl': ADMIN_URL}


def write(fleet, session=None, state=None):
    """Write the two files the script reads before it answers, as given."""
    for name, content in (('session.json', session), ('state.json', state)):
        if content is not None:
            (fleet / name).write_text(json.dumps(content), encoding='utf-8')


def never_heard_from_the_server(fleet):
    pass


def allowed(fleet):
    write(fleet, {**SESSION, 'expiresAt': int(time.time()) + 900}, {**GRANT, 'granted': True})


def not_allowed(fleet):
    write(fleet, state={**GRANT, 'granted': False, 'machineIds': []})


def not_in_a_site(fleet):
    write(fleet, state={**GRANT, 'granted': False, 'machineIds': [], 'adminUrl': None})


def a_session_that_ran_out(fleet):
    write(fleet, {**SESSION, 'expiresAt': int(time.time()) - 60}, {**GRANT, 'granted': True})


def a_session_for_another_server(fleet):
    write(fleet, {**SESSION, 'apiBase': 'https://owlette.app.attacker.example/api', 'expiresAt': int(time.time()) + 900})


# each way a machine can stand, with what its instructions then say: every one
# reads different files and looks different things up before the first answer
MACHINES = [
    (never_heard_from_the_server, 'hoot mcp is not ready on this machine'),
    (allowed, 'list_machines names the machines'),
    (not_allowed, f'allows it at {ADMIN_URL}'),
    (not_in_a_site, 'this machine is not in an owlette site'),
    (a_session_that_ran_out, 'owlette holds no session for it right now'),
    (a_session_for_another_server, 'a server that is not owlette (owlette.app.attacker.example)'),
]


def first_answer(command, data_root, request, override=True):
    """Start `command` with `request` already waiting on its stdin, as a client
    does, and return its first line of output, the seconds that took and what
    it wrote to stderr by the time it exited. The agent's data root is
    `data_root` by the override, or without it `data_root`/Owlette by where
    Windows keeps program data."""
    env = {**os.environ, 'OWLETTE_DATA_ROOT': str(data_root)}
    if not override:
        del env['OWLETTE_DATA_ROOT']
        env['PROGRAMDATA'] = str(data_root)
    started = time.perf_counter()
    process = subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
    )
    watchdog = threading.Timer(60, process.kill)
    watchdog.start()
    try:
        process.stdin.write(json.dumps(request).encode() + b'\n')
        process.stdin.flush()
        answer = process.stdout.readline()
        took = time.perf_counter() - started
        _, stderr = process.communicate()
    finally:
        watchdog.cancel()
    return answer, took, stderr.decode(errors='replace')


@pytest.mark.parametrize('machine, instructions', MACHINES, ids=[machine.__name__ for machine, _ in MACHINES])
@pytest.mark.parametrize('request_line', [PROBE, INITIALIZE], ids=['version probe', 'initialize'])
def test_the_first_answer_is_written_with_nothing_heavy_loaded(tmp_path, request_line, machine, instructions):
    fleet = tmp_path / 'ipc' / 'fleet'
    fleet.mkdir(parents=True)
    machine(fleet)

    answer, _, stderr = first_answer([sys.executable, '-c', REPORTING], tmp_path, request_line)

    assert 'LOADED ' in stderr, stderr
    at_first_answer, by_the_end = json.loads(stderr.rsplit('LOADED ', 1)[1])
    assert instructions in json.loads(answer)['result']['instructions']
    assert at_first_answer == []
    assert by_the_end == [], 'a client that only connected made the script load these'


@pytest.mark.windows
def test_the_first_answer_needs_nothing_of_pywin32_to_find_the_data_root_without_the_override(tmp_path):
    """Where a real machine stands: no override, so the root used to be asked
    of osadapter's Windows arm, and that is pywin32."""
    fleet = tmp_path / 'Owlette' / 'ipc' / 'fleet'
    fleet.mkdir(parents=True)
    allowed(fleet)

    answer, _, stderr = first_answer([sys.executable, '-c', REPORTING], tmp_path, PROBE, override=False)

    assert 'LOADED ' in stderr, stderr
    at_first_answer, _ = json.loads(stderr.rsplit('LOADED ', 1)[1])
    assert 'list_machines names the machines' in json.loads(answer)['result']['instructions']
    assert at_first_answer == []


def test_the_first_answer_lands_within_a_few_interpreter_starts(tmp_path):
    """Measured against a bare interpreter at the same moment, three times
    each, so a slow or busy machine moves both sides alike."""
    bare, script = [], []
    for _ in range(3):
        bare.append(first_answer([sys.executable, '-c', BARE], tmp_path, PROBE)[1])
        answer, took, stderr = first_answer([sys.executable, str(SCRIPT)], tmp_path, PROBE)
        assert 'supportedVersions' in json.loads(answer)['result'], stderr
        script.append(took)

    assert min(script) < min(bare) * STARTS_ALLOWED, (
        f'the first answer took {min(script) * 1000:.0f} ms, a bare interpreter {min(bare) * 1000:.0f} ms'
    )
