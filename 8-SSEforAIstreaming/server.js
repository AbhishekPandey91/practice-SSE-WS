require("dotenv").config();

const http = require("http");
const fs = require("fs");

const PORT = 3000;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const MODEL = "openai/gpt-oss-120b";

if (!GROQ_API_KEY) {
  console.error("GROQ_API_KEY is missing. Add it to the .env file.");
  process.exit(1);
}

// read the JSON body of a POST request
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

// send one SSE message to the browser
function sendEvent(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

// ask Groq with stream: true, and forward each piece to the browser
async function streamAnswer(message, res, signal) {
  const groqRes = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        stream: true,
        messages: [{ role: "user", content: message }],
      }),
      signal,
    }
  );

  if (!groqRes.ok) {
    const errText = await groqRes.text();
    throw new Error("Groq error " + groqRes.status + ": " + errText);
  }

  const reader = groqRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    // Groq also sends SSE: lines starting with "data: "
    const lines = buffer.split("\n");
    buffer = lines.pop(); // the last line may be incomplete, keep it

    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;

      const payload = line.slice(6).trim();
      if (payload === "[DONE]") return;

      const json = JSON.parse(payload);
      const text = json.choices?.[0]?.delta?.content;

      if (text) sendEvent(res, { text });
    }
  }
}

const server = http.createServer(async (req, res) => {
  // serve the page
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(fs.readFileSync("index.html"));
    return;
  }

  // the streaming endpoint
  if (req.method === "POST" && req.url === "/chat") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const message = body.message;

    if (!message) {
      res.writeHead(400);
      res.end("Message is required");
      return;
    }

    // tell the browser: this is an SSE stream
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    // if the user closes the tab, stop asking Groq
    const controller = new AbortController();
    res.on("close", () => controller.abort());

    try {
      await streamAnswer(message, res, controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) {
        console.log(err.message);
        sendEvent(res, { error: "Something went wrong. Check the server terminal." });
      }
    } finally {
      if (!res.writableEnded) {
        res.write("data: [DONE]\n\n");
        res.end();
      }
    }
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, () => {
  console.log("Server running on http://localhost:" + PORT);
});