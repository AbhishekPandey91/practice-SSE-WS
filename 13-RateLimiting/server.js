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