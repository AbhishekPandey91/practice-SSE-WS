const {WebSocketServer , WebSocket} = require("ws");

const wss= new WebSocketServer( {port:3000});

wss.on("connection",(socket)=>{
    console.log("A client connected");
    socket.on("message" , (data)=>{
        const text = data.toString();
        console.log("Received: ",text);

        // send to every connected client
        wss.clients.forEach((client)=>{
            if(client.readyState === WebSocket.OPEN){
                client.send(text);
            }
        });
    });

    socket.on("close",()=>{
        console.log("Client disconnected");
    });
});
console.log("WebSocket server running on ws://localhost:3000");