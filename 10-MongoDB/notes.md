# Saving messages in a database (MongoDB)

## What we have now

Your chat messages live only in the **browser page** and in **server memory** for a moment. This causes real problems:

- Refresh the page and **all messages disappear**
- Restart the server and the chat is **gone**
- A user who joins a room late sees **nothing** from before

A real chat app must remember messages.

## The solution: save every message in a database

We store each message when it arrives. When someone joins a room, we **load the old messages** and send them to that user.

We'll use **MongoDB**, because messages are naturally small documents, and it works well with JavaScript objects.

## A few words you will see

- **Document**: one record, like a JavaScript object. One message = one document
- **Collection**: a group of documents, like a table. We'll have a `messages` collection
- **Mongoose**: a Node.js library that talks to MongoDB and lets you describe the shape of a document (a **schema**)

## What one message looks like

```js
{
  room: "cricket",
  name: "Abhishek",
  text: "hello",
  createdAt: 2026-12-06T10:30:00.000Z
}
```

## The two flows

**Sending a message:**

1. Browser sends `chat`
2. Server **saves** it in MongoDB
3. Server **broadcasts** it to the room

**Joining a room:**

1. Browser sends `join`
2. Server asks MongoDB: "last 50 messages of this room"
3. Server sends them **only to that one user** (not the whole room), as a `history` event
4. The page shows them above the live messages

## Design choices to know

| Choice | Why |
|---|---|
| Save **before** broadcasting | What users see is exactly what is stored. If saving fails, nobody sees a message that will vanish later |
| Load only the **last 50** | Loading thousands at once would be slow. Older messages load on demand (pagination) |
| Add an **index** on `room` and `createdAt` | Without it, MongoDB scans every message to find one room's messages. With it, the lookup is fast |
| Use `createdAt` from the **server** | Browser clocks can be wrong or faked |

## Pagination in one line

To load older messages, ask for messages in that room with `createdAt` **older than** the oldest message you already have, newest first, limit 50. This is called cursor-based pagination, and it stays fast even with millions of messages.

## Where MongoDB runs

- **MongoDB Atlas** (cloud, free tier): works like Upstash, you get a connection URL
- **Local MongoDB** on your computer: URL is `mongodb://127.0.0.1:27017/chat`

Either way, your code only needs one connection string.

## Two things to remember

- Database calls are **async**, so the message handler uses `async`/`await` and needs a `try/catch`, so one failed save doesn't crash the server
- The connection string holds a password, so it goes in `.env`, never in the code

**Key idea:** save each message before broadcasting it, and send the last 50 to a user when they join a room.

---

# Part 3, Step 4: Build chat with MongoDB (save, history, load older)

We'll build a Socket.IO chat that saves every message, sends the last messages when you join a room, and has a "Load older messages" button. It runs on one server, so we don't need Redis here. Every file is complete below.

## 1. Folder setup

Make a new folder `10-MongoDB` and run:

```
npm init -y
npm install socket.io mongoose dotenv
```

Final folder:

```
10-MongoDB
├── .env
├── index.html
├── package.json
└── server.js
```

## 2. Get a MongoDB connection string

Pick one:

- **MongoDB Atlas (cloud, free tier)**: create a cluster, add a database user, under **Network Access** allow your IP, then click **Connect → Drivers** and copy the `mongodb+srv://...` URL. Put the database name `chat` before the `?`, like `...mongodb.net/chat?retryWrites=true&w=majority`
- **Local MongoDB**: if it is installed, use `mongodb://127.0.0.1:27017/chat`

## 3. `.env`

```
MONGO_URI=mongodb+srv://USER:PASSWORD@YOUR_CLUSTER.mongodb.net/chat?retryWrites=true&w=majority
```

Paste your own URL. If your password has special characters like `@` or `#`, they must be URL-encoded.

## 4. `server.js`

