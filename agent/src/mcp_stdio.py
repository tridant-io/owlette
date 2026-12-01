"""
A stdio MCP server, tools only: newline-delimited JSON-RPC 2.0 on stdin and stdout.

Written on the standard library alone because a client gives a stdio server
about three seconds to answer its first request (Claude Code's version probe),
and importing the mcp package takes half of that on a fast machine. What it
speaks, and so what to revisit when MCP moves:

- the handshake protocol, versions 2024-11-05, 2025-03-26, 2025-06-18 and
  2025-11-25: initialize, notifications/initialized, ping, tools/list,
  tools/call, notifications/cancelled and notifications/tools/list_changed;
- the 2026-07-28 protocol, where every request carries its own envelope in
  params._meta: server/discover, tools/list, tools/call and
  subscriptions/listen, the stream a change to the tool list is told on;
- the shape of a tool (`tool`).

A connection speaks whichever of the two protocols its first request opens,
and answers what a client sends as the mcp package's server does
(mcp.server.runner.serve_dual_era_loop): tests/unit/test_mcp_stdio_conformance.py
compares the two line for line. It differs on purpose where a comment says so,
and it looks less deeply than mcp into a request that is not well formed.

asyncio is imported by what runs on the event loop, never with this module:
`run` answers the first request before even that is loaded.
"""

import functools
import json
import logging
import sys
import threading

logger = logging.getLogger(__name__)

HANDSHAKE_VERSIONS = ('2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25')
MODERN_VERSIONS = ('2026-07-28',)

# the 2026-07-28 envelope: keys of a request's params._meta and of a result's _meta
PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'
CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities'
SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo'
SUBSCRIPTION_ID_KEY = 'io.modelcontextprotocol/subscriptionId'

INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603
UNSUPPORTED_PROTOCOL_VERSION = -32022

CAPABILITIES = {'tools': {'listChanged': True}}
# a 2026-07-28 client may reuse what it discovered or listed for as long as the
# result says: not at all
NEVER_REUSED = {'ttlMs': 0, 'cacheScope': 'private'}

# the members of a tool that are passed on, and of its annotations, by type.
# no outputSchema: a call's result carries no structured content to meet one
TOOL_FIELDS = {
    'name': str, 'title': str, 'description': str, 'inputSchema': dict, 'annotations': dict, '_meta': dict,
}
ANNOTATION_FIELDS = {
    'title': str, 'readOnlyHint': bool, 'destructiveHint': bool, 'idempotentHint': bool, 'openWorldHint': bool,
}
# what a subscriptions/listen request may ask to be told of. only the first
# ever happens here, but like mcp's server this acknowledges whatever is asked
LISTEN_FIELDS = {
    'toolsListChanged': bool, 'promptsListChanged': bool, 'resourcesListChanged': bool,
    'resourceSubscriptions': list,
}


class Refused(Exception):
    """A request answered with a JSON-RPC error."""

    def __init__(self, code, message, data=None):
        super().__init__(message)
        self.error = {'code': code, 'message': message}
        if data is not None:
            self.error['data'] = data


class Server:
    """What a connection serves: a name and version, the instructions a client
    is told when it connects, and the two tool handlers. `list_tools()` is
    awaited for the tools as wire dicts (see `tool`), `call_tool(name,
    arguments)` for a wire CallToolResult."""

    def __init__(self, name, version, instructions, list_tools, call_tool):
        self.info = {'name': name, 'version': version}
        self.instructions = instructions
        self.list_tools = list_tools
        self.call_tool = call_tool
        self.connections = set()

    def connect(self, write):
        """A connection that hands `write` each message for its client."""
        connection = Connection(self, write)
        self.connections.add(connection)
        return connection

    def tools_changed(self):
        """Say that `list_tools` now answers differently, so each client that
        has listed the tools is told to list them again. Must run on the event
        loop."""
        for connection in self.connections:
            connection.tools_changed()


