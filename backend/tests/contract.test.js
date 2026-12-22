import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';

const { app } = require('../src/server');
const prisma = new PrismaClient();

describe('Krikbuzz Live — Full API Contract & Edge Cases', () => {
  let fanToken = '';
  let adminToken = '';

  beforeAll(async () => {
    await prisma.match.upsert({
      where: { id: 'demo' },
      update: { status: 'live' },
      create: { id: 'demo', teamA: 'IND', teamB: 'AUS', status: 'live' },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('M1: GET /api/health returns 200 { status: "ok" }', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('M1: POST /api/auth/signup creates a fan user and returns token', async () => {
    const email = `fan_${Date.now()}@test.com`;
    const res = await request(app)
      .post('/api/auth/signup')
      .send({ email, password: 'password123', name: 'Test Fan' });

    expect(res.status).toBe(201);
    expect(res.body.token).toBeDefined();
    expect(res.body.user.role).toBe('fan');
    fanToken = res.body.token;
  });

  it('M1: POST /api/auth/signup creates an admin user when role="admin"', async () => {
    const email = `admin_${Date.now()}@test.com`;
    const res = await request(app)
      .post('/api/auth/signup')
      .send({ email, password: 'password123', name: 'Test Admin', role: 'admin' });

    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('admin');
    adminToken = res.body.token;
  });

  it('M1: POST /api/matches/demo/simulate rejects non-admin fan with HTTP 403', async () => {
    const res = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${fanToken}`);

    expect(res.status).toBe(403);
  });

  it('M2: POST /api/matches/demo/simulate allows admin and GET /balls?since=0 returns ascending seq', async () => {
    const simRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(simRes.status).toBe(200);
    expect(simRes.body.ball).toBeDefined();

    const ballsRes = await request(app).get('/api/matches/demo/balls?since=0');
    expect(ballsRes.status).toBe(200);
    expect(Array.isArray(ballsRes.body.balls)).toBe(true);
    expect(ballsRes.body.balls.length).toBeGreaterThan(0);

    const seqs = ballsRes.body.balls.map((b) => b.seq);
    const sorted = [...seqs].sort((a, b) => a - b);
    expect(seqs).toEqual(sorted);
  });

  it('M4: POST /api/matches/demo/predictions accepts future over once and rejects duplicate with 409', async () => {
    const first = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 19, bucket: '6-10' });

    expect(first.status).toBe(201);

    const duplicate = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 19, bucket: '11+' });

    expect(duplicate.status).toBe(409);
  });

  it('M5: POST /api/matches/demo/chat blocks abusive text with HTTP 422', async () => {
    const res = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'You are an idiot!' });

    expect(res.status).toBe(422);
  });

  it('M5: POST /api/matches/demo/chat enforces rate limit (HTTP 429 after 5 messages in 10s)', async () => {
    // Send 4 clean messages (the 422 above already counted as attempt #1 in the sliding window)
    for (let i = 0; i < 4; i++) {
      const okRes = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ text: `Great shot #${i}!` });
      expect(okRes.status).toBe(201);
    }

    // 6th attempt within 10 seconds must fail with 429
    const rateLimited = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'One message too many' });

    expect(rateLimited.status).toBe(429);
  });

  it('M6: POST /api/matches/demo/ask returns grounded { answer }', async () => {
    const res = await request(app)
      .post('/api/matches/demo/ask')
      .send({ question: 'What is the current score and run rate?' });

    expect(res.status).toBe(200);
    expect(typeof res.body.answer).toBe('string');
    expect(res.body.answer.length).toBeGreaterThan(0);
  });
});