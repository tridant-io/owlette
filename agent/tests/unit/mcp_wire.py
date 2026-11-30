"""
The real mcp client, connected to an mcp_stdio server inside the test process.

mcp's Client takes a transport: a context manager that yields the stream it
reads messages from and the one it writes them to. `wire(server)` is one onto
an mcp_stdio.Server, and every message crosses it as the line of JSON the
script would read from stdin or write to stdout, so what the client meets is
the server's own parsing and writing.
"""

import contextlib
import json
import math

import anyio
import mcp_types
from mcp import Client
from mcp.shared.message import SessionMessage

# how a client opens: by probing server/discover, or with the initialize handshake
ERAS = {'modern': 'auto', 'handshake': 'legacy'}


@contextlib.asynccontextmanager
async def wire(server):
    """A transport for mcp's Client onto `server`, an mcp_stdio.Server."""
    to_client, client_reads = anyio.create_memory_object_stream(math.inf)
    client_writes, from_client = anyio.create_memory_object_stream(math.inf)

    def write(message):
        line = json.dumps(message)
        to_client.send_nowait(SessionMessage(mcp_types.jsonrpc_message_adapter.validate_json(line)))

    connection = server.connect(write)

    async def read():
        async for sent in from_client:
            connection.receive(sent.message.model_dump_json(by_alias=True, exclude_unset=True))

    async with to_client, client_reads, client_writes, from_client, anyio.create_task_group() as tasks:
        tasks.start_soon(read)
        try:
            yield client_reads, client_writes
        finally:
            await connection.close()
            tasks.cancel_scope.cancel()


def client(server, era):
    """mcp's Client for `server`, opening the way `era` (a key of ERAS) says."""
    return Client(wire(server), mode=ERAS[era])