class Connection:
    """One client's connection. `receive` takes each line the client sends and
    must run on the event loop, since a tool request becomes a task there."""

    def __init__(self, server, write):
        self.server = server
        self.write = write
        self.modern = None  # which protocol the first request opened
        self.initialized = False
        self.ready = False  # the client's notifications/initialized has arrived
        self.running = {}  # request id -> its task, for notifications/cancelled
        self.listed = False  # the client has been given the tools
        self.owed = False  # they changed since, and it could not be told yet
        self.listening = {}  # subscriptions/listen id -> it asked for tool changes

    def receive(self, line):
        """Take one line: answer a request, heed a notification, drop the rest."""
        waiting = self.answer(line)
        if waiting is not None:
            self.start(*waiting)

    def answer(self, line):
        """Take one line as `receive` does, short of starting a task, so it
        needs no event loop: a request whose answer has to be awaited comes
        back as (its id, what to await) for `start`, anything else as None."""
        try:
            message = json.loads(line)
        except (ValueError, RecursionError):
            message = None
        # like mcp's server, a line that is not a JSON-RPC message gets no answer
        if not isinstance(message, dict) or message.get('jsonrpc') != '2.0':
            logger.debug('dropped a line that is not a json-rpc message')
            return
        method, params = message.get('method'), message.get('params')
        if params is None:
            params = {}
        if not isinstance(method, str) or not isinstance(params, dict):
            return
        if 'id' not in message:
            self._notified(method, params)
            return
        request_id = message['id']
        if isinstance(request_id, bool) or not isinstance(request_id, (str, int)):
            return
        if self.modern is None:
            self.modern = method != 'initialize' and PROTOCOL_VERSION_KEY in _meta(params)
        try:
            if self.modern:
                outcome = self._modern(method, params, request_id)
            else:
                outcome = self._handshake(method, params)
        except Refused as refused:
            self._answer(request_id, error=refused.error)
            return
        if not callable(outcome):
            self._answer(request_id, result=outcome)
            return
        return request_id, outcome

    def start(self, request_id, work):
        """Await `work` for a request's answer, as a task of the event loop."""
        import asyncio
        task = asyncio.ensure_future(self._finish(request_id, work))
        self.running[str(request_id)] = task
        task.add_done_callback(lambda done: self._forget(str(request_id), done))

    def tools_changed(self):
        """Tell the client its tool list is out of date, if it has one: a
        handshake client once it has said it is initialized, a 2026-07-28 one
        on each stream that asked. A change that cannot be told yet is told
        when it can be.

        Not as mcp's server, which tells a handshake client at once and
        forgets a change no stream was open for: a client that listed the
        tools before it opened one would then keep the old list."""
        if not self.listed:
            return
        streams = [stream for stream, asked in self.listening.items() if asked]
        self.owed = not (streams if self.modern else self.ready)
        if self.ready and not self.modern:
            self.write({'jsonrpc': '2.0', 'method': 'notifications/tools/list_changed'})
        for stream in streams:
            self._tell(stream, 'notifications/tools/list_changed')

    async def close(self):
        """Stop every request still running; the client has hung up."""
        import asyncio
        self.server.connections.discard(self)
        tasks = list(self.running.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def _handshake(self, method, params):
        """Answer a request of a connection that `initialize` opens."""
        if method != 'initialize' and PROTOCOL_VERSION_KEY in _meta(params):
            raise Refused(
                INVALID_REQUEST,
                'this connection serves the handshake protocol era; requests carrying '
                'the 2026-07-28 envelope are not accepted on it',
            )
        if method == 'initialize':
            requested, client = params.get('protocolVersion'), params.get('clientInfo')
            if not (
                isinstance(requested, str) and isinstance(params.get('capabilities'), dict)
                and isinstance(client, dict)
                and isinstance(client.get('name'), str) and isinstance(client.get('version'), str)
            ):
                raise Refused(INVALID_PARAMS, 'Invalid request parameters', '')
            self.initialized = True
            return {
                'protocolVersion': requested if requested in HANDSHAKE_VERSIONS else HANDSHAKE_VERSIONS[-1],
                'capabilities': {'experimental': {}, **CAPABILITIES},
                'serverInfo': self.server.info,
                'instructions': self.server.instructions,
            }
        if method == 'ping':
            return {}
        return self._tool_request(method, params, self.initialized)

    def _modern(self, method, params, request_id):
        """Answer a request of a 2026-07-28 connection: each is checked on its
        own envelope, in the order mcp's server checks it."""
        if method == 'initialize':
            data = {'supported': list(MODERN_VERSIONS)}
            if isinstance(params.get('protocolVersion'), str):
                data['requested'] = params['protocolVersion']
            raise Refused(
                UNSUPPORTED_PROTOCOL_VERSION,
                'connection is serving the 2026-07-28 protocol; the initialize handshake is not accepted',
                data,
            )
        meta = params.get('_meta')
        if not isinstance(meta, dict):
            raise Refused(
                INVALID_PARAMS,
                f'params._meta must be an object carrying the required {PROTOCOL_VERSION_KEY!r} '
                f'and {CLIENT_CAPABILITIES_KEY!r} envelope keys',
            )
        missing = [key for key in (PROTOCOL_VERSION_KEY, CLIENT_CAPABILITIES_KEY) if key not in meta]
        if missing:
            raise Refused(
                INVALID_PARAMS,
                f"params._meta is missing the required envelope key(s): {', '.join(missing)}",
            )
        version = meta[PROTOCOL_VERSION_KEY]
        if not isinstance(version, str):
            raise Refused(INVALID_PARAMS, 'the protocol-version envelope value must be a string')
        if version not in MODERN_VERSIONS:
            raise Refused(
                UNSUPPORTED_PROTOCOL_VERSION, 'Unsupported protocol version',
                {'supported': list(MODERN_VERSIONS), 'requested': version},
            )
        capable = isinstance(meta[CLIENT_CAPABILITIES_KEY], dict)
        if method == 'server/discover':
            if capable:
                return self._stamped({
                    **NEVER_REUSED,
                    'supportedVersions': list(MODERN_VERSIONS),
                    'capabilities': CAPABILITIES,
                    'instructions': self.server.instructions,
                })
        elif method == 'subscriptions/listen':
            asked = _typed(params.get('notifications'), LISTEN_FIELDS)
            if capable and asked is not None:
                # asked again under an open stream's id, a client has replaced
                # that stream: left open, nothing could end it any more
                if request_id in self.listening:
                    self.running[str(request_id)].cancel()
                return functools.partial(self._listen, request_id, asked)
        else:
            return self._tool_request(method, params, capable)
        raise Refused(INVALID_PARAMS, 'Invalid request parameters', '')

    def _tool_request(self, method, params, allowed):
        """What to await for a tool request's result: a function, not yet a
        coroutine, so a request cancelled before it starts leaves none
        un-awaited. Raises Refused for a method this server has not, for
        params that are not the method's, and when `allowed` is false: before
        initialize, or under an envelope whose capabilities are no object."""
        if method == 'tools/list':
            if allowed and isinstance(params.get('cursor'), (str, type(None))):
                return self._list_tools
        elif method == 'tools/call':
            name, arguments = params.get('name'), params.get('arguments')
            if allowed and isinstance(name, str) and isinstance(arguments, (dict, type(None))):
                return functools.partial(self.server.call_tool, name, arguments)
        else:
            raise Refused(METHOD_NOT_FOUND, 'Method not found', method)
        raise Refused(INVALID_PARAMS, 'Invalid request parameters', '')

    async def _list_tools(self):
        listed = {'tools': await self.server.list_tools()}
        self.listed, self.owed = True, False
        return {**NEVER_REUSED, **listed} if self.modern else listed

    async def _listen(self, stream, asked):
        """Serve a subscriptions/listen request, which is a stream named by
        the request's id: first what of the asked will be told on it, then
        each change as it happens, until the client cancels the request or
        hangs up. It is never answered."""
        import asyncio
        self._tell(stream, 'notifications/subscriptions/acknowledged', notifications={
            key: value for key, value in asked.items() if value
        })
        self.listening[stream] = asked.get('toolsListChanged', False)
        try:
            if self.owed:
                self.tools_changed()
            await asyncio.Event().wait()
        finally:
            self.listening.pop(stream, None)

    def _tell(self, stream, method, **params):
        """Write a notification on a subscriptions/listen stream."""
        self.write({'jsonrpc': '2.0', 'method': method, 'params': {**params, '_meta': {SUBSCRIPTION_ID_KEY: stream}}})

    def _stamped(self, result):
        """A 2026-07-28 result: it says it is complete and names the server."""
        return {**result, 'resultType': 'complete', '_meta': {SERVER_INFO_KEY: self.server.info}}

    def _notified(self, method, params):
        """Heed a notification: a cancelled request stops and is never answered."""
        if method == 'notifications/initialized':
            self.initialized = self.ready = True
            if self.owed:
                self.tools_changed()
        elif method == 'notifications/cancelled':
            task = self.running.get(str(params.get('requestId')))
            if task is not None:
                task.cancel()

    async def _finish(self, request_id, work):
        """Await a tool request's result and write its answer."""
        try:
            result = await work()
        except Exception:
            # not as mcp's server, which on a handshake connection answers with
            # the exception's text: that stays in this machine's log
            logger.exception('a tool request raised')
            self._answer(request_id, error={'code': INTERNAL_ERROR, 'message': 'Internal server error'})
        else:
            self._answer(request_id, result=self._stamped(result) if self.modern else result)

    def _forget(self, key, task):
        # a client may reuse an id while its first request still runs
        if self.running.get(key) is task:
            del self.running[key]

    def _answer(self, request_id, **outcome):
        self.write({'jsonrpc': '2.0', 'id': request_id, **outcome})


def tool(entry):
    """`entry` as a tool a client will take, or None when it is not one: the
    members MCP gives a tool that are passed on, each of its type, with a name
    and an input schema for an object. One tool a client cannot read costs it
    the whole list, so such an entry is to be left out.

    Stricter than mcp's own model on purpose: that takes an input schema of
    another type and then fails the list it is in."""
    listed = _typed(entry, TOOL_FIELDS)
    if listed is None or 'name' not in listed or listed.get('inputSchema', {}).get('type') != 'object':
        return None
    if 'annotations' in listed:
        listed['annotations'] = _typed(listed['annotations'], ANNOTATION_FIELDS)
        if listed['annotations'] is None:
            return None
    return listed


def run(server):
    """Serve `server` over this process's stdin and stdout until the client
    hangs up."""
    wire_in, wire_out = sys.stdin.buffer, sys.stdout.buffer
    # the wire is stdout: anything printed from here on goes to stderr instead
    sys.stdout = sys.stderr

    def write(message):
        try:
            wire_out.write(json.dumps(message, separators=(',', ':')).encode('ascii') + b'\n')
            wire_out.flush()
        except OSError:
            logger.debug('dropped a message: the client is gone')

    connection = server.connect(write)
    # the first line is the request a client will not wait long for, so it is
    # answered before asyncio is loaded, unless its answer has to be awaited
    waiting = connection.answer(wire_in.readline())
    import asyncio
    asyncio.run(_serve(connection, wire_in, waiting))


async def _serve(connection, wire_in, waiting):
    """Hand `connection` each further line of `wire_in` until it ends, after
    starting what its first line left `waiting`."""
    import asyncio
    loop = asyncio.get_running_loop()
    lines = asyncio.Queue()

    def read():
        # a pipe that fails to read is a client that hung up
        try:
            for line in wire_in:
                loop.call_soon_threadsafe(lines.put_nowait, line)
        finally:
            loop.call_soon_threadsafe(lines.put_nowait, None)

    if waiting is not None:
        connection.start(*waiting)
    # a thread, because on windows asyncio cannot await a pipe it did not open
    threading.Thread(target=read, daemon=True).start()
    while (line := await lines.get()) is not None:
        connection.receive(line)
    await connection.close()


def _meta(params):
    """A request's params._meta, or {} when it has none."""
    meta = params.get('_meta')
    return meta if isinstance(meta, dict) else {}


def _typed(entry, fields):
    """`entry`'s members that `fields` names, the null ones left out, or None
    when `entry` is no object or one of them is not of the type `fields` gives."""
    if not isinstance(entry, dict):
        return None
    kept = {key: entry[key] for key in fields if entry.get(key) is not None}
    return kept if all(isinstance(value, fields[key]) for key, value in kept.items()) else None
