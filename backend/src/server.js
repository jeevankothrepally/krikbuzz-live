require('dotenv').config();
const http = require('http');
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { WebSocketServer } = require('ws');
const { PrismaClient } = require('@prisma/client');
const { generateCommentary, isAbusiveMessage, answerMatchQuestion } = require('./ai');

const prisma = new PrismaClient();
const app = express();
app.use(cors());
app.use(express.json());

const JWT_SECRET = process.env.JWT_SECRET || 'krikbuzz-super-secret-key';
const PORT = process.env.PORT || 4000;

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcastToMatch(matchId, payload) {
  const message = JSON.stringify(payload);
  wss.clients.forEach((client) => {
    if (client.readyState === 1 && (!client.matchId || client.matchId === matchId)) {
      client.send(message);
    }
  });
}

wss.on('connection', (socket, req) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathMatch = url.pathname.match(/^\/ws\/([^/]+)$/);
    socket.matchId = pathMatch
      ? decodeURIComponent(pathMatch[1])
      : (url.searchParams.get('matchId') || 'demo');
    const since = Number.parseInt(url.searchParams.get('since') || '0', 10);
    socket.since = Number.isNaN(since) ? 0 : since;
  } catch {
    socket.matchId = 'demo';
    socket.since = 0;
  }

  prisma.ball.findMany({
    where: {
      matchId: socket.matchId,
      seq: { gt: socket.since },
    },
    orderBy: { seq: 'asc' },
  }).then((missedBalls) => {
    if (socket.readyState !== 1) return;
    missedBalls.forEach((ball) => {
      socket.send(JSON.stringify({ type: 'ball', ...ball }));
    });
  }).catch((err) => {
    console.error('Failed to replay missed balls:', err);
  });

  socket.on('message', (raw) => {
    try {
      const message = JSON.parse(raw.toString());
      if (message.type === 'subscribe' && typeof message.matchId === 'string') {
        socket.matchId = message.matchId;
      }
    } catch {
      // Ignore malformed WebSocket messages.
    }
  });
});

