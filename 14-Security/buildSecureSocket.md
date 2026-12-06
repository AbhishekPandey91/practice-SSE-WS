# Step 12: Build a Secure Socket.IO App (origin checks, validation, token refresh)

> **Key idea:** check where the connection comes from, validate and authorize every event on the server, keep access tokens short and refreshable, and make every session revocable on every server.

## Contents

1. What we build
2. Folder setup
3. `.env`
4. `server.js`
5. `index.html`
6. `app.js`
7. What each defense does
8. Run it
9. Tests (A to H)
10. If something goes wrong
11. Honest limits (and what to add in production)
12. Interview soundbites

---

## 1. What we build

One app with these protections:

- **Origin allowlist** on the WebSocket handshake, plus a strict **CORS** list
- **Short-lived access token (JWT)** in page memory, and a **rotating refresh token in an `httpOnly` cookie**, kept in Redis with **reuse detection**
- **Expiry enforced on live sockets:** the client refreshes over the open connection, or the server disconnects it
- **Logout and revoked sessions** disconnect every connection of that session, on every server
- **Strict validation** of every event, and **room authorization** on the server
- **Safe rendering**, security headers and a **Content-Security-Policy**

Every file is complete below.

---

## 2. Folder setup

Make a new folder `14-Security` and run:

```bash
npm init -y
npm install socket.io redis @socket.io/redis-adapter jsonwebtoken dotenv
```

Final folder:

```
14-Security
├── .env
├── app.js
├── index.html
├── package.json
└── server.js
```

---

## 3. `.env`

```
REDIS_URL=rediss://default:YOUR_PASSWORD@YOUR_HOST.upstash.io:6379
JWT_SECRET=paste_a_long_random_string_here
ALLOWED_ORIGINS=http://localhost:3000
COOKIE_SECURE=false
ACCESS_TOKEN_SECONDS=60
REFRESH_TOKEN_DAYS=7
```

Make a strong secret with this command and paste the output:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The access token lives only **60 seconds** here, so you can watch refreshing happen. In production use **900 (15 minutes)**, and set `COOKIE_SECURE=true` once you serve over HTTPS.

---

## 4. `server.js`

```js
require("dotenv").config();

const http = require("http");
const fs = require("fs");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const { createClient } = require("redis");

// ---------------------------------------------------------------
// Settings
// ---------------------------------------------------------------

const PORT = process.env.PORT || 3000;
const REDIS_URL = process.env.REDIS_URL;
const JWT_SECRET = process.env.JWT_SECRET;

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "http://localhost:" + PORT)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const COOKIE_SECURE = process.env.COOKIE_SECURE === "true";
const ACCESS_TOKEN_SECONDS = Number(process.env.ACCESS_TOKEN_SECONDS) || 900;
const REFRESH_TOKEN_DAYS = Number(process.env.REFRESH_TOKEN_DAYS) || 7;

const ISSUER = "chat-security-demo";
const REFRESH_GRACE_MS = 10_000;   // two tabs may refresh at the same moment
const MAX_TEXT_LENGTH = 500;
const MAX_MESSAGE_BYTES = 10_000;  // Socket.IO closes the connection above this
const ROOM_PATTERN = /^[a-z0-9_-]{1,40}$/;

if (!REDIS_URL || !JWT_SECRET) {
  console.error("REDIS_URL and JWT_SECRET are required. Check your .env file.");
  process.exit(1);
}
if (JWT_SECRET.length < 16) {
  console.error("JWT_SECRET is too short. Use at least 16 characters.");
  process.exit(1);
}

// ---------------------------------------------------------------
// Room permissions: the SERVER decides who may enter which room
// ---------------------------------------------------------------

const PUBLIC_ROOMS = new Set(["general", "cricket"]);
const STAFF = new Set(["admin"]); // in a real app this comes from your database

function canJoin(userId, room) {
  if (PUBLIC_ROOMS.has(room)) return true;
  if (room === "staff") return STAFF.has(userId);
  if (room === "private-" + userId) return true; // your own private room
  return false;
}

// ---------------------------------------------------------------
// Static files and security headers
// ---------------------------------------------------------------

// read once at startup (restart the server after editing these files)
const STATIC = {
  "/": { body: fs.readFileSync("index.html"), type: "text/html; charset=utf-8" },
  "/app.js": { body: fs.readFileSync("app.js"), type: "text/javascript; charset=utf-8" },
};

// allow websocket connections only to our own origins
const WS_ORIGINS = ALLOWED_ORIGINS.map((o) => o.replace(/^http/, "ws")).join(" ");

const CSP = [
  "default-src 'none'",
  "script-src 'self'",          // no inline scripts, so injected scripts cannot run
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self' " + WS_ORIGINS,
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",     // nobody can put this page in an iframe
].join("; ");

function setSecurityHeaders(res) {
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
}

// ---------------------------------------------------------------
// Redis
// ---------------------------------------------------------------

const redis = createClient({ url: REDIS_URL });
const subClient = redis.duplicate();

redis.on("error", (err) => console.log("Redis error:", err.message));
subClient.on("error", (err) => console.log("Redis sub error:", err.message));

// Refresh token rotation as ONE atomic script.
// A session stores the hash of the current refresh secret and of the previous one.
//   current secret used  -> rotate: new secret, old one becomes "previous"
//   previous used soon   -> grace: another tab refreshed a moment ago, only give an access token
//   previous used later  -> reuse: the old secret was replayed, so it may be stolen
const REFRESH_SCRIPT = `
local s = redis.call('HMGET', KEYS[1], 'userId', 'tokenHash', 'prevHash', 'rotatedAt')
local userId = s[1]
local tokenHash = s[2]
local prevHash = s[3]
local rotatedAt = tonumber(s[4])
local presented = ARGV[1]
local now = tonumber(ARGV[3])
local graceMs = tonumber(ARGV[4])

