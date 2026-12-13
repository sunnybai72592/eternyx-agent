import { createServer, connect } from 'node:net';

// The partition proxy.
//
// A drill that wants to exercise a network partition has to be able to cut a
// link that is really carrying traffic. Mocking the failure inside the client
// proves the client handles a mock; it does not prove what happens when the
// socket goes away.
//
// This proxy sits between one host and the authority. It forwards real TCP
// bytes, and `sever()` destroys every live connection and refuses every new
// one, so the host experiences a real connection reset and a real refusal to
// connect. `restore()` re-opens the path.
//
// What this does not close: a severed loopback proxy is not a dropped packet
// on a real network. A real partition can also hang rather than reset, can
// drop one direction, and can come back with a different route. This proxy
// models the clean cut — the host can no longer reach the authority at all —
// and it does not model a half-open link or packet loss.
export function createPartitionProxy({ targetHost = '127.0.0.1', targetPort, host = '127.0.0.1' } = {}) {
  if (typeof targetPort !== 'number' || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw new Error('INVALID_PROXY_TARGET');
  let severed = false;
  let connections = 0;
  const sockets = new Set();

  const server = createServer(client => {
    connections++;
    if (severed) {
      // A severed link refuses the connection the way a closed port does.
      client.destroy();
      return;
    }
    const upstream = connect(targetPort, targetHost);
    const pair = [client, upstream];
    for (const socket of pair) {
      sockets.add(socket);
      socket.on('error', () => { });
      socket.on('close', () => { sockets.delete(socket); });
    }
    client.pipe(upstream);
    upstream.pipe(client);
    upstream.on('error', () => client.destroy());
  });

  return {
    server,
    get severed() { return severed; },
    get connections() { return connections; },
    async listen() {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
      return server.address().port;
    },
    // Cut the link: every live socket dies and every new connection is
    // refused. The host sees a real reset, not an injected flag.
    sever() {
      severed = true;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
    restore() { severed = false; },
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise(resolve => server.close(resolve));
    }
  };
}
