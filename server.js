// 눈 감고 술래잡기 - 멀티플레이 서버 (Express + ws)
// 같은 포트에서 정적 파일(public/)과 WebSocket을 함께 제공합니다. (Render Web Service용)
const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const HALF = 7;          // 방 반크기 (클라이언트와 동일)
const DUR = 90;          // 한 판 시간(초)
const MAX_PLAYERS = 8;
const CATCH_DIST = 0.9;  // 술래가 도망자를 잡는 거리(m)

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/healthz', (_q, r) => r.send('ok'));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 2048 });

const rooms = new Map(); // code -> room
let nextId = 1;

const tx = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
const bcast = (room, o, exceptId) => {
  for (const p of room.players.values()) if (p.id !== exceptId) tx(p.ws, o);
};
const clamp = (v) => Math.max(-HALF + 0.3, Math.min(HALF - 0.3, v));

function sendLobby(room) {
  const players = [...room.players.values()].map((p) => ({ id: p.id, name: p.name }));
  for (const p of room.players.values()) {
    tx(p.ws, { t: 'lobby', room: room.code, you: p.id, host: room.host, players });
  }
}

function startGame(room) {
  const list = [...room.players.values()];
  room.state = 'play';
  room.seeker = list[Math.floor(Math.random() * list.length)].id;
  room.endAt = Date.now() + DUR * 1000;
  for (const p of list) {
    p.caught = false;
    if (p.id === room.seeker) { p.x = 0; p.z = 5.5; }
    else {
      do { p.x = (Math.random() * 2 - 1) * 6; p.z = (Math.random() * 2 - 1) * 6; }
      while (Math.hypot(p.x - 0, p.z - 5.5) < 5);
    }
  }
  bcast(room, {
    t: 'start', seeker: room.seeker, dur: DUR,
    players: list.map((p) => ({ id: p.id, name: p.name, x: p.x, z: p.z })),
  });
  room.timer = setInterval(() => tick(room), 100);
}

function endGame(room, winner) {
  clearInterval(room.timer);
  room.state = 'lobby';
  bcast(room, { t: 'end', winner });
  setTimeout(() => { if (rooms.has(room.code)) sendLobby(room); }, 300);
}

function checkAllCaught(room) {
  const runners = [...room.players.values()].filter((p) => p.id !== room.seeker);
  if (runners.length === 0 || runners.every((p) => p.caught)) { endGame(room, 'seeker'); return true; }
  return false;
}

function tick(room) {
  if (room.state !== 'play') return;
  const s = room.players.get(room.seeker);
  if (!s) return endGame(room, 'runners');
  for (const p of room.players.values()) {
    if (p.id === room.seeker || p.caught) continue;
    if (Math.hypot(p.x - s.x, p.z - s.z) < CATCH_DIST) {
      p.caught = true;
      bcast(room, { t: 'caught', id: p.id });
    }
  }
  if (checkAllCaught(room)) return;
  if (Date.now() >= room.endAt) endGame(room, 'runners');
}

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  room.players.delete(ws.pid);
  ws.room = null;
  if (room.players.size === 0) { clearInterval(room.timer); rooms.delete(room.code); return; }
  if (room.host === ws.pid) room.host = room.players.keys().next().value;
  if (room.state === 'play') {
    if (ws.pid === room.seeker) endGame(room, 'runners');
    else checkAllCaught(room);
  }
  if (rooms.has(room.code) && room.state === 'lobby') sendLobby(room);
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;

    if (m.t === 'join') {
      const code = String(m.room || '').toUpperCase();
      if (!/^[A-Z0-9]{2,8}$/.test(code)) return tx(ws, { t: 'err', msg: '방 코드는 영문/숫자 2~8자' });
      leave(ws);
      let room = rooms.get(code);
      if (!room) {
        room = { code, players: new Map(), host: null, state: 'lobby', seeker: null, endAt: 0, timer: null };
        rooms.set(code, room);
      }
      if (room.state === 'play') return tx(ws, { t: 'err', msg: '이미 게임 중이에요. 잠시 후 다시 입장하세요' });
      if (room.players.size >= MAX_PLAYERS) return tx(ws, { t: 'err', msg: '방이 가득 찼어요' });
      const id = nextId++;
      ws.pid = id; ws.room = room;
      const name = String(m.name || 'P').replace(/[<>&"']/g, '').slice(0, 12) || 'P';
      room.players.set(id, { id, ws, name, x: 0, z: 0, caught: false, last: { step: 0, giggle: 0 } });
      if (!room.host) room.host = id;
      return sendLobby(room);
    }

    const room = ws.room;
    if (!room) return;
    const p = room.players.get(ws.pid);
    if (!p) return;

    if (m.t === 'go') {
      if (room.state === 'lobby' && room.host === p.id && room.players.size >= 2) startGame(room);
    } else if (m.t === 'pos') {
      if (room.state !== 'play' || p.caught) return;
      if (!Number.isFinite(m.x) || !Number.isFinite(m.z)) return;
      p.x = clamp(m.x); p.z = clamp(m.z);
      bcast(room, { t: 'pos', id: p.id, x: p.x, z: p.z }, p.id);
    } else if (m.t === 'snd') {
      if (room.state !== 'play' || p.caught) return;
      const gap = { step: 150, giggle: 1500 }[m.k];
      if (!gap) return;
      const now = Date.now();
      if (now - p.last[m.k] < gap) return;
      p.last[m.k] = now;
      bcast(room, { t: 'snd', k: m.k, x: p.x, z: p.z }, p.id);
    }
  });

  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

// 죽은 연결 정리 + Render 유휴 연결 끊김 방지
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log('listening on ' + PORT));
