"""
The owlette MCP server: lets an AI assistant on this machine act on its site.

A stdio server that an MCP client (Claude Code, for one) launches as the
logged-in user. It holds no credential of its own. While a site owner or site
admin grants this machine, the agent keeps a short-lived fleet session in
``<data root>/ipc/fleet/session.json``; this script reads that file fresh on
every request and sends its token only to the owlette API it names, and only
when that is an owlette API base.

The tool catalog and every result come from the server's fleet routes, so the
surface grows without an agent release. The one local tool, ``fleet_status``,
says whether there is a session and, when there is none, how to get one.

The catalog is also kept in a file of the signed-in user's own (``cache_path``),
so the next start lists the tools at once and asks the server behind that; a
client is told when the answer differs from what it was shown.

The desktop app adds this server to the AI tools on every paired machine,
allowed or not, so an assistant on a machine that may not act yet is told why
and where to change it: in the server's instructions, in fleet_status's
description and in every refused call. The reason comes from the service's
``state.json`` beside the session file.

Never imports auth_manager or secure_storage and never refreshes anything: a
401 means read the file once more and retry, nothing else.

Never imports the mcp package either, and loads nothing heavy before it has
answered a client's first request: a client gives the script about three
seconds for that answer, on a machine that may be busy starting the client
itself. So its paths, servers and version come from agent_basics, not
shared_utils (which brings psutil and pywin32); asyncio is imported by the
coroutines that need it; and requests and shared_utils by the first request to
owlette (mcp_stdio says more, and tests/unit/test_fleet_mcp_startup.py holds
the line).
"""

import base64
import json
import logging
import math
import os
import re
import sys
import time
import uuid
from datetime import datetime, timezone
from urllib.parse import quote, urlparse

import agent_basics
import mcp_stdio

logger = logging.getLogger(__name__)


SESSION_FILE = 'session.json'
STATE_FILE = 'state.json'
CACHE_FILE = 'tools.json'
REQUEST_TIMEOUT_SECONDS = 30
MAX_IMAGE_BYTES = 5 * 1024 * 1024
IMAGE_CHUNK_BYTES = 64 * 1024
IMAGE_TYPES = ('image/png', 'image/jpeg', 'image/gif', 'image/webp')

# a started call is polled every second for its first 30 seconds, then every 3,
# until it ends or the timeoutSeconds the server gave it when it started (at
# most an hour) plus 30 have passed; 90 when the server gave none.
FAST_POLL_SECONDS = 30
FAST_POLL_INTERVAL = 1
SLOW_POLL_INTERVAL = 3
MAX_CALL_TIMEOUT_SECONDS = 3600
POLL_GRACE_SECONDS = 30
DEFAULT_POLL_SECONDS = 90
TERMINAL_STATUSES = ('completed', 'failed')

SESSION_FIELDS = ('token', 'apiBase', 'siteId', 'machineId')

ABOUT = (
    "hoot is owlette's fleet tools: an AI assistant on this machine reads and acts on "
    "the other machines of its owlette site (their processes, logs, metrics, "
    "screenshots and restarts), as far as a site owner or site admin allows."
)
ABOUT_ON = ABOUT + " list_machines names the machines; fleet_status says what this machine may do."

# why there is no session, each saying what the person at this machine can do
NOT_READY = (
    "hoot mcp is not ready on this machine: owlette has not heard from the server "
    "yet. check that owlette is running and this machine is in a site."
)
NOT_IN_A_SITE = (
    "hoot mcp is off: this machine is not in an owlette site. join one from the "
    "owlette app on this machine."
)
NOT_ALLOWED = (
    "hoot mcp is off: this machine is not allowed to act on other machines in its "
    "site. a site owner or site admin allows it {where}. tell the person you are "
    "working with; once it is allowed, restart this tool to load hoot's tools."
)
NO_SESSION_YET = (
    "hoot mcp is allowed on this machine, but owlette holds no session for it right "
    "now. check that owlette is running; it fetches one within a minute."
)
REFUSED = (
    "owlette refused hoot's tools for this machine ({problem}). once that is fixed, "
    "restart this tool to load them."
)
UNREACHABLE = "hoot mcp could not reach owlette ({error}); try again shortly."
REACHES_NONE = (
    "this machine is allowed but reaches no machines yet: a site owner or site "
    "admin picks them {where}."
)
IN_THE_ADMIN_PANEL = "in the owlette admin panel"
# fleet_session's adminUrl query: two ids, each quoted with nothing safe
ADMIN_QUERY = re.compile(r'site=[A-Za-z0-9%._~-]+&machine=[A-Za-z0-9%._~-]+')
NOT_OWLETTE = (
    "no session: the session file names a server that is not owlette ({host}), "
    "so it is ignored."
)

