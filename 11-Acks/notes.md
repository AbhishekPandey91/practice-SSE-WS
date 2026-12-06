# Acknowledgements, retries and duplicates

## What we have now

When you click Send, the browser fires the message and forgets about it:

```js
socket.emit("chat", { name, text });
```

It never finds out if the server **received** it, or if it was **saved**. The input box is cleared, and the user assumes it worked.

## When this goes wrong

- WiFi drops for a second right as the user clicks Send. The message is **lost**, and nobody is told
- The server receives the message, but the database save **fails**. The sender thinks it was sent
- The user is on a bad network and sees nothing for 10 seconds, with no idea what is happening

In a real chat app, a lost message is a serious bug.

## The solution part 1: acknowledgements (acks)

An **ack** is a reply to **one specific message**. Socket.IO has this built in, as a callback function:

```js
// browser: send, and wait for the server's reply
socket.emit("chat", data, (response) => {
  console.log(response); // { ok: true }
});

// server: reply when done
socket.on("chat", (data, callback) => {
  callback({ ok: true });
});
```

The server calls `callback` **after** the message is saved. So `ok: true` means "it is safely stored".

You can also add a **timeout**. If no reply arrives in time, you get an error:

```js
socket.timeout(5000).emit("chat", data, (err, response) => {
  if (err) {
    // no reply in 5 seconds
  }
});
```

## What the sender can now show

| State | Meaning |
|---|---|
| Sending... | Emitted, no reply yet |
| Sent ✓ | Server replied `ok: true` |
| Failed, tap to retry | Timeout or `ok: false` |

This is exactly what WhatsApp-style apps do with their clock and tick icons.

## The solution part 2: retries

If there is no ack, the browser can **send the same message again**. It is simple, but it creates a new problem.

## The new problem: duplicates

Follow this carefully:

1. Browser sends "hello"
2. Server **receives and saves** it
3. The server's ack gets **lost** on the way back (network glitch)
4. The browser sees no ack, so it **retries** and sends "hello" again
5. Server saves it **again**

Now "hello" appears **twice** in the chat, even though the user only sent it once.

The browser can't tell the difference between "the server never got it" and "the server got it, but I never heard back". So it has to retry in both cases.

## The solution part 3: a unique id per message (idempotency)

- The **browser** creates a unique id for each message **once**, before the first send (for example a UUID)
- Every retry of that message carries the **same id**
- The **server** keeps a **unique index** on that id in MongoDB
- If the same id arrives again, the server does **not** save it twice. It just replies `ok: true` again

An operation that gives the same result no matter how many times you repeat it is called **idempotent**.

## Delivery guarantees (good for interviews)

| Name | Meaning | Problem |
|---|---|---|
| At-most-once | Send once, never retry | Messages can be **lost** |
| At-least-once | Retry until acked | Messages can be **duplicated** |
| Exactly-once | Each message handled one time | Very hard in a network |

In practice, apps use **at-least-once delivery plus de-duplication by id**. The result behaves like exactly-once, and that is what we will build.

## The plan for the next step

1. The browser generates a `clientId` for each message
2. It sends with `socket.timeout(...)` and shows **Sending...**
3. On ack, it shows **Sent ✓**. On timeout, it **retries** a few times, then shows **Failed** with a retry button
4. The server saves the message with a **unique index** on `clientId`
5. If the id already exists, the server skips the save and replies `ok: true`

**Key idea:** an ack tells the sender the message was stored, retries cover lost acks, and a unique id per message stops those retries from creating duplicates.

---

# Part 3, Step 6: Build acks, retries and de-duplication

We'll build a chat where every message shows **Sending... → Sent ✓**, retries by itself when the ack is lost, and never creates duplicates. Every file is complete below.

## 1. Folder setup

Make a new folder `11-Acks` and run:

```
npm init -y
npm install socket.io mongoose dotenv
```

Final folder:

```
11-Acks
├── .env
├── index.html
├── package.json
└── server.js
```

## 2. `.env`

```
MONGO_URI=mongodb+srv://USER:PASSWORD@YOUR_CLUSTER.mongodb.net/chat?retryWrites=true&w=majority
SIMULATE_LOST_ACKS=false
```

Use the same MongoDB URL style as before (Atlas, or `mongodb://127.0.0.1:27017/chat` for local). `SIMULATE_LOST_ACKS` is a test switch that we'll turn on in a moment.

## 3. `server.js`

