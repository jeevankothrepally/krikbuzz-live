import { useEffect, useRef, useState } from 'react';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000';
const WS_URL = import.meta.env.VITE_WS_URL || 'ws://localhost:4000';

function readStorage(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function formatOvers(legalBalls = 0) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

export default function App() {
  const [user, setUser] = useState(() => readStorage('kb_user', null));
  const [token, setToken] = useState(() => localStorage.getItem('kb_token') || '');
  const [authMode, setAuthMode] = useState('login');
  const [authForm, setAuthForm] = useState({ name: '', email: '', password: '' });
  const [authError, setAuthError] = useState('');

  const [match, setMatch] = useState(() =>
    readStorage('kb_match', {
      id: 'demo',
      teamA: 'IND',
      teamB: 'AUS',
      innings: 1,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      status: 'live',
    })
  );
  const [balls, setBalls] = useState(() => readStorage('kb_balls', []));
  const [wsStatus, setWsStatus] = useState('connecting');
  const lastSeqRef = useRef(
    readStorage('kb_last_seq', 0)
  );

  const [tab, setTab] = useState('feed');
  const [selectedBucket, setSelectedBucket] = useState('6-10');
  const [predStatus, setPredStatus] = useState('');
  const [leaderboard, setLeaderboard] = useState([]);

  const [chatMsgs, setChatMsgs] = useState([]);
  const [chatInput, setChatInput] = useState('');
  const [chatError, setChatError] = useState('');
  const [question, setQuestion] = useState('');
  const [aiAnswer, setAiAnswer] = useState('');
  const [asking, setAsking] = useState(false);

  async function syncMatchState() {
    try {
      const res = await fetch(`${API_URL}/api/matches`);
      if (!res.ok) return;
      const matches = await res.json();
      const demo = matches.find((item) => item.id === 'demo');
      if (demo) {
        setMatch(demo);
        localStorage.setItem('kb_match', JSON.stringify(demo));
      }
    } catch {
      // Keep the cached match state available while offline.
    }
  }

  async function fetchLeaderboard() {
    try {
      const res = await fetch(`${API_URL}/api/matches/demo/leaderboard`);
      if (!res.ok) return;
      const data = await res.json();
      setLeaderboard(data.leaderboard || []);
    } catch {
      setLeaderboard([]);
    }
  }

  useEffect(() => {
    let ws;
    let reconnectTimer;
    let isMounted = true;

    function mergeBalls(initialBalls) {
      setBalls((previous) => {
        const map = new Map(previous.map((ball) => [ball.seq, ball]));
        initialBalls.forEach((ball) => map.set(ball.seq, ball));
        const merged = Array.from(map.values()).sort((a, b) => b.seq - a.seq);
        lastSeqRef.current = merged[0]?.seq || 0;
        localStorage.setItem('kb_last_seq', JSON.stringify(lastSeqRef.current));
        localStorage.setItem('kb_balls', JSON.stringify(merged.slice(0, 80)));
        return merged.slice(0, 80);
      });
    }

    async function initAndConnect() {
      try {
        await syncMatchState();
        const [ballsRes, chatRes] = await Promise.all([
          fetch(`${API_URL}/api/matches/demo/balls?since=${lastSeqRef.current}`),
          fetch(`${API_URL}/api/matches/demo/chat`),
        ]);

        if (ballsRes.ok) {
          const data = await ballsRes.json();
          if (data.balls?.length && isMounted) mergeBalls(data.balls);
        }
        if (chatRes.ok) {
          const data = await chatRes.json();
          if (isMounted) setChatMsgs(data.messages || []);
        }
      } catch {
        if (isMounted) setWsStatus('offline');
      }

      connectWS();
    }

    function connectWS() {
      if (!isMounted) return;
      setWsStatus('connecting');
      ws = new WebSocket(
        `${WS_URL}/ws?matchId=demo&since=${lastSeqRef.current}`
      );

      ws.onopen = () => setWsStatus('live');

      ws.onmessage = (event) => {
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }

        if (data.type === 'ball') {
          const ball = data.ball ? data.ball : data;
          lastSeqRef.current = Math.max(lastSeqRef.current, ball.seq || 0);
          localStorage.setItem('kb_last_seq', JSON.stringify(lastSeqRef.current));

          setMatch((previous) => {
            const totalRuns = (ball.runs || 0) + (ball.isExtra ? 1 : 0);
            const next = {
              ...previous,
              innings: ball.innings || previous.innings,
              runs: (previous.runs || 0) + totalRuns,
              wickets: (previous.wickets || 0) + (ball.isWicket ? 1 : 0),
              legalBalls:
                (previous.legalBalls || 0) + (ball.isExtra ? 0 : 1),
            };
            localStorage.setItem('kb_match', JSON.stringify(next));
            return next;
          });

          setBalls((previous) => {
            if (previous.some((item) => item.seq === ball.seq)) return previous;
            const updated = [ball, ...previous].slice(0, 80);
            localStorage.setItem('kb_balls', JSON.stringify(updated));
            return updated;
          });
        } else if (data.type === 'commentary') {
          setBalls((previous) =>
            previous.map((ball) =>
              ball.seq === data.seq
                ? { ...ball, commentary: data.commentary }
                : ball
            )
          );
        } else if (data.type === 'chat') {
          setChatMsgs((previous) =>
            previous.some((message) => message.id === data.message.id)
              ? previous
              : [...previous, data.message]
          );
        } else if (data.type === 'over_complete') {
          fetchLeaderboard();
          syncMatchState();
        } else if (data.type === 'match_reset') {
          lastSeqRef.current = 0;
          localStorage.setItem('kb_last_seq', '0');
          setBalls([]);
          localStorage.setItem('kb_balls', '[]');
          syncMatchState();
        }
      };

      ws.onclose = () => {
        if (!isMounted) return;
        setWsStatus('reconnecting');
        reconnectTimer = window.setTimeout(connectWS, 1500);
      };
    }

    initAndConnect();
    fetchLeaderboard();

    return () => {
      isMounted = false;
      window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, []);

  async function handleAuth(event) {
    event.preventDefault();
    setAuthError('');
    const endpoint =
      authMode === 'login' ? '/api/auth/login' : '/api/auth/signup';
    try {
      const res = await fetch(`${API_URL}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(authForm),
      });
      const data = await res.json();
      if (!res.ok) {
        setAuthError(data.error || 'Authentication failed');
        return;
      }
      setToken(data.token);
      setUser(data.user);
      localStorage.setItem('kb_token', data.token);
      localStorage.setItem('kb_user', JSON.stringify(data.user));
    } catch {
      setAuthError('Unable to reach the authentication service');
    }
  }

  function logout() {
    setToken('');
    setUser(null);
    setPredStatus('');
    localStorage.removeItem('kb_token');
    localStorage.removeItem('kb_user');
  }

  const legalBalls = match.legalBalls || 0;
  const runRate =
    legalBalls === 0
      ? '0.00'
      : ((match.runs || 0) / (legalBalls / 6)).toFixed(2);
  const nextOver =
    legalBalls % 6 === 0
      ? Math.floor(legalBalls / 6)
      : Math.floor(legalBalls / 6) + 1;

  async function submitPrediction() {
    if (!token) {
      setPredStatus('Please log in to predict.');
      return;
    }
    setPredStatus('Submitting...');
    try {
      const res = await fetch(`${API_URL}/api/matches/demo/predictions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          innings: match.innings || 1,
          over: nextOver,
          bucket: selectedBucket,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setPredStatus(data.error || 'Prediction could not be submitted');
      } else {
        setPredStatus(`Locked "${selectedBucket}" runs for Over ${nextOver + 1}.`);
      }
    } catch {
      setPredStatus('Unable to submit prediction.');
    }
  }

  async function sendChat(event) {
    event.preventDefault();
    if (!chatInput.trim()) return;
    if (!token) {
      setChatError('Please log in to chat.');
      return;
    }
    setChatError('');
    try {
      const res = await fetch(`${API_URL}/api/matches/demo/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ text: chatInput }),
      });
      const data = await res.json();
      if (!res.ok) {
        setChatError(data.error || 'Message blocked');
      } else {
        setChatInput('');
      }
    } catch {
      setChatError('Unable to send message.');
    }
  }

  async function handleAsk(event) {
    event.preventDefault();
    if (!question.trim()) return;
    setAsking(true);
    setAiAnswer('');
    try {
      const res = await fetch(`${API_URL}/api/matches/demo/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question }),
      });
      const data = await res.json();
      if (!res.ok) {
        setAiAnswer(data.error || 'Unable to answer the question.');
      } else {
        setAiAnswer(data.answer);
      }
    } catch {
      setAiAnswer('Unable to reach match AI right now.');
    } finally {
      setAsking(false);
    }
  }

  async function triggerSimulation() {
    if (!token) {
      setPredStatus('Please log in as an admin.');
      return;
    }
    setPredStatus('Simulating...');
    try {
      const res = await fetch(`${API_URL}/api/matches/demo/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      setPredStatus(
        res.ok
          ? `Delivered ball sequence ${data.ball.seq}.`
          : data.error || 'Simulation failed'
      );
    } catch {
      setPredStatus('Unable to reach the simulation service.');
    }
  }

  return (
    <div className="min-h-screen max-w-md mx-auto flex flex-col border-x border-slate-800 bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-20 flex items-center justify-between bg-emerald-700 px-4 py-3 shadow">
        <div>
          <h1 className="text-lg font-extrabold tracking-tight">Krikbuzz Live</h1>
          <span className="rounded bg-black/30 px-2 py-0.5 text-xs uppercase tracking-wider">
            Status: {wsStatus}
          </span>
        </div>
        {user ? (
          <div className="text-right text-xs">
            <div className="font-semibold">{user.name}</div>
            <button onClick={logout} className="text-emerald-100 underline">
              Logout
            </button>
          </div>
        ) : (
          <span className="rounded bg-black/25 px-2 py-1 text-xs">Guest Mode</span>
        )}
      </header>

      <section className="border-b border-slate-800 bg-slate-900 p-4">
        <div className="flex items-baseline justify-between">
          <div className="text-sm font-bold text-emerald-400">
            {match.teamA || 'IND'} vs {match.teamB || 'AUS'} - INN {match.innings || 1}
          </div>
          <div className="text-xs text-slate-400">CRR: {runRate}</div>
        </div>
        <div className="mt-1 flex items-baseline gap-3">
          <span className="text-4xl font-black">
            {match.runs || 0}/{match.wickets || 0}
          </span>
          <span className="text-lg text-slate-400">({formatOvers(legalBalls)} ov)</span>
        </div>
        <div className="mt-3 flex gap-1.5 overflow-x-auto">
          {balls.slice(0, 6).reverse().map((ball) => {
            const badgeColor = ball.isWicket
              ? 'border-rose-500 bg-rose-600 text-white'
              : ball.runs >= 4
                ? 'border-emerald-400 bg-emerald-500 text-slate-950'
                : ball.isExtra
                  ? 'border-amber-400 bg-amber-500 text-slate-950'
                  : 'border-slate-700 bg-slate-800';
            return (
              <span
                key={ball.seq}
                className={`min-w-9 rounded-full border px-2 py-1 text-center text-xs font-bold ${badgeColor}`}
              >
                {ball.isWicket
                  ? 'W'
                  : ball.isExtra
                    ? ball.extraType || 'EX'
                    : ball.runs}
              </span>
            );
          })}
        </div>
      </section>

      {!user && (
        <section className="border-b border-slate-800 p-3">
          <form onSubmit={handleAuth} className="rounded-lg border border-slate-800 bg-slate-900 p-3">
            <div className="mb-3 flex gap-2">
              {['login', 'signup'].map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setAuthMode(mode)}
                  className={`rounded px-3 py-1 text-sm ${
                    authMode === mode
                      ? 'bg-emerald-600 text-white'
                      : 'bg-slate-800 text-slate-300'
                  }`}
                >
                  {mode === 'login' ? 'Login' : 'Sign up'}
                </button>
              ))}
            </div>
            {authMode === 'signup' && (
              <input
                required
                aria-label="Name"
                placeholder="Name"
                className="mb-2 w-full rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm"
                value={authForm.name}
                onChange={(event) =>
                  setAuthForm((previous) => ({ ...previous, name: event.target.value }))
                }
              />
            )}
            <input
              required
              type="email"
              aria-label="Email"
              placeholder="Email"
              className="mb-2 w-full rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm"
              value={authForm.email}
              onChange={(event) =>
                setAuthForm((previous) => ({ ...previous, email: event.target.value }))
              }
            />
            <input
              required
              type="password"
              aria-label="Password"
              placeholder="Password"
              className="mb-2 w-full rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm"
              value={authForm.password}
              onChange={(event) =>
                setAuthForm((previous) => ({ ...previous, password: event.target.value }))
              }
            />
            <button
              type="submit"
              className="w-full rounded bg-emerald-600 px-3 py-2 text-sm font-bold"
            >
              {authMode === 'login' ? 'Login' : 'Create account'}
            </button>
            {authError && <p className="mt-2 text-sm text-rose-400">{authError}</p>}
          </form>
        </section>
      )}

      <nav className="grid grid-cols-4 border-b border-slate-800 bg-slate-900">
        {[
          ['feed', 'Ball Feed'],
          ['predict', 'Predict'],
          ['chat', 'Chat'],
          ['ask', 'Ask AI'],
        ].map(([id, label]) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={`px-2 py-3 text-xs font-bold ${
              tab === id
                ? 'border-b-2 border-emerald-500 text-emerald-400'
                : 'text-slate-400'
            }`}
          >
            {label}
          </button>
        ))}
      </nav>

      <main className="flex-1 overflow-y-auto p-4 pb-24">
        {tab === 'feed' && (
          <div className="space-y-2">
            {balls.length === 0 ? (
              <p className="text-sm text-slate-400">Waiting for live balls...</p>
            ) : (
              balls.slice(0, 20).map((ball) => (
                <article key={ball.seq} className="rounded border border-slate-800 bg-slate-900 p-3">
                  <div className="flex items-center justify-between">
                    <strong className="text-emerald-400">
                      {ball.overNumber}.{ball.ballInOver}
                    </strong>
                    <span className="text-sm text-slate-300">
                      {ball.batter} vs {ball.bowler}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-slate-200">
                    {ball.commentary || `${ball.runs} run(s)`}
                  </p>
                </article>
              ))
            )}
          </div>
        )}

        {tab === 'predict' && (
          <section className="rounded-lg border border-slate-800 bg-slate-900 p-4">
            <h2 className="mb-3 font-bold">Predict runs in the next over</h2>
            <div className="grid grid-cols-3 gap-2">
              {['0-5', '6-10', '11+'].map((bucket) => (
                <button
                  key={bucket}
                  type="button"
                  onClick={() => setSelectedBucket(bucket)}
                  className={`rounded border px-2 py-3 text-sm ${
                    selectedBucket === bucket
                      ? 'border-emerald-400 bg-emerald-600'
                      : 'border-slate-700 bg-slate-800'
                  }`}
                >
                  {bucket}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={submitPrediction}
              className="mt-4 w-full rounded bg-emerald-600 px-3 py-2 font-bold"
            >
              Lock Prediction
            </button>
            {predStatus && <p className="mt-3 text-sm text-slate-300">{predStatus}</p>}

            {user?.role === 'admin' && (
              <button
                type="button"
                onClick={triggerSimulation}
                className="mt-4 w-full rounded border border-amber-500 px-3 py-2 text-sm font-bold text-amber-300"
              >
                Deliver One Ball
              </button>
            )}

            <h3 className="mt-6 font-bold">Live Fan Leaderboard</h3>
            {leaderboard.length === 0 ? (
              <p className="mt-2 text-sm text-slate-400">No points scored yet.</p>
            ) : (
              <ol className="mt-2 space-y-2">
                {leaderboard.map((entry, index) => (
                  <li
                    key={entry.id}
                    className="flex justify-between rounded bg-slate-800 px-3 py-2"
                  >
                    <span>{index + 1}. {entry.name}</span>
                    <strong className="text-emerald-400">{entry.points}</strong>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}

        {tab === 'chat' && (
          <section>
            <div className="mb-3 space-y-2">
              {chatMsgs.length === 0 ? (
                <p className="text-sm text-slate-400">No messages yet. Say hello!</p>
              ) : (
                chatMsgs.map((message) => (
                  <article key={message.id} className="rounded bg-slate-900 px-3 py-2">
                    <strong className="text-emerald-400">{message.userName}: </strong>
                    <span>{message.text}</span>
                  </article>
                ))
              )}
            </div>
            {user ? (
              <form onSubmit={sendChat} className="flex gap-2">
                <input
                  aria-label="Chat message"
                  placeholder="Cheer for your team..."
                  className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm"
                  value={chatInput}
                  onChange={(event) => setChatInput(event.target.value)}
                />
                <button type="submit" className="rounded bg-emerald-600 px-3 py-2 text-sm font-bold">
                  Send
                </button>
              </form>
            ) : (
              <p className="text-sm text-slate-400">Log in to send a message.</p>
            )}
            {chatError && <p className="mt-2 text-sm text-rose-400">{chatError}</p>}
          </section>
        )}

        {tab === 'ask' && (
          <section className="rounded-lg border border-slate-800 bg-slate-900 p-4">
            <h2 className="font-bold">Ask the Match (Grounded AI)</h2>
            <p className="mt-1 text-sm text-slate-400">
              Ask about the current score, run rate, scorers, or last deliveries.
            </p>
            <form onSubmit={handleAsk}>
              <input
                aria-label="Ask a question about the match"
                placeholder="e.g., Who has scored the most runs so far?"
                className="mt-3 w-full rounded-lg border border-slate-700 bg-slate-800 p-2.5 text-sm"
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
              />
              <button
                type="submit"
                className="mt-3 w-full rounded bg-emerald-600 px-3 py-2 text-sm font-bold"
              >
                {asking ? 'Checking match data...' : 'Ask Match AI'}
              </button>
            </form>
            {aiAnswer && (
              <p className="mt-3 rounded border border-slate-700 bg-slate-800 p-3 text-sm">
                {aiAnswer}
              </p>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