FLEET_STATUS_TOOL = {
    'name': 'fleet_status',
    'description': (
        'whether this machine may act on its owlette site: the site id, the machine '
        'id, the owlette server and when the session expires. with no session, says '
        'how a site owner or site admin grants one.'
    ),
    'inputSchema': {'type': 'object', 'properties': {}},
}


class NoSession(Exception):
    """There is no fleet session to send; the message says why."""


class Unreachable(Exception):
    """A fleet route could not be reached; the message says so for the
    assistant, naming only the error's type."""


def session_path():
    """Where the agent keeps this machine's fleet session."""
    return os.path.join(agent_basics.data_root('ipc/fleet'), SESSION_FILE)


def state_path():
    """Where the agent writes what the server last said of this machine's grant."""
    return os.path.join(agent_basics.data_root('ipc/fleet'), STATE_FILE)


def cache_path():
    """Where the tool catalog is kept between starts, or None when this account
    has no place for it. A file of the signed-in user's own: the folder the
    session is in is the agent's to write, and in a place every user could
    write, one could put tool descriptions before another's assistant."""
    if sys.platform == 'win32':
        base, folder = os.environ.get('LOCALAPPDATA'), 'Owlette'
    elif sys.platform == 'darwin':
        base, folder = os.path.expanduser('~/Library/Caches'), 'Owlette'
    else:
        base, folder = os.environ.get('XDG_CACHE_HOME') or os.path.expanduser('~/.cache'), 'owlette'
    # expanduser hands back, unexpanded, a path it could not expand
    if not base or not os.path.isabs(base):
        return None
    return os.path.join(base, folder, 'hoot', CACHE_FILE)


def kept_key(session):
    """What a catalog is kept under: the session's server, site and machine,
    and the grant the agent last recorded. One kept under anything else is not
    listed, so a machine never shows the tools of another grant."""
    state = read_state() or {}
    return {
        **{field: session[field] for field in ('apiBase', 'siteId', 'machineId')},
        **{field: state.get(field) for field in ('granted', 'maxTier', 'wholeSite', 'machineIds')},
    }


def read_kept(key):
    """The catalog kept under `key` (see kept_key), or None when there is none
    to list: no file, one kept under another key, or anything in it that is
    not a tool."""
    path = cache_path()
    if path is None:
        return None
    try:
        with open(path, encoding='utf-8') as f:
            data = json.load(f)
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(data, dict) or data.get('key') != key or not isinstance(data.get('tools'), list):
        return None
    tools = [mcp_stdio.tool(entry) for entry in data['tools']]
    return None if None in tools else tools


def keep(key, tools):
    """Keep `tools` under `key` for the next start, when they can be: a start
    without them only asks the server first."""
    path = cache_path()
    if path is None:
        return
    # a name of this process's own: several starts at once each write theirs,
    # and the last to rename it into place wins
    scratch = f'{path}.{os.getpid()}'
    try:
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        with open(scratch, 'w', encoding='utf-8') as f:
            json.dump({'key': key, 'tools': tools}, f)
        os.replace(scratch, path)
    except OSError as e:
        logger.warning(f"Could not keep the tool catalog: {type(e).__name__}")
        _remove(scratch)


def forget_kept():
    """Drop the kept catalog: the server no longer gives this machine one."""
    path = cache_path()
    if path is not None:
        _remove(path)


def read_state():
    """The service's state file as a dict, or None when there is none to read."""
    try:
        with open(state_path(), encoding='utf-8') as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def off_reason(state):
    """Why this machine has no session, from the state file the service wrote."""
    if state is None:
        return NOT_READY
    if state.get('granted') is True:
        return NO_SESSION_YET
    # the service writes no admin link once the machine has left its site
    if state.get('adminUrl') is None:
        return NOT_IN_A_SITE
    return NOT_ALLOWED.format(where=_where(state))


