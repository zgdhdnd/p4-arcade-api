# arcade-api

The backend for The Arcade: accounts, Battleship, and the live services behind Liar's Dice and the chat. It is a [Hono](https://hono.dev/) app running on Node, with MongoDB for storage, bcrypt for passwords, and [`ws`](https://github.com/websockets/ws) for WebSockets.

It has two kinds of client:

- **SvelteKit's server** calls it over HTTP and passes the user's session token along.
- **Browsers** open a WebSocket to it directly, only for Liar's Dice and the chat.

The server owns every rule that matters: ships and dice, whose turn it is, and who wins. The rules themselves come from [`@zgdhdnd/arcade-core`](https://www.npmjs.com/package/@zgdhdnd/arcade-core).

## Run it locally

Requires Node 22.18 or newer.

```bash
npm install
npm run dev      # http://localhost:3000
```

Without a `MONGODB_URI`, `npm run dev` starts a local MongoDB on your machine and keeps its data in `.data/`. The first run may download MongoDB (about 800 MB). To use a real cluster instead, copy `.env.example` to `.env` and fill it in.

| Command | What it does |
| --- | --- |
| `npm run dev` | Runs `src/` directly with type stripping and restarts on changes |
| `npm test` | Runs the tests, including whole games over real WebSockets, against a throwaway MongoDB |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | Compiles TypeScript to `dist/` |
| `npm start` | Runs the compiled server (what Render runs) |

## Environment variables

| Name | Required | Meaning |
| --- | --- | --- |
| `MONGODB_URI` | Yes (production) | MongoDB connection string, for example from MongoDB Atlas |
| `TICKET_SECRET` | Yes (production) | A long random string that signs socket tickets. `npm run dev` makes one up |
| `MONGODB_DB` | No | Database name inside the cluster. Defaults to `arcade` |
| `PORT` | No | Port to listen on. Render sets it. Defaults to `3000` |

Secrets live only in environment variables. `.env` is in `.gitignore`.

## Authentication

- **Sign up** stores the email (lowercased and unique at the database level) and a bcrypt hash of the password. The plain password is never stored or logged.
- **Log in** checks the hash, then creates a session. The response includes a random 256-bit session token. The database only stores a SHA-256 hash of it, so a leaked database can't be used to log in.
- **Requests** send the token in an `Authorization: Bearer <token>` header. SvelteKit keeps it in an `httpOnly` cookie and adds the header on the server.
- **Log out** deletes the session, so the old token stops working immediately. Sessions also expire after 7 days, through a MongoDB TTL index.
- **User data:** no response ever contains a password hash. Game responses only show other players' ids and usernames, never their emails.

## Endpoints

These are the HTTP endpoints. The WebSocket is described under "Liar's Dice" below. All requests and responses are JSON. Every error has the shape `{ "error": "message" }`. A 400 also includes `issues`, a list of `{ field, message }`.

### `GET /`

Health check. **200** `{ "name": "arcade-api", "ok": true }`

### `POST /api/auth/signup`

Creates an account and logs it in.

```json
{ "email": "ada@example.com", "username": "Ada", "password": "at least 8 chars" }
```

| Status | When |
| --- | --- |
| 201 | Created: `{ user: { id, email, username }, token }` |
| 400 | Invalid email, a username outside 2 to 20 characters, or a password shorter than 8 |
| 409 | An account with that email already exists |

### `POST /api/auth/login`

```json
{ "email": "ada@example.com", "password": "..." }
```

| Status | When |
| --- | --- |
| 200 | `{ user, token }` |
| 400 | Missing or malformed fields |
| 401 | Email or password is wrong |

### `POST /api/auth/logout`

Ends the current session. Needs the bearer token.

| Status | When |
| --- | --- |
| 200 | `{ ok: true }` |
| 401 | No valid session |

### `GET /api/auth/me`

| Status | When |
| --- | --- |
| 200 | `{ user }` |
| 401 | Not logged in |

### `GET /api/games`

Lists games. Works logged in or out.

**200**

```json
{
  "waiting": [/* games waiting for a second player, excluding your own */],
  "mine": [/* games you are playing in (empty when logged out) */],
  "finished": [/* recently finished games anyone can watch */]
}
```

Each list holds up to 20 game summaries, newest first. A summary is `{ id, status, players: [{ id, username }], turn, winner, version, createdAt, updatedAt }` and contains no boards.

### `POST /api/games`

Creates a game with you as the first player. Both fleets are placed randomly on the server: yours, and a spare one for whoever joins.

| Status | When |
| --- | --- |
| 201 | `{ game }`, a game view (see below) |
| 401 | Not logged in |

### `GET /api/games/:id`

Returns one game as the viewer is allowed to see it.

| Status | When |
| --- | --- |
| 200 | `{ game }` |
| 400 | `:id` is not a valid id |
| 401 | Logged out, and the game isn't finished yet |
| 403 | Logged in but not a player, and the game has started |
| 404 | No such game |

### `POST /api/games/:id/players`

Joins a waiting game as the second player.

| Status | When |
| --- | --- |
| 201 | Joined: `{ game }`. The status becomes `placing` |
| 401 | Not logged in |
| 404 | No such game |
| 409 | You're already in it, or it already has two players |

### `POST /api/games/:id/ships`

Locks in your ship positions (the drag-and-drop placement). The server checks that the fleet is exactly the five ships, each inside the board and not overlapping. The game starts once both players have done this. The first player goes first.

```json
{
  "ships": [
    { "name": "carrier", "size": 5, "x": 0, "y": 0, "horizontal": true },
    { "name": "battleship", "size": 4, "x": 0, "y": 2, "horizontal": false }
  ]
}
```

The example shows two of the five ships. `x` is the column and `y` the row, both 0 to 9. A ship runs right from `(x, y)` if `horizontal` is true, otherwise down.

| Status | When |
| --- | --- |
| 200 | `{ game }` |
| 400 | Not a legal fleet |
| 401 | Not logged in |
| 403 | Not a player in this game |
| 404 | No such game |
| 409 | The game has already started, or your ships are already locked in |

### `POST /api/games/:id/shots`

Fires at one square of the opponent's board. Turns alternate after every shot.

```json
{ "x": 3, "y": 7 }
```

| Status | When |
| --- | --- |
| 201 | `{ shot: { x, y, hit, sunk }, game }`. `sunk` is the ship's name when this shot sank it, otherwise `null` |
| 400 | Coordinates missing or outside 0 to 9 |
| 401 | Not logged in |
| 403 | Not a player in this game |
| 404 | No such game |
| 409 | The game isn't in progress, it's not your turn, or you already fired at that square |

### Game views: how hidden ships stay hidden

`views.ts` is the only place a game is turned into a response. `boards` is keyed by player id:

| Viewer | What they get |
| --- | --- |
| A player | Their own board in full. The opponent's board shows only their shots and the ships that are already **sunk** (`opponentView` from arcade-core) |
| Anyone, once the game is finished | Both boards in full |
| Anyone else (a waiting game) | No boards at all |

You can confirm this in the Network tab: the opponent's unsunk ships never appear in any response.

### `GET /api/liars-dice`

**200** `{ mine, live, finished }`. `mine` is the rooms you're in (empty when logged out), `live` is up to 10 other games being played now, which anyone can watch, and `finished` is recently finished games.

### `POST /api/liars-dice`

| Status | When |
| --- | --- |
| 201 | A new room: `{ id }`, its six-character code |
| 401 | Not logged in |

### `GET /api/liars-dice/:id`

Checks a room before joining or watching it. Works logged in or out.

| Status | When |
| --- | --- |
| 200 | `{ status: "active", id, canJoin }`, or `{ status: "finished", game }` with the final standings |
| 404 | No such room |

`canJoin` is false when you're logged out, the game has started without you, or the room is full. You can still watch.

### `POST /api/liars-dice/tickets`

| Status | When |
| --- | --- |
| 201 | `{ ticket }` for opening a socket |
| 401 | Not logged in |

### `GET /api/high-scores`

**200** `{ scores: [{ id, username, wins }] }`: the ten players with the most wins, highest first. `wins` counts finished Battleship and Liar's Dice games together. Works logged in or out.

### Other errors

| Status | When |
| --- | --- |
| 400 | The body isn't valid JSON |
| 404 | Unknown route: `{ "error": "Not found." }` |
| 409 | Two requests changed the same game at once. Every write checks the game's `version`, so the slower one is refused |
| 500 | Unexpected error. Details are logged on the server, never sent back |

## Liar's Dice

### The rules it enforces

Liar's Dice has many versions. This is the one enforced here:

- 3 to 6 players, with five dice each. Everyone rolls at the start of every round.
- **Ones are wild.** They count as every face. A bid on ones counts only ones.
- A bid must raise the last one: **more dice of any face, or the same number of a higher face.** It can't be more than the dice on the table.
- On a challenge, all dice are revealed for 10 seconds. If there are at least as many as the bid, the challenger loses a die. Otherwise the bidder does.
- A random player starts. After that, the loser of each round starts the next one, or the next player still in if the loser is out.
- The last player with dice wins.

### Opening a socket

```
1. browser ──POST /ticket──▶ SvelteKit ──POST /api/liars-dice/tickets (Bearer token)──▶ API
2. browser ◀────────────────────────── ticket ───────────────────────────────────────── API
3. browser ──wss://…/ws, first message: authenticate { ticket }──▶ API
```

The session cookie is `httpOnly` and belongs to the SvelteKit site, so the browser can't send it here. A ticket takes its place. It names the user, is signed with `TICKET_SECRET` (HMAC-SHA256), expires after 15 seconds, and works once. A socket that hasn't joined a room within 10 seconds is closed.

### Spectators

Anyone can watch a game, logged in or not. A logged-out visitor can't get a ticket, so a spectator sends `watch` with the room code as their first message instead of `authenticate`:

```
browser ──wss://…/ws, first message: watch { roomId }──▶ API
```

A ticket proves who a player is, so the server knows whose dice to show and whose moves to accept. A spectator gets neither, so there is nothing to prove. What keeps this safe:

- **Nothing hidden is sent.** Spectators get `Room.stateFor(null)`, where `you` is `null`. It has no dice until a challenge reveals them to everyone.
- **They can only watch.** After `watch`, every message except `ping` is refused with 403, so a spectator can't play or turn into a player on the same socket.
- **They don't affect the game.** They aren't in the player list, don't count towards the three players needed, and don't stop an empty room from closing.
- **There's a limit** of 50 spectators in each room. One more is refused with 409.

### Messages

Every message is JSON: `{ "type": "...", "payload": { ... } }`. The types are `ClientMessage` and `ServerMessage` in `@zgdhdnd/arcade-core`, imported here and in the site.

**Browser to server**

| `type` | `payload` | Meaning |
| --- | --- | --- |
| `authenticate` | `{ ticket }` | Must come first, for players |
| `watch` | `{ roomId }` | Watch a room without a ticket. Must come first, for spectators |
| `join` | `{ roomId }` | Take a seat, or come back to yours |
| `start` | `{}` | Start the game. Any player can, once three are connected |
| `bid` | `{ quantity, face }` | Make or raise a bid, on your turn |
| `challenge` | `{}` | Call the last bidder a liar, on your turn |
| `leave` | `{}` | Leave for good, giving up your dice |
| `ping` | `{}` | Check that the connection still works |

**Server to browser**

| `type` | `payload` | Meaning |
| --- | --- | --- |
| `authenticated` | `{ userId }` | The ticket was accepted |
| `state` | a `RoomState` | The whole room as you may see it, sent after every change |
| `error` | `{ status, message }` | Your last message was refused |
| `pong` | `{}` | The answer to `ping` |

`RoomState` is `{ id, status, players, you, round, turn, bid, lastRound, winner, msLeft }`:

- `status` is `lobby`, `bidding`, `reveal`, `paused` or `finished`.
- `players` lists everyone's `id`, `username`, `connected` and `diceCount`.
- `you` is `{ id, dice }`, or `null` for a spectator, and is the only place unrevealed dice appear.
- `lastRound` is how the last round ended. After a challenge it includes everyone's dice.
- `msLeft` is the time left on the clock.

Every message is checked with zod before it is used. Wrong JSON, unknown types, extra fields and wrong values all get an `error` with status 400.

**Close codes** are 4000 plus an HTTP status: 4401 (ticket refused), 4404 (no such room), 4409 (can't join, or too many spectators), 4410 (the room closed, or you left).

### Hidden dice

`Room.stateFor(userId)` in `room.ts` is the only function that builds a `state` message, and it builds a separate one for each player, and one for all spectators. It copies only that player's dice into it, so other players' dice never reach your browser until a challenge reveals them.

### Disconnecting and coming back

- A closed tab closes its socket, so everyone sees it at once. For connections that die silently, the server pings every 5 seconds and drops any that don't answer.
- A dropped player keeps their seat and dice. Joining again sends them the current state.
- **The game never gets stuck:** each turn has 45 seconds, and running out costs a die, whether or not the player is connected.
- If fewer than two players with dice are connected, the game pauses for 60 seconds. Then the one still there wins, or the room closes if nobody is.
- A waiting room closes after 15 minutes with nobody coming or going, so a forgotten tab doesn't keep the server awake.

Games being played are kept in memory, so restarting the server ends them. Finished games are saved in MongoDB.

## Chat

There is one chat room for every player. Browsers open a WebSocket to `/ws/chat`, on the same port as everything else, and log in with the same kind of ticket as Liar's Dice.

**Browser to server**

| `type` | `payload` | Meaning |
| --- | --- | --- |
| `authenticate` | `{ ticket }` | Must come first, within 10 seconds |
| `message` | `{ text }` | Say something: 1 to 500 characters |
| `older` | `{ before }` | Get the 50 messages before the one with this id |
| `ping` | `{}` | Check that the connection still works |

**Server to browser**

| `type` | `payload` | Meaning |
| --- | --- | --- |
| `history` | `{ messages, more }` | The latest 50 messages, sent after logging in. `more` is true if there are older ones |
| `older` | `{ messages, more }` | The answer to `older` |
| `message` | `{ id, userId, username, text, sentAt }` | Someone's new message, sent to everyone in the chat |
| `error` | `{ message }` | Your last message was refused |
| `pong` | `{}` | The answer to `ping` |

- **Permanent:** a message is saved in MongoDB before anyone sees it, and nothing ever deletes it.
- **The sender can't be faked.** The name comes from the ticket, not from the message.
- **Nothing is missed while joining.** Joining and sending wait in one queue, so each message is either in the `history` or arrives after it.
- Each connection can send one message every 0.3 seconds. A bad ticket closes the socket with 4401.

## Data model (MongoDB)

| Collection | Fields |
| --- | --- |
| `users` | `email` (unique index), `username`, `passwordHash`, `createdAt` |
| `sessions` | `_id` = SHA-256 of the token, `userId`, `expiresAt` (TTL index) |
| `games` | `status` (`waiting` → `placing` → `playing` → `finished`), `players` (each with `userId`, `username`, `board` {ships, shots}, `ready`), `spareBoard`, `turn`, `winner`, `version`, timestamps |
| `diceGames` | `_id` = the room code, `players` in finishing order, `rounds`, `startedAt`, `finishedAt` |
| `chatMessages` | `userId`, `username`, `text`, `sentAt` |

## Code layout

```
src/
  index.ts          reads the environment and starts the server (production)
  dev.ts            starts a local MongoDB if needed, then index.ts
  server.ts         runs HTTP and WebSockets on one port
  app.ts            the Hono app: routes, 404 and onError
  db.ts             MongoDB connection, collection types and indexes
  auth.ts           sessions, the middleware that reads the bearer token, requireUser
  validation.ts     zod schemas for every request body and :id
  views.ts          shapes games for responses (hides unsunk ships)
  routes/auth.ts    /api/auth/*
  routes/games.ts   /api/games/*
  routes/liars-dice.ts   /api/liars-dice/*
  routes/high-scores.ts  /api/high-scores
  heartbeat.ts      drops sockets that stop answering
  chat/
    messages.ts     the chat's messages, and checking the incoming ones
    sockets.ts      logs each socket in and reads its messages
    chat.ts         saves messages and sends them to everyone
  liars-dice/
    tickets.ts      signs and checks socket tickets
    messages.ts     checks every incoming message
    sockets.ts      connects each socket to a room
    room.ts         one game: turns, clock, presence, and what each player may see
    rooms.ts        every open room, and saving finished games
test/api.test.ts         accounts and Battleship
test/liars-dice.test.ts  Liar's Dice, played over real sockets
test/chat.test.ts        the chat, over real sockets
```

## Deploy to Render

1. Create a free MongoDB Atlas cluster. Add a database user, and under Network Access allow `0.0.0.0/0`, since Render's addresses change.
2. Publish `@zgdhdnd/arcade-core` to npm, because `npm install` needs it. Then, in Render, create a **Web Service** from this repository:
   - Build command: `npm ci --include=dev && npm run build`
   - Start command: `npm start`
   - Environment: `MONGODB_URI` = your Atlas connection string, and `TICKET_SECRET` = a long random string (Render's Generate button makes one)
3. Open the service URL. `/` should answer `{"name":"arcade-api","ok":true}`.

Free Render services sleep after a period of inactivity, and take up to a minute to wake. When someone opens the site, it sends one request here to start that. Nothing pings on a timer to keep the service awake.

## Credits

Built with Hono, ws, the MongoDB Node driver, bcrypt and zod. This README and much of the code were written with help from Claude Code (Anthropic).
