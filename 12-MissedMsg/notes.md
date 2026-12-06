# Reconnecting with missed messages

# Step 7: Reconnecting with missed messages (the problem)

## What we have now

Your apps already **reconnect** by themselves (SSE and Socket.IO do it automatically, and you wrote it for plain `ws`). But reconnecting is only half the job.

## The problem: the gap

Follow this timeline:

1. Rahul is in room `cricket` and sees messages 1, 2, 3
2. His phone loses signal for 30 seconds
3. During that time, messages 4, 5 and 6 are sent to the room
4. His phone reconnects
5. He receives message 7 and later ones

**Messages 4, 5 and 6 are missing.** The server sent them while Rahul was offline, and a normal broadcast does not store anything for people who are not connected.

The screen looks fine. Rahul has no idea that he missed something.

## The solution: remember where you stopped, and ask for the rest

The idea is always the same:

1. Each message has an **order marker** (a number or id)
2. The client remembers the **last marker it saw**
3. After reconnecting, the client says: "my last one was 3, send me everything after that"

There are three common ways to do this.

## Way 1: SSE has it built in (`Last-Event-ID`)

When the server sends an SSE message, it can add an `id:` line:

```
id: 42
data: Score is now 120/3

```

If the connection drops, the browser's `EventSource` reconnects by itself and sends a header:

```
Last-Event-ID: 42
```

The server reads that header and resends everything **after** 42. You write the resend part, but the browser does the remembering for you.

Two related SSE lines:

- `retry: 5000` tells the browser how many milliseconds to wait before reconnecting
- A comment line like `: keep-alive` (starting with a colon) is ignored by the browser, and keeps proxies from closing a quiet connection

## Way 2: Socket.IO "connection state recovery"

Socket.IO can recover short disconnections for you. You turn it on with one option on the server:

```js
const io = new Server(server, {
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000, // remember up to 2 minutes
  },
});
```

When a client reconnects within that time, it gets the **same** socket id, its **rooms are restored**, and the **missed events are replayed**. On the client, `socket.recovered` is `true` when this worked.

The limits matter:

| Limit | Meaning |
|---|---|
| Short outages only | After the time window, nothing is recovered |
| Lost on server restart | With the default setup, the memory is in the server process |
| Not every adapter | It works with the default in-memory adapter, but not with the pub/sub Redis adapter you used in Part 2. A different Redis adapter (Redis Streams) supports it |
| Not a guarantee | The docs say to treat it as a **help**, not a promise |

So it is good for quick WiFi drops, and not enough by itself for a serious app.

## Way 3: Catch up from the database (the reliable way)

You already save every message in MongoDB (Part 3, Step 4). So the database is the **source of truth**, and the live connection is just a fast delivery path.

The flow:

1. The client remembers the **last message it saw** (its `createdAt`, or its id)
2. On every reconnect, after rejoining the room, the client asks: "give me messages in this room **after** this one"
3. The server queries MongoDB and sends them
4. The client adds them to the screen in order

It works after a server restart, after a long offline time, and even on a different server behind a load balancer. This is how real chat apps are built.

## The tricky part: duplicates and ordering

While the client is fetching missed messages, **new live messages** keep arriving. So the same message can come twice: once from the live broadcast, once from the catch-up query. Two rules fix this:

- Every message has a **unique id**. The client keeps the ids it has shown and **skips repeats**
- The client inserts messages in **order**, by time, instead of just adding to the bottom

You already have unique ids from Part 3, Step 6 (`clientId`), so this fits together.

## A note on timestamps as markers

`createdAt` is simple, but two messages can share the same millisecond, and a message can be saved slightly out of order. For the lesson we'll use `createdAt` plus the unique id check. Big apps use a **sequence number per room**, which gives each message the next number (1, 2, 3...). Then "give me everything after 3" is exact.

## Which way to use

| Situation | Choose |
|---|---|
| Live feed over SSE | `id:` and `Last-Event-ID` |
| Quick fix for short drops in Socket.IO | `connectionStateRecovery` |
| Chat or anything where lost messages matter | **Catch up from the database**, optionally with recovery on top |

