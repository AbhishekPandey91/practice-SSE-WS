# Scaling with Redis pub/sub

## What we have now

Right now you run one server. Every user connects to that one server, so `io.to(room).emit(...)` reaches everyone in the room. Simple.

## The problem: one server is not enough

When an app gets many users (say 100,000), one server can't hold all those open connections. So you run multiple servers (say 3) and put a **load balancer** in front. It sends each new user to one of the servers.

```
User A ──┐
         ├── Server 1
User B ──┘

User C ──── Server 2

User D ──── Server 3
```

## Why chat breaks

Say User A and User C are both in room `cricket`, but:

- User A is connected to **Server 1**
- User C is connected to **Server 2**

User A sends a message. Server 1 runs `io.to("cricket").emit(...)`. But Server 1 only knows about **its own** connections. It can't see User C at all.

**Result:** User C never gets the message.

## The solution: a message bus

We need a way for servers to talk to **each other**. The usual choice is **Redis** with **pub/sub**:

- **Redis**: a very fast in-memory data store that runs as a separate service
- **Pub/sub** (publish/subscribe): servers **publish** a message to a channel, and every server **subscribed** to that channel receives it

## The new flow

1. User A sends a message to Server 1
2. Server 1 **publishes** it to Redis
3. Redis passes it to **all** servers (Server 1, 2, 3)
4. Each server sends it to **its own** users in that room
5. User C (on Server 2) gets the message

## Good news

Socket.IO has an official **Redis adapter**. You add a few lines, and `io.to(room).emit(...)` starts working across all servers. You don't change your chat code.

**Key idea:** one server only knows its own users, so servers share messages through Redis pub/sub.

---

# Step 11: Build it with the Redis adapter (Upstash)

Yes, you can use Upstash. It supports pub/sub over its normal Redis connection, which is what the adapter needs. You don't have to install Redis or Docker.

One important point: Upstash gives you **two kinds of URL**. You need the Redis one (`rediss://...`), not the REST one (`https://...`). The REST URL doesn't support the subscribe part of pub/sub.

Every file below is complete. Nothing refers to an earlier step.

## 1. Get your Redis URL

In the Upstash dashboard, open your database. In the connection section, find the **TCP / Redis URL** (some views show it with a Node.js tab). It looks like this:

```
rediss://default:YOUR_PASSWORD@YOUR_HOST.upstash.io:6379
```

Note the double `s` in `rediss`: it means a secure (TLS) connection.

## 2. Folder setup

In `Scaling/redis`, run:

```
npm init -y
npm install socket.io redis @socket.io/redis-adapter dotenv
```

Your folder will end up like this:

```
Scaling/redis
├── .env
├── index.html
├── package.json
└── server.js
```

## 3. `.env`

Keep your secret URL here, not inside `server.js`:

```
REDIS_URL=rediss://default:YOUR_PASSWORD@YOUR_HOST.upstash.io:6379
```

Paste your real URL. If you ever put this project on GitHub, add `.env` to `.gitignore`, because the URL contains your password.

## 4. `server.js`

```js
require("dotenv").config();

const http = require("http");
const fs = require("fs");
const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const { createClient } = require("redis");

const PORT = process.env.PORT || 3000;
const REDIS_URL = process.env.REDIS_URL;

if (!REDIS_URL) {
  console.error("REDIS_URL is missing. Add it to the .env file.");
  process.exit(1);
}

// normal HTTP server, only to serve our page
const server = http.createServer((req, res) => {
  if (req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(fs.readFileSync("index.html"));
  } else {
    res.writeHead(404);
    res.end("Not found");
  }
});

// attach Socket.IO to that server
const io = new Server(server);

io.on("connection", (socket) => {
  console.log("A client connected:", socket.id);

  // tell the browser which server it landed on
  socket.emit("server-info", { port: PORT });

  socket.on("join", (room) => {
    if (socket.room) socket.leave(socket.room); // leave the old room
    socket.join(room);
    socket.room = room;
    console.log("Joined room:", room);
  });

  socket.on("chat", (data) => {
    if (!socket.room) return;

    // send to everyone in that room, on ALL servers (thanks to Redis)
    io.to(socket.room).emit("chat", {
      name: data.name,
      text: data.text,
      server: PORT, // which server received this message
    });
  });

  socket.on("disconnect", () => {
    console.log("Client disconnected");
  });
});

// two Redis connections: one to publish, one to subscribe
const pubClient = createClient({ url: REDIS_URL });
const subClient = pubClient.duplicate();

pubClient.on("error", (err) => console.log("Redis pub error:", err.message));
subClient.on("error", (err) => console.log("Redis sub error:", err.message));

Promise.all([pubClient.connect(), subClient.connect()])
  .then(() => {
    console.log("Connected to Redis");

    // plug Redis into Socket.IO
    io.adapter(createAdapter(pubClient, subClient));

    server.listen(PORT, () => {
      console.log("Server running on http://localhost:" + PORT);
    });
  })
  .catch((err) => {
    console.error("Could not connect to Redis:", err.message);
    process.exit(1);
  });
```

