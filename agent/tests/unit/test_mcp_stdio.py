"""
Unit tests for mcp_stdio — the stdio MCP server fleet_mcp is served by.

Each test hands a connection the lines a client would write and reads the
messages it writes back. Nothing here needs the mcp package: the comparison
with mcp's own server and client is test_mcp_stdio_conformance.py, and these
cover the same ground on a machine that has no mcp to compare with.
"""

import asyncio
import contextlib
import gc
import json
import os
import sys
import threading
import types
import warnings

import pytest

import mcp_stdio

VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'
CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities'
SUBSCRIPTION_KEY = 'io.modelcontextprotocol/subscriptionId'
SERVER_INFO = {'io.modelcontextprotocol/serverInfo': {'name': 'owlette', 'version': '1.2.3'}}
ENVELOPE = {
    VERSION_KEY: '2026-07-28',
    'io.modelcontextprotocol/clientInfo': {'name': 'a-client', 'version': '1.0'},
    CAPABILITIES_KEY: {},
}
INSTRUCTIONS = 'what a client is told'
TOOLS = [
    {'name': 'echo', 'description': 'says it back', 'inputSchema': {'type': 'object', 'properties': {}}},
    {'name': 'wait', 'inputSchema': {'type': 'object', 'properties': {}}},
]
INVALID_PARAMS = {'code': -32602, 'message': 'Invalid request parameters', 'data': ''}


def request(method, params=None, id=1):
    return {'jsonrpc': '2.0', 'id': id, 'method': method, **({} if params is None else {'params': params})}


def modern(method, params=None, id=1):
    """A 2026-07-28 request: `params` under the envelope every request carries."""
    return request(method, {**(params or {}), '_meta': ENVELOPE}, id)


def notification(method, params=None):
    return {'jsonrpc': '2.0', 'method': method, **({} if params is None else {'params': params})}


def initialize(version='2025-11-25', id=0):
    return request('initialize', {
        'protocolVersion': version, 'capabilities': {}, 'clientInfo': {'name': 'a-client', 'version': '1.0'},
    }, id)


class Tools:
    """The two handlers a server is given. `wait` runs until `release` is set
    or it is cancelled, `boom` raises, and anything else says what it was
    called with."""

    def __init__(self):
        self.calls = []
        self.called = threading.Event()
        self.waiting = asyncio.Event()
        self.release = asyncio.Event()
        self.cancelled = []

    async def list_tools(self):
        return TOOLS

    async def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        self.called.set()
        if name == 'boom':
            raise RuntimeError('a secret the client must not see')
        if name == 'wait':
            self.waiting.set()
            try:
                await self.release.wait()
            except asyncio.CancelledError:
                self.cancelled.append(arguments)
                raise
        return {'content': [{'type': 'text', 'text': f'{name} {arguments}'}], 'isError': False}


def server(tools):
    return mcp_stdio.Server('owlette', '1.2.3', INSTRUCTIONS, tools.list_tools, tools.call_tool)


def talk(script):
    """Run `script(connection, sent, tools)` on an event loop, where `sent`
    collects what the connection writes, and return `sent`."""
    async def run():
        tools, sent = Tools(), []
        connection = server(tools).connect(sent.append)
        await script(connection, sent, tools)
        await connection.close()
        return sent
    return asyncio.run(run())


def answers(*lines):
    """What a new connection writes back for `lines`, each one a message or
    the raw text of a line, sent once the one before is answered."""
    async def script(connection, sent, tools):
        for line in lines:
            connection.receive(line if isinstance(line, (str, bytes)) else json.dumps(line))
            await asyncio.gather(*connection.running.values())
    return talk(script)


def result(message):
    assert 'error' not in message, message
    return message['result']


# The handshake protocol

@pytest.mark.parametrize('asked, given', [
    ('2024-11-05', '2024-11-05'),
    ('2025-03-26', '2025-03-26'),
    ('2025-06-18', '2025-06-18'),
    ('2025-11-25', '2025-11-25'),
    ('1999-01-01', '2025-11-25'),
    ('2026-07-28', '2025-11-25'),
])
def test_initialize_answers_in_the_version_asked_for_when_it_is_a_handshake_version(asked, given):
    [answer] = answers(initialize(asked, id='init-1'))

    assert answer == {'jsonrpc': '2.0', 'id': 'init-1', 'result': {
        'protocolVersion': given,
        'capabilities': {'experimental': {}, 'tools': {'listChanged': True}},
        'serverInfo': {'name': 'owlette', 'version': '1.2.3'},
        'instructions': INSTRUCTIONS,
    }}


