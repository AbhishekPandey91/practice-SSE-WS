# WebSockets and Server-Sent Events: Learning Projects

Small Node.js projects I built while learning real-time communication on the web, step by step. Each folder is one topic and can be run on its own.

## Topics

| # | Folder | What it covers |
|---|---|---|
| 1 | `1-SSE` | Server-Sent Events: a plain Node.js server that streams messages with `res.write()`, and a browser page using `EventSource` |
| 2 | `2-ws` | WebSockets with the `ws` library: two-way chat, broadcasting to all clients, JSON messages, auto-reconnect |
| 3 | `3-Rooms` | Rooms: users join a room, and messages go only to people in the same room |
| 4 | `4-Heartbeat` | Ping/pong heartbeat to find and remove dead ("zombie") connections |
| 5 | `5-Authentication` | JWT authentication checked once during the WebSocket handshake |
| 6 | `6-Socket.IO` | The same chat rebuilt with Socket.IO (built-in rooms, reconnect, named events) |
| 7 | `7-Scaling` | Running two Socket.IO servers that share messages through Redis pub/sub (Upstash) |
| 8 | `8-SSEforAIstreaming` | Streaming AI answers word by word using SSE, `fetch` and the Groq API |

## SSE vs WebSocket in one table

| | SSE | WebSocket |
|---|---|---|
| Direction | Server to browser only | Both ways |
| Protocol | Normal HTTP | Upgrades from HTTP |
| Auto-reconnect | Built in | You write it |
| Browser API | `EventSource` | `WebSocket` |
| Good for | Notifications, live feeds, AI streaming | Chat, games, collaboration |

## Requirements

- Node.js 18 or higher (needed for built-in `fetch` in the AI streaming project)
- npm
- A Redis URL from [Upstash](https://upstash.com) for `7-Scaling` (use the `rediss://` TCP URL, not the REST URL)
- A [Groq](https://console.groq.com) API key for `8-SSEforAIstreaming`

## How to run a project

Each folder has its own server file (for example `server.js` or `wsServer.js`).

```bash
cd 2-ws
npm install
node wsServer.js
```

Notes for each type of project:

- **SSE, Socket.IO, scaling and AI streaming**: open the page from the Node server, for example `http://localhost:3000`. Do not use VS Code Live Server, because these pages load files from the Node server.
- **Plain `ws` projects**: the HTML file connects to `ws://localhost:3000`, so it can be opened directly in the browser.
- **Authentication**: create a test token with `node makeToken.js YourName`, paste it into the page, and click Connect.
- **Scaling**: run two servers on different ports (PowerShell):

  ```powershell
  $env:PORT=3001; node server.js
  $env:PORT=3002; node server.js
  ```

  Open `http://localhost:3001` and `http://localhost:3002`, join the same room, and send a message. It appears on both.

## Environment variables

Secrets live in a `.env` file, which is ignored by Git. See `.env.example` for the names:

```
REDIS_URL=rediss://default:YOUR_PASSWORD@YOUR_HOST.upstash.io:6379
GROQ_API_KEY=your_groq_key_here
```

Create your own `.env` inside the folder that needs it.

## Key ideas

- **SSE**: keep the HTTP response open and keep calling `res.write("data: ...\n\n")`.
- **WebSocket**: one open connection, both sides can send anytime. Use `JSON.stringify` and `JSON.parse` for structured messages.
- **Rooms**: a room is a label on each connection, and the server sends only to connections with the same label.
- **Heartbeat**: ping every client on a timer, and terminate anyone who does not answer with a pong.
- **JWT**: verify the token once at connection time, and trust the identity from the token, not from the browser.
- **Socket.IO**: WebSockets plus reconnect, rooms, heartbeat and named events. A Socket.IO client only works with a Socket.IO server.
- **Redis adapter**: one server only knows its own users, so servers share messages through Redis pub/sub.
- **AI streaming**: forward each token from the model as an SSE chunk, and read it in the browser with `fetch` and `getReader()`.

## Security

- Never commit `.env` files. The `.gitignore` in this repo excludes them.
- Keep the JWT secret and API keys on the server only.
- Use `wss://` and HTTPS in production.
- If a key is ever committed by mistake, create a new key and delete the old one.

## Tech used

Node.js, `ws`, Socket.IO, `@socket.io/redis-adapter`, Redis (Upstash), `jsonwebtoken`, `dotenv`, Groq API.
