# Krikbuzz Live — Real-Time Cricket Match Centre with AI

A mobile-first, real-time cricket match centre featuring sub-second WebSocket score updates, zero-miss network reconnect replay, over-by-over fan predictions with a live leaderboard, rate-limited AI-moderated fan chat, and grounded AI commentary and Q&A.

---

## Live Links & Test Credentials
* **Live Web App (Frontend):** `https://krikbuzz-live-omega-eight.vercel.app/`
* **Live API & WebSocket Server (Backend):** `https://krikbuzz-live-api-ejaw.onrender.com`
* **Test Fan Account:**
  * **Email:** `fan@demo.com`
  * **Password:** `password123`
  * *(Or register a new fan account directly via the UI or `POST /api/auth/signup`)*

---

## Feature Status Checklist

| Requirement | Status | Implementation Summary |
| :--- | :---: | :--- |
| **M1: Auth & Roles** | Done | JWT Bearer auth (`/signup`, `/login`) with server-enforced `fan` and `admin` roles (`403` on non-admin `/simulate`). |
| **M2: Live Feed & Cricket Math** | Done | Strictly increasing integer `seq` per delivery; overs and run rate count legal balls only (wides/no-balls increment runs & `seq` without advancing overs). |
| **M3: Realtime & Reconnect Replay** | Done | `/ws?matchId=demo&since=<seq>` replays all missed balls from PostgreSQL in ascending order before live streaming. |
| **M4: Over Predictions & Leaderboard** | Done | Locks predictions once the over begins (`409`), enforces 1 prediction per fan per over via DB unique constraint, and scores `10` pts (exact) / `3` pts (adjacent). |
| **M5: Fan Chat & Moderation** | Done | Realtime WebSocket broadcast with sliding-window rate limit (`5 msgs / 10s` -> `429`) and AI abuse filter (`422`). |
| **M6: Non-Blocking AI & Grounded Q&A** | Done | Fire-and-forget Gemini commentary (never delays `<1s` ball fan-out) + deterministic JSON-grounded Q&A that refuses unanswerable queries. |
| **M7: Mobile-First UX & Offline Cache** | Done | Responsive mobile layout, accessible form labels, loading/empty states, and `localStorage` scorecard persistence when offline. |

---

## Local Setup Instructions

### Prerequisites
* Node.js v18+
* A PostgreSQL database URL (e.g., Neon or local Postgres)
* A Google Gemini API key

### 1. Clone & Install
```bash
git clone https://github.com
cd krikbuzz-live
```

### 2. Backend Setup
```bash
cd backend
npm install
cp .env.example .env
```
Fill in `backend/.env`:
```env
DATABASE_URL="postgresql://user:password@host/dbname?sslmode=require"
JWT_SECRET="replace_with_a_strong_secret"
GEMINI_API_KEY="your_gemini_api_key"
PORT=4000
```
Push the Prisma schema to PostgreSQL and start the server:
```bash
npx prisma db push
node src/server.js
```

### 3. Frontend Setup
Open a new terminal:
```bash
cd frontend
npm install
cp .env.example .env
```
Fill in `frontend/.env`:
```env
VITE_API_URL=http://localhost:4000
VITE_WS_URL=ws://localhost:4000
```
Start the dev server:
```bash
npm run dev
```
Open `http://localhost:5173` in your browser.

---

## Running Automated Contract & Unit Tests
With `DATABASE_URL` configured in `backend/.env`:
```bash
cd backend
npx vitest run
```
This verifies `/api/health`, `/api/auth/signup`, role enforcement (`403` on non-admin `/simulate`), prediction locking/duplicates (`409`), AI chat moderation (`422`), rate limiting (`429`), and grounded Q&A.

---

## AI Usage Log
* **Tools Used:** AI coding assistance (Gemini / GitHub Copilot) was used during development to scaffold initial Express/Prisma boilerplate, Tailwind CSS mobile components, and contract test templates.
* **Human Review & Ownership:** All core real-time architecture—including the atomic sequence numbering, WebSocket reconnect replay logic, legal-ball cricket math, sliding-window rate limiter, and anti-hallucination prompt guardrails—was reviewed, tested locally under simulated network drops, and verified end-to-end.