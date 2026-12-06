# Rate Limiting and Abuse Protection (Step 10)

> **Key idea:** never trust the client. Limit **how fast**, **how big**, and **how many**, and punish repeat offenders.

## Contents

1. Part 1: The problem and the theory
2. Part 2: Step 10 build (production-grade, Redis, shared across servers)
3. Part 3: Running and testing
4. Part 4: Deployment, limits, troubleshooting
5. Interview soundbites

---

# Part 1: The Problem and the Theory

## 1.1 What we have now

Your chat server accepts everything it receives. It trusts every browser to behave nicely. A real server is on the open internet, and not everyone is nice.

## 1.2 What can go wrong

| Attack / problem | What happens |
|---|---|
| **Message spam** | One user (or a script) sends 1,000 messages per second. Every user in the room gets flooded, and your database fills up |
| **Connection flood** | Someone opens 10,000 connections. Each one uses memory, so the server runs out |
| **Huge messages** | Someone sends a 100 MB message. The server has to read it all before it can reject it |
| **Expensive actions** | Someone repeats load-older or sync all day, so your database does heavy work again and again |
| **Stuck connections** | A client connects and then sends nothing for hours, just holding a slot |

Even without bad intent, a bug in your own frontend (like an infinite retry loop) can do the same damage. Limits protect you from both.

## 1.3 The main defenses

| Defense | What it stops |
|---|---|
| Message rate limit per connection | Spam and floods of messages |
| Message size limit | Huge payloads |
| Connection limit per IP | Connection floods |
| Input checks (type, length) | Garbage data, crashes |
| Authentication first | Anonymous strangers (you did this with JWT) |
| Timeouts | Connections that do nothing |
| Penalties (warn, then disconnect or ban) | Repeat offenders |

## 1.4 How a rate limiter works: three ideas

### 1. Fixed window
Count messages per minute. Allow at most 60. When the minute ends, reset to 0.

- Simple, but has a weakness: 60 messages at 0:59 and 60 more at 1:01 means **120 messages in 2 seconds**, and all of it is allowed.

### 2. Sliding window
Always look at the last 60 seconds, not at fixed minutes.

- Fixes the edge problem, but needs to remember each message time.

### 3. Token bucket (the most popular for chat)
Picture a bucket that holds, say, 5 tokens.

- Every message costs 1 token
- The bucket refills by 1 token per second, up to 5
- Empty bucket means the message is rejected

This allows a **short burst** (5 quick messages in a row is fine for a human) but **caps the average speed** at 1 per second. It also needs very little memory: just two numbers per user (tokens left, and the last refill time).

**We build the token bucket.**

| Algorithm | Strength | Weakness |
|---|---|---|
| Fixed window | Simplest | Edge burst (double the limit around the boundary) |
| Sliding window | Accurate | Must remember each message time (more memory) |
| Token bucket | Allows bursts, caps average, tiny memory (2 numbers per user) | Slightly more logic to write |

## 1.5 What to do when someone goes over the limit

- **Ignore the message quietly:** simple, but the honest user gets no feedback
- **Reply with an error** (like `RATE_LIMITED`) so the page can say "slow down"
- **Count strikes:** after several violations in a row, disconnect the client
- **Ban for a while:** refuse new connections from that IP or user for some minutes

**A good mix:** reject with an error first, then disconnect after repeated abuse.

## 1.6 Limit by what? IP, user, or connection

| Key | Problem |
|---|---|
| Connection (socket) | Easy, but a bad user can just reconnect to get a fresh bucket |
| IP address | Many real people share one IP (office, college, phone network), so one spammer can block everyone |
| User id (from the JWT) | **Best for logged-in users**, because it follows the person |

**A solid setup uses both:**
- a **per-IP cap on connections** (to stop floods)
- a **per-user or per-connection message limit** (to stop spam)

## 1.7 Behind a proxy, the IP changes

When nginx sits in front of your server, every connection appears to come from nginx's IP (`127.0.0.1`). The real IP is in the `X-Forwarded-For` header. But a user can fake that header, so you may trust it **only when the request really came from your own proxy**. Trusting it blindly lets an attacker pick any IP they like.

