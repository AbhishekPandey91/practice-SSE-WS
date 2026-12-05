const {WebSocketServer , WebSocket}= require("ws");

const wss  = new WebSocketServer({port:3000});

wss.on("connection", (socket)=>{
    console.log("A client connected");
    socket.room = null;

    socket.on("message",(data)=>{
        const msg = JSON.parse(data.toString());

        if(msg.type === "join"){
            socket.room = msg.room;
            console.log("Joined Room: ",msg.room);
            return;
        }
        if(msg.type=="chat"){
            wss.clients.forEach((client)=>{
                if(client.readyState===WebSocket.OPEN && client.room === socket.room){
                    client.send(JSON.stringify(msg));
                }
            });
        }
    });
    socket.on("close",()=>{
        console.log("Client disconnected");
    });
});

console.log("WebSocket server running on ws://localhost:3000");