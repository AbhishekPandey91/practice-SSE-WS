# WebSocket Heartbeat

## Zombie connections

A connection can disappear without the server receiving a close event.

Common examples include:

- Lost Wi-Fi
- Moving out of network range
- Closing a laptop
- A router failing

In these cases, `wss.clients` can continue to contain a dead connection. This wastes memory and may send messages to users who are no longer present.

## Ping and pong

WebSocket provides a built-in heartbeat mechanism:

- **Ping:** the server asks a client whether it is alive.
- **Pong:** the client automatically replies that it is alive.

The browser does not require custom pong code.

## Server implementation

Mark each new socket as alive:

```js
socket.isAlive = true;
```

When a pong arrives, mark the socket alive again:

```js
socket.on("pong", () => {
  socket.isAlive = true;
});
```

Run a heartbeat every 30 seconds:

```js
const interval = setInterval(() => {
  wss.clients.forEach((client) => {
    if (client.isAlive === false) {
      return client.terminate();
    }

    client.isAlive = false;
    client.ping();
  });
}, 30000);

wss.on("close", () => {
  clearInterval(interval);
});
```

## How it works

1. The server starts every round with alive sockets from the previous round.
2. It changes each socket to `isAlive = false`.
3. It sends a ping.
4. A healthy browser responds with a pong, changing the value back to `true`.
5. If the value is still `false` at the next round, the socket is terminated.

Healthy clients are therefore checked every 30 to 60 seconds. Dead connections are removed within that period.