## 1.8 Many servers

Our token bucket will live in the server's memory. That is fine for one server. With several servers, each one has its own count, so a user gets a **fresh limit on every server**. The fix is to keep the counters in **Redis**, which all servers share. (The first version is in-memory; the Step 10 build below uses Redis.)

## 1.9 Limits built into the libraries

Both libraries have a size limit you can set:

| Library | Option | Note |
|---|---|---|
| Socket.IO | `maxHttpBufferSize` | The default is 1 MB, which is still big for chat text |
| ws | `maxPayload` | The default is very large, so set it yourself |

Setting a small limit means the connection is closed **before** the server reads a giant message.

## 1.10 The plan (first version, in-memory)

A Socket.IO chat server that has:

- A token bucket per connection for messages
- Strikes: a warning error first, then a forced disconnect
- A per-IP connection cap
- A small message size limit and input checks
- A timeout for clients that never join a room
- A page that shows "slow down" messages, plus a flood button so you can test it

---

# Part 2: Step 10: Build Production-Grade Rate Limiting (Redis, shared across servers)

This build keeps all limits in **Redis**, so they hold even when you run many servers. A user can't get a fresh limit by landing on another server or by reconnecting.

## 2.1 What it includes

- Login with a **JWT**, so limits follow the user, not a spoofable value
- **Token bucket in Redis**, written as one **atomic Lua script** (no race conditions)
- **Strikes and a temporary ban** that survive reconnects, and disconnect the user on every server
- **Per-IP limits** on connection attempts and on login, plus a cap on open connections per server
- **Size limit** on messages and on the login body, plus input checks
- **Join timeout** for connections that never join a room
- A page with "Send 12 fast" and "Send 40 fast" buttons to test it

Every file is complete below.

## 2.2 Folder setup

Make a new folder `13-RateLimiting` and run:

```bash
npm init -y
npm install socket.io redis @socket.io/redis-adapter jsonwebtoken dotenv
```

Final folder:

```
13-RateLimiting
├── .env
├── index.html
├── package.json
└── server.js
```

## 2.3 `.env`

```
REDIS_URL=rediss://default:YOUR_PASSWORD@YOUR_HOST.upstash.io:6379
JWT_SECRET=paste_a_long_random_string_here
TRUST_PROXY=false
```

Make a strong secret by running this and pasting the output:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Set `TRUST_PROXY=true` **only** when your server runs behind your own nginx (more on this in Part 4).

## 2.4 `server.js`

