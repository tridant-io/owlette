"""
How soon fleet_mcp answers the client that started it.

An MCP client writes its first request the moment it starts the script and
waits only so long for the answer: Claude Code's version probe gives a stdio
server 3 seconds (2.1.332, measured 2026-11-30) and then falls back to slower
paths that fail on a busy machine. Loading the mcp package before answering
took 1.6 s of that on an idle developer PC. These tests keep the first answer
cheap: nothing heavy is loaded for it, and it lands within a few interpreter
starts.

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

# the packages whose import made the script slow to answer
HEAVY = ('mcp', 'mcp_types', 'pydantic', 'pydantic_core', 'anyio', 'requests', 'urllib3')
# runs the script as a client would, then says on stderr which of HEAVY it loaded
REPORTING = '''
import json, runpy, sys
sys.path.insert(0, {src!r})
try:
    runpy.run_path({script!r}, run_name='__main__')
finally:
    loaded = sorted({{name.partition('.')[0] for name in sys.modules}}.intersection({heavy!r}))
    sys.stderr.write('LOADED ' + json.dumps(loaded) + '\\n')
'''.format(src=str(SRC), script=str(SCRIPT), heavy=HEAVY)
# the least a python process can do to answer one line with one line
BARE = "import sys; sys.stdin.readline(); sys.stdout.write('{}\\n'); sys.stdout.flush()"

# the script may take this many times a bare interpreter's answer. while it
# loaded mcp first it took 28 times (windows), 51 (macos) and 72 (linux);
# without, 5, 6 and 7, and 10 at worst
STARTS_ALLOWED = 20


def first_answer(command, data_root, request):
    """Start `command` with `request` already waiting on its stdin, as a client
    does, and return its first line of output, the seconds that took and what
    it wrote to stderr by the time it exited."""
    started = time.perf_counter()
    process = subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env={**os.environ, 'OWLETTE_DATA_ROOT': str(data_root)},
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


@pytest.mark.parametrize('request_line, answered_with', [
    (PROBE, 'supportedVersions'),
    (INITIALIZE, 'protocolVersion'),
], ids=['version probe', 'initialize'])
def test_a_client_that_only_connects_makes_the_script_load_nothing_heavy(tmp_path, request_line, answered_with):
    answer, _, stderr = first_answer([sys.executable, '-c', REPORTING], tmp_path, request_line)

    assert 'LOADED ' in stderr, stderr
    loaded = json.loads(stderr.rsplit('LOADED ', 1)[1])
    assert answered_with in json.loads(answer)['result']
    assert loaded == []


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
