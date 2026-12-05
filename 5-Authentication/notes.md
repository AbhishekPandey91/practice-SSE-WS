# WebSocket Authentication

## The problem

Anyone who knows the WebSocket URL can connect. A user could also send a fake name in a chat message.

The server must verify identity instead of trusting browser-provided names.

## Why WebSocket authentication differs from HTTP

A normal HTTP request can use an `Authorization` header on every request. A WebSocket handshake is the only HTTP request. After upgrading, custom HTTP headers are no longer used.

Authentication must therefore happen during the handshake:

1. A user logs in through normal HTTP.
2. The server creates a JWT.
3. The browser connects with the token in the URL.
4. The server verifies the token.
5. A valid connection receives the verified identity; an invalid connection is rejected.

## JWT format

A JWT contains a header, a payload, and a signature:

```text
header.payload.signature
```

The server signs the payload with a secret key. Any change to the payload invalidates the signature.

## Creating a test token

Install the library:

```powers
npm install jsonwebtoken
```

Create `makeToken.js`:

```js
const jwt = require("jsonwebtoken");

const SECRET = "mysecret123";
const name = process.argv[2] || "Abhishek";
const token = jwt.sign({ name }, SECRET, { expiresIn: "1h" });

console.log(token);
```

Generate tokens:

```powers
node makeToken.js Abhishek
node makeToken.js Rahul
```

## Verifying the token

The WebSocket server receives the handshake request as its second connection argument:

```js
const { WebSocketServer, WebSocket } = require("ws");
const jwt = require("jsonwebtoken");

const SECRET = "mysecret123";
const wss = new WebSocketServer({ port: 3000 });

wss.on("connection", (socket, req) => {
  const url = new URL(req.url, "http://localhost");
  const token = url.searchParams.get("token");

  try {
    socket.user = jwt.verify(token, SECRET);
  } catch (error) {
    console.log("Rejected: bad token");
    socket.close(1008, "Unauthorized");
    return;
  }

  console.log(`${socket.user.name} connected`);

  socket.on("message", (data) => {
    const message = JSON.parse(data.toString());

    if (message.type === "chat") {
      message.name = socket.user.name;

      wss.clients.forEach((client) => {
        if (
          client.readyState === WebSocket.OPEN &&
          client.room === socket.room
        ) {
          client.send(JSON.stringify(message));
        }
      });
    }
  });
});
```

If verification fails, close code `1008` means unauthorized.

## Browser setup

The browser asks for the token and then opens the connection:

```js
let token = null;
let socket;

function connect() {
  socket = new WebSocket(
    "ws://localhost:3000?token=" + encodeURIComponent(token)
  );

  socket.onclose = (event) => {
    if (event.code === 1008) {
      console.log("Invalid token");
      return;
    }

    setTimeout(connect, 3000);
  };
}

document.getElementById("connectBtn").onclick = () => {
  token = document.getElementById("token").value;
  connect();
};
```

The browser can remove the name input because the server overwrites the chat name with `socket.user.name`.

The browser sends:

```json
{
  "type": "chat",
  "text": "Hello"
}
```

The server adds the trusted name before broadcasting.

## Security notes

- Store real secrets in `process.env.JWT_SECRET`, not source code.
- Tokens in WebSocket URLs may appear in server logs.
- Use `wss://` instead of `ws://` in production.
- Set a reasonable token expiry.