## 5. `index.html`

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Socket.IO + Redis Chat</title>
</head>
<body>
  <h1>Socket.IO + Redis Chat</h1>
  <p id="serverInfo">Connecting...</p>

  <input type="text" id="room" placeholder="Room name" />
  <button id="join">JOIN</button>
  <br /><br />

  <input type="text" id="name" placeholder="Your name" />
  <input type="text" id="msg" placeholder="Type a message" />
  <button id="send">SEND</button>

  <ul id="list"></ul>

  <script src="/socket.io/socket.io.js"></script>
  <script>
    const socket = io();
    let currentRoom = null;

    function addToList(text) {
      const li = document.createElement("li");
      li.textContent = text;
      document.getElementById("list").appendChild(li);
    }

    socket.on("server-info", (info) => {
      document.getElementById("serverInfo").textContent =
        "You are connected to the server on port " + info.port;
    });

    socket.on("connect", () => {
      addToList("Connected!");
      // after a reconnect, the server forgot our room, so join again
      if (currentRoom) {
        socket.emit("join", currentRoom);
      }
    });

    socket.on("disconnect", () => {
      addToList("Disconnected. Reconnecting...");
    });

    socket.on("chat", (msg) => {
      addToList("[server " + msg.server + "] " + msg.name + ": " + msg.text);
    });

    document.getElementById("join").onclick = () => {
      const room = document.getElementById("room").value;
      if (!room) return;

      currentRoom = room;
      socket.emit("join", room);
      addToList("Joined room: " + room);
    };

    document.getElementById("send").onclick = () => {
      if (!currentRoom) {
        addToList("Join a room first.");
        return;
      }

      const name = document.getElementById("name").value || "Anonymous";
      const text = document.getElementById("msg").value;

      socket.emit("chat", { name, text });
      document.getElementById("msg").value = "";
    };
  </script>
</body>
</html>
```

## What is new in this step

- `dotenv` loads `REDIS_URL` from `.env` into `process.env`
- `process.env.PORT || 3000` lets us pick the port at startup, so we can run two copies
- `pubClient` publishes messages to Redis. `subClient` listens for messages. Redis needs a separate connection for listening, so `duplicate()` makes a second one
- `io.adapter(createAdapter(pubClient, subClient))` is the key line. After it, `io.to(room).emit(...)` reaches users on **every** server, not only this one
- We start `server.listen` **after** Redis connects, so the server never runs without the adapter
- `server-info` and the `server: PORT` field are only for learning. They show you which server handled each message

## 6. Run two servers

Open two terminals in `Scaling/redis` (PowerShell):

Terminal 1:

```
$env:PORT=3001; node server.js
```

Terminal 2:

```
$env:PORT=3002; node server.js
```

Each should print `Connected to Redis`, then `Server running on http://localhost:3001` (and `3002`).

## 7. Test it

1. Open **http://localhost:3001** in one tab and **http://localhost:3002** in another. Open them from these addresses, not from Live Server
2. In both tabs, join the same room (say `cricket`)
3. Send a message from the 3001 tab

The message appears in both tabs. The line on the 3002 tab will say `[server 3001]`, which proves the message came from the other server through Redis.

## 8. See the problem for yourself

Stop both servers. In `server.js`, put `//` in front of the line `io.adapter(createAdapter(pubClient, subClient));`. Start both again and repeat the test. Now the message stays only on its own server. Remove the `//` to fix it.

## If something goes wrong

- **`Could not connect to Redis`**: check that the URL starts with `rediss://` and the password is correct
- **`REDIS_URL is missing`**: the `.env` file must be in the same folder as `server.js`, and you must start `node server.js` from that folder
- **Slow first connect**: Upstash is a remote server, so it can take a moment

Upstash's free plan has usage limits, but this tiny test uses very few commands.

**Key idea:** one line, `io.adapter(createAdapter(pubClient, subClient))`, makes your room code work across many servers, using Upstash as the message bus.