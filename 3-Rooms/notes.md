# WebSocket Rooms

## The problem

A broadcast to every connected browser is useful for a single shared chat, but it is not enough for applications with separate groups.

Examples:

- WhatsApp-style group chats
- Separate game matches
- Individual cricket or sports score pages

Sending a Cricket message to Coding users is incorrect. Each connection must belong to one or more rooms.

A room is simply a group name. The server records the room for each socket and broadcasts only to sockets in the matching room.

## Server behavior

When a browser joins, save the room on that socket:

```js
socket.room = null;

socket.on("message", (data) => {
  const message = JSON.parse(data.toString());

  if (message.type === "join") {
    socket.room = message.room;
  }

  if (message.type === "chat") {
    wss.clients.forEach((client) => {
      if (
        client.readyState === WebSocket.OPEN &&
        client.room === socket.room
      ) {
        client.send(JSON.stringify(message));
      }
    });
  }
});
```

The key rule is:

> Save `socket.room` when joining, then send a chat only to clients whose room matches.

## Browser behavior

Keep the current room in a variable:

```js
let currentRoom = null;
```

Use the Join button to send a join message:

```js
currentRoom = roomInput.value;
socket.send(JSON.stringify({
  type: "join",
  room: currentRoom
}));
```

Send chat messages with a separate message type:

```js
socket.send(JSON.stringify({
  type: "chat",
  name,
  text
}));
```

When reconnecting, join the room again:

```js
socket.onopen = () => {
  if (currentRoom) {
    socket.send(JSON.stringify({
      type: "join",
      room: currentRoom
    }));
  }
};
```

This second join is necessary because a reconnect creates a new socket. The server has no record of that new socket's previous room.