@pytest.mark.parametrize('params', [
    None,
    {'capabilities': {}, 'clientInfo': {'name': 'c', 'version': '1'}},
    {'protocolVersion': '2025-11-25', 'clientInfo': {'name': 'c', 'version': '1'}},
    {'protocolVersion': '2025-11-25', 'capabilities': {}},
    {'protocolVersion': '2025-11-25', 'capabilities': {}, 'clientInfo': {'name': 'c'}},
], ids=['no params', 'no version', 'no capabilities', 'no client', 'client without a version'])
def test_initialize_without_what_it_must_carry_is_refused(params):
    [answer] = answers(request('initialize', params))

    assert answer['error'] == INVALID_PARAMS


def test_after_initialize_the_tools_are_listed_and_called_as_the_handlers_answer():
    _, listed, called = answers(
        initialize(), notification('notifications/initialized'),
        request('tools/list', id=1), request('tools/call', {'name': 'echo', 'arguments': {'a': 1}}, id=2),
    )

    assert listed == {'jsonrpc': '2.0', 'id': 1, 'result': {'tools': TOOLS}}
    assert called == {'jsonrpc': '2.0', 'id': 2, 'result': {
        'content': [{'type': 'text', 'text': "echo {'a': 1}"}], 'isError': False,
    }}


def test_a_call_without_arguments_reaches_the_handler_with_none():
    *_, called = answers(initialize(), request('tools/call', {'name': 'echo'}))

    assert result(called)['content'][0]['text'] == 'echo None'


@pytest.mark.parametrize('asked', [
    request('tools/list'),
    request('tools/call', {'name': 'echo'}),
], ids=['tools/list', 'tools/call'])
def test_a_tool_request_before_initialize_is_refused_and_the_handler_never_runs(asked):
    async def script(connection, sent, tools):
        connection.receive(json.dumps(asked))
        assert tools.calls == [] and connection.running == {}

    [answer] = talk(script)

    assert answer['error'] == INVALID_PARAMS


def test_ping_is_answered_before_and_after_initialize():
    before, _, after = answers(request('ping', id=1), initialize(), request('ping', id=2))

    assert before == {'jsonrpc': '2.0', 'id': 1, 'result': {}}
    assert after == {'jsonrpc': '2.0', 'id': 2, 'result': {}}


@pytest.mark.parametrize('method', ['resources/list', 'prompts/list', 'logging/setLevel', 'server/discover', 'no/such'])
def test_a_method_the_server_has_not_is_not_found_by_name_initialized_or_not(method):
    before, _, after = answers(request(method, {}, id=1), initialize(), request(method, {}, id=2))

    for answer in (before, after):
        assert answer['error'] == {'code': -32601, 'message': 'Method not found', 'data': method}


def test_a_request_carrying_the_2026_envelope_is_refused_on_a_handshake_connection():
    _, answer = answers(initialize(), modern('tools/list'))

    assert answer['error']['code'] == -32600
    assert 'handshake' in answer['error']['message']


def test_initialize_carrying_the_2026_envelope_still_opens_a_handshake_connection():
    opened, listed = answers(
        modern('initialize', {'protocolVersion': '2025-11-25', 'capabilities': {}, 'clientInfo': {'name': 'c', 'version': '1'}}),
        request('tools/list'),
    )

    assert result(opened)['protocolVersion'] == '2025-11-25'
    assert result(listed) == {'tools': TOOLS}


# The 2026-07-28 protocol

def test_the_version_probe_is_answered_with_what_the_server_speaks_and_serves():
    [answer] = answers(modern('server/discover', id='server-discover-probe-1'))

    assert answer == {'jsonrpc': '2.0', 'id': 'server-discover-probe-1', 'result': {
        'supportedVersions': ['2026-07-28'],
        'capabilities': {'tools': {'listChanged': True}},
        'instructions': INSTRUCTIONS,
        'ttlMs': 0,
        'cacheScope': 'private',
        'resultType': 'complete',
        '_meta': SERVER_INFO,
    }}


