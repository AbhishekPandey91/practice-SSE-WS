# Sticky sessions and load balancing (nginx)

## What we have now

In Part 2 you ran two servers (ports 3001 and 3002) and opened each one by its own port. In a real app, users don't pick a port. They visit **one address**, and something in front of your servers decides which server they get.

## What is a load balancer?

A **load balancer** is a program that sits in front of your servers. It receives every request and passes it to one of the servers.

```
                      ┌── Server 1 (3001)
User ──▶ Load balancer ┤
         (one address) └── Server 2 (3002)
```

**nginx** is the most common tool for this job. It is also called a **reverse proxy**.

## How it picks a server

- **Round-robin**: server 1, then 2, then 1, then 2... (the default)
- **Least connections**: the server with the fewest users
- **IP hash**: the same user IP always goes to the same server

## The problem with Socket.IO

Remember that Socket.IO connects in more than one HTTP request. It usually starts with **long-polling** (normal HTTP requests), and then **upgrades** to a WebSocket. The steps are:

1. Request 1: "I want to connect." Server 1 creates a session and replies with a session id
2. Request 2: "Here is my session id, give me messages." This request must reach the **same** server

With round-robin, request 2 may go to **Server 2**. Server 2 has never seen that session id, so it replies with an error like **"Session ID unknown"**. The connection fails or keeps breaking.

## Real-life picture

You take a token at a bank counter and the clerk writes your details. You come back and get a **different** clerk, who has no record of you. You have to start again.

## Important: the Redis adapter does not fix this

These are two different problems:

| Problem | Fix |
|---|---|
| Messages must reach users on **other** servers | Redis adapter (Part 2, Step 11) |
| Requests from one user must reach the **same** server during connection | **Sticky sessions** |

You need **both** when you run many Socket.IO servers behind a load balancer.

## The solution: sticky sessions

**Sticky sessions** (also called session affinity) means the load balancer remembers each user and always sends them to the **same server**. It does this using:

- a **cookie** it gives the user, or
- the user's **IP address** (`ip_hash`)

## Two ways to avoid the problem

1. **Sticky sessions**: works with the default Socket.IO setup
2. **WebSocket only**: tell the client to skip long-polling (`transports: ["websocket"]`). Then there is only **one** connection, so there is no second request to misroute. The downside is that you lose the fallback for networks that block WebSockets

## What about plain `ws`?

Plain `ws` has no such problem, because a WebSocket is **one** connection that stays on one server. This is purely a Socket.IO concern.

## One more thing to remember

Even with sticky sessions, if a server **crashes** or a user reconnects later, they may land on a **different** server. That server has no memory of them (no room, no user). This is why you rejoin the room inside the `connect` event.

**Key idea:** Socket.IO needs several requests to reach the same server, so the load balancer must be sticky. The Redis adapter solves a different problem.

---

# Part 3, Step 2: Build it with nginx (round-robin, sticky, WebSocket-only)

We'll put **nginx** in front of two Socket.IO servers, break it on purpose, and then fix it two ways. Every file is complete below.

## 1. Folder setup

Make a new folder `9-LoadBalancer` and run:

```
npm init -y
npm install socket.io redis @socket.io/redis-adapter dotenv
```

Final folder:

```
9-LoadBalancer
├── .env
├── index.html
├── nginx.conf
├── package.json
└── server.js
```

## 2. `.env`

```
REDIS_URL=rediss://default:YOUR_PASSWORD@YOUR_HOST.upstash.io:6379
```

Use your Upstash `rediss://` URL. The Redis adapter is still needed, so messages cross between the two servers.

## 3. `server.js`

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

const io = new Server(server);

io.on("connection", (socket) => {
  console.log("[" + PORT + "] client connected:", socket.id);

  // tell the browser which server it landed on
  socket.emit("server-info", { port: PORT });

  socket.on("join", (room) => {
    if (socket.room) socket.leave(socket.room);
    socket.join(room);
    socket.room = room;
    console.log("[" + PORT + "] joined room:", room);
  });

  socket.on("chat", (data) => {
    if (!socket.room) return;

    io.to(socket.room).emit("chat", {
      name: data.name,
      text: data.text,
      server: PORT,
    });
  });

  socket.on("disconnect", () => {
    console.log("[" + PORT + "] client disconnected");
  });
});

// Redis adapter: shares messages between the servers
const pubClient = createClient({ url: REDIS_URL });
const subClient = pubClient.duplicate();

pubClient.on("error", (err) => console.log("Redis pub error:", err.message));
subClient.on("error", (err) => console.log("Redis sub error:", err.message));