```js
require("dotenv").config();

const http = require("http");
const fs = require("fs");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const { createClient } = require("redis");

const PORT = process.env.PORT || 3000;
const REDIS_URL = process.env.REDIS_URL;
const JWT_SECRET = process.env.JWT_SECRET;
const TRUST_PROXY = process.env.TRUST_PROXY === "true";

if (!REDIS_URL || !JWT_SECRET) {
  console.error("REDIS_URL and JWT_SECRET are required. Check your .env file.");
  process.exit(1);
}
if (JWT_SECRET.length < 16) {
  console.error("JWT_SECRET is too short. Use at least 16 characters.");
  process.exit(1);
}

// ---------------------------------------------------------------
// Settings
// ---------------------------------------------------------------

// token bucket rules: "capacity" = burst size, "refillPerSec" = average speed
const RULES = {
  chat:    { capacity: 5,  refillPerSec: 1 },    // 5 quick messages, then 1 per second
  join:    { capacity: 5,  refillPerSec: 0.2 },  // joining rooms is rarer
  connect: { capacity: 20, refillPerSec: 0.5 },  // new connections per IP
  login:   { capacity: 10, refillPerSec: 0.2 },  // login attempts per IP
};

const MAX_STRIKES = 20;          // rate-limit hits allowed inside the window...
const STRIKE_WINDOW_SEC = 60;
const BAN_SECONDS = 60;          // ...before a temporary ban (use 300+ in production)

const MAX_CONNECTIONS_PER_IP = 20; // open connections per IP, on this server
const MAX_TEXT_LENGTH = 500;       // characters in one message
const MAX_MESSAGE_BYTES = 10_000;  // Socket.IO closes the connection above this
const JOIN_TIMEOUT_MS = 30_000;    // kick connections that never join a room

// if Redis is down: true = allow traffic (stay available), false = block it
const FAIL_OPEN = true;

// ---------------------------------------------------------------
// Redis
// ---------------------------------------------------------------

const redis = createClient({ url: REDIS_URL }); // commands and publishing
const subClient = redis.duplicate();            // subscribing (for the adapter)

redis.on("error", (err) => console.log("Redis error:", err.message));
subClient.on("error", (err) => console.log("Redis sub error:", err.message));

// Token bucket as ONE atomic Lua script: read, refill, spend, save.
// Because it runs inside Redis in one step, two servers can never
// spend the same token.
const TOKEN_BUCKET = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])

local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])

if tokens == nil then
  tokens = capacity
  ts = now
end

local elapsed = math.max(0, now - ts)
tokens = math.min(capacity, tokens + (elapsed / 1000) * refill)

local allowed = 0
local retry_ms = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retry_ms = math.ceil(((cost - tokens) / refill) * 1000)
end

redis.call('HSET', key, 'tokens', tokens, 'ts', math.max(now, ts))
redis.call('PEXPIRE', key, math.ceil((capacity / refill) * 1000) + 1000)

return { allowed, retry_ms }
`;

// ask: may this id do this action now?
async function checkLimit(rule, id) {
  const cfg = RULES[rule];
  try {
    const res = await redis.eval(TOKEN_BUCKET, {
      keys: ["rl:" + rule + ":" + id],
      arguments: [
        String(cfg.capacity),
        String(cfg.refillPerSec),
        String(Date.now()),
        "1",
      ],
    });
    return { allowed: res[0] === 1, retryAfterMs: res[1] };
  } catch (err) {
    console.log("Rate limit check failed:", err.message);
    return { allowed: FAIL_OPEN, retryAfterMs: 1000 };
  }
}

// seconds left on a user's ban (0 = not banned)
async function getBanSeconds(userId) {
  try {
    const ttl = await redis.ttl("rl:ban:" + userId);
    return ttl > 0 ? ttl : 0;
  } catch (err) {
    console.log("Ban check failed:", err.message);
    return FAIL_OPEN ? 0 : BAN_SECONDS;
  }
}

// count one violation. Returns true if the user just got banned.
async function addStrike(userId) {
  try {
    const key = "rl:strikes:" + userId;
    const count = await redis.incr(key);
    if (count === 1) await redis.expire(key, STRIKE_WINDOW_SEC);

    if (count >= MAX_STRIKES) {
      await redis.set("rl:ban:" + userId, "1", { EX: BAN_SECONDS });
      await redis.del(key);
      console.log("BANNED user:", userId);

      // tell every connection of this user, on every server, then drop them
      io.in("user:" + userId).emit("banned", { retryAfterSec: BAN_SECONDS });
      setTimeout(() => io.in("user:" + userId).disconnectSockets(true), 300);
      return true;
    }
  } catch (err) {
    console.log("Strike error:", err.message);
  }
  return false;
}

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

// The real client IP. Behind our OWN proxy, the proxy adds the real IP at the
// END of X-Forwarded-For. The front of that header can be faked by the client.
function clientIp(remoteAddress, headers) {
  if (TRUST_PROXY) {
    const forwarded = headers["x-forwarded-for"];
    if (forwarded) {
      const parts = String(forwarded).split(",");
      return parts[parts.length - 1].trim();
    }
  }
  return remoteAddress || "unknown";
}

// read a request body, but stop if it is too big
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("TOO_BIG"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(body));
}

