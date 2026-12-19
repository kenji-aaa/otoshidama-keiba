const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// お年玉の額（円）。着順の若い順。ここに無い着順は 0 円。
const PRIZES = [5000, 3000, 1000];

const rooms = new Map();
const createdByReq = new Map();

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 6 * 60 * 60 * 1000;

function randomCode() {
  let out = '';
  for (let i = 0; i < 4; i++) out += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return out;
}

function createRoom() {
  let code;
  do { code = randomCode(); } while (rooms.has(code));
  const room = { code, players: [], hostId: null, spectators: [], race: null, racePicks: {}, updatedAt: Date.now() };
  rooms.set(code, room);
  return room;
}

// If the recorded host isn't actually in the room, the longest-standing player becomes host.
function hostOf(room) {
  if (room.players.length > 0 && !room.players.some((p) => p.id === room.hostId)) {
    room.hostId = room.players[0].id;
  }
  return room.hostId;
}

// Players who actually take part (everyone except those set to spectate).
function playersIn(room) {
  return room.players.filter((p) => !room.spectators.includes(p.id));
}

// Horses in gate order: players who picked a number get it, the rest fill the gaps at random.
function seatHorses(room, ps) {
  const n = ps.length;
  const gates = new Array(n).fill(null);
  const rest = [];
  ps.forEach((p) => {
    const s = room.racePicks[p.id];
    if (Number.isInteger(s) && s >= 1 && s <= n && !gates[s - 1]) gates[s - 1] = { id: p.id, name: p.name };
    else rest.push(p);
  });
  const spare = shuffle(rest);
  for (let i = 0; i < n; i++) if (!gates[i]) { const p = spare.pop(); gates[i] = { id: p.id, name: p.name }; }
  return gates;
}