```js
require("dotenv").config();

const http = require("http");
const fs = require("fs");
const { Server } = require("socket.io");
const mongoose = require("mongoose");

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;
const PAGE_SIZE = 50; // how many messages to load at a time

if (!MONGO_URI) {
  console.error("MONGO_URI is missing. Add it to the .env file.");
  process.exit(1);
}

// --- the shape of one message ---
const messageSchema = new mongoose.Schema({
  room: { type: String, required: true, trim: true, maxlength: 50 },
  name: { type: String, default: "Anonymous", trim: true, maxlength: 30 },
  text: { type: String, required: true, trim: true, maxlength: 1000 },
  createdAt: { type: Date, default: Date.now },
});

// index: makes "messages of one room, newest first" fast
messageSchema.index({ room: 1, createdAt: -1 });

const Message = mongoose.model("Message", messageSchema);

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

// get one page of messages for a room, oldest first
// "before" is optional: only messages older than that date
async function getMessages(room, before) {
  const filter = { room };
  if (before) filter.createdAt = { $lt: before };

  // ask for one extra, to know if there are even older messages
  const found = await Message.find(filter)
    .sort({ createdAt: -1 })
    .limit(PAGE_SIZE + 1)
    .lean();

  const hasMore = found.length > PAGE_SIZE;
  const page = found.slice(0, PAGE_SIZE).reverse(); // oldest first for display

  return {
    hasMore,
    messages: page.map((m) => ({
      name: m.name,
      text: m.text,
      createdAt: m.createdAt,
    })),
  };
}

io.on("connection", (socket) => {
  console.log("A client connected:", socket.id);

  socket.on("join", async (room) => {
    try {
      if (typeof room !== "string" || !room.trim()) return;
      room = room.trim().slice(0, 50);

      if (socket.room) socket.leave(socket.room);
      socket.join(room);
      socket.room = room;

      // send the latest messages to THIS user only
      const data = await getMessages(room);
      socket.emit("history", data);
    } catch (err) {
      console.log("join error:", err.message);
    }
  });

  socket.on("load-older", async (before) => {
    try {
      if (!socket.room) return;

      const date = new Date(before);
      if (isNaN(date.getTime())) return;

      const data = await getMessages(socket.room, date);
      socket.emit("older", data);
    } catch (err) {
      console.log("load-older error:", err.message);
    }
  });

  socket.on("chat", async (data) => {
    try {
      if (!socket.room) return;
      if (!data || typeof data.text !== "string" || !data.text.trim()) return;

      // 1. save first
      const saved = await Message.create({
        room: socket.room,
        name: typeof data.name === "string" ? data.name : "Anonymous",
        text: data.text,
      });

      // 2. then broadcast to everyone in the room
      io.to(socket.room).emit("chat", {
        name: saved.name,
        text: saved.text,
        createdAt: saved.createdAt,
      });
    } catch (err) {
      console.log("chat error:", err.message);
      socket.emit("error-message", "Could not send your message.");
    }
  });

  socket.on("disconnect", () => {
    console.log("Client disconnected");
  });
});

// connect to MongoDB first, then start the server
mongoose
  .connect(MONGO_URI)
  .then(() => {
    console.log("Connected to MongoDB");
    server.listen(PORT, () => {
      console.log("Server running on http://localhost:" + PORT);
    });
  })
  .catch((err) => {
    console.error("Could not connect to MongoDB:", err.message);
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
  <title>Chat with MongoDB</title>
</head>
<body>
  <h1>Chat with MongoDB</h1>
  <p id="status">Connecting...</p>

  <input type="text" id="room" placeholder="Room name" />
  <button id="join">JOIN</button>
  <br /><br />

  <input type="text" id="name" placeholder="Your name" />
  <input type="text" id="msg" placeholder="Type a message" />
  <button id="send">SEND</button>

  <br /><br />
  <button id="older" style="display: none">Load older messages</button>

  <ul id="list"></ul>

  <script src="/socket.io/socket.io.js"></script>
  <script>
    const socket = io();
    const list = document.getElementById("list");
    const olderBtn = document.getElementById("older");
    const status = document.getElementById("status");

    let currentRoom = null;
    let oldestTime = null; // createdAt of the oldest message on screen

    function makeItem(msg) {
      const li = document.createElement("li");
      const time = new Date(msg.createdAt).toLocaleTimeString();
      li.textContent = "[" + time + "] " + msg.name + ": " + msg.text;
      return li;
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

    // the last messages of the room, sent when we join
    socket.on("history", (data) => {
      list.innerHTML = "";
      data.messages.forEach((m) => list.appendChild(makeItem(m)));

      oldestTime = data.messages.length ? data.messages[0].createdAt : null;
      olderBtn.style.display = data.hasMore ? "inline" : "none";
      status.textContent = "In room: " + currentRoom;
    });

    // a page of older messages, added on top
    socket.on("older", (data) => {
      const fragment = document.createDocumentFragment();
      data.messages.forEach((m) => fragment.appendChild(makeItem(m)));
      list.insertBefore(fragment, list.firstChild);

      if (data.messages.length) {
        oldestTime = data.messages[0].createdAt;
      }
      olderBtn.style.display = data.hasMore ? "inline" : "none";
    });

    // a new live message
    socket.on("chat", (msg) => {
      list.appendChild(makeItem(msg));
    });

    socket.on("error-message", (text) => {
      status.textContent = text;
    });

    document.getElementById("join").onclick = () => {
      const room = document.getElementById("room").value.trim();
      if (!room) return;

      currentRoom = room;
      socket.emit("join", room);
    };

    olderBtn.onclick = () => {
      if (oldestTime) socket.emit("load-older", oldestTime);
    };

    document.getElementById("send").onclick = () => {
      if (!currentRoom) {
        status.textContent = "Join a room first.";
        return;
      }

      const name = document.getElementById("name").value || "Anonymous";
      const text = document.getElementById("msg").value;
      if (!text.trim()) return;

      socket.emit("chat", { name, text });
      document.getElementById("msg").value = "";
    };
  </script>
</body>
</html>
```

