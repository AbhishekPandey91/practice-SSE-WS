require("dotenv").config();

const http = require("http");
const fs = require("fs");
const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const { createClient } = require("redis");

const PORT = process.env.PORT|| 3000;
const redis_url = process.env.REDIS_URL;

if (!redis_url) {
  console.error("Redis url is missing. pls add it to env");
  process.exit(1);
}

// normal http server , only to serve our page
const server = http.createServer((req, res) => {
  if (req.url === "/") {
    res.writeHead(200, {
      "content-type": "text/html",
    });
    res.end(fs.readFileSync("index.html"));
  } else {
    res.writeHead(404);
    res.end("Not FOund");
  }
});

// now we will attach socket.IO to that server
const io = new Server(server);

io.on("connection", (socket) => {
  console.log("A client is connected:", socket.id);

  // tell the browser which server it landed on
  socket.emit("server-info", { port: PORT });

  socket.on("join", (room) => {
    if (socket.room) socket.leave(socket.room); // leave the old room
    socket.join(room);
    socket.room = room;
    console.log("Joined room", room);
  });

  socket.on("chat", (data) => {
    if (!socket.room) return;

    // send to everyone in that room on All servers
    io.to(socket.room).emit("chat", {
      name: data.name,
      text: data.text,
      server: PORT,
    });
  });
  socket.on("disconnect", () => {
    console.log("client disconnected");
  });
});

const pubClient = createClient({ url: redis_url });
const subClient = pubClient.duplicate();

pubClient.on("error", (err) => console.log("Redis pub error:", err.message));
subClient.on("error", (err) => console.log("Redis sub error:", err.message));

Promise.all([pubClient.connect(), subClient.connect()])
  .then(() => {
    console.log("Connected to Redis");

    // plug redis into socket.IO
    io.adapter(createAdapter(pubClient, subClient));

    server.listen(PORT, () => {
      console.log("Server running on http:/localhost:" + PORT);
    });
  })
  .catch((err) => {
    console.error("COuld not connect to Redis:", err.message);
    process.exit(1);
  });