## The plan for the next step

We'll build a Socket.IO chat that:

1. Has `connectionStateRecovery` turned on, and shows when `socket.recovered` is true
2. Remembers the last message it saw
3. Asks the server for missed messages after every reconnect (the reliable way)
4. Skips duplicates by id and keeps the list in time order
5. Lets you **test it** by switching the page offline and sending messages from another tab

**Key idea:** reconnecting is not enough. The client must remember its last message and ask for everything after it, and the database is what makes that reliable.

---

# Part 3, Step 8: Build "reconnect without missing messages" (the production way)

We build only the reliable version: **the database is the source of truth, and the client catches up after every reconnect.** We skip `connectionStateRecovery` on purpose, because it only helps with short drops and lives in server memory.

Every file is complete below.

## 1. Folder setup

Make a new folder `12-MissedMessages` and run:

```
npm init -y
npm install socket.io mongoose dotenv
```

Final folder:

```
12-MissedMessages
├── .env
├── index.html
├── package.json
└── server.js
```

## 2. `.env`

```
MONGO_URI=mongodb+srv://USER:PASSWORD@YOUR_CLUSTER.mongodb.net/chat?retryWrites=true&w=majority
```

Use your own MongoDB URL (Atlas, or `mongodb://127.0.0.1:27017/chat` for local).

## 3. `server.js`

