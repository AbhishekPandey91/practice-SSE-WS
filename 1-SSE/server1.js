const http = require("http");
const server = http.createServer((req,res)=>{
    if(req.url=="/events"){
        // tell browser: this is an SSE stream 
        res.writeHead(200,{
            "content-type":"text/event-stream",
            "cache-control":"no-cache",
            "connection":"keep-alive",
        });
        // sends a message every 2 seconds 
        let  count =0;
        const timer= setInterval(()=>{
            count++;
            res.write(`data:Message number ${count}\n\n`);
        },2000);
        

        // stop when browser disconnects
        req.on("close",()=>{
            clearInterval(timer);
        });
    }
    else{
        res.writeHead(404);
        res.end("Not found");
    }
});
server.listen(3000,()=>{
    console.log("server is running on http://localhost:3000");
});