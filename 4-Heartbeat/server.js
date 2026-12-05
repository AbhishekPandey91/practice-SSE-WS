const {WebSocketServer , WebSocket} = require("ws");

const wss=  new WebSocketServer({port:3000});

wss.on("connection",(socket)=>{
    console.log("A client is connected");

    socket.room = null;
    socket.isAlive= true;

    socket.on("pong",()=>{
        socket.isAlive = true;
    });

    socket.on("message", (data)=>{
        const msg = JSON.stringify(data.toString());

        if(msg.type === "join"){
            socket.room = msg.room;
            console.log("Joined Room: ", msg.room);
            return ;
        }
        if(msg.type==="chat"){
            wss.clients.forEach((client)=>{
                if(client.readyState === WebSocket.OPEN && client.room === socket.room){
                    client.send(JSON.stringify(msg));
                }
            });
        }
    });
    socket.on("close",()=>{
        console.log("client disconnected");
    });
});

// heartbeat runs every 30 seconds

const interval = setInterval( ()=>{
    wss.clients.forEach((client)=>{
        if(client.isAlive===false){
            console.log("Dead client removed");
            return client.terminate();
        }
        // assume dead until it answers
        client.isAlive = false;
        // ask: are you alive ?
        client.ping() ;
    });
},5000);
wss.on("close",()=>{
    clearInterval(interval);
});


console.log("WebSocket server running on ws://localhost:3000");