def test_a_2026_connection_lists_and_calls_tools_with_each_result_marked_complete_and_stamped():
    _, listed, called = answers(
        modern('server/discover'), modern('tools/list', id=1),
        modern('tools/call', {'name': 'echo', 'arguments': {'a': 1}}, id=2),
    )

    assert result(listed) == {
        'tools': TOOLS, 'ttlMs': 0, 'cacheScope': 'private', 'resultType': 'complete', '_meta': SERVER_INFO,
    }
    assert result(called) == {
        'content': [{'type': 'text', 'text': "echo {'a': 1}"}], 'isError': False,
        'resultType': 'complete', '_meta': SERVER_INFO,
    }


def test_any_enveloped_request_opens_a_2026_connection_without_a_probe():
    [listed] = answers(modern('tools/list'))

    assert result(listed)['resultType'] == 'complete'


def test_initialize_on_a_2026_connection_is_refused_naming_the_versions_served():
    """What a client that gave up on its probe and then sent initialize is told,
    so it asks again the 2026 way instead of waiting."""
    _, with_version, without = answers(modern('server/discover'), initialize('2025-11-25', id=1), request('initialize', id=2))

    assert with_version['error'] == {
        'code': -32022,
        'message': 'connection is serving the 2026-07-28 protocol; the initialize handshake is not accepted',
        'data': {'supported': ['2026-07-28'], 'requested': '2025-11-25'},
    }
    assert without['error']['data'] == {'supported': ['2026-07-28']}


@pytest.mark.parametrize('params, code, says', [
    (None, -32602, 'params._meta must be an object'),
    ({'_meta': 'x'}, -32602, 'params._meta must be an object'),
    ({'_meta': {}}, -32602, f'missing the required envelope key(s): {VERSION_KEY}, {CAPABILITIES_KEY}'),
    ({'_meta': {VERSION_KEY: '2026-07-28'}}, -32602, f'missing the required envelope key(s): {CAPABILITIES_KEY}'),
    ({'_meta': {**ENVELOPE, VERSION_KEY: 5}}, -32602, 'must be a string'),
    ({'_meta': {**ENVELOPE, CAPABILITIES_KEY: None}}, -32602, 'Invalid request parameters'),
], ids=['no params', 'meta not an object', 'empty meta', 'no capabilities', 'version not a string', 'null capabilities'])
def test_a_2026_request_with_a_broken_envelope_is_refused_saying_what_is_wrong(params, code, says):
    _, answer = answers(modern('server/discover'), request('tools/list', params))

    assert answer['error']['code'] == code
    assert says in answer['error']['message']


@pytest.mark.parametrize('version', ['2099-01-01', '2025-11-25'])
def test_a_2026_request_for_a_version_not_served_is_told_which_are(version):
    [answer] = answers(request('server/discover', {'_meta': {**ENVELOPE, VERSION_KEY: version}}))

    assert answer['error'] == {
        'code': -32022, 'message': 'Unsupported protocol version',
        'data': {'supported': ['2026-07-28'], 'requested': version},
    }


def test_ping_is_not_a_2026_method():
    _, answer = answers(modern('server/discover'), modern('ping'))

    assert answer['error'] == {'code': -32601, 'message': 'Method not found', 'data': 'ping'}


# Either protocol

OPENINGS = {'handshake': (initialize(), request), '2026-07-28': (modern('server/discover', id=0), modern)}


@pytest.fixture(params=list(OPENINGS))
def opened(request):
    """(the request that opens a connection, how to build its later requests),
    for each protocol in turn."""
    return OPENINGS[request.param]


@pytest.mark.parametrize('params', [
    {'arguments': {}},
    {'name': 5},
    {'name': 'echo', 'arguments': 'x'},
    {'name': 'echo', 'arguments': [1]},
], ids=['no name', 'name not a string', 'arguments a string', 'arguments a list'])
def test_a_call_that_is_not_shaped_like_one_is_refused(opened, params):
    opening, ask = opened

    _, answer = answers(opening, ask('tools/call', params))

    assert answer['error'] == INVALID_PARAMS


def test_a_list_takes_a_cursor_it_ignores_but_not_one_that_is_no_string(opened):
    opening, ask = opened

    _, paged, refused = answers(opening, ask('tools/list', {'cursor': 'abc'}, id=1), ask('tools/list', {'cursor': 5}, id=2))

    assert result(paged)['tools'] == TOOLS
    assert refused['error'] == INVALID_PARAMS


