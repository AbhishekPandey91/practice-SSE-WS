const http = require("http");
const fs = require("fs");
const {Server} = require("socket.io");

// normal HTTP server, only to serve our page
const server = http.createServer((req,res)=>{
    if(req.url === "/"){
        res.writeHead(200, {
            "content-type":"text/html"
        });
        res.end(fs.readFileSync("index.html"));
    }
    else{
        res.writeHead(404);
        res.end("Not found");
    }
});

// attach Socket.IO to that server 
const io = new Server(server);

io.on("connection",(socket)=>{
    console.log("A client connected: ",socket.id);

    socket.on("join", (room) => {
        if (socket.room) socket.leave(socket.room); // leave the old room
        socket.join(room);
        socket.room = room;
        console.log("Joined room: ", room);
    });

    socket.on("chat", (data)=>{
        if(!socket.room) return ;
        // send to everyone in that room 
        io.to(socket.room).emit("chat",{
            name:data.name ,
            text:data.text , 
        });
    });
    
    socket.on("disconnect", ()=>{
        console.log("client disconnected");
    });
});

server.listen(3000, () => {
  console.log("Server running on http://localhost:3000");
});