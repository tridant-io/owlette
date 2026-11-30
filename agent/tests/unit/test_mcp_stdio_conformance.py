"""
mcp_stdio held to the mcp package: its own server, and its own client.

mcp_stdio answers a client by hand so the script can start without loading the
mcp package (test_fleet_mcp_startup.py says why). These tests keep that hand
honest against the package the agent pins:

- the same lines go to mcp's own server and to mcp_stdio, and every answer
  must be the same, for each protocol and each way a request can be wrong;
- mcp's own client connects to mcp_stdio in each protocol and does what a
  client does;
- what mcp_stdio calls a tool is what mcp's own model and client take as one.

When the mcp pin moves and one of these fails, mcp's wire behaviour moved:
that is what to bring mcp_stdio in line with.

Skipped entirely when mcp is absent.
"""

import asyncio
import json
import math

import pytest

mcp = pytest.importorskip('mcp', reason='mcp not installed in this environment')
import anyio  # noqa: E402
import mcp_types  # noqa: E402
from mcp.server import Server  # noqa: E402
from mcp.server.lowlevel import NotificationOptions  # noqa: E402
from mcp.server.subscriptions import InMemorySubscriptionBus, ListenHandler, ToolsListChanged  # noqa: E402
from mcp.shared.exceptions import MCPError  # noqa: E402
from mcp.shared.message import SessionMessage  # noqa: E402

import mcp_stdio  # noqa: E402
import mcp_wire  # noqa: E402

VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'
CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities'
CLIENT = {'name': 'a-client', 'version': '1.0'}
ENVELOPE = {VERSION_KEY: '2026-07-28', 'io.modelcontextprotocol/clientInfo': CLIENT, CAPABILITIES_KEY: {}}
INSTRUCTIONS = 'what a client is told'
PNG = 'iVBORw0KGgo='
TOOLS = [
    {'name': 'echo', 'description': 'says it back', 'inputSchema': {'type': 'object', 'properties': {}}},
    {
        'name': 'shoot', 'title': 'take a picture', 'description': 'a picture',
        'inputSchema': {'type': 'object', 'properties': {'machine': {'type': 'string', 'default': None}}, 'required': ['machine']},
        'annotations': {'readOnlyHint': True},
    },
]


async def list_tools():
    return TOOLS


async def call_tool(name, arguments):
    if name == 'shoot':
        return {
            'content': [{'type': 'text', 'text': 'no picture'}, {'type': 'image', 'data': PNG, 'mimeType': 'image/png'}],
            'isError': True,
        }
    return {'content': [{'type': 'text', 'text': f'{name} {arguments}'}], 'isError': False}


def front():
    """mcp_stdio's server over the two handlers; calling its tool `change` says
    the tool list changed."""
    async def call_or_change(name, arguments):
        if name == 'change':
            server.tools_changed()
        return await call_tool(name, arguments)

    server = mcp_stdio.Server('owlette', '1.2.3', INSTRUCTIONS, list_tools, call_or_change)
    return server


def mcp_server():
    """mcp's own server over the same two handlers, built the way fleet_mcp
    built it while it was served by the mcp package, and able to tell a change
    to the tool list in each protocol's way; calling `change` tells one."""
    changes = InMemorySubscriptionBus()

    async def on_list_tools(ctx, params):
        return mcp_types.ListToolsResult.model_validate({'tools': await list_tools()})

    async def on_call_tool(ctx, params):
        if params.name == 'change':
            if ctx.protocol_version in mcp_stdio.MODERN_VERSIONS:
                await changes.publish(ToolsListChanged())
            else:
                await ctx.session.send_tool_list_changed()
        return mcp_types.CallToolResult.model_validate(await call_tool(params.name, params.arguments))

    return Server(
        'owlette', version='1.2.3', instructions=INSTRUCTIONS,
        on_list_tools=on_list_tools, on_call_tool=on_call_tool, on_subscriptions_listen=ListenHandler(changes),
    )