// ---------------------------------------------------------------
// HTTP server: the page and a demo login
// ---------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(fs.readFileSync("index.html"));
    return;
  }

  if (req.method === "POST" && req.url === "/login") {
    try {
      const ip = clientIp(req.socket.remoteAddress, req.headers);

      const lim = await checkLimit("login", ip);
      if (!lim.allowed) {
        return sendJson(
          res,
          429,
          { error: "Too many login attempts. Try again later." },
          { "Retry-After": String(Math.ceil(lim.retryAfterMs / 1000)) }
        );
      }

      const body = JSON.parse((await readBody(req, 1024)) || "{}");
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const userId = name.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 20);

      if (!userId) {
        return sendJson(res, 400, { error: "Use letters, numbers, - or _." });
      }

      // DEMO LOGIN: anyone can pick any name. A real app checks a password here.
      const token = jwt.sign({ sub: userId, name: userId }, JWT_SECRET, {
        algorithm: "HS256",
        expiresIn: "1h",
      });

      return sendJson(res, 200, { token });
    } catch (err) {
      const tooBig = err.message === "TOO_BIG";
      return sendJson(res, tooBig ? 413 : 400, { error: "Bad request." });
    }
  }

  res.writeHead(404);
  res.end("Not found");
});

// ---------------------------------------------------------------
// Socket.IO
// ---------------------------------------------------------------

const io = new Server(server, {
  maxHttpBufferSize: MAX_MESSAGE_BYTES, // a bigger message closes the connection
});

const localConnections = new Map(); // ip -> open connections on THIS server

// Runs once for every new connection, BEFORE it is accepted.
// Cheapest checks first, so attackers cost us as little as possible.
io.use(async (socket, next) => {
  try {
    const ip = clientIp(socket.handshake.address, socket.handshake.headers);

    // 1. too many open connections from this IP on this server?
    if ((localConnections.get(ip) || 0) >= MAX_CONNECTIONS_PER_IP) {
      return next(new Error("TOO_MANY_CONNECTIONS"));
    }

    // 2. too many connection attempts from this IP (shared by all servers)?
    const lim = await checkLimit("connect", ip);
    if (!lim.allowed) return next(new Error("TOO_MANY_CONNECTIONS"));

    // 3. valid login token?
    let payload;
    try {
      const token = socket.handshake.auth && socket.handshake.auth.token;
      payload = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
    } catch (err) {
      return next(new Error("UNAUTHORIZED"));
    }

    // 4. is this user banned right now?
    const banSeconds = await getBanSeconds(payload.sub);
    if (banSeconds > 0) {
      const err = new Error("BANNED");
      err.data = { retryAfterSec: banSeconds };
      return next(err);
    }

    socket.data.userId = payload.sub;
    socket.data.name = payload.name;
    socket.data.ip = ip;
    next();
  } catch (err) {
    console.log("Connection check error:", err.message);
    next(new Error("SERVER_ERROR"));
  }
});

