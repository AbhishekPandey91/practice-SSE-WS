require("dotenv").config();

const http = require("http");
const fs = require("fs");
const { Server } = require("socket.io");
const mongoose = require("mongoose");

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;

const PAGE_SIZE = 50;      // messages sent when you first join a room
const CATCHUP_LIMIT = 3; // messages sent per catch-up request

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