```js
require("dotenv").config();

const http = require("http");
const fs = require("fs");
const { Server } = require("socket.io");
const mongoose = require("mongoose");

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;

const PAGE_SIZE = 50;      // messages sent when you first join a room
const CATCHUP_LIMIT = 100; // messages sent per catch-up request

if (!MONGO_URI) {
  console.error("MONGO_URI is missing. Add it to the .env file.");
  process.exit(1);
}

// --- message: every message gets a number (seq) that grows by 1 per room ---
const messageSchema = new mongoose.Schema({
  room: { type: String, required: true, maxlength: 50 },
  seq: { type: Number, required: true },
  clientId: { type: String, required: true, maxlength: 100 },
  name: { type: String, default: "Anonymous", trim: true, maxlength: 30 },
  text: { type: String, required: true, trim: true, maxlength: 1000 },
  createdAt: { type: Date, default: Date.now },
});

// 1. one seq number per room, never twice (also makes "after seq N" fast)
messageSchema.index({ room: 1, seq: 1 }, { unique: true });
// 2. one clientId per room, never twice (stops duplicates from retries)
messageSchema.index({ room: 1, clientId: 1 }, { unique: true });

const Message = mongoose.model("SyncMessage", messageSchema, "sync_messages");

// --- counter: remembers the last seq number used in each room ---
const counterSchema = new mongoose.Schema({
  _id: { type: String },
  seq: { type: Number, default: 0 },
});
const Counter = mongoose.model("SyncCounter", counterSchema, "sync_counters");

// what we send to browsers
function toClient(m) {
  return {
    seq: m.seq,
    clientId: m.clientId,
    name: m.name,
    text: m.text,
    createdAt: m.createdAt,
  };
}

// --- HTTP server, only to serve our page ---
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
  console.log("A client connected:", socket.id);

  // STEP 1 of every (re)connect: join the room so live messages start flowing
  socket.on("join", (room, callback) => {
    const reply = typeof callback === "function" ? callback : () => {};

    if (typeof room !== "string" || !room.trim()) {
      return reply({ ok: false, error: "Invalid room" });
    }
    room = room.trim().slice(0, 50);

    if (socket.room) socket.leave(socket.room);
    socket.join(room);
    socket.room = room;

    console.log("Joined room:", room);
    reply({ ok: true });
  });

  // STEP 2: read the messages from the database
  // afterSeq = null  -> first visit: send the latest messages
  // afterSeq = 12    -> reconnect: send everything after message 12
  socket.on("sync", async (data, callback) => {
    const reply = typeof callback === "function" ? callback : () => {};

    try {
      if (!socket.room) return reply({ ok: false, error: "NO_ROOM" });

      const afterSeq =
        data && Number.isInteger(data.afterSeq) && data.afterSeq >= 0
          ? data.afterSeq
          : null;

      let docs;
      let hasMore = false;

      if (afterSeq === null) {
        docs = await Message.find({ room: socket.room })
          .sort({ seq: -1 })
          .limit(PAGE_SIZE)
          .lean();
        docs.reverse(); // oldest first
      } else {
        docs = await Message.find({ room: socket.room, seq: { $gt: afterSeq } })
          .sort({ seq: 1 })
          .limit(CATCHUP_LIMIT + 1) // one extra tells us there is more
          .lean();

        hasMore = docs.length > CATCHUP_LIMIT;
        docs = docs.slice(0, CATCHUP_LIMIT);
      }

      console.log(
        "[sync] room=" + socket.room + " after=" + afterSeq +
        " returned=" + docs.length + " hasMore=" + hasMore
      );

      reply({ ok: true, messages: docs.map(toClient), hasMore });
    } catch (err) {
      console.log("sync error:", err.message);
      reply({ ok: false, error: "Could not load messages." });
    }
  });

  // a new chat message: save it, give it a seq number, broadcast it
  socket.on("chat", async (data, callback) => {
    const reply = typeof callback === "function" ? callback : () => {};

    try {
      if (!socket.room) return reply({ ok: false, error: "NO_ROOM" });

      if (
        !data ||
        typeof data.text !== "string" ||
        !data.text.trim() ||
        typeof data.clientId !== "string" ||
        !data.clientId ||
        data.clientId.length > 100
      ) {
        return reply({ ok: false, error: "Invalid message" });
      }

      const room = socket.room;

      // a retry of a message we already stored: just confirm it
      const existing = await Message.findOne({
        room,
        clientId: data.clientId,
      }).lean();
      if (existing) return reply({ ok: true, seq: existing.seq });

      // get the next seq number for this room (atomic, safe with many users)
      const counter = await Counter.findOneAndUpdate(
        { _id: room },
        { $inc: { seq: 1 } },
        { upsert: true, new: true }
      );

      let saved;
      try {
        saved = await Message.create({
          room,
          seq: counter.seq,
          clientId: data.clientId,
          name: typeof data.name === "string" ? data.name : "Anonymous",
          text: data.text,
        });
      } catch (err) {
        if (err.code === 11000) {
          // two retries arrived at the same moment: the other one won
          const winner = await Message.findOne({
            room,
            clientId: data.clientId,
          }).lean();
          return reply({ ok: true, seq: winner ? winner.seq : undefined });
        }
        throw err;
      }

      // save first, then broadcast
      io.to(room).emit("chat", toClient(saved));
      reply({ ok: true, seq: saved.seq });
    } catch (err) {
      console.log("chat error:", err.message);
      reply({ ok: false, error: "Could not save your message." });
    }
  });

  socket.on("disconnect", () => {
    console.log("Client disconnected");
  });
});

// connect to MongoDB, build the indexes, then start the server
mongoose
  .connect(MONGO_URI)
  .then(async () => {
    console.log("Connected to MongoDB");
    await Message.init(); // wait until the unique indexes exist

    server.listen(PORT, () => {
      console.log("Server running on http://localhost:" + PORT);
    });
  })
  .catch((err) => {
    console.error("Could not start:", err.message);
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
  <title>Reconnect Without Missing Messages</title>
</head>
<body>
  <h1>Reconnect Without Missing Messages</h1>
  <p id="status">Connecting...</p>
  <p id="info"></p>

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

    const REQUEST_TIMEOUT = 5000; // wait for join/sync replies
    const ACK_TIMEOUT = 4000;     // wait for a send confirmation
    const MAX_ATTEMPTS = 3;       // tries per message

    const statusEl = document.getElementById("status");
    const infoEl = document.getElementById("info");
    const listEl = document.getElementById("list");

    let currentRoom = null;
    let messages = new Map(); // seq -> message (the same seq can never repeat)
    let lastSeq = 0;          // highest seq we have seen in this room
    let syncToken = 0;        // lets us cancel an old sync

    function wait(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function newId() {
      if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
      return Date.now() + "-" + Math.random().toString(16).slice(2);
    }

    // send an event and wait for the server's reply (or time out)
    function request(event, payload, timeout) {
      return new Promise((resolve, reject) => {
        socket.timeout(timeout).emit(event, payload, (err, res) => {
          if (err) reject(err);
          else resolve(res);
        });
      });
    }

    // draw the list, always sorted by seq (the real order)
    function render() {
      const sorted = [...messages.values()].sort((a, b) => a.seq - b.seq);
      listEl.innerHTML = "";

      for (const m of sorted) {
        const li = document.createElement("li");
        const time = new Date(m.createdAt).toLocaleTimeString();
        li.textContent = "#" + m.seq + " [" + time + "] " + m.name + ": " + m.text;
        listEl.appendChild(li);
      }
    }

    // add one message, skipping repeats. Returns true if it was new.
    function addMessage(m) {
      if (messages.has(m.seq)) return false;

      messages.set(m.seq, m);
      if (m.seq > lastSeq) lastSeq = m.seq;
      return true;
    }

    // join the room, then catch up from the database
    async function enterRoom(room, isRejoin) {
      const token = ++syncToken;
      infoEl.textContent = isRejoin ? "Catching up..." : "Joining...";

      try {
        // 1. join first, so live messages start arriving right away
        const joined = await request("join", room, REQUEST_TIMEOUT);
        if (token !== syncToken) return;
        if (!joined.ok) throw new Error(joined.error);

        // 2. read from the database. First visit: latest messages.
        //    Reconnect: everything after the last message we saw.
        let cursor = isRejoin && lastSeq > 0 ? lastSeq : null;
        let recovered = 0;

        while (true) {
          const res = await request("sync", { afterSeq: cursor }, REQUEST_TIMEOUT);
          if (token !== syncToken) return;
          if (!res.ok) throw new Error(res.error);

          for (const m of res.messages) {
            if (addMessage(m)) recovered++;
          }
          render();

          // more pages waiting? ask again, from the last one we got
          if (!res.hasMore || res.messages.length === 0) break;
          cursor = res.messages[res.messages.length - 1].seq;
        }

        infoEl.textContent = isRejoin
          ? "Up to date. Recovered " + recovered + " missed message(s)."
          : "In room: " + room;
      } catch (err) {
        if (token !== syncToken) return;

        infoEl.textContent = "Could not sync (" + err.message + "). Retrying...";
        setTimeout(() => {
          if (token === syncToken && socket.connected) enterRoom(room, true);
        }, 3000);
      }
    }

    // send one message, retrying with the SAME clientId
    async function sendMessage(name, text) {
      const payload = { clientId: newId(), name, text };

      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          const res = await request("chat", payload, ACK_TIMEOUT);
          if (res && res.ok) return true;

          if (res && res.error === "NO_ROOM") {
            await wait(1000); // still rejoining, try again
            continue;
          }
          break; // the server said no
        } catch (err) {
          // no reply in time: loop and try again (same clientId = no duplicate)
        }
      }

      infoEl.textContent = "Message could not be sent: " + text;
      return false;
    }

    socket.on("connect", () => {
      statusEl.textContent = "Connected!";
      // the server forgot our room, so join again and catch up
      if (currentRoom) enterRoom(currentRoom, true);
    });

    socket.on("disconnect", () => {
      statusEl.textContent = "Disconnected. Reconnecting...";
    });

    // a live message from the room
    socket.on("chat", (m) => {
      if (addMessage(m)) render();
    });

    document.getElementById("join").onclick = () => {
      const room = document.getElementById("room").value.trim();
      if (!room) return;

      // a new room: start with a clean screen
      currentRoom = room;
      messages = new Map();
      lastSeq = 0;
      render();

      enterRoom(room, false);
    };

    document.getElementById("send").onclick = () => {
      if (!currentRoom) {
        infoEl.textContent = "Join a room first.";
        return;
      }

      const name = document.getElementById("name").value || "Anonymous";
      const input = document.getElementById("msg");
      const text = input.value.trim();
      if (!text) return;

      input.value = "";
      sendMessage(name, text);
    };
  </script>
</body>
</html>
```