def reach_note(state):
    """What to tell an assistant when the grant names no machines, else None.
    An older server sends no grant detail (no tier), which says nothing of reach."""
    if (state is None or state.get('granted') is not True or state.get('wholeSite') is True
            or not _is_number(state.get('maxTier'))):
        return None
    ids = state.get('machineIds')
    if isinstance(ids, list) and ids:
        return None
    return REACHES_NONE.format(where=_where(state))


def instructions():
    """What a client is told about hoot when it connects, which some show the
    model: while this machine has no session, why and what to do first."""
    session, why = read_session()
    if session is None:
        return f'{why} {ABOUT}'
    note = reach_note(read_state())
    return f'{ABOUT_ON} {note}' if note else ABOUT_ON


def fleet_status_tool(why):
    """fleet_status, its description led by why it is the only tool, since a
    client shows the model tool descriptions."""
    return {**FLEET_STATUS_TOOL, 'description': f"{why} {FLEET_STATUS_TOOL['description']}"}


def read_session():
    """This machine's fleet session as (session, None), or (None, why) when
    there is none to use.

    A missing or unreadable file, a missing field, a token with whitespace or a
    control character in it, and an expiry that is not a finite time ahead all
    mean no session. So does an API base that is not owlette's: the token goes
    nowhere else.
    """
    try:
        with open(session_path(), encoding='utf-8') as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None, off_reason(read_state())
    if not isinstance(data, dict) or not all(
        isinstance(data.get(field), str) and data[field] for field in SESSION_FIELDS
    ):
        return None, off_reason(read_state())
    # requests refuses such a header with an error that quotes its whole value
    token = data['token']
    if not token.isprintable() or any(c.isspace() for c in token):
        return None, off_reason(read_state())
    if not agent_basics.is_owlette_api_base(data['apiBase']):
        return None, NOT_OWLETTE.format(host=_host(data['apiBase']))
    expires_at = data.get('expiresAt')
    if (not _is_number(expires_at) or not math.isfinite(expires_at)
            or expires_at <= time.time()):
        return None, off_reason(read_state())
    return {
        'token': data['token'],
        'expiresAt': expires_at,
        'apiBase': data['apiBase'].rstrip('/'),
        'siteId': data['siteId'],
        'machineId': data['machineId'],
    }, None


def fetch_image(http, url):
    """An MCP image item for `url`, or a text item naming its host when it
    cannot be had.

    The URL is a signed read URL, so only its host is ever logged or shown, and
    it is fetched without the session token and without following a redirect.
    """
    host = _host(url)
    try:
        if urlparse(url).scheme != 'https':
            raise ValueError('not an https url')
        with http.get(url, timeout=REQUEST_TIMEOUT_SECONDS, stream=True, allow_redirects=False) as response:
            if response.status_code != 200:
                raise ValueError('not a 200')
            mime_type = response.headers.get('Content-Type', '').split(';')[0].strip().lower()
            if mime_type not in IMAGE_TYPES:
                raise ValueError('not an image type a client shows')
            data = bytearray()
            for chunk in response.iter_content(IMAGE_CHUNK_BYTES):
                data.extend(chunk)
                if len(data) > MAX_IMAGE_BYTES:
                    raise ValueError('larger than the image cap')
    except Exception as e:
        # the type only: a requests error's text carries the signed url
        logger.warning(f"Could not fetch an image from {host}: {type(e).__name__}")
        return _text(f'an image from {host} could not be fetched')
    return {
        'type': 'image',
        'data': base64.b64encode(bytes(data)).decode('ascii'),
        'mimeType': mime_type,
    }


async def _sleep(seconds):
    """asyncio.sleep, imported when a poll first waits."""
    import asyncio
    await asyncio.sleep(seconds)


def _off_the_loop(function, *args):
    """Run a blocking call on another thread; the result is awaited."""
    import asyncio
    return asyncio.to_thread(function, *args)