```js
require("dotenv").config();

const http = require("http");
const fs = require("fs");
const { Server } = require("socket.io");
const mongoose = require("mongoose");

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;

// test switch: save the message, but "lose" the ack half of the time
const SIMULATE_LOST_ACKS = process.env.SIMULATE_LOST_ACKS === "true";

if (!MONGO_URI) {
  console.error("MONGO_URI is missing. Add it to the .env file.");
  process.exit(1);
}

// --- the shape of one message ---
const messageSchema = new mongoose.Schema({
  clientId: { type: String, required: true, maxlength: 100 },
  room: { type: String, required: true, trim: true, maxlength: 50 },
  name: { type: String, default: "Anonymous", trim: true, maxlength: 30 },
  text: { type: String, required: true, trim: true, maxlength: 1000 },
  createdAt: { type: Date, default: Date.now },
});

// the same clientId can never be saved twice in the same room
messageSchema.index({ room: 1, clientId: 1 }, { unique: true });

// a separate collection name, so it never clashes with older experiments
const Message = mongoose.model("AckMessage", messageSchema, "ack_messages");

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

  socket.on("join", (room) => {
    if (typeof room !== "string" || !room.trim()) return;
    room = room.trim().slice(0, 50);

    if (socket.room) socket.leave(socket.room);
    socket.join(room);
    socket.room = room;
    console.log("Joined room:", room);
  });

  // "callback" is the ack function sent by the browser
  socket.on("chat", async (data, callback) => {
    const reply = typeof callback === "function" ? callback : () => {};

    try {
      if (!socket.room) {
        return reply({ ok: false, error: "NO_ROOM" });
      }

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

      // 1. try to save
      let saved;
      let isNew = true;

      try {
        saved = await Message.create({
          clientId: data.clientId,
          room: socket.room,
          name: typeof data.name === "string" ? data.name : "Anonymous",
          text: data.text,
        });
      } catch (err) {
        if (err.code === 11000) {
          // duplicate key: we already saved this exact message before
          isNew = false;
          console.log("Duplicate ignored:", data.clientId);
        } else {
          throw err;
        }
      }

      // 2. broadcast ONLY if it is new (a retry must not show twice)
      if (isNew) {
        io.to(socket.room).emit("chat", {
          clientId: saved.clientId,
          name: saved.name,
          text: saved.text,
          createdAt: saved.createdAt,
        });
      }

      // test switch: pretend the ack got lost on the way back
      if (SIMULATE_LOST_ACKS && Math.random() < 0.5) {
        console.log("(simulating a lost ack for " + data.clientId + ")");
        return;
      }

      // 3. tell the sender: it is safely stored
      reply({ ok: true });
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

    // make sure the unique index exists BEFORE accepting messages
    await Message.init();

    server.listen(PORT, () => {
      console.log("Server running on http://localhost:" + PORT);
      if (SIMULATE_LOST_ACKS) console.log("Lost-ack simulation is ON");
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
  <title>Acks, Retries and Duplicates</title>
</head>
<body>
  <h1>Acks, Retries and Duplicates</h1>
  <p id="status">Connecting...</p>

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

    const MAX_ATTEMPTS = 3;   // how many times we try one message
    const ACK_TIMEOUT = 3000; // wait this long for the ack (milliseconds)

    const list = document.getElementById("list");
    const status = document.getElementById("status");

    let currentRoom = null;

    // my own messages that are waiting for an ack: clientId -> item
    const pending = new Map();

    // a unique id, made ONCE per message
    function newId() {
      if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
      return Date.now() + "-" + Math.random().toString(16).slice(2);
    }

    // update the small status text next to my message
    function setStatus(clientId, state, attempt) {
      const item = pending.get(clientId);
      if (!item) return;

      item.retryBtn.style.display = "none";

      if (state === "sending") {
        item.statusEl.textContent = "Sending...";
      } else if (state === "retrying") {
        item.statusEl.textContent =
          "No reply, retrying (" + attempt + "/" + MAX_ATTEMPTS + ")...";
      } else if (state === "sent") {
        item.statusEl.textContent = "Sent ✓";
      } else if (state === "failed") {
        item.statusEl.textContent = "Failed ✗ ";
        item.retryBtn.style.display = "inline";
      }
    }

    // send one message, and retry when no ack arrives
    function trySend(clientId, attempt) {
      const item = pending.get(clientId);
      if (!item || item.done) return;

      setStatus(clientId, attempt === 1 ? "sending" : "retrying", attempt);

      // the SAME payload (same clientId) is used on every retry
      socket.timeout(ACK_TIMEOUT).emit("chat", item.payload, (err, res) => {
        if (item.done) return;

        // 1. no reply in time: try again, or give up
        if (err) {
          if (attempt < MAX_ATTEMPTS) {
            trySend(clientId, attempt + 1);
          } else {
            setStatus(clientId, "failed");
          }
          return;
        }

        // 2. the server is not ready yet (room not rejoined): try again soon
        if (res && res.error === "NO_ROOM" && attempt < MAX_ATTEMPTS) {
          setTimeout(() => trySend(clientId, attempt + 1), 1000);
          return;
        }

        // 3. stored
        if (res && res.ok) {
          item.done = true;
          setStatus(clientId, "sent");
          return;
        }

        // 4. the server said no
        setStatus(clientId, "failed");
      });
    }

    // show my own message at once, then send it
    function sendMessage(name, text) {
      const payload = { clientId: newId(), name, text };

      const li = document.createElement("li");
      const textEl = document.createElement("span");
      const statusEl = document.createElement("small");
      const retryBtn = document.createElement("button");

      textEl.textContent = "[you] " + name + ": " + text + "  ";
      retryBtn.textContent = "Retry";
      retryBtn.style.display = "none";

      li.append(textEl, statusEl, retryBtn);
      list.appendChild(li);

      const item = { payload, statusEl, retryBtn, done: false };
      pending.set(payload.clientId, item);

      // manual retry after "Failed": same clientId, so no duplicate
      retryBtn.onclick = () => {
        item.done = false;
        trySend(payload.clientId, 1);
      };

      trySend(payload.clientId, 1);
    }

    socket.on("connect", () => {
      status.textContent = "Connected!";
      // after a reconnect the server forgot our room, so join again
      if (currentRoom) {
        socket.emit("join", currentRoom);
      }
    });

    socket.on("disconnect", () => {
      status.textContent = "Disconnected. Reconnecting...";
    });

    // a message from the room
    socket.on("chat", (msg) => {
      // my own message is already on screen, so skip it
      if (pending.has(msg.clientId)) return;

      const li = document.createElement("li");
      li.textContent = msg.name + ": " + msg.text;
      list.appendChild(li);
    });

    document.getElementById("join").onclick = () => {
      const room = document.getElementById("room").value.trim();
      if (!room) return;

      currentRoom = room;
      socket.emit("join", room);
      status.textContent = "In room: " + room;
    };

    document.getElementById("send").onclick = () => {
      if (!currentRoom) {
        status.textContent = "Join a room first.";
        return;
      }

      const name = document.getElementById("name").value || "Anonymous";
      const text = document.getElementById("msg").value.trim();
      if (!text) return;

      sendMessage(name, text);
      document.getElementById("msg").value = "";
    };
  </script>
</body>
</html>
```

