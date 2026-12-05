const {WebSocket,WebSocketServer} = require("ws");

const jwt = require("jsonwebtoken");
const ms = require("ms");

const SECRET = "Abhishek@#20245005";

const wss = new WebSocketServer({port:3000});

wss.on("connection",(socket,req)=>{
    const url = new URL (req.url, "http://localhost");
    const token = url.searchParams.get("token");

    try {
        socket.user = jwt.verify(token,SECRET);
        
    } catch (e) {
        console.log("Rejected: bad token");
        socket.close(1008,"Unauthorized");
        return ;
    }
    console.log(socket.user.name + " connected");

    socket.room = null;
    socket.isAlive = true;

    socket.on("pong",()=>{
        socket.isAlive=true;
    });

    socket.on("message",(data)=>{
        const msg = JSON.parse(data.toString());

        if(msg.type === "join"){
            socket.room = msg.room ;
            return ;
        }
        if(msg.type === "chat"){
            msg.name = socket.user.name ;

            wss.clients.forEach((client)=>{
                if(client.readyState=== WebSocket.OPEN && client.room === socket.room){
                    client.send(JSON.stringify(msg));
                }
            });
        }
    });
    socket.on("close",()=>{
        console.log("client disconnected");
    })
});

const interval = setInterval(() => {
  wss.clients.forEach((client) => {
    if (client.isAlive === false) return client.terminate();
    client.isAlive = false;
    client.ping();
  });
}, 30000);

wss.on("close", () => clearInterval(interval));

console.log("WebSocket server running on ws://localhost:3000");