function simulateRaceOnce(n) {
  const prof = Array.from({ length: n }, () => ({
    base: 0.96 + Math.random() * 0.08,
    c1: 0.15 + Math.random() * 0.7, w1: 0.08 + Math.random() * 0.12, a1: 0.25 + Math.random() * 0.55,
    c2: Math.random(), w2: 0.06 + Math.random() * 0.1, a2: -(0.2 + Math.random() * 0.3),
    noise: 0,
    sp: 0.45 + Math.random() * 0.5,
  }));
  const pos = new Array(n).fill(0);
  const finishT = new Array(n).fill(null);
  const frames = [pos.map(() => 0)];
  for (let step = 1; step <= 900; step++) {
    const lead = Math.max(...pos);
    const avg = pos.reduce((a, b) => a + b, 0) / n;
    for (let i = 0; i < n; i++) {
      if (finishT[i] !== null) continue;
      const pr = prof[i];
      const p = pos[i] / 100;
      const surge = pr.a1 * Math.exp(-(((p - pr.c1) / pr.w1) ** 2)) + pr.a2 * Math.exp(-(((p - pr.c2) / pr.w2) ** 2));
      pr.noise = pr.noise * 0.8 + (Math.random() - 0.5) * 0.35;
      const stretch = p > 0.8 ? 2.2 : 1;
      const catchup = ((lead - pos[i]) / 100) * 1.6;
      const drag = ((pos[i] - avg) / 100) * 1.1;
      // final spurt: everyone accelerates over the last quarter, some more than others
      const k = Math.min(1, Math.max(0, (p - 0.72) / 0.28));
      const spurt = 1 + pr.sp * k * k * (3 - 2 * k);
      const speed = Math.max(0.35, pr.base * (1 + surge) + pr.noise * stretch + catchup - drag) * spurt;
      const np = pos[i] + speed * 0.5;
      if (np >= 100) {
        finishT[i] = step - 1 + (100 - pos[i]) / (np - pos[i]);
        pos[i] = 100;
      } else {
        pos[i] = np;
      }
    }
    frames.push(pos.map((v) => Math.round(v * 10)));
    if (finishT.every((t) => t !== null)) break;
  }
  for (let i = 0; i < n; i++) if (finishT[i] === null) finishT[i] = 1e6 + (100 - pos[i]);
  const order = finishT.map((t, i) => [t, i]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  return { frames, order, finishT };
}

// A race is only kept if it is a real dogfight: enough lead changes before the
// finish and a close result. These conditions don't depend on which horse is
// which, so every horse still wins equally often.
function countLeadChanges(frames, n) {
  let leader = -1;
  let ch = 0;
  for (const f of frames) {
    let l = 0;
    for (let i = 1; i < n; i++) if (f[i] > f[l]) l = i;
    if (f[l] >= 1000) break;
    if (f[l] > 100) {
      if (leader !== -1 && l !== leader) ch++;
      leader = l;
    }
  }
  return ch;
}

// Finish-time gaps (in 100ms steps) between the first three horses.
function finishGaps(sim, n) {
  const t = sim.order.map((i) => sim.finishT[i]);
  return {
    g12: t[1] - t[0],
    g23: n > 2 ? t[2] - t[1] : 0,
    g13: n > 2 ? t[2] - t[0] : t[1] - t[0],
  };
}

// Every race is a photo finish: plenty of lead changes, and 1st/2nd/3rd come home within
// about a tenth of a second of each other. We simply keep simulating until a race meets that
// (the conditions don't depend on which horse is which, so every horse still wins equally often).
const CLOSE_TRIES = 6000;
function simulateRace(n) {
  const needChanges = n <= 3 ? 3 : n <= 6 ? 5 : 6;
  let best = null;
  let bestScore = Infinity;
  for (let attempt = 0; attempt < CLOSE_TRIES; attempt++) {
    const sim = simulateRaceOnce(n);
    const ch = countLeadChanges(sim.frames, n);
    const g = finishGaps(sim, n);
    if (ch >= needChanges && g.g12 <= 0.8 && g.g23 <= 0.8 && g.g13 <= 1.4) return sim;
    // never reached: keep the closest race seen so far as a fallback
    const score = Math.max(0, needChanges - ch) * 3 + g.g12 + g.g23 + g.g13 * 0.5;
    if (score < bestScore) { bestScore = score; best = sim; }
  }
  return best;
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}


function publicState(room) {
  hostOf(room);
  return {
    code: room.code,
    hostId: room.hostId,
    players: room.players,
    spectators: room.spectators,
    race: room.race,
    racePicks: room.racePicks,
    prizes: PRIZES,
  };
}

function broadcast(code) {
  const room = rooms.get(code);
  if (room) io.to(code).emit('state', publicState(room));
}

function removePlayer(code, pid) {
  const room = rooms.get(code);
  if (!room) return;
  room.players = room.players.filter((p) => p.id !== pid);
  room.spectators = room.spectators.filter((id) => id !== pid);
  delete room.racePicks[pid];
  room.updatedAt = Date.now();
  if (room.hostId === pid && room.players.length > 0) room.hostId = room.players[0].id;
  if (room.players.length === 0) {
    rooms.delete(code);
  } else {
    broadcast(code);
  }
}

function sweepStaleRooms() {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.updatedAt > ROOM_TTL_MS) rooms.delete(code);
  }
}
setInterval(sweepStaleRooms, 30 * 60 * 1000);