io.on("connection", (socket) => {
  const { userId, name, ip } = socket.data;

  localConnections.set(ip, (localConnections.get(ip) || 0) + 1);
  socket.join("user:" + userId); // lets us reach all of this user's connections
  console.log("[" + PORT + "] connected:", userId, "from", ip);

  socket.emit("ready", { name, port: PORT });

  // kick connections that never join a room
  const joinTimer = setTimeout(() => {
    if (!socket.data.room) {
      socket.emit("kicked", { reason: "You did not join a room in time." });
      socket.disconnect(true);
    }
  }, JOIN_TIMEOUT_MS);

  socket.on("join", async (room, callback) => {
    const reply = typeof callback === "function" ? callback : () => {};

    const lim = await checkLimit("join", userId);
    if (!lim.allowed) {
      return reply({ ok: false, error: "RATE_LIMITED", retryAfterMs: lim.retryAfterMs });
    }

    if (typeof room !== "string" || !/^[a-zA-Z0-9_-]{1,30}$/.test(room)) {
      return reply({ ok: false, error: "INVALID_ROOM" });
    }

    if (socket.data.room) socket.leave(socket.data.room);
    socket.join(room);
    socket.data.room = room;
    clearTimeout(joinTimer);

    reply({ ok: true });
  });

  socket.on("chat", async (data, callback) => {
    const reply = typeof callback === "function" ? callback : () => {};

    if (socket.data.banned) return reply({ ok: false, error: "BANNED" });

    // 1. rate limit FIRST, so even garbage messages cost a token
    const lim = await checkLimit("chat", userId);
    if (!lim.allowed) {
      const banned = await addStrike(userId);
      if (banned) socket.data.banned = true;

      return reply({
        ok: false,
        error: banned ? "BANNED" : "RATE_LIMITED",
        retryAfterMs: lim.retryAfterMs,
      });
    }

    // 2. then check the message itself
    if (!socket.data.room) return reply({ ok: false, error: "NO_ROOM" });

    if (!data || typeof data.text !== "string") {
      return reply({ ok: false, error: "INVALID" });
    }

    const text = data.text.trim();
    if (!text) return reply({ ok: false, error: "INVALID" });
    if (text.length > MAX_TEXT_LENGTH) {
      return reply({ ok: false, error: "TOO_LONG", max: MAX_TEXT_LENGTH });
    }

    // 3. the NAME comes from the token, never from the browser
    io.to(socket.data.room).emit("chat", {
      id: crypto.randomUUID(),
      name,
      text,
      createdAt: new Date().toISOString(),
    });

    reply({ ok: true });
  });

  socket.on("disconnect", () => {
    clearTimeout(joinTimer);

    const left = (localConnections.get(ip) || 1) - 1;
    if (left <= 0) localConnections.delete(ip);
    else localConnections.set(ip, left);

    console.log("[" + PORT + "] disconnected:", userId);
  });
});

// ---------------------------------------------------------------
// Start: connect to Redis first, then plug in the adapter, then listen
// ---------------------------------------------------------------

Promise.all([redis.connect(), subClient.connect()])
  .then(() => {
    console.log("Connected to Redis");
    io.adapter(createAdapter(redis, subClient));

    server.listen(PORT, () => {
      console.log("Server running on http://localhost:" + PORT);
    });
  })
  .catch((err) => {
    console.error("Could not connect to Redis:", err.message);
    process.exit(1);
  });