# The same lines to mcp's server and to mcp_stdio

def request(method, params=None, id=1):
    return {'jsonrpc': '2.0', 'id': id, 'method': method, **({} if params is None else {'params': params})}


def modern(method, params=None, id=1):
    return request(method, {**(params or {}), '_meta': ENVELOPE}, id)


def note(method, params=None):
    return {'jsonrpc': '2.0', 'method': method, **({} if params is None else {'params': params})}


def initialize(version='2025-11-25', id=0, **changes):
    params = {'protocolVersion': version, 'capabilities': {}, 'clientInfo': CLIENT, **changes}
    return request('initialize', {key: value for key, value in params.items() if value is not ...}, id)


def enveloped(**changes):
    """An envelope with `changes` over a good one; `...` drops a key."""
    return {'_meta': {key: value for key, value in {**ENVELOPE, **changes}.items() if value is not ...}}


DISCOVER = modern('server/discover', id=0)
READY = [initialize(), note('notifications/initialized')]
CALL = {'name': 'echo', 'arguments': {'a': 1}}
CHANGE = {'name': 'change', 'arguments': {}}


def listen(asked, id='stream-1'):
    return modern('subscriptions/listen', {'notifications': asked}, id)

CASES = {
    # the 2026-07-28 protocol
    'modern: the version probe': [DISCOVER],
    'modern: the probe as claude code sends it': [modern('server/discover', id='server-discover-probe-1')],
    'modern: a list opens the connection': [modern('tools/list')],
    'modern: list and call': [DISCOVER, modern('tools/list', id=1), modern('tools/call', CALL, id=2)],
    'modern: a call with image content and an error': [DISCOVER, modern('tools/call', {'name': 'shoot', 'arguments': {}})],
    'modern: a call without arguments': [DISCOVER, modern('tools/call', {'name': 'echo'})],
    'modern: ping': [DISCOVER, modern('ping')],
    'modern: an unknown method': [DISCOVER, modern('no/such')],
    'modern: resources/list': [DISCOVER, modern('resources/list')],
    'modern: prompts/list': [DISCOVER, modern('prompts/list')],
    'modern: a stream for tool changes': [DISCOVER, listen({'toolsListChanged': True})],
    'modern: a stream for everything': [DISCOVER, listen({
        'toolsListChanged': True, 'promptsListChanged': True, 'resourcesListChanged': True,
        'resourceSubscriptions': ['file:///a'],
    }, id=5)],
    'modern: a stream for nothing': [DISCOVER, listen({})],
    'modern: a stream asked with false, null and empty': [DISCOVER, listen({
        'toolsListChanged': False, 'promptsListChanged': None, 'resourceSubscriptions': [], 'more': True,
    })],
    'modern: a stream opens the connection': [listen({'toolsListChanged': True})],
    'modern: a change is told on the stream that asked': [
        DISCOVER, modern('tools/list', id=1), listen({'toolsListChanged': True}), modern('tools/call', CHANGE, id=2),
    ],
    'modern: a change is told on every stream that asked, and no other': [
        DISCOVER, modern('tools/list', id=1), listen({'toolsListChanged': True}, id='a'),
        listen({'promptsListChanged': True}, id='b'), listen({'toolsListChanged': True}, id=3),
        modern('tools/call', CHANGE, id=2), modern('tools/call', CHANGE, id=4),
    ],
    'modern: a cancelled stream is told nothing more': [
        DISCOVER, modern('tools/list', id=1), listen({'toolsListChanged': True}),
        note('notifications/cancelled', {'requestId': 'stream-1'}), modern('tools/call', CHANGE, id=2),
    ],
    'modern: a list after a change': [
        DISCOVER, modern('tools/list', id=1), listen({'toolsListChanged': True}),
        modern('tools/call', CHANGE, id=2), modern('tools/list', id=3),
    ],
    'modern: a stream without what to tell': [DISCOVER, modern('subscriptions/listen')],
    'modern: a stream whose asking is null': [DISCOVER, modern('subscriptions/listen', {'notifications': None})],
    'modern: a stream whose asking is no object': [DISCOVER, modern('subscriptions/listen', {'notifications': 'all'})],
    'modern: a stream whose subscriptions are no list': [DISCOVER, listen({'resourceSubscriptions': 'a'})],
    'modern: a stream under null capabilities': [
        DISCOVER, request('subscriptions/listen', {'notifications': {}, **enveloped(**{CAPABILITIES_KEY: None})}),
    ],
    'modern: initialize after the probe': [DISCOVER, initialize()],
    'modern: initialize without params after the probe': [DISCOVER, request('initialize')],
    'modern: an enveloped initialize after the probe': [DISCOVER, modern('initialize', initialize()['params'])],
    'modern: no params': [DISCOVER, request('tools/list')],
    'modern: empty params': [DISCOVER, request('tools/list', {})],
    'modern: an empty envelope': [DISCOVER, request('tools/list', {'_meta': {}})],
    'modern: an envelope that is no object': [DISCOVER, request('tools/list', {'_meta': 'x'})],
    'modern: no capabilities': [DISCOVER, request('tools/list', enveloped(**{CAPABILITIES_KEY: ...}))],
    'modern: no capabilities on the opening request': [request('tools/list', enveloped(**{CAPABILITIES_KEY: ...}))],
    'modern: null capabilities': [request('server/discover', enveloped(**{CAPABILITIES_KEY: None}))],
    'modern: null capabilities on a call': [DISCOVER, request('tools/call', {**CALL, **enveloped(**{CAPABILITIES_KEY: None})})],
    'modern: no client info': [request('server/discover', enveloped(**{'io.modelcontextprotocol/clientInfo': ...}))],
    'modern: a version not served': [DISCOVER, request('tools/list', enveloped(**{VERSION_KEY: '2099-01-01'}))],
    'modern: a version not served on the opening request': [request('server/discover', enveloped(**{VERSION_KEY: '2099-01-01'}))],
    'modern: a handshake version in the envelope': [request('server/discover', enveloped(**{VERSION_KEY: '2025-11-25'}))],
    'modern: a version that is no string': [request('server/discover', enveloped(**{VERSION_KEY: 5}))],
    'modern: a call without a name': [DISCOVER, modern('tools/call', {'arguments': {}})],
    'modern: a call whose name is no string': [DISCOVER, modern('tools/call', {'name': 5})],
    'modern: a call whose arguments are no object': [DISCOVER, modern('tools/call', {'name': 'echo', 'arguments': 'x'})],
    'modern: a list with a cursor': [DISCOVER, modern('tools/list', {'cursor': 'abc'})],
    'modern: a list whose cursor is no string': [DISCOVER, modern('tools/list', {'cursor': 5})],
    'modern: notifications': [
        DISCOVER, note('notifications/initialized'), note('notifications/cancelled', {'requestId': 99}),
        note('no/such'), modern('tools/list'),
    ],
    'modern: a line that is not json': [DISCOVER, '{not json', modern('tools/list')],
    'modern: a line that is not json first': ['{not json', DISCOVER],
    'modern: a batch': [json.dumps([DISCOVER, modern('tools/list')]), modern('tools/list', id=2)],
    'modern: a null id': [modern('server/discover', id=None), modern('tools/list')],
    'modern: a fractional id': [modern('server/discover', id=1.5), modern('tools/list')],
    'modern: a boolean id': [DISCOVER, modern('tools/list', id=True), modern('tools/list')],
    'modern: params that are a list': [DISCOVER, request('tools/list', [1, 2]), modern('tools/list')],
    'modern: a method that is no string': [DISCOVER, {**modern('tools/list'), 'method': 5}, modern('tools/list')],
    'modern: no jsonrpc member': [DISCOVER, {'id': 7, 'method': 'tools/list', 'params': {'_meta': ENVELOPE}}, modern('tools/list')],
    'modern: the wrong jsonrpc version': [DISCOVER, {**modern('tools/list'), 'jsonrpc': '1.0'}, modern('tools/list')],
    'modern: a response from the client': [DISCOVER, {'jsonrpc': '2.0', 'id': 80, 'result': {}}, modern('tools/list')],
    'modern: blank and scalar lines': [DISCOVER, '   ', '5', '"x"', 'null', modern('tools/list')],
    # the handshake protocol
    **{f'handshake: initialize at {version}': [initialize(version)] for version in (
        '2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '1999-01-01', '2026-07-28',
    )},
    'handshake: initialize without a version': [initialize(protocolVersion=...)],
    'handshake: initialize with a version that is no string': [initialize(5)],
    'handshake: initialize without client info': [initialize(clientInfo=...)],
    'handshake: initialize with a nameless client': [initialize(clientInfo={'version': '1'})],
    'handshake: initialize with a versionless client': [initialize(clientInfo={'name': 'c'})],
    'handshake: initialize without capabilities': [initialize(capabilities=...)],
    'handshake: initialize with capabilities that are no object': [initialize(capabilities=[])],
    'handshake: initialize without params': [request('initialize')],
    'handshake: an enveloped initialize': [
        modern('initialize', initialize()['params']), note('notifications/initialized'), request('tools/list'),
    ],
    'handshake: list, call and ping': [
        *READY, request('tools/list', id=1), request('tools/call', CALL, id=2),
        request('tools/call', {'name': 'shoot', 'arguments': {}}, id=3), request('ping', id=4),
    ],
    'handshake: list and call at 2024-11-05': [
        initialize('2024-11-05'), note('notifications/initialized'),
        request('tools/list', id=1), request('tools/call', {'name': 'echo'}, id=2),
    ],
    'handshake: list params': [
        *READY, request('tools/list', {}, id=1), request('tools/list', {'cursor': 'abc'}, id=2),
        request('tools/list', {'_meta': {'progressToken': 1}}, id=3), request('tools/list', {'cursor': 5}, id=4),
    ],
    'handshake: ping first': [request('ping')],
    'handshake: ping with params': [request('ping', {}, id=1), request('ping', {'_meta': {'progressToken': 2}}, id=2)],
    'handshake: a list before initialize': [request('tools/list')],
    'handshake: a call before initialize': [request('tools/call', CALL)],
    'handshake: a list before the initialized notification': [initialize(), request('tools/list')],
    'handshake: an unknown method': [*READY, request('no/such')],
    'handshake: an unknown method first': [request('no/such')],
    'handshake: a bare server/discover': [request('server/discover', {})],
    'handshake: server/discover without params': [request('server/discover')],
    'handshake: server/discover after initialize': [*READY, request('server/discover', {})],
    'handshake: an enveloped request after initialize': [*READY, modern('tools/list')],
    'handshake: initialize twice': [initialize(), initialize('2024-11-05', id=1), request('tools/list', id=2)],
    'handshake: a change is told once the tools are listed': [
        *READY, request('tools/list', id=1), request('tools/call', CHANGE, id=2), request('tools/call', CHANGE, id=3),
    ],
    'handshake: a stream': [*READY, request('subscriptions/listen', {'notifications': {'toolsListChanged': True}})],
    'handshake: resources/list': [*READY, request('resources/list')],
    'handshake: prompts/list': [*READY, request('prompts/list')],
    'handshake: logging/setLevel': [*READY, request('logging/setLevel', {'level': 'info'})],
    'handshake: a call without a name': [*READY, request('tools/call', {'arguments': {}})],
    'handshake: a call without params': [*READY, request('tools/call')],
    'handshake: a call whose arguments are no object': [*READY, request('tools/call', {'name': 'echo', 'arguments': [1]})],
    'handshake: a line that is not json': [initialize(), '{not json', request('ping')],
    'handshake: a line that is not json first': ['{not json', initialize()],
    'handshake: notifications': [
        *READY, note('notifications/cancelled', {'requestId': 99, 'reason': 'x'}),
        note('notifications/roots/list_changed'), note('no/such'), request('ping'),
    ],
    'handshake: the initialized notification alone opens the tools': [note('notifications/initialized'), request('tools/list')],
    'handshake: the initialized notification before initialize': [note('notifications/initialized'), initialize(), request('tools/list')],
    'handshake: responses from the client': [
        *READY, {'jsonrpc': '2.0', 'id': 80, 'result': {}},
        {'jsonrpc': '2.0', 'id': 81, 'error': {'code': -1, 'message': 'x'}}, request('ping'),
    ],
    'handshake: string ids': [initialize(id='abc'), request('ping', id='p-1')],
    'handshake: a null id': [request('ping', id=None), request('ping')],
    'handshake: no jsonrpc member': [{'id': 7, 'method': 'ping'}, request('ping')],
    'handshake: no method': [{'jsonrpc': '2.0', 'id': 7}, request('ping')],
    'handshake: a batch': [json.dumps([request('ping', id=1), request('ping', id=2)]), request('ping', id=3)],
}