## What makes this production-grade

- **The database decides the order.** Every message gets a `seq` number that grows by 1 per room. The counter update (`$inc`) is atomic, so even two servers can't give out the same number
- **The client remembers one thing: `lastSeq`.** After a reconnect it asks "give me everything after `lastSeq`". It doesn't matter if the outage was 2 seconds or 2 hours, or if the server restarted
- **Join first, then read.** The server joins the room **before** the client reads from the database, so nothing can fall into a gap between the two
- **Dedupe by `seq`.** During catch-up, the same message can arrive twice (once live, once from the database). `messages` is a `Map` keyed by `seq`, so a repeat just does nothing
- **Sorted render.** The list is always drawn in `seq` order, so a late message still lands in the right place
- **Paged catch-up.** If the client missed a lot, the server sends `CATCHUP_LIMIT` at a time and says `hasMore`. The client loops until done. `hasMore` is found by asking for one extra row
- **Own cursor during catch-up.** The loop uses its own `cursor`, not `lastSeq`. Live messages move `lastSeq` forward while catch-up runs, and using it would skip the middle
- **`syncToken`.** If the user switches rooms or reconnects again mid-sync, the old sync stops itself
- **Safe sending.** The same `clientId` is used on every retry, and two unique indexes (`seq` and `clientId`) make repeats harmless. A message buffered during a disconnect plus a retry cannot create a duplicate
- **No HTML injection.** Messages are shown with `textContent`, never `innerHTML`

