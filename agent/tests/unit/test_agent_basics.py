"""
Unit tests for agent_basics — the facts about the agent that cost nothing to
import: where its data tree is, which servers are owlette's, and its version.

hoot mcp's script answers a client's first request from this module alone
(test_fleet_mcp_startup.py says why), so two things are held here: importing
it loads nothing else, and shared_utils and osadapter hand out its very own
objects under the names the rest of the agent uses, so there is one of each.
"""

import logging
import os
import subprocess
import sys
from pathlib import Path

import pytest

import agent_basics
import osadapter
import shared_utils

SRC = Path(agent_basics.__file__).resolve().parent


def test_importing_it_loads_no_other_module():
    """Not even the standard library's: only what the interpreter starts with."""
    listing = (
        'import sys; sys.path.insert(0, sys.argv[1]); before = set(sys.modules); '
        'import agent_basics; print(sorted(set(sys.modules) - before))'
    )

    loaded = subprocess.run(
        [sys.executable, '-c', listing, str(SRC)], capture_output=True, text=True, timeout=60, check=True,
    ).stdout.strip()

    assert loaded == "['agent_basics']"


@pytest.mark.parametrize('module, name', [
    (shared_utils, 'get_app_version'),
    (shared_utils, 'is_owlette_api_base'),
    (shared_utils, '_without_trailing_slash'),
    (osadapter, 'resolve_data_root'),
    (osadapter, 'DATA_ROOT_ENV'),
])
def test_the_names_the_agent_has_always_used_are_these_very_objects(module, name):
    assert getattr(module, name) is getattr(agent_basics, name)


@pytest.mark.parametrize('environment', ['production', 'development', 'staging', None, ''])
def test_the_api_base_shared_utils_gives_an_environment_is_this_one(environment, monkeypatch):
    monkeypatch.setattr(shared_utils, 'get_environment', lambda: 'production')

    assert shared_utils.get_api_base_url(environment) == agent_basics.api_base_url(environment)
    assert agent_basics.api_base_url(environment) in agent_basics.API_BASES.values()


def test_the_api_bases_are_owlettes_two_and_only_those_pass():
    assert agent_basics.API_BASES == {
        'production': 'https://owlette.app/api', 'development': 'https://dev.owlette.app/api',
    }
    assert agent_basics.api_base_url('development') == 'https://dev.owlette.app/api'
    assert all(agent_basics.is_owlette_api_base(base) for base in agent_basics.API_BASES.values())
    assert agent_basics.is_owlette_api_base('https://owlette.app/api/')
    for other in ('https://owlette.app.attacker.example/api', 'http://owlette.app/api', 'https://owlette.app/api//', None, 5, ['https://owlette.app/api']):
        assert not agent_basics.is_owlette_api_base(other)


def test_the_data_root_is_the_one_the_rest_of_the_agent_resolves(tmp_path, monkeypatch):
    """Under the override, and without it wherever this OS keeps the tree."""
    for sub in (None, 'ipc/fleet', 'config/config.json'):
        monkeypatch.setenv(agent_basics.DATA_ROOT_ENV, str(tmp_path))
        assert agent_basics.data_root(sub) == shared_utils.get_data_path(sub) == osadapter.data_root(sub)
        monkeypatch.delenv(agent_basics.DATA_ROOT_ENV)
        assert agent_basics.data_root(sub) == shared_utils.get_data_path(sub) == osadapter.data_root(sub)


@pytest.mark.parametrize('platform, root', [
    ('darwin', '/Library/Application Support/Owlette'),
    ('linux', '/var/lib/owlette'),
])
def test_without_the_override_the_data_root_is_where_each_posix_platform_keeps_it(monkeypatch, platform, root):
    monkeypatch.delenv(agent_basics.DATA_ROOT_ENV, raising=False)
    monkeypatch.setattr(sys, 'platform', platform)

    assert agent_basics.default_data_root() == root
    assert agent_basics.data_root() == os.path.abspath(root)
    assert agent_basics.data_root('ipc/fleet') == os.path.abspath(os.path.join(root, 'ipc/fleet'))


def test_without_the_override_the_data_root_on_windows_is_under_program_data(tmp_path, monkeypatch):
    monkeypatch.delenv(agent_basics.DATA_ROOT_ENV, raising=False)
    monkeypatch.setattr(sys, 'platform', 'win32')
    monkeypatch.setenv('PROGRAMDATA', str(tmp_path))

    assert agent_basics.default_data_root() == os.path.join(str(tmp_path), 'Owlette')
    assert agent_basics.data_root('tmp') == os.path.abspath(os.path.join(str(tmp_path), 'Owlette', 'tmp'))


def test_the_posix_arm_keeps_the_tree_where_this_module_says():
    posix = pytest.importorskip('osadapter.posix', reason='the POSIX arm does not import on this platform')

    assert posix.DATA_ROOT == agent_basics.default_data_root()
    assert posix.DATA_ROOT in ('/Library/Application Support/Owlette', '/var/lib/owlette')


def test_the_version_is_the_one_in_the_agents_version_file():
    version = (SRC.parent / 'VERSION').read_text().strip()

    assert version and agent_basics.get_app_version() == version == shared_utils.APP_VERSION


@pytest.mark.parametrize('make_it_unreadable, warning', [
    (lambda folder: None, "VERSION file not found — using fallback '0.0.0'"),
    (lambda folder: (folder / 'VERSION').mkdir(), 'Failed to read VERSION file: '),
], ids=['missing', 'not a file'])
def test_a_version_file_that_cannot_be_read_is_version_zero_with_a_warning(
    tmp_path, monkeypatch, caplog, make_it_unreadable, warning,
):
    (tmp_path / 'src').mkdir()
    make_it_unreadable(tmp_path)
    monkeypatch.setattr(agent_basics, '__file__', str(tmp_path / 'src' / 'agent_basics.py'))

    with caplog.at_level(logging.WARNING):
        assert agent_basics.get_app_version() == '0.0.0'

    assert warning in caplog.text and "using fallback '0.0.0'" in caplog.text
