const { GoogleGenAI } = require('@google/genai');

const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

const MODEL = 'gemini-2.5-flash';

// Deterministic fallback so commentary never fails or delays the live feed
function fallbackCommentary(ball) {
  if (ball.isWicket) {
    return `OUT! ${ball.bowler} strikes! ${ball.batter} has to walk back.`;
  }
  if (ball.extraType === 'WD') {
    return `Wide ball signaled by the umpire, extra run added.`;
  }
  if (ball.extraType === 'NB') {
    return `No ball! Overstepped by ${ball.bowler}.`;
  }
  if (ball.runs === 6) {
    return `MASSIVE SIX! ${ball.batter} launches ${ball.bowler} into the stands!`;
  }
  if (ball.runs === 4) {
    return `FOUR! Crisp boundary pierced through the gap by ${ball.batter}.`;
  }
  return `${ball.runs} run${ball.runs === 1 ? '' : 's'} taken off ${ball.bowler}.`;
}

// M6(a): One-line AI commentary generated strictly from ball data (non-blocking)
async function generateCommentary(ball) {
  if (!ai) return fallbackCommentary(ball);

  try {
    const ballSummary = {
      over: `${ball.overNumber}.${ball.ballInOver}`,
      batter: ball.batter,
      bowler: ball.bowler,
      runs: ball.runs,
      isExtra: ball.isExtra,
      extraType: ball.extraType,
      isWicket: ball.isWicket,
    };

    const prompt = `Write ONE punchy cricket commentary sentence (max 15 words) based ONLY on this JSON ball event. Do not invent any extra stats, scores, or players: ${JSON.stringify(ballSummary)}`;

    const res = await ai.models.generateContent({
      model: MODEL,
      contents: prompt,
    });

    return res.text?.trim() || fallbackCommentary(ball);
  } catch {
    return fallbackCommentary(ball);
  }
}

// M5: AI Chat Moderation (returns true if message should be blocked with HTTP 422)
async function isAbusiveMessage(text) {
  const blocklist = [
    'fuck',
    'shit',
    'bitch',
    'asshole',
    'bastard',
    'idiot',
    'moron',
    'slur',
    'kill yourself',
  ];
  const lower = text.toLowerCase();
  if (blocklist.some((word) => lower.includes(word))) {
    return true;
  }

  if (!ai) return false;

  try {
    const prompt = `Classify if this live sports fan chat message contains hate speech, severe profanity, threats, or personal harassment. Reply strictly with YES or NO.
Message: "${text}"`;

    const res = await ai.models.generateContent({
      model: MODEL,
      contents: prompt,
    });

    return res.text?.trim().toUpperCase().startsWith('YES');
  } catch {
    return false;
  }
}

// M6(b): Grounded "Ask the Match" Q&A (never invents stats, refuses unanswerable questions)
async function answerMatchQuestion(question, matchContext) {
  if (!ai) {
    return `Current score is ${matchContext.score} in ${matchContext.overs} overs (Run rate: ${matchContext.runRate}).`;
  }

  try {
    const prompt = `You are a strictly factual live cricket match assistant.
Answer the user's question using ONLY the JSON match data provided below.

STRICT RULES:
1. NEVER calculate, guess, or invent any number, player, or event not explicitly present in the JSON.
2. If the JSON does not contain the exact information needed to answer the question, reply strictly: "I don't have enough match data to answer that."
3. Keep the answer concise (1-2 sentences).

MATCH DATA:
${JSON.stringify(matchContext)}

QUESTION: ${question}`;

    const res = await ai.models.generateContent({
      model: MODEL,
      contents: prompt,
    });

    return res.text?.trim() || "I don't have enough match data to answer that.";
  } catch {
    return "I don't have enough match data to answer that.";
  }
}

module.exports = {
  generateCommentary,
  isAbusiveMessage,
  answerMatchQuestion,
};