def lines_of(case):
    return [line if isinstance(line, str) else json.dumps(line) for line in case]


async def from_mcp(lines):
    """What mcp's server writes for `lines`, read and written as its stdio
    transport does."""
    to_server, server_reads = anyio.create_memory_object_stream(math.inf)
    server_writes, from_server = anyio.create_memory_object_stream(math.inf)
    server = mcp_server()
    async with to_server, server_reads, server_writes, from_server, anyio.create_task_group() as tasks:
        options = server.create_initialization_options(NotificationOptions(tools_changed=True))
        tasks.start_soon(server.run, server_reads, server_writes, options)
        for line in lines:
            try:
                item = SessionMessage(mcp_types.jsonrpc_message_adapter.validate_json(line, by_name=False))
            except ValueError as e:
                item = e
            await to_server.send(item)
            await mcp_wire.settled()
        written = []
        while from_server.statistics().current_buffer_used:
            message = from_server.receive_nowait().message
            written.append(json.loads(message.model_dump_json(by_alias=True, exclude_unset=True)))
        tasks.cancel_scope.cancel()
    return written


async def from_front(lines):
    written = []
    connection = front().connect(written.append)
    for line in lines:
        connection.receive(line)
        await mcp_wire.settled()
    await connection.close()
    # through json, as the wire would carry it
    return json.loads(json.dumps(written))