```

## 2.5 `index.html`

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Rate Limiting Demo</title>
</head>
<body>
  <h1>Rate Limiting Demo</h1>
  <p id="status">Not logged in.</p>
  <p id="info"></p>

  <input type="text" id="loginName" placeholder="Pick a name" />
  <button id="login">LOGIN</button>
  <br /><br />

  <input type="text" id="room" placeholder="Room name" />
  <button id="join">JOIN</button>
  <br /><br />

  <input type="text" id="msg" placeholder="Type a message" />
  <button id="send">SEND</button>
  <button id="flood12">Send 12 fast</button>
  <button id="flood40">Send 40 fast</button>

  <ul id="list"></ul>

  <script src="/socket.io/socket.io.js"></script>
  <script>
    const statusEl = document.getElementById("status");
    const infoEl = document.getElementById("info");
    const listEl = document.getElementById("list");

    let socket = null;
    let token = null;
    let currentRoom = null;

    function addLine(text) {
      const li = document.createElement("li");
      li.textContent = text;
      listEl.appendChild(li);
    }

    // turn a server error code into a friendly sentence
    function explain(res) {
      switch (res.error) {
        case "RATE_LIMITED":
          return "Slow down. Try again in " + (res.retryAfterMs / 1000).toFixed(1) + " s.";
        case "BANNED":
          return "Too many violations. You are blocked for a while.";
        case "NO_ROOM":
          return "Join a room first.";
        case "TOO_LONG":
          return "Message is too long (max " + res.max + " characters).";
        case "INVALID_ROOM":
          return "Room names use letters, numbers, - and _ (max 30).";
        case "INVALID":
          return "Invalid message.";
        case "NO_REPLY":
          return "No reply from the server.";
        default:
          return "Error: " + res.error;
      }
    }

    // send an event and wait for the server's reply
    function request(event, payload) {
      return new Promise((resolve, reject) => {
        if (!socket || !socket.connected) {
          return reject(new Error("Not connected"));
        }
        socket.timeout(5000).emit(event, payload, (err, res) => {
          if (err) reject(err);
          else resolve(res);
        });
      });
    }

    async function joinRoom(room) {
      try {
        const res = await request("join", room);
        if (res.ok) {
          currentRoom = room;
          infoEl.textContent = "In room: " + room;
        } else {
          infoEl.textContent = explain(res);
        }
      } catch (err) {
        infoEl.textContent = "Join failed: " + err.message;
      }
    }

    function connectSocket() {
      if (socket) {
        socket.removeAllListeners();
        socket.disconnect();
      }

      // the token is read again on every (re)connect
      socket = io({ auth: (cb) => cb({ token }) });

      socket.on("connect", () => {
        statusEl.textContent = "Connected.";
        if (currentRoom) joinRoom(currentRoom);
      });

      socket.on("ready", (info) => {
        addLine("Logged in as " + info.name + " (server port " + info.port + ")");
      });

      socket.on("connect_error", (err) => {
        if (err.message === "BANNED") {
          const secs = err.data && err.data.retryAfterSec;
          statusEl.textContent = "You are banned. Try again in about " + secs + " s.";
        } else if (err.message === "TOO_MANY_CONNECTIONS") {
          statusEl.textContent = "Too many connections from your network. Wait a bit.";
        } else if (err.message === "UNAUTHORIZED") {
          statusEl.textContent = "Login expired. Click LOGIN again.";
        } else {
          statusEl.textContent = "Connection error: " + err.message;
        }
      });

      socket.on("banned", (d) => {
        statusEl.textContent =
          "You were banned for " + d.retryAfterSec + " s because of too many messages.";
      });

      socket.on("kicked", (d) => {
        statusEl.textContent = d.reason;
      });

      socket.on("disconnect", (reason) => {
        addLine("Disconnected (" + reason + ")");
      });

      socket.on("chat", (m) => addLine(m.name + ": " + m.text));
    }

    document.getElementById("login").onclick = async () => {
      const name = document.getElementById("loginName").value.trim();
      if (!name) return;

      try {
        const res = await fetch("/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        const data = await res.json();

        if (!res.ok) {
          statusEl.textContent = data.error || "Login failed.";
          return;
        }

        token = data.token;
        connectSocket();
      } catch (err) {
        statusEl.textContent = "Login failed: " + err.message;
      }
    };

    document.getElementById("join").onclick = () => {
      const room = document.getElementById("room").value.trim();
      if (room) joinRoom(room);
    };

    async function sendOne(text) {
      try {
        return await request("chat", { text });
      } catch (err) {
        return { ok: false, error: "NO_REPLY" };
      }
    }

    document.getElementById("send").onclick = async () => {
      const input = document.getElementById("msg");
      const text = input.value.trim();
      if (!text) return;

      const res = await sendOne(text);
      if (res.ok) {
        input.value = "";
        infoEl.textContent = "";
      } else {
        infoEl.textContent = explain(res);
      }
    };

    // send many messages at the same moment, then count what happened
    async function flood(n) {
      if (!currentRoom) {
        infoEl.textContent = "Join a room first.";
        return;
      }

      infoEl.textContent = "Sending " + n + " messages as fast as possible...";

      const results = await Promise.all(
        Array.from({ length: n }, (_, i) => sendOne("flood " + (i + 1)))
      );

      const accepted = results.filter((r) => r.ok).length;
      const limited = results.filter((r) => r.error === "RATE_LIMITED").length;
      const banned = results.filter((r) => r.error === "BANNED").length;
      const other = n - accepted - limited - banned;

      infoEl.textContent =
        "Sent " + n + ": " + accepted + " accepted, " + limited +
        " rate limited, " + banned + " blocked, " + other + " other.";
    }

    document.getElementById("flood12").onclick = () => flood(12);
    document.getElementById("flood40").onclick = () => flood(40);
  </script>
</body>
</html>
```

## 2.6 How the pieces work

