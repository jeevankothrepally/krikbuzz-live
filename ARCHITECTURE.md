# System Architecture — Krikbuzz Live

## High-Level System Diagram

```text
+-----------------------------------+

|     Mobile-First React Client     |
| (Scoreboard, Feed, Predict, Chat) |
+--------+-----------------+--------+

         | REST (HTTPS)    | WebSocket (/ws?matchId=demo&since=X)
         v                 v
+-----------------------------------+

|     Node.js + Express + ws Hub    |
|  - JWT Auth & Role Guards         |
|  - 3s Demo Ball Simulator Loop    |
|  - Rate Limiter (5 msgs / 10s)    |
|  - Deterministic Stats Aggregator |
+--------+-----------------+--------+

         | Prisma ORM      | Async Fire-and-Forget / Grounded Prompt
         v                 v
+----------------+ +----------------+

|   PostgreSQL   | |  Gemini 2.5    |
| (Users, Match, | |  Flash API     |
|  Balls, Preds, | | (Commentary,   |
|  ChatMessages) | |  Mod, Q&A)     |
+----------------+ +----------------+
```

---

## Data Model (PostgreSQL via Prisma)

1. **`User`**: Stores `id`, `email` (unique), `passwordHash`, `name`, `role` (`"fan"` | `"admin"`), and cumulative `points` for the leaderboard.
2. **`Match`**: Tracks live aggregate state (`id = "demo"`, `teamA`, `teamB`, `innings`, `runs`, `wickets`, `legalBalls`, `status`). Storing `legalBalls` separately from total deliveries ensures overs (`Math.floor(legalBalls / 6).legalBalls % 6`) and run rate are always accurate even when wides/no-balls occur.
3. **`Ball`**: Stores every delivery with a composite unique index `@@unique([matchId, seq])`. Includes `seq` (strictly increasing integer), `innings`, `overNumber`, `ballInOver`, `runs`, `isExtra`, `extraType`, `isWicket`, `batter`, `bowler`, and `commentary`.
4. **`Prediction`**: Stores fan predictions per over with a composite unique constraint `@@unique([userId, matchId, innings, over])` to prevent duplicate submissions at the database level. Tracks `bucket` (`"0-5"`, `"6-10"`, `"11+"`), `points`, and `scored`.
5. **`ChatMessage`**: Persists moderated fan messages (`matchId`, `userId`, `userName`, `text`, `createdAt`).

---

## Key Engineering Decisions & Trade-Offs

### 1. Zero-Miss Reconnect Replay
When a mobile fan drops offline and reconnects to `/ws?matchId=demo&since=<lastSeenSeq>`:
1. The WebSocket connection handler parses `matchId` and `since` from the query string.
2. It queries PostgreSQL for all balls where `seq > since` ordered ascending and replays them in sequence so the client fills any gap seamlessly.
3. Any subsequent live ball broadcasts (`{ type: "ball", ...ball }`) continue in monotonic `seq` order, and the client deduplicates by `seq`.

### 2. Non-Blocking AI Commentary & Anti-Hallucination Q&A
* **Sub-Second Delivery Guarantee:** In `stepSimulation()`, the ball is persisted to PostgreSQL and broadcast over WebSockets immediately (`<50ms`). `generateCommentary()` runs asynchronously in a non-blocking `.then()` chain and broadcasts a `type: "commentary"` patch once ready, ensuring external LLM latency never delays the live feed.
* **Preventing AI Stat Hallucinations:** For `POST /api/matches/:id/ask`, the backend deterministically computes exact match aggregates (score, overs, run rate, per-batter runs/balls, per-bowler wickets/runs, and the last 12 deliveries) in Node.js into a compact JSON object. The Gemini prompt explicitly forbids performing math or guessing missing metrics, instructing the model to reply *"I don't have enough match data to answer that"* when a requested stat is absent.

### 3. Prediction Locking & Scoring
* **Locking:** `POST /api/matches/:id/predictions` checks the match's current `innings`, `currentOver = Math.floor(legalBalls / 6)`, and `ballsIntoCurrentOver = legalBalls % 6`. Any attempt to predict an over that has already started (`ballsIntoCurrentOver > 0` for the current over) or passed is rejected with `HTTP 409`.
* **Scoring:** On the 6th legal ball of an over, the backend sums total runs (including extras) in that over, maps the total to `"0-5"`, `"6-10"`, or `"11+"`, and awards `10` points for an exact match or `3` points for an adjacent bucket.

---

## Bottleneck Analysis: What Breaks First at 100,000 Fans?

1. **Single-Node WebSocket Memory & File Descriptors:**
   * *Bottleneck:* A single Node.js process holding 100,000 concurrent TCP/WebSocket connections will hit OS file descriptor (`ulimit`) and RAM limits, and CPU time spent serializing JSON for 100k sockets in one event loop will push delivery latency past the 1-second target.
   * *Solution:* Run multiple stateless WebSocket gateway instances behind a load balancer and use **Redis Pub/Sub** so the simulator publishes each ball once to Redis, and each node fans out to its local slice of ~10k–20k sockets.
2. **Database Read Storms on Mass Reconnect:**
   * *Bottleneck:* During a live cricket match, brief cellular network drops cause tens of thousands of fans to reconnect simultaneously, triggering 100k concurrent `SELECT * FROM Ball WHERE seq > X` queries against PostgreSQL.
   * *Solution:* Maintain a **Redis Sorted Set** (ring buffer of the last 200 balls scored by `seq`) so reconnect catch-up reads are served directly from memory in sub-millisecond time without touching PostgreSQL.
3. **In-Memory Chat Rate Limiter State:**
   * *Bottleneck:* The current `Map`-based rate limiter (`5 msgs / 10s`) is local to a single Node instance.
   * *Solution:* Move rate-limit counters to **Redis** (`INCR` + `EXPIRE` sliding window) so limits are enforced consistently across horizontally scaled API servers.