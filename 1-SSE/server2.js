const http = require("http");
const fs = require("fs");
const server = http.createServer((req,res)=>{
    if(req.url == "/"){
        // serve the HTML page 
        res.writeHead(200, 
            {
                "content-type":"text/html"
            }
        );
        res.end(fs.readFileSync("index.html"));
    }
    else if(req.url=="/events"){
        res.writeHead(200,
            {
                "content-type":"text/event-stream",
                "cache-control":"no-cache",
                "connection":"keep-alive",
            }
        );
        let count=0;
        const start= Date.now();
        const timer= setInterval(()=>{
            count++;
            res.write(`data : Message number ${count} : ${Date.now()-start} \n\n`);
        },2000);

        req.on("close",()=>{
            clearInterval(timer);
        });
    }
    else{
        res.writeHead(404);
        res.end("not found");
    }
});
server.listen(3000, () => {
  console.log("Server running on http://localhost:3000");
});