- **Token bucket in Lua:** the bucket holds up to `capacity` tokens and refills at `refillPerSec`. Each message spends 1. The whole read-refill-spend-save runs inside Redis as **one step**, so two servers can't spend the same token. The key also expires by itself when nobody uses it, so Redis stays clean.
- **Limit by user id (from the JWT), not by connection.** Reconnecting does not give a fresh bucket.
- **Strikes** live in Redis with a 60-second window. 20 limit hits means a ban that lasts `BAN_SECONDS`. The ban check runs at every new connection, so it holds across servers and reconnects.
- **`io.in("user:" + userId).disconnectSockets(true)`:** every connection of the user joins a private room named after them, so with the Redis adapter one call disconnects them on **all servers**.
- **Per-IP connection attempts** use the same bucket idea, shared in Redis. A small local counter also caps open connections per IP on each server.
- **Order of checks:** the cheap local check first, then Redis, then JWT, then the ban lookup. An attacker costs you as little as possible.
- **Rate limit before validation:** garbage messages also cost a token, so spamming invalid data doesn't get you free work.
- **`maxHttpBufferSize`:** a message above 10 KB closes the connection before your code reads it.
- **`FAIL_OPEN`:** if Redis goes down, the server keeps working without limits (and logs the problem). Set it to `false` if you would rather block than risk abuse.

### Settings quick reference

| Setting | Value | Meaning |
|---|---|---|
| `RULES.chat` | capacity 5, refill 1/s | 5 quick messages, then 1 per second |
| `RULES.join` | capacity 5, refill 0.2/s | Joining rooms is rarer |
| `RULES.connect` | capacity 20, refill 0.5/s | New connections per IP |
| `RULES.login` | capacity 10, refill 0.2/s | Login attempts per IP |
| `MAX_STRIKES` | 20 | Rate-limit hits allowed inside the window |
| `STRIKE_WINDOW_SEC` | 60 | Window for counting strikes |
| `BAN_SECONDS` | 60 | Ban length (use 300+ in production) |
| `MAX_CONNECTIONS_PER_IP` | 20 | Open connections per IP, on this server |
| `MAX_TEXT_LENGTH` | 500 | Characters in one message |
| `MAX_MESSAGE_BYTES` | 10,000 | Socket.IO closes the connection above this |
| `JOIN_TIMEOUT_MS` | 30,000 | Kick connections that never join a room |
| `FAIL_OPEN` | true | If Redis is down: allow traffic (true) or block it (false) |

### Redis keys used

| Key | Purpose |
|---|---|
| `rl:chat:<userId>` | Chat token bucket |
| `rl:join:<userId>` | Join token bucket |
| `rl:connect:<ip>` | Connection-attempt bucket per IP |
| `rl:login:<ip>` | Login-attempt bucket per IP |
| `rl:strikes:<userId>` | Strike counter (60 s window) |
| `rl:ban:<userId>` | Ban flag (expires after `BAN_SECONDS`) |

---

# Part 3: Running and Testing

## 3.1 Run it

Open two terminals in `13-RateLimiting` (PowerShell):

```powershell
$env:PORT=3001; node server.js
$env:PORT=3002; node server.js
```

Each prints `Connected to Redis` and `Server running on ...`. Open `http://localhost:3001` and `http://localhost:3002` (**not** Live Server).

## 3.2 Test A: normal use

1. On the 3001 page, type a name (say `abhi`), click **LOGIN**, then join room `cricket`
2. Send a few messages one by one. All are accepted

## 3.3 Test B: burst, then recovery

1. Click **Send 12 fast**
2. The result reads about **5 accepted, 7 rate limited**. That is the bucket: 5 quick messages are allowed, the rest are refused
3. Wait about 5 seconds and send one message. It works again, because the bucket refilled

## 3.4 Test C: the ban

1. Click **Send 40 fast**. After about 20 refused messages the server bans you, and the page says you were banned and disconnects
2. Click **LOGIN** again with the same name. It says `You are banned. Try again in about N s`
3. Wait for the time to pass, then login again. It works

## 3.5 Test D: limits are shared across servers