@pytest.mark.parametrize('line', [
    '{not json',
    '',
    '   ',
    '5',
    'null',
    '"a string"',
    json.dumps([request('ping', id=7)]),
    json.dumps({'id': 7, 'method': 'ping'}),
    json.dumps({'jsonrpc': '1.0', 'id': 7, 'method': 'ping'}),
    json.dumps({'jsonrpc': '2.0', 'id': 7}),
    json.dumps({'jsonrpc': '2.0', 'id': 7, 'method': 5}),
    json.dumps({'jsonrpc': '2.0', 'id': 7, 'method': 'ping', 'params': [1]}),
    json.dumps({'jsonrpc': '2.0', 'id': None, 'method': 'ping'}),
    json.dumps({'jsonrpc': '2.0', 'id': 1.5, 'method': 'ping'}),
    json.dumps({'jsonrpc': '2.0', 'id': True, 'method': 'ping'}),
    json.dumps({'jsonrpc': '2.0', 'id': 7, 'result': {}}),
    json.dumps({'jsonrpc': '2.0', 'id': 7, 'error': {'code': -1, 'message': 'x'}}),
    '[' * 100000,
], ids=[
    'not json', 'empty', 'blank', 'a number', 'null', 'a string', 'a batch', 'no jsonrpc', 'wrong jsonrpc',
    'no method', 'method not a string', 'params a list', 'null id', 'fractional id', 'boolean id',
    'a result', 'an error', 'nested too deep to parse',
])
def test_a_line_that_is_no_request_is_not_answered_and_the_connection_goes_on(opened, line):
    opening, ask = opened

    sent = answers(line, opening, line, ask('tools/list', id=9))

    assert [message['id'] for message in sent] == [opening['id'], 9]
    assert result(sent[1])['tools'] == TOOLS


def test_notifications_are_never_answered(opened):
    opening, ask = opened

    sent = answers(
        opening,
        notification('notifications/initialized'),
        notification('notifications/cancelled', {'requestId': 99, 'reason': 'no such request'}),
        notification('notifications/cancelled'),
        notification('notifications/roots/list_changed'),
        notification('no/such'),
        ask('tools/list', id=9),
    )

    assert [message['id'] for message in sent] == [opening['id'], 9]


def test_a_request_the_client_cancels_stops_and_is_never_answered(opened):
    opening, ask = opened

    async def script(connection, sent, tools):
        connection.receive(json.dumps(opening))
        connection.receive(json.dumps(ask('tools/call', {'name': 'wait', 'arguments': {'n': 1}}, id='slow')))
        await tools.waiting.wait()
        connection.receive(json.dumps(notification('notifications/cancelled', {'requestId': 'slow'})))
        await asyncio.gather(*connection.running.values(), return_exceptions=True)
        assert tools.cancelled == [{'n': 1}] and connection.running == {}
        connection.receive(json.dumps(ask('tools/call', {'name': 'echo'}, id=2)))
        await asyncio.gather(*connection.running.values())

    sent = talk(script)

    assert [message['id'] for message in sent] == [opening['id'], 2]


def test_a_request_cancelled_before_it_starts_never_reaches_the_handler(opened):
    """A client that gives up at once, or hangs up, leaves nothing half made:
    python warns of a coroutine that was built and never awaited."""
    opening, ask = opened

    async def script(connection, sent, tools):
        connection.receive(json.dumps(opening))
        connection.receive(json.dumps(ask('tools/call', {'name': 'echo'}, id='late')))
        connection.receive(json.dumps(ask('tools/list', id='hung-up-on')))
        connection.receive(json.dumps(notification('notifications/cancelled', {'requestId': 'late'})))
        await connection.close()
        assert tools.calls == [] and connection.running == {}

    with warnings.catch_warnings(record=True) as warned:
        warnings.simplefilter('always')
        sent = talk(script)
        gc.collect()

    assert [message['id'] for message in sent] == [opening['id']]
    assert [str(warning.message) for warning in warned] == []


def test_requests_run_side_by_side_and_each_answers_when_it_is_done(opened):
    opening, ask = opened

    async def script(connection, sent, tools):
        connection.receive(json.dumps(opening))
        connection.receive(json.dumps(ask('tools/call', {'name': 'wait'}, id='slow')))
        await tools.waiting.wait()
        connection.receive(json.dumps(ask('tools/call', {'name': 'echo'}, id='quick')))
        connection.receive(json.dumps(ask('tools/list', id='list')))
        await asyncio.gather(*(task for key, task in connection.running.items() if key != 'slow'))
        assert len(sent) == 3
        tools.release.set()
        await asyncio.gather(*connection.running.values())

    sent = talk(script)

    assert [message['id'] for message in sent] == [opening['id'], 'quick', 'list', 'slow']
    assert all('result' in message for message in sent)