Promise.all([pubClient.connect(), subClient.connect()])
  .then(() => {
    console.log("Connected to Redis");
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

## 4. `index.html`

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Load Balancer Chat</title>
</head>
<body>
  <h1>Load Balancer Chat</h1>
  <p id="mode"></p>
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
    // open the page with ?ws at the end to use WebSocket only
    const wsOnly = location.search.includes("ws");

    const socket = wsOnly ? io({ transports: ["websocket"] }) : io();

    document.getElementById("mode").textContent = wsOnly
      ? "Mode: WebSocket only (no long-polling)"
      : "Mode: default (long-polling first, then upgrade)";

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
      if (currentRoom) {
        socket.emit("join", currentRoom);
      }
    });

    socket.on("connect_error", (err) => {
      addToList("Connection error: " + err.message);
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

## 5. `nginx.conf`

```nginx
events {}

http {
    # needed so WebSocket upgrades pass through nginx
    map $http_upgrade $connection_upgrade {
        default upgrade;
        ''      close;
    }

    upstream socket_servers {
        # Round-robin is the default (no line needed).
        # To make it sticky, remove the # in front of the next line:
        # ip_hash;

        server 127.0.0.1:3001;
        server 127.0.0.1:3002;
    }

    server {
        listen 8080;

        location / {
            proxy_pass http://socket_servers;

            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection $connection_upgrade;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;

            proxy_read_timeout 60s;
        }
    }
}
```

## What is new in this step

- `upstream` lists the servers nginx can choose from
- `proxy_pass` sends every request to that list. With no extra setting, nginx uses **round-robin**
- `Upgrade` and `Connection` headers let the WebSocket upgrade pass through nginx
- `ip_hash` is the sticky switch. The same client IP always goes to the same server
- In `index.html`, the `?ws` ending switches the client to `transports: ["websocket"]`

## 6. Install nginx on Windows

1. Download the stable zip from **https://nginx.org/en/download.html** and extract it to `C:\nginx`
2. Open `C:\nginx\conf\nginx.conf`, keep a backup copy of the original, and replace its whole content with the `nginx.conf` above
3. Check the file for mistakes:

```
cd C:\nginx
.\nginx.exe -t
```

You should see `syntax is ok` and `test is successful`.

## 7. Run everything

Open two terminals in `9-LoadBalancer` (PowerShell):

```
$env:PORT=3001; node server.js
```

```
$env:PORT=3002; node server.js
```

Start nginx in a third terminal:

```
cd C:\nginx
start nginx
```

After **every** change to `nginx.conf`, reload it with:

```
.\nginx.exe -s reload
```

To stop nginx: `.\nginx.exe -s quit`.

## 8. Test A: round-robin (break it on purpose)

1. Open **http://localhost:8080** (port 8080 is nginx, not your servers)
2. Press `F12` and open the **Console** and **Network** tabs

Expect trouble: red errors, `400` responses on the `socket.io` requests, or a message like `Session ID unknown`. The page may connect and disconnect again and again. That is the problem from Step 1, where request 1 went to one server and request 2 went to the other.

## 9. Test B: sticky sessions

1. In `nginx.conf`, remove the `#` before `ip_hash;`
2. Run `.\nginx.exe -s reload`
3. Refresh **http://localhost:8080**

Now it connects and stays connected. On your laptop every request comes from the same IP (`127.0.0.1`), so **every** tab lands on the same server. That proves stickiness, but you won't see both servers in use. With real users on different IPs, they spread across servers.

## 10. Test C: WebSocket only, no stickiness

1. In `nginx.conf`, put the `#` back in front of `ip_hash;` (round-robin again)
2. Run `.\nginx.exe -s reload`
3. Open **http://localhost:8080/?ws** in two tabs

Now it works **without** sticky sessions, and you'll see different tabs say `port 3001` and `port 3002`. Join the same room in both and send a message. It crosses between the servers through Redis.

## Which one to choose

| Option | Good | Not so good |
|---|---|---|
| Sticky sessions (`ip_hash`) | Keeps the default Socket.IO setup | Many users behind one office or phone network share one IP, so they all land on one server |
| WebSocket only | No stickiness needed, spreads users evenly | No fallback for networks that block WebSockets |

Cookie-based stickiness spreads users better than IP-based. Plain open-source nginx doesn't have a ready cookie option for this, but HAProxy, nginx Plus and cloud load balancers do.

## If something goes wrong

- **nginx won't start**: port 8080 may be used by another program. Change `listen 8080;` to another port and reload
- **`502 Bad Gateway`**: your Node servers are not running on 3001 and 3002
- **Page still looks old after editing `nginx.conf`**: you forgot `.\nginx.exe -s reload`

**Key idea:** nginx spreads connections across servers, Socket.IO's polling needs each client to stay on one server (`ip_hash`), or you skip polling with `transports: ["websocket"]`.