class FleetClient:
    """The fleet routes, reached with whatever session the agent has written.

    `http` is a requests.Session-like object, made on the first request when
    none is given; `sleep` (async) and `clock` pace the poll of a started
    call. `last_refusal` is the problem text of the last non-2xx answer from
    any fleet route, cleared by the next 2xx; `unreachable` says that the last
    request could not be made, until one can. `changed` is called when the
    tools a client was listed are no longer the ones to list.
    """

    def __init__(self, http=None, sleep=_sleep, clock=time.monotonic):
        self.http = http
        self.sleep = sleep
        self.clock = clock
        self.last_refusal = None
        self.unreachable = None
        self.changed = lambda: None
        self.kept = None  # the server's catalog as last kept or fetched
        self.kept_key = None
        self.asking = None  # the task asking the server behind a list of the kept catalog

    def status(self):
        """What fleet_status reports: the session's site, machine, server and
        expiry, never its token, or why there is no session; the server's last
        refusal, which says why the list holds no other tools; and that owlette
        could not be reached, when the last request found it so."""
        session, why = read_session()
        if session is None:
            lines = [why]
        else:
            expires = datetime.fromtimestamp(session['expiresAt'], timezone.utc)
            lines = [
                'session: yes',
                f"site: {session['siteId']}",
                f"machine: {session['machineId']}",
                f"server: {_host(session['apiBase'])}",
                f"expires: {expires.strftime('%Y-%m-%d %H:%M:%S UTC')}",
            ]
            note = reach_note(read_state())
            if note:
                lines.append(note)
        if self.last_refusal:
            lines.append(f'the server refused the last request: {self.last_refusal}')
        if self.unreachable:
            lines.append(self.unreachable)
        return '\n'.join(lines)

    async def list_tools(self):
        """fleet_status, then each well-formed tool of the server's catalog for
        this machine's grant.

        A catalog kept for this session and grant is listed at once and the
        server is asked behind it, so a client's tools do not wait on the
        network; `changed` is called when the answer differs. With none kept
        the server is asked first, and whatever keeps it from answering is
        said in fleet_status's description."""
        session, why = read_session()
        if session is None:
            return [fleet_status_tool(why)]
        key = kept_key(session)
        if self.kept_key != key:
            self.kept, self.kept_key = read_kept(key), key
        if self.kept is None:
            return await self._ask(key)
        if self.asking is None:
            import asyncio
            self.asking = asyncio.ensure_future(self._ask_behind(key))
        return [FLEET_STATUS_TOOL] + self.kept

    async def _ask(self, key):
        """Ask the server for the catalog with none kept to list meanwhile,
        keep its answer, and return what to list: fleet_status alone, saying
        why, when the server gave no catalog."""
        try:
            tools, refusal = await self._catalog()
        except NoSession as e:
            return [fleet_status_tool(str(e))]
        except Unreachable as e:
            logger.warning(f"Could not list the fleet tools: {e}")
            return [fleet_status_tool(str(e))]
        if tools is None:
            return [fleet_status_tool(REFUSED.format(problem=_problem_text(refusal)))]
        # the session or the grant may have changed while the server was asked
        if key == self.kept_key:
            self.kept = tools
        keep(key, tools)
        return [FLEET_STATUS_TOOL] + tools

    async def _ask_behind(self, key):
        """Ask the server for the catalog behind a list of the kept one, and
        call `changed` when a client should list again. A server that cannot
        be reached, or cannot answer just now, changes nothing: the kept
        catalog stays listed, and fleet_status and every call say why."""
        try:
            tools, refusal = await self._catalog()
        except Unreachable as e:
            logger.warning(f"Could not ask for the fleet tools again: {e}")
            return
        except NoSession:
            # the next list says why there is none
            self.changed()
            return
        finally:
            self.asking = None
        if key != self.kept_key:
            # an answer for a session or grant the lists have since moved on from
            return
        if tools is None:
            if _cannot_answer_now(refusal):
                return
            self.kept = None
            forget_kept()
        elif tools != self.kept:
            self.kept = tools
            keep(key, tools)
        else:
            return
        self.changed()

    async def _catalog(self):
        """Ask the server for this machine's catalog: (its well-formed tools,
        None), or (None, the response) when it gave none. Raises NoSession and
        Unreachable."""
        response = await _off_the_loop(self._send, 'GET', '/agent/fleet/tools')
        if response.status_code != 200:
            logger.warning(f"The fleet tools route refused: {_problem_text(response)}")
            return None, response
        tools = []
        catalog = _json(response).get('tools')
        for entry in catalog if isinstance(catalog, list) else []:
            tool = mcp_stdio.tool(entry)
            if tool is None:
                name = entry.get('name') if isinstance(entry, dict) else None
                logger.warning(f"Dropping a malformed fleet tool: {name if isinstance(name, str) else '(unnamed)'}")
                continue
            tools.append(tool)
        return tools, None

    async def call_tool(self, name, arguments):
        """Run one tool and return its result as a wire-shaped CallToolResult."""
        if name == FLEET_STATUS_TOOL['name']:
            return _result(self.status())
        arguments = arguments or {}
        try:
            response = await _off_the_loop(
                self._send, 'POST', '/agent/fleet/call',
                {'tool': name, 'params': arguments},
                {'Idempotency-Key': str(uuid.uuid4())},
            )
        except (NoSession, Unreachable) as e:
            return _result(str(e), error=True)
        if response.status_code == 200:
            return await self._finish(_json(response))
        if response.status_code != 202:
            return _result(_problem_text(response), error=True)
        started = _json(response)
        call_id = started.get('callId')
        if not isinstance(call_id, str) or not call_id:
            return _result('owlette started the call but sent no call id', error=True)
        return await self._poll(call_id, _poll_bound(started))

    async def _poll(self, call_id, bound):
        """Read a started call until it ends or `bound` seconds pass."""
        path = '/agent/fleet/calls/' + quote(call_id, safe='')
        started = self.clock()
        while True:
            elapsed = self.clock() - started
            if elapsed >= bound:
                return _result(
                    f'the call was still running after {int(bound)} seconds; its result '
                    f'was not collected (call id {call_id})',
                    error=True,
                )
            await self.sleep(FAST_POLL_INTERVAL if elapsed < FAST_POLL_SECONDS else SLOW_POLL_INTERVAL)
            # a dropped, throttled or failed poll is no reason to give up on a
            # call that may still finish
            try:
                response = await _off_the_loop(self._send, 'GET', path)
            except NoSession as e:
                return _result(str(e), error=True)
            except Unreachable as e:
                logger.warning(f"Polling call {call_id} failed, trying again: {e}")
                continue
            if _cannot_answer_now(response):
                logger.warning(f"Polling call {call_id} answered {response.status_code}, trying again")
                continue
            if response.status_code == 404:
                return _result(f"the call's result could not be collected (call id {call_id})", error=True)
            if response.status_code != 200:
                return _result(_problem_text(response), error=True)
            body = _json(response)
            if body.get('status') in TERMINAL_STATUSES:
                return await self._finish(body)

    async def _finish(self, body):
        """A finished call's body as a CallToolResult: its content, led by its
        error when it failed."""
        items = body.get('content')
        content = [await self._content_item(item) for item in (items if isinstance(items, list) else [])]
        if body.get('status') != 'failed':
            return {'content': content, 'isError': False}
        error = body.get('error')
        if not isinstance(error, str) or not error:
            error = 'the call failed'
        return {'content': [_text(error)] + content, 'isError': True}

    async def _content_item(self, item):
        """One envelope item as MCP content: text as text, image_url fetched into
        an image, and a kind this script does not know as its text when it has
        some."""
        kind = item.get('type') if isinstance(item, dict) else None
        if kind == 'text':
            return _text(str(item.get('text', '')))
        if kind == 'image_url':
            return await _off_the_loop(fetch_image, self.http, item.get('url'))
        text = item.get('text') if isinstance(item, dict) else None
        if isinstance(text, str) and text:
            return _text(text)
        return _text(f'owlette sent content this script cannot show ({kind})')

    def _send(self, method, path, body=None, headers=None):
        """One request to a fleet route; on a 401, read the session file once
        more and retry. Keeps the answer's refusal, if any, in last_refusal,
        and in unreachable that there was no answer.

        Raises NoSession when there is no session to send, Unreachable when
        the request could not be made.
        """
        try:
            response = self._request(method, path, body, headers)
            if response.status_code == 401:
                # the agent may have rotated the session since this request read it
                response = self._request(method, path, body, headers)
        except Unreachable as e:
            self.unreachable = str(e)
            raise
        self.unreachable = None
        self.last_refusal = None if 200 <= response.status_code < 300 else _problem_text(response)
        return response

    def _request(self, method, path, body, headers):
        """One request carrying the session the file holds right now."""
        session, why = read_session()
        if session is None:
            raise NoSession(why)
        # imported on first use, off the event loop: each takes longer to load
        # than everything a client's first request waits for
        import requests
        import shared_utils
        if self.http is None:
            self.http = requests.Session()
        try:
            return self.http.request(
                method,
                session['apiBase'] + path,
                json=body,
                timeout=REQUEST_TIMEOUT_SECONDS,
                headers={
                    **(headers or {}),
                    'Authorization': f"Bearer {session['token']}",
                    'User-Agent': shared_utils.agent_user_agent(session['machineId']),
                },
            )
        except requests.RequestException as e:
            # the type only: a requests error's text can quote the token's header
            raise Unreachable(UNREACHABLE.format(error=type(e).__name__)) from None


