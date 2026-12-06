# Real-Time Web Communication Labs

A practical Node.js learning repository covering Server-Sent Events (SSE), WebSockets, Socket.IO, scaling, persistence, reliability, abuse protection, and security.

The examples progress from a basic one-way HTTP stream to production-style real-time concerns such as Redis fan-out, database catch-up, acknowledgements, idempotency, rate limiting, and token refresh.

## Table of Contents

- [Learning Path](#learning-path)
- [SSE vs. WebSocket vs. Socket.IO](#sse-vs-websocket-vs-socketio)
- [Requirements](#requirements)
- [Repository Setup](#repository-setup)
- [Running the Examples](#running-the-examples)
- [Environment Variables](#environment-variables)
- [Architecture Notes](#architecture-notes)
- [Security](#security)
- [Tech Stack](#tech-stack)

## Learning Path

| Step | Folder | Topic | Status |
|---:|---|---|---|
| 1 | [`1-SSE`](1-SSE) | HTTP streaming basics and SSE with `EventSource` | Runnable example |
| 2 | [`2-ws`](2-ws) | Two-way communication with the `ws` package | Runnable example |
| 3 | [`3-Rooms`](3-Rooms) | Isolated broadcast groups and room membership | Runnable example |
| 4 | [`4-Heartbeat`](4-Heartbeat) | Ping/pong detection of dead connections | Runnable example |
| 5 | [`5-Authentication`](5-Authentication) | JWT verification during WebSocket handshakes | Runnable example |
| 6 | [`6-Socket.IO`](6-Socket.IO) | Rooms, named events, fallback, heartbeat, and reconnect support | Runnable example |
| 7 | [`7-Scaling`](7-Scaling) | Cross-server Socket.IO communication with Redis pub/sub | Runnable example |
| 8 | [`8-SSEforAIstreaming`](8-SSEforAIstreaming) | Streaming AI responses through SSE and Groq | Runnable example |
| 9 | [`9-StickySessions-LoadBalancing`](9-StickySessions-LoadBalancing) | Sticky sessions, nginx routing, and WebSocket-only transport | Notes and configuration guide |
| 10 | [`10-MongoDB`](10-MongoDB) | Message persistence, history, and cursor-based pagination | Runnable example |
| 11 | [`11-Acks`](11-Acks) | Socket acknowledgements, retries, and idempotent message delivery | Runnable example |
| 12 | [`12-MissedMsg`](12-MissedMsg) | Missed-message catch-up using database sequence numbers | Runnable example |
| 13 | [`13-RateLimiting`](13-RateLimiting) | Redis-backed token buckets, strikes, bans, and input limits | Runnable example |
| 14 | [`14-Security`](14-Security) | Origin checks, validation, authorization, token refresh, logout, and CSP | Security notes and build guide |

Each folder contains a `notes.md` file with the concepts and implementation details for that stage.

## SSE vs. WebSocket vs. Socket.IO

| | SSE | WebSocket | Socket.IO |
|---|---|---|---|
| Direction | Server to browser | Two-way | Two-way |
| Transport | HTTP | WebSocket upgrade | WebSocket or HTTP long-polling |
| Browser API | `EventSource` or `fetch` | `WebSocket` | Socket.IO client |
| Reconnection | Built into `EventSource` | Implemented manually | Built in |
| Rooms | Implemented by server/API routing | Implemented manually | Built-in rooms |
| Heartbeat | HTTP/SSE connection behavior | Implement ping/pong | Built in |
| Common uses | Live feeds, notifications, AI output | Games, collaboration, chat | Real-time apps with reconnect and room support |

Use SSE when the browser mainly receives updates and can submit new work through normal HTTP requests. Use WebSockets or Socket.IO when both sides need to send data quickly at application runtime.

## Requirements

Some examples require additional services or SDKs:

- Node.js 18 or newer
- npm
- MongoDB Atlas or a local MongoDB instance
- An Upstash Redis database for scaling, rate limiting, and security demos
- A Groq API key for the AI streaming demo
- nginx only for the load-balancing exercise

For external services, use TLS-capable URLs:

- Redis: `rediss://...`
- MongoDB: `mongodb+srv://...` or `mongodb://127.0.0.1:27017/...`

## Repository Setup

Install the shared dependencies at the repository root:

```powershell
npm install
```

Several folders have separate dependencies or package files. Check the relevant folder before running it:

```powershell
cd 10-MongoDB
npm install
node server.js
```

Create an environment file in the folder that requires one. A root `.env.example` is provided for shared examples.

Never commit real credentials.

## Running the Examples

Most examples serve their browser page through Node.js:

```powershell
cd 10-MongoDB
node server.js
```

Then open `http://localhost:3000`.

Open Socket.IO, scaling, MongoDB, acknowledgement, catch-up, and security pages through the Node.js server. Do not open them directly through a plain file URL or Live Server unless the individual example explicitly uses that model.

### Plain WebSocket examples

For folders that use the `ws` package, open the HTML page and connect to `ws://localhost:3000`:

```powershell
cd 2-ws
npm install
node wsServer.js
```

Replace `server.js` with the entry file used by that folder if it differs.

### JWT authentication

In `5-Authentication`, generate a test token and paste it into the browser:

```powershell
cd 5-Authentication
npm install
node makeToken.js YourName
node server.js
```

### Redis scaling

Run two Socket.IO servers on separate ports:

```powershell
cd 7-Scaling\redis
$env:PORT=3001
node server.js
```

Open a second terminal:

```powershell
cd 7-Scaling\redis
$env:PORT=3002
node server.js
```

Open `http://localhost:3001` and `http://localhost:3002`, join the same room, and verify that messages cross server boundaries through Redis.

### Load balancing with nginx

The `9-StickySessions-LoadBalancing` folder contains the nginx and Socket.IO design notes and configuration guidance. Start the backend instances, start nginx on the configured proxy port, and test both round-robin and sticky-session behavior.

### AI streaming

In `8-SSEforAIstreaming`, configure `GROQ_API_KEY`, start `node server.js`, and open `http://localhost:3000`.

## Environment Variables

Typical environment variables used across the repository are:

```dotenv
REDIS_URL=rediss://default:password@host.upstash.io:6379
MONGO_URI=mongodb+srv://user:password@cluster/chat
GROQ_API_KEY=your_groq_api_key
JWT_SECRET=a-long-random-secret
```

The following examples use the corresponding values:

| Example | Variable | Purpose |
|---|---|---|
| Redis scaling | `REDIS_URL` | Redis pub/sub and Socket.IO adapter |
| MongoDB chat | `MONGO_URI` | MongoDB connection |
| JWT authentication | `JWT_SECRET` | JWT signing and verification |
| AI streaming | `GROQ_API_KEY` | Groq API authentication |
| Rate limiting | `REDIS_URL`, `JWT_SECRET` | Shared limits and authenticated request keys |
| Security demo | `REDIS_URL`, `JWT_SECRET`, `ALLOWED_ORIGINS` | Redis sessions, token signing, and origin allowlisting |

URL passwords containing characters such as `@`, `#`, or `/` may need URL encoding.

## Architecture Notes

### Persistent and reliable delivery

A complete real-time chat system separates delivery concerns:

1. Save a message to MongoDB before broadcasting it.
2. Store a client-generated ID so retries are idempotent.
3. Broadcast live messages to the room.
4. Send only the latest history to a joining client.
5. Track a sequence number or cursor for missed-message recovery.
6. Deduplicate live and catch-up messages in the browser.

### Scaling

One Socket.IO process only knows its local connections. A Redis adapter publishes room events so every process can deliver events to its own users.

Redis solves cross-server delivery. It does not, by itself, make all requests for one Socket.IO session stay on the same process. Sticky sessions or WebSocket-only transport are needed at the load balancer for the connection setup.

### Acknowledgements

An acknowledgement is a server reply for one specific operation. In this repository, a successful acknowledgement means the message was stored, not merely accepted by a network socket.

Delivery is designed as:

```text
at-least-once transport
+ stable client ID
+ database unique index
= retry-safe, effectively exactly-once application behavior
```

Exactly-once network delivery is not generally practical; deduplication makes repeated delivery harmless.

### Rate limiting

The advanced examples use Redis-backed token buckets for shared limits across servers. Per-IP connection limits protect infrastructure, while authenticated-user limits follow a real identity instead of a spoofable IP.

The system should:

- Reject oversized payloads
- Validate event types and field shapes
- Return clear abuse errors
- Track repeat violations
- Apply temporary bans or disconnect repeat offenders
- Keep limits consistent across multiple processes

## Security

- Check WebSocket origins against an allowlist.
- Never trust browser names, room names, permissions, or authorization flags.
- Validate every event and reject unexpected types or oversized input.
- Check room permission on every join and protected action.
- Use short-lived access tokens and rotating refresh tokens.
- Store refresh tokens securely and revoke sessions after logout or reuse detection.
- Render chat text with `textContent`, not `innerHTML`.
- Use CSP, `X-Content-Type-Options`, frame protection, and HTTPS/WSS in production.
- Keep secrets in environment variables and rotate credentials after exposure.
- Treat `X-Forwarded-For` as trusted only behind a controlled reverse proxy.
- Keep dependencies and Node.js updated.

Cross-Site WebSocket Hijacking and CORS must not be confused: CORS does not protect WebSocket handshakes in the same way that it protects browser fetch requests. The server must inspect `Origin` during the handshake.

## Tech Stack

- Node.js
- WebSockets
- Server-Sent Events
- `ws`
- Socket.IO
- Redis and `@socket.io/redis-adapter`
- MongoDB and Mongoose
- JSON Web Tokens
- `dotenv`
- nginx
- Groq streaming API