## What is new in this step

- **`socket.timeout(3000).emit(event, data, callback)`**: sends the message and waits for the ack. If nothing comes back in 3 seconds, the callback receives `err`
- **The server's `callback`** is the ack. We call it only **after** the message is saved
- **`clientId`**: created once in the browser with `crypto.randomUUID()`, and reused on every retry
- **The unique index** on `{ room, clientId }`: MongoDB refuses to store the same message twice. The error code `11000` means "duplicate key"
- **`isNew`**: a retry that hits a duplicate is **not broadcast again**, so nobody sees it twice. The server still replies `ok: true`, so the sender stops retrying
- **`await Message.init()`**: waits until the unique index is built. Without it, the first few messages could slip in before the index exists
- **A separate collection `ack_messages`**: your earlier `messages` collection has no `clientId`, so adding a unique index to it would fail
- **Optimistic display**: your own message appears immediately with its status, and the broadcast copy of your own message is skipped (`pending.has(...)`)
- **`NO_ROOM` handling**: after a reconnect, the server forgets your room for a moment, so the client waits a second and tries again

Socket.IO 4.6 and newer also has a built-in `retries` option for the same idea. We wrote it by hand here, so you can see each piece.

## 5. Run it

```
node server.js
```

You should see `Connected to MongoDB` and `Server running on http://localhost:3000`. Open **http://localhost:3000**, not Live Server.

## 6. Test A: the normal case

1. Open two tabs and join the same room in both
2. Send a message from tab 1
3. It shows `Sending...` and then `Sent ✓` within a moment. Tab 2 receives it once

## 7. Test B: lost acks, with no duplicates

1. Stop the server with `Ctrl + C`
2. In `.env`, change the last line to `SIMULATE_LOST_ACKS=true`
3. Start it again with `node server.js`. It prints `Lost-ack simulation is ON`
4. Send about 6 messages from tab 1

Watch both places:

- **Tab 1**: some messages show `No reply, retrying (2/3)...` and then end with `Sent ✓`. Rarely, all 3 acks are lost and you get `Failed ✗` with a Retry button
- **Server terminal**: you see `(simulating a lost ack...)` and then `Duplicate ignored: ...` for the retries
- **Tab 2**: each message appears **exactly once**, even when the sender retried
- **Database**: one document per message, with no duplicates

That is the whole idea working: the retry fixed the lost ack, and the unique id stopped the duplicate.

## 8. Test C: the server is offline

1. Set `SIMULATE_LOST_ACKS=false` again and restart the server
2. In tab 1 join a room, then stop the server with `Ctrl + C`
3. Send a message. It goes through `Sending...`, then `retrying`, and ends in `Failed ✗` with a Retry button
4. Start the server again, wait for the page to say `Connected!`, and click **Retry**. It now shows `Sent ✓`

## If something goes wrong

- **`Could not start: ...` mentions an index or `E11000`**: you pointed this at a collection that already has data without `clientId`. Our code uses `ack_messages`, so check you didn't change the collection name
- **Every message shows `Failed ✗`**: look at the server terminal for the error. A wrong `MONGO_URI` is the usual cause
- **`socket.timeout is not a function`**: your Socket.IO is older than 4.4. Run `npm install socket.io@latest`

## Know the limits

- Anyone can send any `clientId`, so in a real app you would also include the **user id** in the unique index, so users can't block each other's messages
- The sender's retries only survive while the page stays open. Real apps also keep unsent messages in `localStorage` or IndexedDB, so a refresh doesn't lose them

**Key idea:** the ack says "stored", a timeout triggers a retry with the **same** `clientId`, and the unique index makes a repeated message harmless.