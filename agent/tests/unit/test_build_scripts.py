"""The streamer a build script tells you to build by hand is the one the full
build ships: audio-opus is not a default feature, so a bare
`cargo build --release` in agent/swoop gives a streamer with no audio. And the
macOS package's daemon asks launchd for the priority the agent has elsewhere."""
import plistlib
from pathlib import Path

AGENT = Path(__file__).resolve().parents[2]
QUICK = AGENT / 'build_installer_quick.bat'
DAEMON_PLIST = AGENT / 'packaging' / 'macos' / 'app.owlette.agent.plist'


def test_every_swoop_build_hint_enables_audio():
    hints = [line for line in QUICK.read_text(encoding='utf-8').splitlines()
             if 'cargo build' in line and 'swoop' in line]

    assert hints
    for line in hints:
        assert '--features audio-opus' in line, line


def test_the_macos_daemon_is_not_throttled():
    # a daemon that names no ProcessType runs below every app on the machine:
    # on a loaded mac the agent took 36 s to start a swoop session.
    assert plistlib.loads(DAEMON_PLIST.read_bytes()).get('ProcessType') == 'Interactive'