## What is new in this step

- `mongoose.Schema` describes a message. `required`, `trim` and `maxlength` stop empty or huge messages from being saved
- `messageSchema.index({ room: 1, createdAt: -1 })` makes the room lookup fast
- `Message.create(...)` saves the message **before** `io.to(room).emit(...)` sends it
- `getMessages` asks for `PAGE_SIZE + 1` messages. The extra one tells us if older messages exist (`hasMore`), then we cut it off
- `.sort({ createdAt: -1 })` gets newest first, and `.reverse()` puts them oldest first for display
- `.lean()` returns plain objects, which is faster
- `before` makes the query "older than this date", which is the cursor pagination from Step 3
- The server sends `history` with `socket.emit`, which goes to **one user only**, not the whole room
- `try/catch` in each handler keeps one failed database call from crashing the server
- The server checks the type of the data it receives, because a browser can send anything

## 6. Run it

```
node server.js
```

You should see `Connected to MongoDB` and then `Server running on http://localhost:3000`. Open **http://localhost:3000**, not Live Server.

## 7. Test it

1. Open two tabs. Join room `cricket` in both and send a few messages. Both tabs show them with a time
2. **Refresh** one tab and join `cricket` again. The old messages come back
3. Stop the server with `Ctrl + C` and start it again, then join. The messages are **still there**
4. Join room `coding` in a tab. It shows nothing from `cricket`

## 8. Test "Load older"

In `server.js`, change `const PAGE_SIZE = 50;` to `const PAGE_SIZE = 5;`, restart, and send about 12 messages in one room. After you refresh and join, you see only the last 5, plus a **Load older messages** button. Each click adds 5 more at the top. When no older messages are left, the button disappears. Change it back to 50 after testing.

## 9. See the data in the database

- Atlas: open your cluster, click **Browse Collections**, then the `messages` collection
- Local: use **MongoDB Compass** and connect with your URL

You will see one document per message, each with `room`, `name`, `text` and `createdAt`.

## If something goes wrong

- **`Could not connect to MongoDB`**: check the URL and password. On Atlas, also check that your IP is allowed in **Network Access**
- **`MONGO_URI is missing`**: the `.env` file must be in the same folder as `server.js`
- **No history appears after joining**: check the server terminal for a `join error`
- **Messages with the exact same timestamp can be skipped at a page edge.** This is rare, and cursor pagination on `_id` avoids it, but the date version is easier to learn first

**Key idea:** save with `Message.create()` before broadcasting, send history to the joining user only, and load older pages using the oldest `createdAt` as the cursor.