// --- Cricket Math & Scoring Helpers (M2 & M4) ---
function formatOvers(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function calcRunRate(runs, legalBalls) {
  if (legalBalls === 0) return '0.00';
  return (runs / (legalBalls / 6)).toFixed(2);
}

function getBucket(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

function scorePrediction(predicted, actualBucket) {
  if (predicted === actualBucket) return 10;
  const order = ['0-5', '6-10', '11+'];
  if (Math.abs(order.indexOf(predicted) - order.indexOf(actualBucket)) === 1) return 3;
  return 0;
}

// --- Auth & Role Middleware (M1) ---
function authRequired(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing Bearer token' });
  }
  try {
    req.user = jwt.verify(header.slice(7), JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function adminRequired(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Admin role required' });
  }
  next();
}

// --- M1: Health & Authentication Routes ---
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.post('/api/auth/signup', async (req, res) => {
  try {
    const { email, password, name, role } = req.body;
    if (!email || !password || !name) {
      return res.status(400).json({ error: 'email, password, and name are required' });
    }
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const assignedRole = role === 'admin' ? 'admin' : 'fan';
    const user = await prisma.user.create({
      data: { email, passwordHash, name, role: assignedRole },
    });

    const token = jwt.sign(
      { id: user.id, email: user.email, name: user.name, role: user.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.status(201).json({
      token,
      user: { id: user.id, email: user.email, name: user.name, role: user.role, points: user.points },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'email and password are required' });
    }
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { id: user.id, email: user.email, name: user.name, role: user.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      token,
      user: { id: user.id, email: user.email, name: user.name, role: user.role, points: user.points },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- M2: Matches & Sequenced Ball Replay ---
app.get('/api/matches', async (req, res) => {
  try {
    const matches = await prisma.match.findMany();
    const formatted = matches.map((m) => ({
      ...m,
      score: `${m.runs}/${m.wickets}`,
      overs: formatOvers(m.legalBalls),
      runRate: calcRunRate(m.runs, m.legalBalls),
    }));
    res.json(formatted);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/matches/:id/simulate', authRequired, adminRequired, async (req, res) => {
  try {
    const match = await prisma.match.findUnique({ where: { id: req.params.id } });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    const ball = await stepSimulation(req.params.id);
    if (!ball) {
      return res.status(409).json({ error: 'Match is not live or a simulation is already running' });
    }
    res.json({ ball, ballEvent: ball });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/matches/:id/balls', async (req, res) => {
  try {
    const since = parseInt(req.query.since || '0', 10);
    const balls = await prisma.ball.findMany({
      where: {
        matchId: req.params.id,
        seq: { gt: isNaN(since) ? 0 : since },
      },
      orderBy: { seq: 'asc' },
    });
    res.json({ balls });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- M4: Over Predictions & Live Leaderboard ---
app.post('/api/matches/:id/predictions', authRequired, async (req, res) => {
  try {
    const { innings, over, bucket } = req.body;
    const matchId = req.params.id;
    const validBuckets = ['0-5', '6-10', '11+'];

    if (!validBuckets.includes(bucket) || typeof innings !== 'number' || typeof over !== 'number') {
      return res.status(400).json({ error: 'Invalid innings, over, or bucket (must be 0-5, 6-10, or 11+)' });
    }

    const match = await prisma.match.findUnique({ where: { id: matchId } });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    const currentOver = Math.floor(match.legalBalls / 6);
    const ballsIntoCurrentOver = match.legalBalls % 6;
    if (
      innings < match.innings ||
      (innings === match.innings && (over < currentOver || (over === currentOver && ballsIntoCurrentOver > 0)))
    ) {
      return res.status(409).json({ error: 'Prediction window for this over is locked' });
    }

    const prediction = await prisma.prediction.create({
      data: { userId: req.user.id, matchId, innings, over, bucket },
    });
    res.status(201).json(prediction);
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'Duplicate prediction: already predicted for this over' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/matches/:id/leaderboard', async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      orderBy: [{ points: 'desc' }, { createdAt: 'asc' }],
      take: 25,
      select: { id: true, name: true, points: true },
    });
    res.json({ leaderboard: users });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- M5: Fan Chat (Rate Limit: 5 msgs / 10s + AI Moderation: HTTP 422) ---
app.get('/api/matches/:id/chat', async (req, res) => {
  try {
    const messages = await prisma.chatMessage.findMany({
      where: { matchId: req.params.id },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    res.json({ messages: messages.reverse() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const rateLimitMap = new Map();

app.post('/api/matches/:id/chat', authRequired, async (req, res) => {
  try {
    const { text } = req.body;
    const matchId = req.params.id;
    if (!text || !text.trim()) {
      return res.status(400).json({ error: 'Message text is required' });
    }

    const now = Date.now();
    const key = `${req.user.id}:${matchId}`;
    const recent = (rateLimitMap.get(key) || []).filter((ts) => now - ts < 10000);
    if (recent.length >= 5) {
      return res.status(429).json({ error: 'Rate limit exceeded: max 5 messages per 10 seconds' });
    }
    recent.push(now);
    rateLimitMap.set(key, recent);

    if (await isAbusiveMessage(text)) {
      return res.status(422).json({ error: 'Message blocked by AI moderation' });
    }

    const msg = await prisma.chatMessage.create({
      data: {
        matchId,
        userId: req.user.id,
        userName: req.user.name,
        text: text.trim(),
      },
    });

    broadcastToMatch(matchId, { type: 'chat', message: msg });
    res.status(201).json(msg);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- M6(b): Grounded "Ask the Match" Q&A ---
app.post('/api/matches/:id/ask', async (req, res) => {
  try {
    const { question } = req.body;
    if (!question || !question.trim()) {
      return res.status(400).json({ error: 'question is required' });
    }

    const match = await prisma.match.findUnique({ where: { id: req.params.id } });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    const balls = await prisma.ball.findMany({
      where: { matchId: match.id },
      orderBy: { seq: 'asc' },
    });

    const batterStats = {};
    const bowlerStats = {};
    let totalExtras = 0;
    const boundaries = { fours: 0, sixes: 0 };

    for (const b of balls) {
      if (!batterStats[b.batter]) {
        batterStats[b.batter] = { runs: 0, ballsFaced: 0, fours: 0, sixes: 0 };
      }
      if (!b.isExtra || b.extraType === 'NB') {
        batterStats[b.batter].runs += b.runs;
        if (!b.isExtra) batterStats[b.batter].ballsFaced += 1;
        if (b.runs === 4) {
          batterStats[b.batter].fours += 1;
          boundaries.fours += 1;
        }
        if (b.runs === 6) {
          batterStats[b.batter].sixes += 1;
          boundaries.sixes += 1;
        }
      }

      if (!bowlerStats[b.bowler]) {
        bowlerStats[b.bowler] = { wickets: 0, runsConceded: 0, legalBalls: 0 };
      }
      const ballRuns = b.runs + (b.isExtra ? 1 : 0);
      bowlerStats[b.bowler].runsConceded += ballRuns;
      if (b.isExtra) totalExtras += 1;
      else bowlerStats[b.bowler].legalBalls += 1;
      if (b.isWicket) bowlerStats[b.bowler].wickets += 1;
    }

    const matchContext = {
      matchId: match.id,
      teams: `${match.teamA} vs ${match.teamB}`,
      battingTeam: match.innings === 1 ? match.teamA : match.teamB,
      bowlingTeam: match.innings === 1 ? match.teamB : match.teamA,
      innings: match.innings,
      score: `${match.runs}/${match.wickets}`,
      totalRuns: match.runs,
      wicketsLost: match.wickets,
      overs: formatOvers(match.legalBalls),
      runRate: calcRunRate(match.runs, match.legalBalls),
      status: match.status,
      batterStats,
      bowlerStats,
      boundaries,
      totalExtras,
      recentBalls: balls.slice(-12).map((ball) => ({
        seq: ball.seq,
        innings: ball.innings,
        over: `${ball.overNumber}.${ball.ballInOver}`,
        batter: ball.batter,
        bowler: ball.bowler,
        runs: ball.runs,
        isExtra: ball.isExtra,
        extraType: ball.extraType,
        isWicket: ball.isWicket,
      })),
    };

    const answer = await answerMatchQuestion(question.trim(), matchContext);
    res.json({ answer });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Live transport and deterministic match simulation ---
const simLocks = new Set();

async function stepSimulation(matchId) {
  if (simLocks.has(matchId)) return null;
  simLocks.add(matchId);

  try {
    const match = await prisma.match.findUnique({ where: { id: matchId } });
    if (!match || match.status !== 'live') return null;

    const overNumber = Math.floor(match.legalBalls / 6);
    const ballNumber = (match.legalBalls % 6) + 1;
    const isExtra = Math.random() < 0.12;
    const extraType = isExtra ? (Math.random() < 0.7 ? 'WD' : 'NB') : null;
    const isWicket = !isExtra && Math.random() < 0.08;
    const runChoices = [0, 1, 1, 2, 3, 4, 6];
    const runs = isExtra ? 0 : runChoices[Math.floor(Math.random() * runChoices.length)];

    const batters = ['Virat Kohli', 'Rohit Sharma', 'KL Rahul', 'Shreyas Iyer'];
    const bowlers = ['Mitchell Starc', 'Pat Cummins', 'Josh Hazlewood'];
    const batter = batters[Math.floor(Math.random() * batters.length)];
    const bowler = bowlers[Math.floor(Math.random() * bowlers.length)];

    const lastBall = await prisma.ball.findFirst({
      where: { matchId },
      orderBy: { seq: 'desc' },
    });

    const ballEvent = await prisma.ball.create({
      data: {
        matchId,
        seq: (lastBall?.seq || 0) + 1,
        innings: match.innings,
        overNumber,
        ballInOver: ballNumber,
        batter,
        bowler,
        runs,
        isExtra,
        extraType,
        isWicket,
        commentary: '',
      },
    });

    const ballRuns = runs + (isExtra ? 1 : 0);
    await prisma.match.update({
      where: { id: matchId },
      data: {
        runs: { increment: ballRuns },
        wickets: { increment: isWicket ? 1 : 0 },
        legalBalls: { increment: isExtra ? 0 : 1 },
      },
    });

    broadcastToMatch(matchId, { type: 'ball', ...ballEvent });

    generateCommentary(ballEvent).then(async (commentary) => {
      try {
        await prisma.ball.update({
          where: { id: ballEvent.id },
          data: { commentary },
        });
        broadcastToMatch(matchId, {
          type: 'commentary',
          seq: ballEvent.seq,
          commentary,
        });
      } catch (err) {
        console.error('Failed to save ball commentary:', err);
      }
    }).catch((err) => {
      console.error('Failed to generate ball commentary:', err);
    });

    const updatedMatch = await prisma.match.findUnique({ where: { id: matchId } });
    if (!isExtra && updatedMatch && updatedMatch.legalBalls > 0 && updatedMatch.legalBalls % 6 === 0) {
      const overBalls = await prisma.ball.findMany({
        where: { matchId, innings: updatedMatch.innings, overNumber },
      });
      const overRuns = overBalls.reduce((sum, ball) => {
        return sum + ball.runs + (ball.isExtra ? 1 : 0);
      }, 0);
      const actualBucket = getBucket(overRuns);

      const pendingPredictions = await prisma.prediction.findMany({
        where: { matchId, innings: updatedMatch.innings, over: overNumber, scored: false },
      });

      for (const prediction of pendingPredictions) {
        const points = scorePrediction(prediction.bucket, actualBucket);
        await prisma.prediction.update({
          where: { id: prediction.id },
          data: { points, scored: true },
        });
        if (points > 0) {
          await prisma.user.update({
            where: { id: prediction.userId },
            data: { points: { increment: points } },
          });
        }
      }

      broadcastToMatch(matchId, {
        type: 'over_complete',
        over: overNumber,
        actualBucket,
      });
    }

    if (updatedMatch && (updatedMatch.legalBalls >= 120 || updatedMatch.wickets >= 10)) {
      await prisma.$transaction([
        prisma.ball.deleteMany({ where: { matchId } }),
        prisma.prediction.deleteMany({ where: { matchId } }),
        prisma.match.update({
          where: { id: matchId },
          data: {
            innings: 1,
            runs: 0,
            wickets: 0,
            legalBalls: 0,
            status: 'live',
          },
        }),
      ]);
      broadcastToMatch(matchId, { type: 'match_reset', matchId });
    }

    return ballEvent;
  } finally {
    simLocks.delete(matchId);
  }
}

if (require.main === module) {
  server.listen(PORT, async () => {
    console.log(`Krikbuzz Live server running on port ${PORT}`);
    await prisma.match.upsert({
      where: { id: 'demo' },
      update: {},
      create: { id: 'demo', teamA: 'IND', teamB: 'AUS' },
    });
    setInterval(() => stepSimulation('demo'), 3000);
  });
}

module.exports = { app, server, wss, stepSimulation, broadcastToMatch };