@pytest.mark.parametrize('case', list(CASES))
def test_the_same_lines_get_the_same_answers_as_from_mcps_own_server(case):
    lines = lines_of(CASES[case])

    expected = asyncio.run(from_mcp(lines))
    answered = asyncio.run(from_front(lines))

    assert answered == expected


def test_the_comparison_sees_answers_and_errors_from_mcps_server():
    """Guards the test above against comparing two empty lists."""
    written = asyncio.run(from_mcp(lines_of([DISCOVER, modern('tools/list', id=1), modern('no/such', id=2)])))

    assert [message['id'] for message in written] == [0, 1, 2]
    assert written[1]['result']['tools'][0]['name'] == 'echo'
    assert written[2]['error']['code'] == -32601


# mcp's own client

def over_wire(era, action, server=None):
    """Run `action(client)` with mcp's client connected to mcp_stdio."""
    async def run():
        async with mcp_wire.client(server or front(), era) as client:
            return await action(client)
    return asyncio.run(run())


@pytest.fixture(params=list(mcp_wire.ERAS))
def era(request):
    return request.param


def test_mcps_client_connects_in_the_protocol_it_opens_with(era):
    async def connected(client):
        return client.server_info.name, client.server_info.version, client.instructions, client.session.protocol_version

    name, version, instructions, protocol = over_wire(era, connected)

    assert (name, version, instructions) == ('owlette', '1.2.3', INSTRUCTIONS)
    assert protocol == {'modern': '2026-07-28', 'handshake': '2025-11-25'}[era]


