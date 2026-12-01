"""
The facts about this agent that cost nothing to import: where its data tree
is, which servers are owlette's, and its version.

Only os and sys are imported with it, and nothing of the agent's. hoot mcp's
script (fleet_mcp.py) answers an MCP client's first request from these alone:
the client waits about three seconds for that answer, and shared_utils, which
offers the same names, brings psutil and pywin32 with it. shared_utils and
osadapter take theirs from here, so there is one of each.
"""

import os
import sys

# The one override: set it and the agent's whole data tree moves, on every
# platform it runs on. The Python agent only — the desktop app and
# owlette-host still resolve %ProgramData%\Owlette until task 4.1.
DATA_ROOT_ENV = 'OWLETTE_DATA_ROOT'

API_BASES = {
    'production': 'https://owlette.app/api',
    'development': 'https://dev.owlette.app/api',
}


def default_data_root() -> str:
    """Where this OS keeps the agent's data tree: under %PROGRAMDATA% on
    Windows. Each osadapter arm answers with it."""
    if sys.platform == 'win32':
        return os.path.join(os.environ.get('PROGRAMDATA', 'C:\\ProgramData'), 'Owlette')
    return '/Library/Application Support/Owlette' if sys.platform == 'darwin' else '/var/lib/owlette'


def data_root(sub: str | None = None) -> str:
    """The agent's data tree, or `sub` inside it, as `osadapter.data_root`
    answers where it has an arm, without loading the arm."""
    return resolve_data_root(default_data_root(), sub)


def resolve_data_root(default: str, sub: str | None = None) -> str:
    """`sub` under the data root, `default` naming this OS's own.

    Every adapter's `data_root` resolves through here, so the override is read
    in one place and an arm only has to know where its OS keeps the tree.
    """
    return _under(os.environ.get(DATA_ROOT_ENV) or default, sub)


def api_base_url(environment) -> str:
    """The API base of 'development', and production's for any other value."""
    return API_BASES['development' if environment == 'development' else 'production']


def is_owlette_api_base(api_base):
    """True only for the production and dev API bases, the hosts this agent sends
    credentials to. One trailing slash names the same base."""
    return _without_trailing_slash(api_base) in API_BASES.values()


def get_app_version():
    """Version string from agent/VERSION, or "0.0.0" if it can't be read."""
    try:
        version_file = os.path.join(os.path.dirname(os.path.dirname(__file__)), 'VERSION')
        if os.path.exists(version_file):
            with open(version_file) as f:
                return f.read().strip()
        problem = "VERSION file not found"
    except Exception as e:
        problem = f"Failed to read VERSION file: {e}"
    # imported only to say so: a read that works never loads it
    import logging
    logging.warning(f"{problem} — using fallback '0.0.0'")
    return '0.0.0'


def _under(root: str, sub: str | None) -> str:
    """`sub` joined under `root`, absolute — pinned here so nothing downstream
    re-joins it against a different base. A relative override resolves against
    the calling process's cwd, so set the override absolute."""
    return os.path.abspath(os.path.join(root, sub) if sub is not None else root)


def _without_trailing_slash(api_base):
    """api_base with one trailing slash dropped; anything else unchanged."""
    if isinstance(api_base, str) and api_base.endswith('/'):
        return api_base[:-1]
    return api_base