1. Log in as `abhi` on **both** the 3001 and 3002 pages, and join the same room in both
2. Click **Send 12 fast** on 3001, then immediately click **Send 12 fast** on 3002
3. The second page gets almost everything refused. It is the same user, so it shares **one bucket**, even on a different server. Chat messages also appear on both pages, thanks to the Redis adapter

## 3.6 Test E: size limit and join timeout

1. In the browser console (F12), run: `socket.emit("chat", { text: "x".repeat(20000) })`. The server closes the connection before reading it, and the page reconnects by itself
2. Log in but do **not** join a room. After 30 seconds the page says you did not join in time, and you are disconnected

## 3.7 Look inside Redis

In the Upstash Data Browser, search for keys starting with `rl:`. You will see `rl:chat:abhi`, `rl:strikes:abhi`, and (during a ban) `rl:ban:abhi`. They disappear on their own as their time runs out.

---

# Part 4: Deployment, Limits, Troubleshooting

## 4.1 Behind nginx (real deployments)

Set `TRUST_PROXY=true` **only** when your server sits behind your own nginx. Then add this line in the `location /` block of `nginx.conf`:

```nginx
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

- Without `TRUST_PROXY`, every user looks like nginx's IP, so one IP limit would hit **everybody**.
- With `TRUST_PROXY=true` but no proxy in front, **anyone can fake their IP** with a header.
- The code assumes **exactly one proxy** (it reads the last entry of `X-Forwarded-For`, which our own proxy added).

## 4.2 Honest limits of this build

- The demo `/login` lets anyone pick any name. A real app checks a password, and each real user has one stable id.
- A banned user can still try a new name. The per-IP limits on login and connections slow that down, but they don't stop it. Real systems add things like email verification or captchas.
- Every message costs about **2 Redis commands** (the limit check, plus the adapter's publish). Fine for learning, and worth watching on a free Upstash plan.
- Users behind one shared IP (college Wi-Fi) share the IP-based limits, which is why the message limits use the **user id** instead.

## 4.3 If something goes wrong

| Symptom | Cause / fix |
|---|---|
| `REDIS_URL and JWT_SECRET are required` | Your `.env` is missing a value, or you started `node` from another folder |
| `Rate limit check failed: ...` in the terminal | The Redis URL is wrong, or the `EVAL` command is blocked. With `FAIL_OPEN = true` the app keeps running, but **nothing is limited** |
| Everything says `UNAUTHORIZED` | The token expired (1 hour), or the two servers use different `JWT_SECRET` values. They must read the same `.env` |
| You get banned while testing and want to reset | In the Upstash Data Browser, delete the key `rl:ban:abhi` |

---

# Interview Soundbites

- "A rate limiter is a **bouncer with a bucket of tokens**: bursts are fine, but the average speed is capped."
- "**Fixed window** is cheap but leaks a double burst at the boundary; **sliding window** fixes it but remembers every request; **token bucket** gives bursts plus a capped average with just two numbers per user."
- "Limit by **user id, not by connection**, because reconnecting must never give a fresh bucket. Add a **per-IP cap** for connection floods."
- "In a multi-server setup the counters must be **shared**, so I keep them in Redis and run the bucket as **one atomic Lua script**, which removes race conditions between servers."
- "**Cheapest check first**, so an attacker costs me the least: local counter, then Redis, then JWT, then the ban lookup."
- "**Rate limit before validation**, so garbage input can't get free work."
- "Escalate: **reject with an error, then strike, then temporary ban**, and a ban disconnects the user on **every server**."
- "Never trust `X-Forwarded-For` blindly: trust it **only behind your own proxy**, otherwise an attacker picks any IP."
- "Set payload limits (`maxHttpBufferSize` / `maxPayload`) so the connection closes **before** the server reads a giant message."
- "**Fail open vs fail closed:** if Redis dies, choose availability (`FAIL_OPEN = true`) or safety (`false`) on purpose, and log it."

> **Key idea:** keep counters in Redis with one atomic script, limit by user (not by connection), escalate from warning to a ban that every server enforces, and never let the client decide how big, how fast, or how many.