def test_mcps_client_lists_the_tools_as_they_are(era):
    listed = over_wire(era, lambda client: client.list_tools())

    assert [tool.model_dump(by_alias=True, exclude_none=True) for tool in listed.tools] == TOOLS


def test_mcps_client_calls_a_tool_and_reads_text_image_and_error(era):
    result = over_wire(era, lambda client: client.call_tool('shoot', {'machine': 'm-1'}))

    text, image = result.content
    assert result.is_error is True
    assert isinstance(text, mcp_types.TextContent) and text.text == 'no picture'
    assert isinstance(image, mcp_types.ImageContent) and (image.data, image.mime_type) == (PNG, 'image/png')


def test_mcps_client_sends_what_the_handler_receives(era):
    result = over_wire(era, lambda client: client.call_tool('echo', {'名前': 'café ☕', 'n': [1, None]}))

    assert result.content[0].text == "echo {'名前': 'café ☕', 'n': [1, None]}"


def test_mcps_client_is_told_a_method_the_server_has_not(era):
    async def ask(client):
        with pytest.raises(MCPError) as refused:
            await client.list_resources()
        return refused.value.error

    error = over_wire(era, ask)

    assert (error.code, error.message, error.data) == (-32601, 'Method not found', 'resources/list')


def test_mcps_client_on_a_handshake_connection_is_notified_when_the_tools_change():
    notified = []

    async def note_it(message):
        notified.append(message)

    async def list_then_change(client):
        await client.list_tools()
        await client.call_tool('change', {})

    async def run():
        async with mcp_wire.client(front(), 'handshake', message_handler=note_it) as client:
            await list_then_change(client)

    asyncio.run(run())

    assert [type(message) for message in notified] == [mcp_types.ToolListChangedNotification]