def test_ping_is_answered_while_a_call_runs():
    async def script(connection, sent, tools):
        connection.receive(json.dumps(initialize()))
        connection.receive(json.dumps(request('tools/call', {'name': 'wait'}, id='slow')))
        await tools.waiting.wait()
        connection.receive(json.dumps(request('ping', id='ping')))
        assert sent[-1] == {'jsonrpc': '2.0', 'id': 'ping', 'result': {}}

    talk(script)


def test_a_handler_that_raises_is_an_internal_error_that_keeps_its_text(opened, caplog):
    opening, ask = opened

    _, failed, after = answers(opening, ask('tools/call', {'name': 'boom'}, id=1), ask('tools/list', id=2))

    assert failed == {'jsonrpc': '2.0', 'id': 1, 'error': {'code': -32603, 'message': 'Internal server error'}}
    assert 'a secret the client must not see' in caplog.text
    assert result(after)['tools'] == TOOLS


def test_closing_the_connection_stops_what_is_running_and_answers_nothing_more(opened):
    opening, ask = opened

    async def script(connection, sent, tools):
        connection.receive(json.dumps(opening))
        connection.receive(json.dumps(ask('tools/call', {'name': 'wait', 'arguments': {}}, id='slow')))
        await tools.waiting.wait()
        await connection.close()
        assert tools.cancelled == [{}]

    sent = talk(script)

    assert [message['id'] for message in sent] == [opening['id']]


# A change to the tool list

CHANGED = {'jsonrpc': '2.0', 'method': 'notifications/tools/list_changed'}


def listen(asked, id='stream-1'):
    return modern('subscriptions/listen', {'notifications': asked}, id)


def on_stream(method, stream='stream-1', **params):
    """A notification as a subscriptions/listen stream carries it."""
    return {'jsonrpc': '2.0', 'method': method, 'params': {**params, '_meta': {SUBSCRIPTION_KEY: stream}}}


ACKNOWLEDGED = on_stream('notifications/subscriptions/acknowledged', notifications={'toolsListChanged': True})


async def send(connection, *messages):
    """Hand the connection each message and let what they started run: a tool
    request to its answer, a stream to its acknowledgement."""
    for message in messages:
        connection.receive(json.dumps(message))
        await asyncio.sleep(0)
        streams = {str(stream) for stream in connection.listening}
        others = [task for key, task in connection.running.items() if key not in streams]
        await asyncio.wait_for(asyncio.gather(*others, return_exceptions=True), 10)


def test_a_handshake_client_is_told_of_each_change_once_it_has_listed_the_tools():
    async def script(connection, sent, tools):
        await send(connection, initialize(), notification('notifications/initialized'))
        connection.server.tools_changed()
        assert len(sent) == 1, 'a client with no list has none to be out of date'
        await send(connection, request('tools/list'))
        connection.server.tools_changed()
        connection.server.tools_changed()

    sent = talk(script)

    assert sent[2:] == [CHANGED, CHANGED]


def test_a_handshake_client_is_told_of_a_change_only_once_it_has_said_it_is_initialized():
    async def script(connection, sent, tools):
        await send(connection, initialize(), request('tools/list'))
        connection.server.tools_changed()
        connection.server.tools_changed()
        assert len(sent) == 2
        await send(connection, notification('notifications/initialized'))
        assert len(sent) == 3
        connection.server.tools_changed()

    sent = talk(script)

    assert sent[2:] == [CHANGED, CHANGED]


def test_a_2026_client_is_told_on_the_stream_it_opened_for_it_which_is_never_answered():
    async def script(connection, sent, tools):
        await send(connection, modern('tools/list', id=1), listen({'toolsListChanged': True}))
        connection.server.tools_changed()

    sent = talk(script)

    assert sent[1:] == [ACKNOWLEDGED, on_stream('notifications/tools/list_changed')]


def test_a_stream_is_acknowledged_for_what_it_asked_and_told_only_that():
    asked = {'toolsListChanged': False, 'promptsListChanged': True, 'resourceSubscriptions': [], 'more': 1}

    async def script(connection, sent, tools):
        await send(connection, modern('tools/list', id=1), listen(asked, id=7), listen({'toolsListChanged': True}, id=8))
        connection.server.tools_changed()

    sent = talk(script)

    assert sent[1:] == [
        on_stream('notifications/subscriptions/acknowledged', stream=7, notifications={'promptsListChanged': True}),
        on_stream('notifications/subscriptions/acknowledged', stream=8, notifications={'toolsListChanged': True}),
        on_stream('notifications/tools/list_changed', stream=8),
    ]


