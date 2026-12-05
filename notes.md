# SSE and WebSockets

## 1. The limitation of normal HTTP

Normal HTTP follows a request-response cycle:

1. The browser requests `index.html`.
2. The server responds.
3. The connection closes.

The server cannot initiate a normal HTTP conversation. If there is new chat, a score, or another live update, the browser must request it again. This repeated checking is called **polling**. It creates many unnecessary requests and can still feel slow.

### HTTP, SSE, and WebSocket

| Model | Browser | Server | Best for |
|---|---|---|---|
| HTTP | Requests whenever it needs data | Responds, then usually closes | Normal pages and API calls |
| SSE | Opens a connection and listens | Sends updates one way | Live scores, notifications, dashboards |
| WebSocket | Opens a connection and communicates | Sends and receives anytime | Chat, games, live collaboration |

Normal HTTP is like calling a shop, asking a question, hanging up, and calling again for another question. SSE is like tuning into a radio: the listener only receives. A WebSocket is like a phone call: both sides can speak at any time.

## 2. Server-Sent Events (SSE)

SSE keeps one HTTP connection open while the server sends data to the browser.

```js
const source = new EventSource("/events");

source.onmessage = (event) => {
  console.log("Got:", event.data);
};
```

Key properties:

- Communication is **server to browser only**.
- The browser can send normal HTTP requests, but not messages on the SSE connection.
- Browsers automatically reconnect if the connection is lost.
- The response uses `Content-Type: text/event-stream`.

```js
res.write(`data: ${JSON.stringify(data)}\n\n`);
```

- `res.write()` sends a message without closing the connection.
- `\n\n` marks the end of an SSE message.
- `req.on("close")` detects that the browser disconnected.
- A browser leaves the connection open with `EventSource`, while the server keeps it open with `res.write()`.

## 3. WebSockets

WebSockets provide a persistent two-way connection.

```js
const socket = new WebSocket("ws://localhost:3000");

socket.onopen = () => {
  socket.send("Hello server!");
};

socket.onmessage = (event) => {
  console.log("Got:", event.data);
};

socket.onclose = () => {
  console.log("Disconnected");
};
```

The connection starts as a normal HTTP upgrade:

1. The browser requests a WebSocket upgrade.
2. The server accepts the upgrade.
3. Both sides use the same open connection.

Use cases include chat applications, multiplayer games, and live collaboration.

Node.js does not include a WebSocket server in the standard library. A popular package is `ws`.

```js
const { WebSocketServer } = require("ws");
const wss = new WebSocketServer({ port: 3000 });

wss.on("connection", (socket) => {
  socket.on("message", (data) => {
    console.log(data.toString());
  });

  socket.send("Hello browser");
});
```

Important behavior:

- `connection` runs once for each browser connection.
- `socket.on("message", ...)` receives browser data.
- `socket.send(...)` sends data to one browser.
- `data.toString()` converts a WebSocket `Buffer` to text.
- Plain WebSockets do not automatically reconnect; the browser code must implement reconnection.

To broadcast a message:

```js
const WebSocket = require("ws").WebSocket;

wss.clients.forEach((client) => {
  if (client.readyState === WebSocket.OPEN) {
    client.send(text);
  }
});
```

Use `JSON.stringify()` before sending an object and `JSON.parse()` after receiving it.

## 4. Reconnection

When a WebSocket closes, it can be reopened after a short delay:

```js
let socket;

function connect() {
  socket = new WebSocket("ws://localhost:3000");

  socket.onopen = () => {
    console.log("Connected");
  };

  socket.onclose = () => {
    console.log("Disconnected. Retrying...");
    setTimeout(connect, 3000);
  };
}

connect();
```

Before reconnecting, the Send button should confirm that the socket is open:

```js
if (socket.readyState === WebSocket.OPEN) {
  socket.send(message);
}
```

## Quick comparison

- Use **SSE** for one-way updates.
- Use **WebSockets** for two-way conversations.
- SSE reconnects automatically.
- WebSockets require explicit reconnection unless provided by a library such as Socket.IO.