def test_mcps_client_on_a_2026_connection_hears_of_a_change_on_the_stream_it_opened():
    async def list_listen_and_change(client):
        await client.list_tools()
        async with client.listen(tools_list_changed=True) as stream:
            await client.call_tool('change', {})
            return stream.honored.tools_list_changed, await asyncio.wait_for(anext(stream), 10)

    honored, event = over_wire('modern', list_listen_and_change)

    assert honored is True
    assert isinstance(event, ToolsListChanged)


def test_mcps_client_hears_on_the_stream_it_opens_later_of_a_change_it_could_not_be_told():
    async def change_on_any_call(name, arguments):
        server.tools_changed()
        return await call_tool(name, arguments)

    async def list_change_then_listen(client):
        await client.list_tools()
        # a tool the client has listed: after any other, mcp's client lists again by itself
        await client.call_tool('echo', {})
        async with client.listen(tools_list_changed=True) as stream:
            return await asyncio.wait_for(anext(stream), 10)

    server = mcp_stdio.Server('owlette', '1.2.3', INSTRUCTIONS, list_tools, change_on_any_call)

    assert isinstance(over_wire('modern', list_change_then_listen, server), ToolsListChanged)


def test_mcps_client_pings_a_handshake_connection():
    async def ping(client):
        return await client.session.send_ping()

    assert over_wire('handshake', ping) is not None


def test_a_call_mcps_client_gives_up_on_is_cancelled_and_the_next_one_answers(era):
    started, cancelled = asyncio.Event(), asyncio.Event()

    async def slow_or_not(name, arguments):
        if name != 'wait':
            return await call_tool(name, arguments)
        started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.set()
            raise

    async def give_up_then_call(client):
        async with anyio.create_task_group() as tasks:
            tasks.start_soon(client.call_tool, 'wait', {})
            await started.wait()
            tasks.cancel_scope.cancel()
        await asyncio.wait_for(cancelled.wait(), 10)
        return await client.call_tool('echo', {})

    server = mcp_stdio.Server('owlette', '1.2.3', INSTRUCTIONS, list_tools, slow_or_not)
    result = over_wire(era, give_up_then_call, server)

    assert result.content[0].text == 'echo {}'