## 5. Run it

```
node server.js
```

You should see `Connected to MongoDB` and `Server running on http://localhost:3000`. Open **http://localhost:3000** (not Live Server).

## 6. Test A: normal chat

Open two tabs, join the same room, and send a few messages. Both tabs show them with numbers like `#1`, `#2`.

## 7. Test B: missed messages come back

1. In **tab 1**, press `F12` → **Console**, and run: `socket.disconnect()`
2. In **tab 2**, send 3 messages. Tab 1 shows nothing new
3. In **tab 1**, run: `socket.connect()`

Tab 1 reconnects, rejoins, and the three messages appear in the right order. The page says `Up to date. Recovered 3 missed message(s).`

(We use the console because Chrome's "Offline" checkbox can take about 45 seconds to be noticed by Socket.IO's heartbeat.)

## 8. Test C: a big gap, in pages

1. In `server.js`, change `CATCHUP_LIMIT = 100` to `3`, then restart the server and rejoin in both tabs
2. In tab 1 run `socket.disconnect()`
3. Send **8** messages from tab 2
4. In tab 1 run `socket.connect()`

All 8 appear. In the server terminal you'll see three `[sync]` lines (3, 3 and 2 messages, with `hasMore=true`, `true`, `false`). Change `CATCHUP_LIMIT` back to `100` afterwards.

## 9. Test D: server restart

1. Stop the server with `Ctrl + C` and start it again
2. Both tabs reconnect by themselves and rejoin
3. Send a message. It works, and the old messages are still there

## If something goes wrong

- **`Could not start: ...` mentions an index error**: this uses new collections (`sync_messages` and `sync_counters`), so check you haven't changed the names to an old collection
- **After `socket.connect()` nothing is recovered**: you must `socket.disconnect()` in the same tab where you later run `connect()`, and the tab must already be in a room
- **Everything shows `#1` twice**: you opened the page from Live Server instead of `localhost:3000`

## Known limits

- **More than one server**: the catch-up part already works across servers because it reads from MongoDB. For the **live** part, add the Redis adapter from Part 2 so a broadcast reaches users on other servers
- **A tiny race**: if two messages are saved at almost the same moment, #6 can be broadcast just before #5. Both still reach the screen and sort correctly. The only risk is a client that disconnects in that exact moment. Big systems close this by making the cursor "highest number with no gaps below it". For a learning project this is fine
- **Very old messages**: after a very long absence, a real app often just reloads the latest page instead of replaying thousands of messages

**Key idea:** every message has a per-room `seq`, the client keeps its `lastSeq`, and after every reconnect it joins first, then pulls everything after `lastSeq` from the database, skipping repeats.