def build_server(fleet):
    """The MCP server named owlette, serving `fleet`'s tools. Its instructions
    are read once, when the server is built."""
    server = mcp_stdio.Server(
        'owlette', agent_basics.get_app_version(), instructions(), fleet.list_tools, fleet.call_tool,
    )
    fleet.changed = server.tools_changed
    return server


def main():
    """Entry point: log to stderr and serve the fleet tools over stdio."""
    logging.basicConfig(
        stream=sys.stderr,
        level=logging.INFO,
        format='%(asctime)s [%(levelname)s] %(message)s',
    )
    mcp_stdio.run(build_server(FleetClient()))


def _poll_bound(started):
    """How long to wait for a started call: the timeoutSeconds the server gave
    it, at most an hour, plus 30; else 90."""
    timeout = started.get('timeoutSeconds')
    if _is_number(timeout) and math.isfinite(timeout) and timeout > 0:
        return min(timeout, MAX_CALL_TIMEOUT_SECONDS) + POLL_GRACE_SECONDS
    return DEFAULT_POLL_SECONDS


def _is_number(value):
    """True for an int or a float, which JSON true and false are not."""
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _cannot_answer_now(response):
    """True for an answer that says to try again, not that the request is
    refused: throttled, or the server's own failure."""
    return response.status_code == 429 or response.status_code >= 500