# What a tool is

SCHEMA = {'type': 'object', 'properties': {'machine': {'type': 'string', 'default': None}}}
KEPT = [
    {'name': 'plain', 'description': 'd', 'inputSchema': SCHEMA},
    {'name': 'null description', 'description': None, 'inputSchema': SCHEMA},
    {'name': 'unknown members', 'inputSchema': SCHEMA, 'tier': 2, 'x-owlette': {'k': None}},
    {'name': 'titled', 'title': 'a title', 'inputSchema': SCHEMA, 'annotations': {'readOnlyHint': True, 'title': 't'}},
    {'name': 'every hint', 'inputSchema': SCHEMA, 'annotations': {
        'readOnlyHint': False, 'destructiveHint': True, 'idempotentHint': False, 'openWorldHint': True, 'more': 1,
    }},
    {'name': 'with meta', 'inputSchema': SCHEMA, '_meta': {'k': 1}},
    {'name': 'with an output schema', 'inputSchema': SCHEMA, 'outputSchema': SCHEMA},
    {'name': 'with icons', 'inputSchema': SCHEMA, 'icons': [{'src': 'https://owlette.app/icon.png'}]},
    {'name': '', 'inputSchema': SCHEMA},
]
REFUSED_BY_BOTH = [
    {'inputSchema': SCHEMA},
    {'name': 5, 'inputSchema': SCHEMA},
    {'name': 'a'},
    {'name': 'a', 'inputSchema': None},
    {'name': 'a', 'inputSchema': []},
    {'name': 'a', 'inputSchema': SCHEMA, 'description': 5},
    {'name': 'a', 'inputSchema': SCHEMA, 'title': 5},
    {'name': 'a', 'inputSchema': SCHEMA, 'annotations': []},
    {'name': 'a', 'inputSchema': SCHEMA, 'annotations': {'readOnlyHint': 'nope'}},
    {'name': 'a', 'inputSchema': SCHEMA, 'annotations': {'title': 5}},
    {'name': 'a', 'inputSchema': SCHEMA, '_meta': 'x'},
    'a',
]


def test_every_tool_mcp_stdio_keeps_reaches_mcps_client_as_it_was_kept(era):
    kept = [mcp_stdio.tool(entry) for entry in KEPT]
    assert None not in kept

    async def listed():
        return kept

    server = mcp_stdio.Server('owlette', '1.2.3', INSTRUCTIONS, listed, call_tool)
    tools = over_wire(era, lambda client: client.list_tools(), server).tools

    assert [tool.model_dump(by_alias=True, exclude_none=True) for tool in tools] == kept


@pytest.mark.parametrize('entry', REFUSED_BY_BOTH)
def test_what_mcps_own_model_refuses_as_a_tool_mcp_stdio_refuses_too(entry):
    with pytest.raises(ValueError):
        mcp_types.Tool.model_validate(entry)

    assert mcp_stdio.tool(entry) is None


@pytest.mark.parametrize('schema', [{}, {'type': 'string'}])
def test_a_schema_for_no_object_fails_mcps_whole_list_so_mcp_stdio_refuses_the_tool(schema):
    entry = {'name': 'a', 'inputSchema': schema}
    listed = mcp_types.ListToolsResult.model_validate({'tools': [entry]}).model_dump(by_alias=True, exclude_none=True)

    with pytest.raises(ValueError):
        mcp.types.methods.serialize_server_result('tools/list', '2025-11-25', listed)
    assert mcp_stdio.tool(entry) is None
