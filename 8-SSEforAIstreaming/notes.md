# AI Streaming with SSE

## Why stream AI responses

An AI model generates an answer one small piece at a time. If the server waits until all text is complete, a long response may leave the browser blank for 10 to 30 seconds.

Streaming sends each generated piece immediately:

```text
The answer appears word by word instead of all at once.
```

The total generation time is unchanged, but the user can start reading immediately.

## Why SSE works here

The communication is one way:

```text
Browser -> server: POST the question
Server -> browser: send generated text pieces
```

SSE works with ordinary HTTP hosting and proxies. WebSockets are unnecessary because the browser sends the question once and mainly receives the result.

`EventSource` is not suitable for this case because it:

- Makes GET requests
- Cannot include a request body
- Cannot set custom headers

The browser therefore uses `fetch()` with `POST`, while the server uses the SSE format.

```text
Browser
  -> POST /chat
Server
  -> Stream request to Groq
Groq
  -> Send text chunks
Server
  -> Send SSE chunks to browser
```

The Node server keeps the API key private.

## Project structure

```text
ai-stream/
├── .env
├── index.html
├── package.json
└── server.js
```

Node.js 18 or newer is required because the example uses the built-in `fetch` function.

```powers
npm init -y
npm install dotenv
```

## Environment variables

Create `.env`:

```text
GROQ_API_KEY=paste_your_groq_key_here
```

Never commit this file or expose the key in browser code.

## Reading the request

Read the JSON request body:

```js
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";

    req.on("data", (chunk) => {
      body += chunk;
    });

    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}
```

Wrap each text piece in an SSE event:

```js
function sendEvent(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}
```

An SSE event is blank-line terminated:

```text
data: {"text":"Hello"}

```

## Server streaming code

Load the API key and call Groq with `stream: true`:

```js
require("dotenv").config();

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const MODEL = "openai/gpt-oss-120b";

async function streamAnswer(message, res, signal) {
  const groqResponse = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: MODEL,
        stream: true,
        messages: [{ role: "user", content: message }]
      }),
      signal
    }
  );

  if (!groqResponse.ok) {
    throw new Error(
      `Groq error ${groqResponse.status}: ${await groqResponse.text()}`
    );
  }

  const reader = groqResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop();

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
```

## HTTP endpoint

Set the browser-facing response headers:

```js
res.writeHead(200, {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  "Connection": "keep-alive"
});
```

Create an abort controller so a closed browser tab stops the upstream Groq request:

```js
const controller = new AbortController();
res.on("close", () => controller.abort());

try {
  await streamAnswer(message, res, controller.signal);
} catch (error) {
  if (!controller.signal.aborted) {
    sendEvent(res, {
      error: "Something went wrong. Check the server terminal."
    });
  }
} finally {
  if (!res.writableEnded) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}
```

## Browser code

Send the question with `fetch()`:

```js
const response = await fetch("/chat", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ message })
});
```

Read the body chunk by chunk:

```js
const reader = response.body.getReader();
const decoder = new TextDecoder();
let buffer = "";

while (true) {
  const { done, value } = await reader.read();
  if (done) break;

  buffer += decoder.decode(value, { stream: true });

  const events = buffer.split("\n\n");
  buffer = events.pop();

  for (const event of events) {
    if (!event.startsWith("data: ")) continue;

    const payload = event.slice(6);
    if (payload === "[DONE]") continue;

    const data = JSON.parse(payload);

    if (data.error) {
      answerBox.textContent += `\n[Error] ${data.error}`;
    } else {
      answerBox.textContent += data.text;
    }
  }
}
```

Set `#answer` to `white-space: pre-wrap` so the model's new lines remain readable.

## Running the project

Start the server:

```powers
node server.js
```

Open `http://localhost:3000`, not a Live Server page. Open a prompt such as:

```text
Explain WebSockets in five lines.
```

The text should appear piece by piece.

## Troubleshooting

| Problem | Likely cause |
|---|---|
| Groq returns `401` | The key in `.env` is missing or invalid |
| The full answer appears at once | The page was opened through Live Server instead of the Node server |
| `fetch is not defined` | Node.js is older than version 18 |
| No answer appears | The server may not be running or `/chat` may not be reachable |

## Key concepts

- Groq receives a streaming request with `stream: true`.
- `delta.content` contains a small piece of newly generated text.
- The server wraps each piece in an SSE event.
- The browser reads the stream with `fetch()` and `getReader()`.
- `AbortController` stops upstream generation after the browser disconnects.
