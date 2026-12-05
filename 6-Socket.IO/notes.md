# Socket.IO

## What is Socket.IO?

Socket.IO is a library built on WebSockets that provides common real-time features without writing all of the supporting code manually.

It has two parts:

- A server library
- A browser client library

Install the server package:

```powers
npm install socket.io
```

The browser library is served automatically from:

```text
/socket.io/socket.io.js
```

## Plain WebSocket versus Socket.IO

| Feature | Plain `ws` | Socket.IO |
|---|---|---|
| Reconnection | Write a timer | Built in |
| Rooms | Track and filter manually | `join()` and `to()` |
| Heartbeat | Implement ping/pong | Built in |
| Message types | Store a `type` field | Named events |
| JSON | `JSON.stringify` / `JSON.parse` | Automatic |
| Fallback | No built-in fallback | HTTP long-polling fallback |

Use plain WebSockets when a small application needs full control or less overhead. Use Socket.IO when features such as rooms and reconnect are important.

## Named events

Named events replace one generic message handler:

```js
socket.emit("chat", { text: "hello" });

socket.on("chat", (data) => {
  console.log(data.text);
});
```

- `emit()` sends an event.
- `on()` listens for an event.
- Socket.IO serializes objects automatically.

## Server setup

Attach Socket.IO to a normal HTTP server:

```js
const http = require("http");
const fs = require("fs");
const { Server } = require("socket.io");

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(fs.readFileSync("index.html"));
});

const io = new Server(server);

io.on("connection", (socket) => {
  socket.on("join", (room) => {
    socket.join(room);
  });

  socket.on("chat", (message) => {
    io.to(message.room).emit("chat", message);
  });
});

server.listen(3000);
```

Important operations:

- `new Server(server)` attaches Socket.IO to the HTTP server.
- `socket.join(room)` puts a connection into a room.
- `io.to(room).emit(...)` sends to every connection in the room.
- Socket.IO handles reconnection and heartbeat automatically.

## Browser setup

Include the client library and connect:

```html
<script src="/socket.io/socket.io.js"></script>
<script>
  const socket = io();

  socket.on("connect", () => {
    console.log("Connected");
  });

  socket.on("chat", (message) => {
    console.log(message);
  });
</script>
```

If a connection reconnects, the server creates a new socket. Join the room again inside the `connect` event:

```js
socket.on("connect", () => {
  socket.emit("join", currentRoom);
});
```

This same-room rejoin is required because rooms do not automatically survive a browser reconnection.

## Running the example

Start the server:

```powers
node server.js
```

Open `http://localhost:3000`, not the HTML file directly. Serve the page through the Node HTTP server so Socket.IO can provide its client script.

Socket.IO automatically handles:

- Reconnection
- JSON serialization
- Rooms
- Heartbeats
- HTTP long-polling fallback
