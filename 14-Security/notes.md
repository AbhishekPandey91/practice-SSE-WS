# WebSocket Security: Origin, Input Trust, and Tokens (Step 11, theory)

> **Key idea:** the browser won't protect your WebSocket for you. Check the origin, validate every input, check permission on every action, and treat tokens as short-lived and revocable.

## Contents

1. What we have now
2. Problem 1: Cross-Site WebSocket Hijacking (origin checks)
3. Problem 2: Trusting what the client sends
4. Problem 3: Tokens and long-lived connections
5. Other basics to keep in mind
6. Summary: threat and defense
7. The plan for the next step
8. Interview soundbites

---

## 1. What we have now

So far you have **JWT login** (Part 2) and **rate limiting** (Part 3, Step 10). That is a good start, but real-time apps have security holes that normal websites don't. This step covers three of them.

---

## 2. Problem 1: Cross-Site WebSocket Hijacking (origin checks)

Normal web requests are protected by the browser's **same-origin policy and CORS**. But the browser does **not** apply CORS to a WebSocket handshake. Any website can open a WebSocket to your server.

### The attack, step by step

1. Your app logs users in with a **cookie**
2. A user is logged in to your app, then visits `evil.com` in another tab
3. A script on `evil.com` runs `new WebSocket("wss://yourapp.com")`
4. The browser **automatically attaches the user's cookie** to the handshake
5. Your server thinks it is the real user, and the attacker's page can now read and send messages as that user

This is called **CSWSH (Cross-Site WebSocket Hijacking)**.

### Defenses

- Check the **`Origin` header** during the handshake, and accept only your own sites (an **allowlist**)
- Don't rely on cookies alone. Send the token inside the connection payload (like `auth: { token }`), which a foreign site can't read
- Use **SameSite cookies** as an extra layer

### An important detail

The `Origin` header can be faked by scripts outside a browser. So the origin check **protects your users' browsers**. It is **not** a defense against an attacker's own program. That is what **login and rate limits** are for.

---

## 3. Problem 2: Trusting what the client sends

Everything from the browser is **untrusted input**. Three classic mistakes:

### 3.1 XSS (cross-site scripting)

Someone sends a chat message like:

```html
<img src=x onerror=stealToken()>
```

If your page shows messages with `innerHTML`, that code runs in every user's browser. Chat apps are a favorite target because they show other people's text.

**Fix:** show text with `textContent` (you already do this), and add a **Content-Security-Policy** header as a second layer.

### 3.2 NoSQL injection

A client sends an object where you expected a string, like `{ "$gt": "" }`. If it goes into a MongoDB query unchecked, it can match every record.

**Fix:** check the type of everything (`typeof x === "string"`), and **never pass raw client objects into a query**.

### 3.3 Broken authorization

Login proves **who you are**. It does not decide **what you may do**. If any logged-in user can join any room, they can read private rooms by guessing names.

**Fix:** the server checks permission for **every room join, every history load and every action**.

### Rule to remember

**Never trust identity or permissions that the client sends.** The name comes from the token, and the allowed rooms come from the server.

| Mistake | Example | Fix |
|---|---|---|
| XSS | `<img src=x onerror=stealToken()>` shown via `innerHTML` | `textContent` + CSP header |
| NoSQL injection | `{ "$gt": "" }` sent instead of a string | `typeof` checks, never pass raw objects to a query |
| Broken authorization | Any user joins any private room | Server-side permission check on every join, history load, action |

---

## 4. Problem 3: Tokens and long-lived connections

JWT is checked **once, at connection time**. But a WebSocket can stay open for days. This causes three issues:

- A token that **expired an hour ago still works** on a connection that is already open
- A user who **logs out or is banned keeps their live connection**
- A **long-lived token** (say 7 days) is dangerous if stolen, but a **short one** (say 15 minutes) forces users to log in again and again

### The standard solution: two tokens

