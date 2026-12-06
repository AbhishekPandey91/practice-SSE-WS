require("dotenv").config();

const http = require("http");
const fs = require("fs");
const {Server}= require("socket.io");
const mongoose = require("mongoose");
const { callbackify } = require("util");
const { error } = require("console");

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;


const SIMULATE_LOST_ACKS = process.env.SIMULATE_LOST_ACKS === "true";

if(!MONGO_URI){
    console.error("MONGO_URI is missing.Add it to env file");
    process.exit(1);
}

const messageSchema = new mongoose.Schema({
    clientId:{
        type:String, required:true , maxlength:100,
    },
    room:{
        type:String,required:true , trim:true,maxlength:50,
    },
    name:{
        type:String , default:"Anonymous",trim:true,maxlength:30,
    },
    text:{
        type:String , required:true , trim:true,maxlength:1000
    },
    createdAt:{
        type:Date , default:Date.now 
    },
});

// the same clientID can never be saved twice in the same room 
messageSchema.index({room:1,clientId:1},{unique:true});

// a seperate collection name , so it never clashes with older experiments 
const Message = mongoose.model("AckMessage",messageSchema,"ack_messages");

// HTTP server 
const server = http.createServer((req,res)=>{
    if(req.url==="/"){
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

const io = new Server(server);

io.on("connection",(socket)=>{
    console.log("A client is connected: ",socket.id);

    socket.on("join",(room)=>{
        if(typeof room !== "string" || !room.trim())return ;
        room = room.trim().slice(0,50);
        if(socket.room) {
            socket.leave(socket.room);
        }
        socket.join(room);
        socket.room = room ;
        console.log("Joined Room: ",room);
    });

    // "callback" is the ack function sent by the browser 
    socket.on("chat", async(data , callback)=>{
        const reply = typeof callback === "function" ? callback : ()=>{};

        try{
            if(!socket.room){
                return reply({ok:false , error:"NO_ROOM"});
            }

            if(!data || typeof data.text !== "string" || !data.text.trim() || typeof data.clientId !=="string" || !data.clientId || data.clientId.length>100){
                return reply({ok:false , error:"Invalid message"});
            }
            // 1.try to save 
            let saved ;
            let isNew = true;

            try{
                saved =await Message.create({
                    clientId:data.clientId,
                    room:socket.room ,
                    name:typeof data.name==="string"?data.name : "Anonymous",
                    text:data.text ,
                });
            }
            catch(err){
                if(err.code===11000){
                    //duplicate key we have already saved this msg before 
                    isNew = false;
                    console.log("Duplicate ignored:", data.clientId);
                }
                else{
                    throw err ;
                }
            }

            // 2. broadcast ONLY if it is new ( a retry must not show twice)
            if(isNew){
                io.to(socket.room).emit("chat",{
                    clientId:saved.clientId,
                    name:saved.name,
                    text:saved.text,
                    createdAt:saved.createdAt,
                });
            }
            // test switch: pretend the ack got lost on the wayu back
            if(SIMULATE_LOST_ACKS && Math.random()<0.5){
                console.log("(Simulating a lost ack for "+data.clientId+")");
                return;
            }

            reply({ok:true});
        }
        catch(err){
            console.log("chat error: ",err.message);
            reply({ok:false  , error:"could not save your message"});
        }
    });
    socket.on("disconnect",()=>{
        console.log("Client disconnected");
    });
});

// connect to mongoose, build the indexes , then start the server 

mongoose.connect(MONGO_URI).then(async ()=>{
    console.log("COnnected to MongoDB");
    // make sure the unique index exists BEFORE accepting messages
    await Message.init();
    server.listen(PORT,()=>{
        console.log("Server running on http://localhost:"+PORT);
        if(SIMULATE_LOST_ACKS) console.log("Lost-ack simulation is ON");
    });
}).catch((err)=>{
    console.error("Could not start: ",err.message);
    process.exit(1);
});