def test_a_change_no_stream_was_open_for_is_told_on_the_first_that_asks():
    async def script(connection, sent, tools):
        await send(connection, modern('tools/list', id=1))
        connection.server.tools_changed()
        assert len(sent) == 1
        await send(connection, listen({'promptsListChanged': True}, id='other'))
        assert len(sent) == 2
        await send(connection, listen({'toolsListChanged': True}))
        connection.server.tools_changed()

    sent = talk(script)

    assert sent[2:] == [ACKNOWLEDGED, on_stream('notifications/tools/list_changed'), on_stream('notifications/tools/list_changed')]


def test_a_change_the_client_has_since_listed_past_is_not_told_again():
    async def script(connection, sent, tools):
        await send(connection, modern('tools/list', id=1))
        connection.server.tools_changed()
        await send(connection, modern('tools/list', id=2), listen({'toolsListChanged': True}))

    sent = talk(script)

    assert sent[2:] == [ACKNOWLEDGED]


def test_a_2026_client_that_has_not_listed_the_tools_is_told_of_no_change():
    async def script(connection, sent, tools):
        await send(connection, listen({'toolsListChanged': True}))
        connection.server.tools_changed()
        await send(connection, modern('tools/list', id=1))

    sent = talk(script)

    assert [message.get('id', message.get('method')) for message in sent] == [
        'notifications/subscriptions/acknowledged', 1,
    ]


def test_a_stream_the_client_cancels_ends_unanswered_and_is_told_nothing_more():
    async def script(connection, sent, tools):
        await send(
            connection, modern('tools/list', id=1), listen({'toolsListChanged': True}),
            notification('notifications/cancelled', {'requestId': 'stream-1'}),
        )
        assert connection.listening == {} and connection.running == {}
        connection.server.tools_changed()

    sent = talk(script)

    assert sent[1:] == [ACKNOWLEDGED]


def test_a_stream_asked_again_under_an_open_ones_id_replaces_it():
    async def script(connection, sent, tools):
        await send(
            connection, modern('tools/list', id=1),
            listen({'toolsListChanged': True}), listen({'toolsListChanged': True}),
        )
        assert list(connection.listening) == list(connection.running) == ['stream-1']
        connection.server.tools_changed()
        await send(connection, notification('notifications/cancelled', {'requestId': 'stream-1'}))
        assert connection.listening == {} and connection.running == {}
        connection.server.tools_changed()

    sent = talk(script)

    assert sent[1:] == [ACKNOWLEDGED, ACKNOWLEDGED, on_stream('notifications/tools/list_changed')]


def test_hanging_up_ends_every_stream():
    async def script(connection, sent, tools):
        await send(connection, listen({'toolsListChanged': True}, id=1), listen({'toolsListChanged': True}, id=2))
        await connection.close()
        assert connection.listening == {} and connection.running == {}

    assert len(talk(script)) == 2


@pytest.mark.parametrize('params', [
    {},
    {'notifications': None},
    {'notifications': 'everything'},
    {'notifications': {'toolsListChanged': 'yes'}},
    {'notifications': {'resourceSubscriptions': 'a'}},
], ids=['nothing asked', 'null', 'a string', 'a flag that is no boolean', 'subscriptions that are no list'])
def test_a_stream_request_that_does_not_say_what_to_tell_is_refused(params):
    async def script(connection, sent, tools):
        await send(connection, modern('subscriptions/listen', params))
        assert connection.listening == {}

    [answer] = talk(script)

    assert answer['error'] == INVALID_PARAMS


def test_a_handshake_connection_has_no_streams():
    _, answer = answers(initialize(), request('subscriptions/listen', {'notifications': {'toolsListChanged': True}}))

    assert answer['error'] == {'code': -32601, 'message': 'Method not found', 'data': 'subscriptions/listen'}


# The shape of a tool

SCHEMA = {'type': 'object', 'properties': {'machine': {'type': 'string', 'default': None}}}