| Token | Lifetime | Where it lives | Used for |
|---|---|---|---|
| **Access token** | Short (about 15 minutes) | In page memory | Connecting and calling the API |
| **Refresh token** | Long (days) | `httpOnly` cookie, never readable by JavaScript | Getting a new access token |

### Refresh token rotation

Each time a refresh token is used, the server gives a **new one and kills the old one**. If an old one is used again, someone stole it, and the server **revokes the whole session**.

### For a live connection, you also need

- The server notes **when the token expires**, and sets a timer
- Before that time, the client sends a **fresh access token over the open socket** (an `auth:refresh` event), and the server swaps it in
- If the client doesn't, the server **disconnects** it
- On reconnect, the client always uses the **latest token** (the `auth` callback reads it again, like you did in Step 10)
- **Logout and ban must close every live connection** of that user (the `user:ID` room trick from Step 10 does this on all servers)

---

## 5. Other basics to keep in mind

| Rule | Why |
|---|---|
| Use `wss://` and HTTPS only | Plain `ws://` can be read and changed by anyone on the network |
| Never put tokens in the URL | URLs show up in logs, history and referrer headers. Send them in the `auth` payload |
| Don't use `cors: "*"` | It accepts any website. List your real origins |
| Don't leak error details | Send `UNAUTHORIZED`, not a stack trace or "user not found" |
| Log security events | Failed logins, bans, bad origins. You can't fix what you can't see |
| Keep secrets in `.env`, rotate them | A leaked key must be replaceable |
| Keep packages updated | Many attacks use known holes in old libraries |

---

## 6. Summary: threat and defense

| Threat | Defense |
|---|---|
| Other sites hijacking a user's socket | Origin allowlist, token in `auth` payload, SameSite cookies |
| Script injection in chat text | `textContent`, CSP header |
| Query injection | Type checks, strict validation |
| Reading private rooms | Authorization check on every join |
| Stale or stolen tokens | Short access token, rotating refresh token |
| Live connection after logout or ban | Disconnect all of the user's sockets |
| Network snooping | `wss://` |

---

## 7. The plan for the next step

We'll build one secure Socket.IO app, with every file complete, that has:

- **Origin allowlist** during the handshake (`allowRequest`), plus an explicit **CORS list**
- **Short-lived access token** and a **rotating refresh token** in an `httpOnly` cookie, stored in Redis, with **reuse detection**
- **Expiry enforcement on live sockets:** the client refreshes over the socket, or the server disconnects it
- **Logout** that revokes the session and disconnects every connection of the user
- **Strict validation** of every event, and **room authorization** (users can only join rooms they are allowed to)
- **Safe rendering and security headers**, including a **Content-Security-Policy**
- A page with **test buttons**, so you can try an XSS message, a forbidden room, an expired token, and a fake origin

---

## 8. Interview soundbites

- "**CORS doesn't apply to WebSocket handshakes**, so any site can open a socket to your server. That's why I check the `Origin` header against an allowlist."
- "CSWSH works because the **browser auto-attaches cookies**. Putting the token in the `auth` payload means a foreign site has nothing to attach."
- "The `Origin` check **protects browsers, not servers**: a script outside a browser can fake it, so login and rate limits still matter."
- "**Login proves who you are; authorization decides what you may do.** I check permission on every join, history load and action."
- "Show chat text with **`textContent`, never `innerHTML`**, and add a **CSP** as a second layer."
- "Never pass a raw client object into a query. **`typeof` checks stop `{ "$gt": "" }`** from matching every record."
- "A WebSocket outlives its JWT, so I use a **short access token plus a rotating refresh token** in an `httpOnly` cookie."
- "**Refresh token rotation with reuse detection:** if an old token shows up again, it was stolen, so I revoke the whole session."
- "The server tracks token expiry on live sockets: **refresh over the socket, or get disconnected**."
- "Logout and ban must **disconnect every live socket of the user, on every server**."

> **Key idea:** the browser won't protect your WebSocket for you. Check the origin, validate every input, check permission on every action, and treat tokens as short-lived and revocable.