if not userId then return {'invalid'} end

if presented == tokenHash then
  redis.call('HSET', KEYS[1], 'prevHash', tokenHash, 'tokenHash', ARGV[2], 'rotatedAt', ARGV[3])
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[5]))
  return {'rotated', userId}
end

if prevHash and prevHash ~= '' and presented == prevHash then
  if rotatedAt and (now - rotatedAt) < graceMs then
    return {'grace', userId}
  end
  return {'reuse', userId}
end

return {'invalid'}
`;

// simple per-IP counter for the login and refresh endpoints (fails closed)
async function hit(key, max, windowSec) {
  try {
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, windowSec);
    return n <= max;
  } catch (err) {
    console.log("Rate limit error:", err.message);
    return false;
  }
}

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function getCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

// the refresh cookie looks like: <sessionId>.<secret>
function parseRefreshCookie(req) {
  const value = getCookie(req, "rt");
  if (!value || !/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(value)) return null;
  const [sid, secret] = value.split(".");
  return { sid, secret };
}

function refreshCookie(value, maxAgeSec) {
  let cookie =
    "rt=" + value + "; HttpOnly; SameSite=Strict; Path=/auth; Max-Age=" + maxAgeSec;
  if (COOKIE_SECURE) cookie += "; Secure";
  return cookie;
}

function clearCookie() {
  return refreshCookie("", 0);
}

function signAccess(userId, sid) {
  return jwt.sign({ sub: userId, sid }, JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: ACCESS_TOKEN_SECONDS,
    issuer: ISSUER,
  });
}

function verifyAccess(token) {
  return jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"], issuer: ISSUER });
}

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
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

async function createSession(userId) {
  const sid = crypto.randomBytes(16).toString("hex");
  const secret = crypto.randomBytes(32).toString("hex");
  const key = "sess:" + sid;

  await redis
    .multi()
    .hSet(key, { userId, tokenHash: sha256(secret), prevHash: "", rotatedAt: "0" })
    .expire(key, REFRESH_TOKEN_DAYS * 86400)
    .exec();

  return { sid, secret };
}

// end a session and close every live connection that belongs to it
async function revokeSession(sid, reason) {
  await redis.del("sess:" + sid);
  io.in("sess:" + sid).emit("logged-out", { reason });
  setTimeout(() => io.in("sess:" + sid).disconnectSockets(true), 200);
}

// ---------------------------------------------------------------
// HTTP: the page, and /auth/login, /auth/refresh, /auth/logout
// ---------------------------------------------------------------

async function handleAuth(req, res, path) {
  // CSRF defense 1: the Origin header must be one of ours
  // (browsers always send it on cross-site POST requests)
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    console.log("[SECURITY] blocked auth request from origin:", origin);
    return sendJson(res, 403, { error: "Forbidden" });
  }

  // CSRF defense 2: only JSON. A cross-site HTML form cannot send this type.
  if (!String(req.headers["content-type"] || "").startsWith("application/json")) {
    return sendJson(res, 415, { error: "Unsupported content type" });
  }

  const ip = req.socket.remoteAddress || "unknown";
  if (!(await hit("rl:auth:" + ip, 30, 60))) {
    return sendJson(res, 429, { error: "Too many requests." }, { "Retry-After": "60" });
  }

  // ---------- login ----------
  if (path === "/auth/login") {
    if (!(await hit("rl:login:" + ip, 10, 60))) {
      return sendJson(res, 429, { error: "Too many login attempts." }, { "Retry-After": "60" });
    }

    let body;
    try {
      body = JSON.parse((await readBody(req, 1024)) || "{}");
    } catch (err) {
      return sendJson(res, err.message === "TOO_BIG" ? 413 : 400, { error: "Bad request." });
    }

    const name = body && typeof body.name === "string" ? body.name : "";
    const userId = name.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 20);
    if (!userId) {
      return sendJson(res, 400, { error: "Use letters, numbers, - or _." });
    }

    // DEMO LOGIN: anyone can pick any name, even "admin".
    // A real app checks a password here and loads the role from a database.
    const { sid, secret } = await createSession(userId);

    return sendJson(
      res,
      200,
      { token: signAccess(userId, sid), expiresIn: ACCESS_TOKEN_SECONDS, user: userId },
      { "Set-Cookie": refreshCookie(sid + "." + secret, REFRESH_TOKEN_DAYS * 86400) }
    );
  }

  // ---------- refresh ----------
  if (path === "/auth/refresh") {
    const parsed = parseRefreshCookie(req);
    if (!parsed) return sendJson(res, 401, { error: "No session." });

    const newSecret = crypto.randomBytes(32).toString("hex");
    const out = await redis.eval(REFRESH_SCRIPT, {
      keys: ["sess:" + parsed.sid],
      arguments: [
        sha256(parsed.secret),
        sha256(newSecret),
        String(Date.now()),
        String(REFRESH_GRACE_MS),
        String(REFRESH_TOKEN_DAYS * 86400),
      ],
    });

    const status = out[0];
    const userId = out[1];

    if (status === "rotated") {
      return sendJson(
        res,
        200,
        { token: signAccess(userId, parsed.sid), expiresIn: ACCESS_TOKEN_SECONDS, user: userId },
        { "Set-Cookie": refreshCookie(parsed.sid + "." + newSecret, REFRESH_TOKEN_DAYS * 86400) }
      );
    }

    if (status === "grace") {
      // another tab just rotated the cookie, so only hand out an access token
      return sendJson(res, 200, {
        token: signAccess(userId, parsed.sid),
        expiresIn: ACCESS_TOKEN_SECONDS,
        user: userId,
      });
    }

    if (status === "reuse") {
      console.log("[SECURITY] refresh token reuse. Session revoked for user:", userId);
      await revokeSession(parsed.sid, "reuse");
    }

    return sendJson(res, 401, { error: "Session ended." }, { "Set-Cookie": clearCookie() });
  }

  // ---------- logout ----------
  if (path === "/auth/logout") {
    const parsed = parseRefreshCookie(req);

    if (parsed) {
      const [tokenHash, prevHash] = await redis.hmGet("sess:" + parsed.sid, [
        "tokenHash",
        "prevHash",
      ]);
      const presented = sha256(parsed.secret);

      // only the real owner of the session can end it
      if (presented === tokenHash || presented === prevHash) {
        await revokeSession(parsed.sid, "logout");
      }
    }

    return sendJson(res, 200, { ok: true }, { "Set-Cookie": clearCookie() });
  }

  return sendJson(res, 404, { error: "Not found" });
}

const server = http.createServer(async (req, res) => {
  setSecurityHeaders(res);

  try {
    const path = req.url.split("?")[0];

    if (req.method === "GET" && STATIC[path]) {
      res.writeHead(200, { "Content-Type": STATIC[path].type, "Cache-Control": "no-store" });
      res.end(STATIC[path].body);
      return;
    }

    if (req.method === "POST" && path.startsWith("/auth/")) {
      return await handleAuth(req, res, path);
    }

    res.writeHead(404);
    res.end("Not found");
  } catch (err) {
    console.log("HTTP error:", err.message);
    if (!res.headersSent) sendJson(res, 500, { error: "Server error." });
  }
});

// ---------------------------------------------------------------
// Socket.IO
// ---------------------------------------------------------------

const io = new Server(server, {
  maxHttpBufferSize: MAX_MESSAGE_BYTES,

  // CORS covers normal browser requests, but NOT the WebSocket handshake.
  // So we also check the Origin ourselves below.
  cors: { origin: ALLOWED_ORIGINS, credentials: true },

  allowRequest: (req, callback) => {
    const origin = req.headers.origin;

    // Browsers always send Origin on a cross-site connection.
    // A missing Origin means a same-site request or a non-browser client,
    // which could fake the header anyway. Login and limits protect us there.
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return callback(null, true);

    console.log("[SECURITY] blocked socket from origin:", origin);
    callback(null, false);
  },
});

// Every new connection must carry a valid access token in the "auth" payload
// (never in the URL, because URLs end up in logs).
io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth && socket.handshake.auth.token;

    let payload;
    try {
      payload = verifyAccess(token);
    } catch (err) {
      return next(new Error(err.name === "TokenExpiredError" ? "TOKEN_EXPIRED" : "UNAUTHORIZED"));
    }

    if (typeof payload.sub !== "string" || typeof payload.sid !== "string") {
      return next(new Error("UNAUTHORIZED"));
    }

    // an access token can outlive its session, so check the session too
    if (!(await redis.exists("sess:" + payload.sid))) {
      return next(new Error("SESSION_ENDED"));
    }

    socket.data.userId = payload.sub;
    socket.data.sid = payload.sid;
    socket.data.exp = payload.exp; // seconds since 1970
    next();
  } catch (err) {
    console.log("Connection check error:", err.message);
    next(new Error("SERVER_ERROR"));
  }
});

// a live connection must not outlive its token
function scheduleExpiry(socket) {
  clearTimeout(socket.data.expiryTimer);

  const ms = socket.data.exp * 1000 - Date.now();
  socket.data.expiryTimer = setTimeout(() => {
    console.log("[SECURITY] token expired on live socket:", socket.data.userId);
    socket.emit("token-expired");
    socket.disconnect(true);
  }, Math.max(ms, 0) + 1000); // one second of grace
}

// wraps every event: finds the ack function, catches errors
function handle(socket, event, handler) {
  socket.on(event, async (data, callback) => {
    if (typeof data === "function") {
      callback = data;
      data = undefined;
    }
    const reply = typeof callback === "function" ? callback : () => {};

    try {
      await handler(data, reply);
    } catch (err) {
      console.log(event + " error:", err.message);
      reply({ ok: false, error: "SERVER_ERROR" });
    }
  });
}

io.on("connection", (socket) => {
  const { userId, sid } = socket.data;

  // private rooms that let us reach this user or this session on every server
  socket.join("user:" + userId);
  socket.join("sess:" + sid);
  scheduleExpiry(socket);

  console.log("[" + PORT + "] connected:", userId);
  socket.emit("ready", { user: userId });

  // the client sends a fresh access token before the old one expires
  handle(socket, "auth:refresh", async (data, reply) => {
    let payload;
    try {
      payload = verifyAccess(data && data.token);
    } catch (err) {
      return reply({ ok: false, error: "UNAUTHORIZED" });
    }

    // the new token must belong to the SAME user and session
    if (payload.sub !== socket.data.userId || payload.sid !== socket.data.sid) {
      console.log("[SECURITY] token mismatch on refresh:", socket.data.userId);
      return reply({ ok: false, error: "MISMATCH" });
    }

    if (!(await redis.exists("sess:" + payload.sid))) {
      return reply({ ok: false, error: "SESSION_ENDED" });
    }

    socket.data.exp = payload.exp;
    scheduleExpiry(socket);
    reply({ ok: true });
  });

  handle(socket, "join", async (room, reply) => {
    if (typeof room !== "string" || !ROOM_PATTERN.test(room)) {
      return reply({ ok: false, error: "INVALID_ROOM" });
    }

    // the same answer for "does not exist" and "not allowed", so nothing leaks
    if (!canJoin(userId, room)) {
      console.log("[SECURITY] forbidden room:", userId, "->", room);
      return reply({ ok: false, error: "FORBIDDEN" });
    }

    if (socket.data.room) socket.leave(socket.data.room);
    socket.join(room);
    socket.data.room = room;

    reply({ ok: true, room });
  });

  handle(socket, "chat", async (data, reply) => {
    if (!socket.data.room) return reply({ ok: false, error: "NO_ROOM" });

    // check permission again: it may have changed since the user joined
    if (!canJoin(userId, socket.data.room)) {
      return reply({ ok: false, error: "FORBIDDEN" });
    }

    // the payload must be a plain object, and text must be a real string
    // (this is what stops {"$gt": ""} style objects)
    if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.text !== "string") {
      return reply({ ok: false, error: "INVALID" });
    }

    // turn control characters (including line breaks) into spaces
    const text = data.text.replace(/[\u0000-\u001F\u007F]/g, " ").trim();
    if (!text) return reply({ ok: false, error: "INVALID" });
    if (text.length > MAX_TEXT_LENGTH) {
      return reply({ ok: false, error: "TOO_LONG", max: MAX_TEXT_LENGTH });
    }

    // the sender's name comes from the token, never from the browser
    io.to(socket.data.room).emit("chat", {
      id: crypto.randomUUID(),
      room: socket.data.room,
      name: userId,
      text,
      createdAt: new Date().toISOString(),
    });

    reply({ ok: true });
  });

  socket.on("disconnect", () => {
    clearTimeout(socket.data.expiryTimer);
    console.log("[" + PORT + "] disconnected:", userId);
  });
});

process.on("unhandledRejection", (err) => {
  console.log("Unhandled rejection:", err && err.message ? err.message : err);
});

// ---------------------------------------------------------------
// Start: Redis first, then the adapter, then listen
// ---------------------------------------------------------------

Promise.all([redis.connect(), subClient.connect()])
  .then(() => {
    console.log("Connected to Redis");
    io.adapter(createAdapter(redis, subClient));

    server.listen(PORT, () => {
      console.log("Server running on http://localhost:" + PORT);
      console.log("Allowed origins:", ALLOWED_ORIGINS.join(", "));
    });
  })
  .catch((err) => {
    console.error("Could not connect to Redis:", err.message);
    process.exit(1);
  });
```