def test_a_tool_is_the_members_mcp_gives_one_without_the_null_or_unknown_ones():
    entry = {
        'name': 'shoot', 'title': 'take a picture', 'description': None, 'inputSchema': SCHEMA,
        'annotations': {'readOnlyHint': True, 'title': None, 'tier': 3}, '_meta': {'k': None},
        'tier': 3, 'icons': [{'src': 'https://owlette.app/icon.png'}],
    }

    assert mcp_stdio.tool(entry) == {
        'name': 'shoot', 'title': 'take a picture', 'inputSchema': SCHEMA,
        'annotations': {'readOnlyHint': True}, '_meta': {'k': None},
    }
    assert entry['annotations'] == {'readOnlyHint': True, 'title': None, 'tier': 3}


def test_a_tool_never_carries_an_output_schema_since_no_result_could_meet_it():
    assert mcp_stdio.tool({'name': 'shoot', 'inputSchema': SCHEMA, 'outputSchema': SCHEMA}) == {
        'name': 'shoot', 'inputSchema': SCHEMA,
    }


@pytest.mark.parametrize('entry', [
    {'inputSchema': SCHEMA},
    {'name': 5, 'inputSchema': SCHEMA},
    {'name': 'shoot'},
    {'name': 'shoot', 'inputSchema': None},
    {'name': 'shoot', 'inputSchema': []},
    {'name': 'shoot', 'inputSchema': {}},
    {'name': 'shoot', 'inputSchema': {'type': 'string'}},
    {'name': 'shoot', 'inputSchema': SCHEMA, 'description': 5},
    {'name': 'shoot', 'inputSchema': SCHEMA, 'title': ['a']},
    {'name': 'shoot', 'inputSchema': SCHEMA, 'annotations': 'read only'},
    {'name': 'shoot', 'inputSchema': SCHEMA, 'annotations': {'readOnlyHint': 'yes'}},
    {'name': 'shoot', 'inputSchema': SCHEMA, 'annotations': {'destructiveHint': 1}},
    {'name': 'shoot', 'inputSchema': SCHEMA, 'annotations': {'title': 5}},
    {'name': 'shoot', 'inputSchema': SCHEMA, '_meta': 'x'},
    'shoot',
    None,
    42,
])
def test_an_entry_a_client_could_not_read_is_no_tool(entry):
    assert mcp_stdio.tool(entry) is None


# Before there is an event loop

@pytest.mark.parametrize('opening', [modern('server/discover', id=0), initialize(id=0), request('ping', id=0)],
                         ids=['version probe', 'initialize', 'ping'])
def test_a_request_that_needs_no_waiting_is_answered_with_no_event_loop(opening):
    sent = []
    connection = server(Tools()).connect(sent.append)

    assert connection.answer(json.dumps(opening)) is None

    assert [message['id'] for message in sent] == [0] and 'result' in sent[0]


@pytest.mark.parametrize('opening', [
    modern('tools/list', id=5),
    modern('tools/call', {'name': 'echo'}, id=5),
    modern('subscriptions/listen', {'notifications': {'toolsListChanged': True}}, id=5),
], ids=['tools/list', 'tools/call', 'subscriptions/listen'])
def test_a_request_that_has_to_be_awaited_is_handed_back_for_the_event_loop_to_start(opening):
    tools, sent = Tools(), []
    connection = server(tools).connect(sent.append)

    request_id, work = connection.answer(json.dumps(opening))

    assert request_id == 5 and callable(work)
    assert sent == [] and tools.calls == [] and connection.running == {}

    async def start_it():
        connection.start(request_id, work)
        await asyncio.sleep(0)
        await connection.close()

    asyncio.run(start_it())
    assert len(sent) == 1


# Over the process's own stdin and stdout

@contextlib.contextmanager
def running(tools, monkeypatch):
    """`mcp_stdio.run` on a thread, with a pipe for its stdin and one for its
    stdout. Yields (write, read): `write(text)` sends bytes to it, `read()`
    returns the next line it wrote, undecoded."""
    stdin_read, stdin_write = os.pipe()
    stdout_read, stdout_write = os.pipe()
    with (
        os.fdopen(stdin_read, 'rb') as wire_in, os.fdopen(stdin_write, 'wb') as to_server,
        os.fdopen(stdout_read, 'rb') as from_server, os.fdopen(stdout_write, 'wb') as wire_out,
    ):
        monkeypatch.setattr(sys, 'stdin', types.SimpleNamespace(buffer=wire_in))
        monkeypatch.setattr(sys, 'stdout', types.SimpleNamespace(buffer=wire_out))
        thread = threading.Thread(target=mcp_stdio.run, args=(server(tools),))
        thread.start()

        def write(data):
            to_server.write(data)
            to_server.flush()

        def read():
            lines = []
            reader = threading.Thread(target=lambda: lines.append(from_server.readline()), daemon=True)
            reader.start()
            reader.join(timeout=30)
            assert lines, 'the server wrote nothing in 30 seconds'
            return lines[0]

        try:
            yield write, read
        finally:
            to_server.close()
            thread.join(timeout=30)
        assert not thread.is_alive(), 'the server did not stop when its stdin closed'


