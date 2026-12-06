require("dotenv").config();

const http = require("http");
const fs = require("fs");
const { Server } = require("socket.io");
const mongoose = require("mongoose");

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;
const PAGE_SIZE = 5; // how many messages to load at a time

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
  const found = await Message.find(filter).sort({ createdAt: -1 }).limit(PAGE_SIZE + 1).lean();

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
    } 
    catch (err) {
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
    } 
    catch (err) {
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
    } 
    catch (err) {
      console.log("chat error:", err.message);
      socket.emit("error-message", "Could not send your message.");
    }
  });

  socket.on("disconnect", () => {
    console.log("Client disconnected");
  });
});

// connect to MongoDB first, then start the server
mongoose.connect(MONGO_URI).then(() => {
    console.log("Connected to MongoDB");
    server.listen(PORT, () => {
      console.log("Server running on http://localhost:" + PORT);
    });
  }).catch((err) => {
    console.error("Could not connect to MongoDB:", err.message);
    process.exit(1);
  });