io.on('connection', (socket) => {
  let joinedCode = null;
  let playerId = null;

  function leaveCurrentRoom(exceptCode) {
    if (!joinedCode || joinedCode === exceptCode) return;
    socket.leave(joinedCode);
    if (playerId) removePlayer(joinedCode, playerId);
    joinedCode = null;
  }

  socket.on('create_room', ({ name, pid, reqId }) => {
    name = String(name || '').slice(0, 16).trim();
    pid = String(pid || '').slice(0, 64);
    if (!name || !pid) { socket.emit('join_error', { code: 'bad_input' }); return; }
    // A re-sent create (e.g. after a reconnect) must not spawn a second room.
    const prevCode = reqId ? createdByReq.get(String(reqId)) : null;
    if (prevCode && rooms.has(prevCode)) {
      const prev = rooms.get(prevCode);
      if (!prev.players.some((p) => p.id === pid)) prev.players.push({ id: pid, name });
      socket.join(prevCode);
      joinedCode = prevCode;
      playerId = pid;
      socket.emit('joined', { code: prevCode });
      broadcast(prevCode);
      return;
    }
    leaveCurrentRoom(null);
    const room = createRoom();
    if (reqId) createdByReq.set(String(reqId), room.code);
    room.players.push({ id: pid, name });
    room.hostId = pid;
    room.updatedAt = Date.now();
    socket.join(room.code);
    joinedCode = room.code;
    playerId = pid;
    socket.emit('joined', { code: room.code });
    broadcast(room.code);
  });

  socket.on('join_room', ({ code, name, pid }) => {
    code = String(code || '').toUpperCase().slice(0, 8);
    name = String(name || '').slice(0, 16).trim();
    pid = String(pid || '').slice(0, 64);
    const room = rooms.get(code);
    if (!room) { socket.emit('join_error', { code: 'not_found' }); return; }
    if (!name || !pid) { socket.emit('join_error', { code: 'bad_input' }); return; }
    leaveCurrentRoom(code);
    const existing = room.players.find((p) => p.id === pid);
    if (existing) existing.name = name;
    else room.players.push({ id: pid, name });
    room.updatedAt = Date.now();
    socket.join(code);
    joinedCode = code;
    playerId = pid;
    socket.emit('joined', { code });
    broadcast(code);
  });

  // A player claims one gate number (null releases it). Numbers are 1..number of players.
  socket.on('race_pick', ({ slot }) => {
    if (!joinedCode) return;
    const room = rooms.get(joinedCode);
    if (!room || (room.race && !room.race.done)) return;
    if (!playersIn(room).some((p) => p.id === playerId)) return;
    if (slot === null || slot === undefined) {
      delete room.racePicks[playerId];
    } else {
      const n = Math.min(30, playersIn(room).length);
      slot = Number(slot);
      if (!Number.isInteger(slot) || slot < 1 || slot > n) return;
      const taken = Object.keys(room.racePicks).some((id) => id !== playerId && room.racePicks[id] === slot && playersIn(room).some((p) => p.id === id));
      if (taken) return;
      room.racePicks[playerId] = slot;
    }
    room.updatedAt = Date.now();
    broadcast(joinedCode);
  });

  socket.on('race_start', () => {
    if (!joinedCode) return;
    const room = rooms.get(joinedCode);
    if (!room || hostOf(room) !== playerId) return;
    if (room.race && !room.race.done) return;
    const ps = playersIn(room).slice(0, 30);
    if (ps.length < 2) return;
    const sim = simulateRace(ps.length);
    const race = {
      id: Date.now() + '_' + Math.random().toString(36).slice(2, 8),
      horses: seatHorses(room, ps),
      stepMs: 100,
      pos: sim.frames,
      order: sim.order,
      prizes: PRIZES,
      done: false,
    };
    room.race = race;
    room.updatedAt = Date.now();
    broadcast(joinedCode);
    const code = joinedCode;
    setTimeout(() => {
      const r = rooms.get(code);
      if (!r || r.race !== race) return;
      race.done = true;
      broadcast(code);
    }, race.pos.length * race.stepMs * 1.4 + 30000);
  });

  socket.on('race_reset', () => {
    if (!joinedCode) return;
    const room = rooms.get(joinedCode);
    if (!room || hostOf(room) !== playerId) return;
    room.race = null;
    room.updatedAt = Date.now();
    broadcast(joinedCode);
  });

  socket.on('set_spectator', ({ pid, value }) => {
    if (!joinedCode) return;
    const room = rooms.get(joinedCode);
    if (!room || hostOf(room) !== playerId) return;
    pid = String(pid || '');
    if (!room.players.some((p) => p.id === pid)) return;
    room.spectators = room.spectators.filter((id) => id !== pid);
    if (value) {
      room.spectators.push(pid);
      delete room.racePicks[pid];
    }
    room.updatedAt = Date.now();
    broadcast(joinedCode);
  });

  socket.on('leave_room', () => {
    if (!joinedCode || !playerId) return;
    removePlayer(joinedCode, playerId);
    socket.leave(joinedCode);
    joinedCode = null;
    playerId = null;
  });

  socket.on('disconnect', () => {});
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('Otoshidama Keiba server listening on port ' + PORT);
});