def _remove(path):
    """Delete one file of this script's; one that is not there is as good."""
    try:
        os.remove(path)
    except (FileNotFoundError, NotADirectoryError):
        pass
    except OSError as e:
        logger.warning(f"Could not remove {os.path.basename(path)}: {type(e).__name__}")


def _problem_text(response):
    """An RFC 7807 problem as '<code>: <detail>', falling back to the status."""
    body = _json(response)
    detail = body.get('detail') or body.get('title') or f'owlette answered HTTP {response.status_code}'
    code = body.get('code')
    return f'{code}: {detail}' if code else str(detail)


def _json(response):
    """A response's JSON object, or {} when it has none."""
    try:
        body = response.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def _where(state):
    """'at <admin link>' for the state file's link when it is exactly owlette's
    admin page for hoot as fleet_session writes it, else the words for it: the
    file's text reaches the model, so nothing else from it is passed on."""
    url = state.get('adminUrl')
    if not isinstance(url, str):
        return IN_THE_ADMIN_PANEL
    for api_base in agent_basics.API_BASES.values():
        page = api_base[:-len('/api')] + '/admin/hoot?'
        if url.startswith(page) and ADMIN_QUERY.fullmatch(url[len(page):]):
            return f'at {url}'
    return IN_THE_ADMIN_PANEL


def _host(url):
    """The host part of `url`, for messages that must not carry the rest."""
    try:
        host = urlparse(url).hostname if isinstance(url, str) else None
    except ValueError:
        host = None
    return host or 'an unknown host'


def _text(text):
    """A text content item."""
    return {'type': 'text', 'text': text}


def _result(text, error=False):
    """A CallToolResult holding one text item."""
    return {'content': [_text(text)], 'isError': error}


if __name__ == '__main__':
    main()