---

## 5. `index.html`

There is **no inline script and no inline style** here, because our CSP forbids both.

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Secure Real-Time Chat</title>
</head>
<body>
  <h1>Secure Real-Time Chat</h1>
  <p id="status">Not logged in.</p>
  <p id="tokenInfo"></p>
  <p id="info"></p>

  <div id="loginBox">
    <input type="text" id="loginName" placeholder="Pick a name" />
    <button id="login">LOGIN</button>
  </div>

  <div id="chatBox" hidden>
    <p>
      Logged in as <b id="who"></b>
      <button id="logout">LOGOUT</button>
    </p>

    <input type="text" id="room" placeholder="Room (try: general)" />
    <button id="join">JOIN</button>
    <br /><br />

    <input type="text" id="msg" placeholder="Type a message" size="40" />
    <button id="send">SEND</button>

    <h3>Security tests</h3>
    <button id="btnXss">Send an XSS message</button>
    <button id="btnInject">Send an object as text</button>
    <button id="btnStaff">Join the "staff" room</button>
    <button id="btnPause">Pause auto-refresh</button>
  </div>

  <ul id="list"></ul>

  <script src="/socket.io/socket.io.js"></script>
  <script src="/app.js"></script>
</body>
</html>
```

---

## 6. `app.js`

```js
(() => {
  const $ = (id) => document.getElementById(id);

  const statusEl = $("status");
  const tokenInfoEl = $("tokenInfo");
  const infoEl = $("info");
  const listEl = $("list");
  const loginBox = $("loginBox");
  const chatBox = $("chatBox");

  let socket = null;
  let accessToken = null;   // lives only in memory, never in localStorage
  let expiresAt = 0;
  let refreshTimer = null;
  let refreshing = null;    // shared promise, so two refreshes never run at once
  let autoRefresh = true;
  let currentRoom = null;
  let stopReconnect = false;
  let authRetries = 0;

  // ---------- small helpers ----------

  // textContent shows text as text, so injected HTML can never run
  function addLine(text) {
    const li = document.createElement("li");
    li.textContent = text;
    listEl.appendChild(li);
  }

  function explain(res) {
    switch (res && res.error) {
      case "FORBIDDEN":
        return "You are not allowed in that room.";
      case "INVALID_ROOM":
        return "Room names use lowercase letters, numbers, - and _ (max 40).";
      case "NO_ROOM":
        return "Join a room first.";
      case "TOO_LONG":
        return "Message is too long (max " + res.max + " characters).";
      case "INVALID":
        return "The server rejected that message as invalid.";
      default:
        return "Error: " + (res ? res.error : "no reply");
    }
  }

  function postJson(path, body) {
    return fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
  }

  // send an event and wait for the server's reply
  function request(event, payload) {
    return new Promise((resolve, reject) => {
      if (!socket || !socket.connected) return reject(new Error("Not connected"));

      socket.timeout(5000).emit(event, payload, (err, res) => {
        if (err) reject(err);
        else resolve(res);
      });
    });
  }

  // ---------- tokens ----------

  function setToken(data) {
    accessToken = data.token;
    expiresAt = Date.now() + data.expiresIn * 1000;
    scheduleRefresh(data.expiresIn * 1000);
  }

  // refresh when about 75% of the lifetime has passed
  function scheduleRefresh(ms) {
    clearTimeout(refreshTimer);
    if (!autoRefresh) return;
    refreshTimer = setTimeout(doRefresh, Math.max(ms * 0.75, 1000));
  }

  // ask the server for a new access token. The refresh cookie is sent
  // by the browser by itself, and JavaScript can never read it.
  function refreshAccessToken() {
    if (refreshing) return refreshing;

    refreshing = (async () => {
      try {
        const res = await postJson("/auth/refresh");
        if (!res.ok) return null;

        const data = await res.json();
        setToken(data);
        return data;
      } catch (err) {
        return null;
      } finally {
        refreshing = null;
      }
    })();

    return refreshing;
  }

  async function doRefresh() {
    const data = await refreshAccessToken();
    if (!data) return showLoggedOut("Session ended. Please login again.");

    // tell the live connection about the new token
    if (socket && socket.connected) {
      socket.timeout(5000).emit("auth:refresh", { token: accessToken }, (err, res) => {
        if (err || !res || !res.ok) addLine("The server did not accept the new token.");
        else addLine("Token refreshed on the live connection.");
      });
    }
  }

  setInterval(() => {
    if (!accessToken) {
      tokenInfoEl.textContent = "";
      return;
    }
    const secs = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
    tokenInfoEl.textContent =
      "Access token expires in " + secs + " s" + (autoRefresh ? "" : " (auto-refresh is paused)");
  }, 1000);

  // ---------- screens ----------

  function showLoggedOut(message) {
    stopReconnect = true;
    clearTimeout(refreshTimer);
    accessToken = null;
    currentRoom = null;

    if (socket) {
      socket.removeAllListeners();
      socket.disconnect();
      socket = null;
    }

    loginBox.hidden = false;
    chatBox.hidden = true;
    statusEl.textContent = message;
  }

  function enterChat(user) {
    stopReconnect = false;
    authRetries = 0;

    $("who").textContent = user;
    loginBox.hidden = true;
    chatBox.hidden = false;

    connectSocket();
  }

  // ---------- socket ----------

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

    // the auth function runs again on every reconnect, so it always
    // sends the newest token
    const s = io({ auth: (cb) => cb({ token: accessToken }) });
    socket = s;

    s.on("connect", () => {
      authRetries = 0;
      statusEl.textContent = "Connected.";
      if (currentRoom) joinRoom(currentRoom);
    });

    s.on("ready", (info) => addLine("Connected as " + info.user));

    // The server refused the connection. Socket.IO does NOT retry these by
    // itself, so we refresh the token and try again (at most twice).
    s.on("connect_error", async (err) => {
      const code = err.message;

      if (code === "TOKEN_EXPIRED" || code === "UNAUTHORIZED") {
        if (authRetries >= 2) return showLoggedOut("Could not log in. Please login again.");
        authRetries++;

        statusEl.textContent = "Refreshing your login...";
        const data = await refreshAccessToken();
        if (socket !== s) return;

        if (!data) return showLoggedOut("Session ended. Please login again.");
        s.connect();
      } else if (code === "SESSION_ENDED") {
        showLoggedOut("Your session has ended. Please login again.");
      } else {
        statusEl.textContent = "Connection error: " + code;
      }
    });

    s.on("logged-out", (d) => {
      showLoggedOut(
        d.reason === "reuse"
          ? "Your session was ended for safety. Please login again."
          : "You were logged out."
      );
    });

    s.on("disconnect", async (reason) => {
      addLine("Disconnected (" + reason + ")");

      // the server closed us (for example, the token expired). Get a new
      // token and connect again.
      if (reason === "io server disconnect" && !stopReconnect) {
        const data = await refreshAccessToken();
        if (socket !== s) return;

        if (!data) return showLoggedOut("Session ended. Please login again.");
        s.connect();
      }
    });

    s.on("chat", (m) => addLine("[" + m.room + "] " + m.name + ": " + m.text));
  }

  // ---------- buttons ----------

  $("login").onclick = async () => {
    const name = $("loginName").value.trim();
    if (!name) return;

    try {
      const res = await postJson("/auth/login", { name });
      const data = await res.json();

      if (!res.ok) {
        statusEl.textContent = data.error || "Login failed.";
        return;
      }

      setToken(data);
      enterChat(data.user);
    } catch (err) {
      statusEl.textContent = "Login failed: " + err.message;
    }
  };

  $("logout").onclick = async () => {
    try {
      await postJson("/auth/logout");
    } catch (err) {
      // we still clear the screen below
    }
    showLoggedOut("You logged out.");
  };

  $("join").onclick = () => {
    const room = $("room").value.trim();
    if (room) joinRoom(room);
  };

  async function sendText(text) {
    try {
      const res = await request("chat", { text });
      infoEl.textContent = res.ok ? "" : explain(res);
      return res.ok;
    } catch (err) {
      infoEl.textContent = "Send failed: " + err.message;
      return false;
    }
  }

  $("send").onclick = async () => {
    const input = $("msg");
    const text = input.value.trim();
    if (!text) return;

    if (await sendText(text)) input.value = "";
  };

  // test 1: a message that tries to run a script
  $("btnXss").onclick = () => sendText('<img src=x onerror=alert("XSS")>');

  // test 2: an object where a string is expected (injection style)
  $("btnInject").onclick = async () => {
    try {
      const res = await request("chat", { text: { $gt: "" } });
      infoEl.textContent = res.ok ? "The server accepted it (this is a bug!)" : explain(res);
    } catch (err) {
      infoEl.textContent = "Send failed: " + err.message;
    }
  };

  // test 3: a room this user may not enter
  $("btnStaff").onclick = () => joinRoom("staff");

  // test 4: stop refreshing, so the token can expire
  $("btnPause").onclick = () => {
    autoRefresh = !autoRefresh;
    $("btnPause").textContent = autoRefresh ? "Pause auto-refresh" : "Resume auto-refresh";

    if (autoRefresh) doRefresh();
    else clearTimeout(refreshTimer);
  };

  // ---------- on page load: are we still logged in? ----------
  // The refresh cookie may still be valid. If there is none, the browser
  // console shows one expected 401 error.
  (async () => {
    const data = await refreshAccessToken();
    if (data) enterChat(data.user);
  })();
})();
```

---

## 7. What each defense does

| Defense | How it works |
|---|---|
| **Origin allowlist (`allowRequest`)** | A page on `evil.com` cannot open a socket to your server, even if the user's browser has cookies for your site. CORS alone wouldn't stop it, because browsers don't apply CORS to the WebSocket handshake |
| **Token in the `auth` payload** | Not in a cookie and not in the URL. A foreign site cannot read it, and it doesn't end up in logs |
| **Access token (60 s here)** | Short life, so a stolen one is nearly useless. It lives in page memory only |
| **Refresh token** | Random, kept in an `httpOnly` cookie with `SameSite=Strict` and `Path=/auth`. JavaScript can't read it, and the browser sends it only to `/auth/*`. Redis stores only its **hash** |
| **Rotation and reuse detection** | Every refresh gives a new secret. If an old secret comes back after the 10-second grace, the server assumes theft, kills the session and disconnects it |
| **Live sockets** | The server sets a timer from the token's `exp`. The client sends a new token over `auth:refresh` before it fires. If it doesn't, the server disconnects |
| **Session check at connect** | The middleware also asks Redis whether the session still exists, so a logged-out user can't connect with an unexpired token |
| **`sess:` and `user:` rooms** | `io.in("sess:" + sid).disconnectSockets(true)` closes every connection of a session on every server (the Redis adapter carries it) |
| **Validation** | Every event checks types, lengths and patterns. A text that is an object is rejected, so `{"$gt": ""}` never reaches a database query |
| **Room authorization** | `canJoin()` runs on `join` and again on every `chat`. The name always comes from the token |
| **Output safety** | Messages are shown with `textContent`, and the CSP blocks inline scripts, so even a missed bug can't run injected code |
| **CSRF on cookie endpoints** | Origin check, `SameSite=Strict`, and a JSON-only content type (a cross-site form can't send it) |
| **Generic errors** | `FORBIDDEN` for both "doesn't exist" and "not allowed", `UNAUTHORIZED` instead of details |

### Refresh script: three outcomes

| Presented secret | Result | Meaning |
|---|---|---|
| Current secret | `rotated` | New secret issued, old one becomes "previous" |
| Previous secret, within 10 s | `grace` | Another tab refreshed a moment ago; only an access token is given |
| Previous secret, after 10 s | `reuse` | Old secret replayed, possible theft; session revoked |
| Anything else | `invalid` | Rejected with 401 |

---

## 8. Run it

```bash
node server.js
```

You should see `Connected to Redis`, `Server running on http://localhost:3000` and the allowed origins. Open `http://localhost:3000` (**not** Live Server).

---

## 9. Tests

### Test A: login and chat
Log in as `abhi`, join `general`, and send a message. Watch the countdown: at about 45 seconds the page says `Token refreshed on the live connection.`, and the countdown restarts without any disconnect.

### Test B: XSS
Click **Send an XSS message**. The text appears as plain text in the list, and no alert pops up.

### Test C: injection
Click **Send an object as text**. The page says the server rejected it as invalid.

### Test D: room authorization
1. As `abhi`, click **Join the "staff" room**. It says you are not allowed
2. Click **LOGOUT**, log in as `admin`, and join `staff`. It works
3. Also try joining `private-abhi` as `abhi` (works) and as `admin` (refused)

### Test E: fake origin
Open a second terminal. The server must answer 403 to the second command (and block the first):

```powershell
curl.exe -i -H "Origin: http://evil.com" "http://localhost:3000/socket.io/?EIO=4&transport=polling"
curl.exe -i -X POST -H "Origin: http://evil.com" -H "Content-Type: application/json" -d x http://localhost:3000/auth/login
```

The server terminal prints `[SECURITY] blocked ...`. Now run the first command with `-H "Origin: http://localhost:3000"` instead, and you get a normal 200.

### Test F: expired token on a live connection
Log in, then click **Pause auto-refresh**. When the countdown reaches 0, the server disconnects you (`io server disconnect`). The page then refreshes the token by itself and reconnects, and `Connected as ...` appears again. For a faster test, set `ACCESS_TOKEN_SECONDS=20` in `.env` and restart.

### Test G: logout closes everything
Open two tabs in the same browser, log in once, and join a room in both. Click **LOGOUT** in one tab. The other tab says `You were logged out.`

### Test H: refresh token theft (optional)
1. Set `ACCESS_TOKEN_SECONDS=20`, restart, and log in
2. Press F12, then Application, then Cookies, and copy the value of `rt`
3. Wait for the page to refresh once, which rotates the cookie. Then wait another 15 seconds
4. Replay the old value (paste it in place of `OLDVALUE`):

```powershell
curl.exe -i -X POST -H "Content-Type: application/json" -H "Cookie: rt=OLDVALUE" -d x http://localhost:3000/auth/refresh
```

The answer is **401**, the server prints `[SECURITY] refresh token reuse`, and the page logs you out for safety.

**Two different users at once:** cookies are shared by all tabs of one browser, so use a normal window and an incognito window.

---

## 10. If something goes wrong

| Symptom | Cause / fix |
|---|---|
| Page shows `Connection error: xhr poll error` | The server isn't running, or you opened the page from another address (like Live Server) |
| `Forbidden` on everything | The page's address isn't in `ALLOWED_ORIGINS`. `localhost` and `127.0.0.1` are different origins, so open exactly `http://localhost:3000` |
| Edits to `app.js` or `index.html` don't show | The server reads them once at startup. Restart it |
| Logs you out right after login | Check that the clock on your computer is right, and that Redis connects (a failing Redis makes every session check fail) |

---

## 11. Honest limits (and what to add in production)

- **The demo login is not secure.** Anyone can become `admin`. Add a real password check (hashed with bcrypt or argon2) and load roles from your database
- Use **HTTPS and `wss://`**, and set `COOKIE_SECURE=true`. A `__Host-` cookie name adds more protection
- Add **Step 10's limits to socket events** (messages, joins, `auth:refresh`). This build rate-limits only the HTTP auth endpoints
- Behind nginx, `req.socket.remoteAddress` is nginx's address. Use the `X-Forwarded-For` handling from Step 10 for the real client IP
- **XSS is still the biggest risk.** The CSP and `textContent` lower it, but if a script ever runs on your page it can use your logged-in session, even though it can't read the `httpOnly` cookie
- Add **"logout everywhere"**: a list of sessions per user, so you can revoke them all after a password change
- Log security events to a real log system and alert on spikes of `[SECURITY]` lines
- Keep packages updated (`npm audit`), and **rotate `JWT_SECRET`** from time to time (a rotation plan accepts the old and new key for a short while)

---

## 12. Interview soundbites

- "I check the **`Origin` in `allowRequest`**, because CORS doesn't cover the WebSocket handshake."
- "The access token goes in the **`auth` payload, never the URL**, so a foreign site can't read it and it stays out of logs."
- "**Short access token in memory, rotating refresh token in an `httpOnly`, `SameSite=Strict` cookie**, and Redis stores only its hash."
- "**Rotation with reuse detection:** an old secret replayed after the grace window means theft, so I kill the session and disconnect it everywhere."
- "I made the rotation **one atomic Lua script**, so two tabs refreshing at once can't corrupt the session. A short grace window handles that race on purpose."
- "A live socket must not outlive its token: the server sets a timer from `exp`, and the client **refreshes over the open connection** or gets disconnected."
- "Every session joins a `sess:` room, so **one call disconnects all its sockets on every server** through the Redis adapter."
- "I validate **types, not just values**: a text that is an object gets rejected, so injection payloads never reach a query."
- "**Authorization is server-side and rechecked on every chat message**, because permissions can change after a join."
- "I return the **same `FORBIDDEN` error** for 'doesn't exist' and 'not allowed', so errors don't leak information."
- "**CSP with no inline scripts plus `textContent`** means even a missed bug can't run injected code."
- "Cookie endpoints get **three CSRF layers**: origin check, `SameSite=Strict`, and JSON-only content type."

> **Key idea:** check where the connection comes from, validate and authorize every event on the server, keep access tokens short and refreshable, and make every session revocable on every server.