@pytest.mark.parametrize('lines, written', [
    ([modern('tools/list', id=1), modern('server/discover', id=2)], [1, 2]),
    ([listen({'toolsListChanged': True}), modern('tools/list', id=2)], ['notifications/subscriptions/acknowledged', 2]),
    ([notification('notifications/initialized'), request('tools/list', id=2)], [2]),
    (['{not json', initialize(id=1), request('tools/list', id=2)], [1, 2]),
    (['', initialize(id=1)], [1]),
], ids=['a tool request', 'a stream', 'a notification', 'not json', 'a blank line'])
def test_over_stdio_whatever_the_first_line_is_it_and_those_after_are_served(monkeypatch, lines, written):
    """The first line is taken before the event loop exists, the rest on it."""
    with running(Tools(), monkeypatch) as (write, read):
        for line in lines:
            write((line if isinstance(line, str) else json.dumps(line)).encode() + b'\n')
        answers = [json.loads(read()) for _ in written]

    assert sorted(str(answer.get('id', answer.get('method'))) for answer in answers) == sorted(map(str, written))


def test_over_stdio_a_probe_and_the_initialize_a_client_sent_after_giving_up_on_it_are_both_answered(monkeypatch):
    """What a client that waited three seconds finds in a server that was slower
    still: the probe is answered, late, and initialize is refused in a way that
    has the client ask again the 2026 way."""
    with running(Tools(), monkeypatch) as (write, read):
        write(json.dumps(modern('server/discover', id='server-discover-probe-1')).encode() + b'\n'
              + json.dumps(initialize(id=0)).encode() + b'\n')
        probed, refused = json.loads(read()), json.loads(read())

    assert probed['id'] == 'server-discover-probe-1' and probed['result']['supportedVersions'] == ['2026-07-28']
    assert refused['id'] == 0 and refused['error']['code'] == -32022


def test_over_stdio_a_client_that_hangs_up_before_sending_anything_ends_the_server(monkeypatch):
    with running(Tools(), monkeypatch):
        pass


def test_over_stdio_each_message_is_one_line_of_ascii_json_whatever_it_carries(monkeypatch):
    tools = Tools()

    with running(tools, monkeypatch) as (write, read):
        write(json.dumps(initialize()).encode() + b'\r\n')
        opened = read()
        call = request('tools/call', {'name': 'echo', 'arguments': {'名前': 'café ☕'}}, id=2)
        write(json.dumps(call, ensure_ascii=False).encode('utf-8') + b'\n')
        called = read()

    assert tools.calls == [('echo', {'名前': 'café ☕'})]
    for line in (opened, called):
        assert line.endswith(b'\n') and b'\r' not in line and line.count(b'\n') == 1
        line.decode('ascii')
    assert json.loads(called)['result']['content'][0]['text'] == "echo {'名前': 'café ☕'}"


def test_over_stdio_what_a_handler_prints_goes_to_stderr_not_onto_the_wire(monkeypatch, capsys):
    class Printing(Tools):
        async def call_tool(self, name, arguments):
            print('a stray print')
            return await super().call_tool(name, arguments)

    with running(Printing(), monkeypatch) as (write, read):
        write(json.dumps(initialize()).encode() + b'\n')
        read()
        write(json.dumps(request('tools/call', {'name': 'echo'}, id=2)).encode() + b'\n')
        called = read()

    assert json.loads(called)['id'] == 2
    assert 'a stray print' in capsys.readouterr().err


def test_over_stdio_the_server_stops_when_stdin_closes_even_with_a_call_running(monkeypatch):
    tools = Tools()

    with running(tools, monkeypatch) as (write, read):
        write(json.dumps(initialize()).encode() + b'\n')
        read()
        write(json.dumps(request('tools/call', {'name': 'wait', 'arguments': {'n': 1}}, id=2)).encode() + b'\n')
        assert tools.called.wait(timeout=30)

    assert tools.cancelled == [{'n': 1}]
