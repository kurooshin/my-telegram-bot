const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { path: '/shooter/socket.io' });
app.use(express.static(path.join(__dirname, 'public')));

const W = 4000, H = 2800, R = 16, LIMIT = 30, ROUND = 480000, CELL = 50;
const GUNS = {
  pistol:  { dmg: 22, cd: 280,  mag: 12, reload: 1000, speed: 22, spread: .03,  n: 1, life: 32 },
  smg:     { dmg: 14, cd: 90,   mag: 32, reload: 1500, speed: 24, spread: .10,  n: 1, life: 30 },
  shotgun: { dmg: 13, cd: 750,  mag: 6,  reload: 1800, speed: 22, spread: .22,  n: 8, life: 18 },
  sniper:  { dmg: 90, cd: 1200, mag: 5,  reload: 2200, speed: 40, spread: .004, n: 1, life: 40 }
};
// دیوارها نسبت به مرکز نقشه متقارن هستند
const half = [[250,220,260,40],[250,260,40,180],[700,120,40,260],[520,560,200,40],[120,660,220,40],[800,520,60,160],[880,300,240,40]];
const walls = [];
const TILES = [[0,0],[2000,0],[0,1400],[2000,1400]];
for (const [ox, oy] of TILES) for (const [x, y, w, h] of half)
  walls.push({ x: ox + x, y: oy + y, w, h }, { x: ox + 2000 - x - w, y: oy + 1400 - y - h, w, h });

const players = {}, brains = {};
let shots = [], nades = [], events = [], endsAt = Date.now() + ROUND, overUntil = 0, winner = '', botId = 0, uid = 0;
const items = [['smg',480,360],['smg',1520,1040],['shotgun',1000,700],['sniper',1000,160],['sniper',1000,1240],
  ['health',180,1220],['health',1820,180],['health',640,700],['health',1360,700],['armor',180,180],['armor',1820,1220]]
  .flatMap(([type, x, y]) => TILES.map(([ox, oy]) => ({ type, x: x + ox, y: y + oy, back: 0 })));
let phase = 'lobby', host = null, opts = { bots: 9, level: 2 }, cars = [];
const resetCars = () => cars = [[2000,1400,0],[2000,200,1.57],[2000,2600,1.57],[200,1400,0],[3800,1400,0],[1000,1400,0],[3000,1400,0]]
  .map(([x, y, a]) => ({ x, y, a, home: [x, y, a], v: 0, hp: 300, driver: null, back: 0 }));
resetCars();

const rand = (a, b) => a + Math.random() * (b - a);
const blocked = (x, y, r = R) => x < r || y < r || x > W - r || y > H - r ||
  walls.some(w => Math.hypot(x - Math.max(w.x, Math.min(x, w.x + w.w)), y - Math.max(w.y, Math.min(y, w.y + w.h))) < r);
// درخت، کاکتوس و سنگ: در هر منطقه چیدمان متفاوت
let seed = 7;
const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
for (let n = 0, tries = 0; n < 60 && tries < 5000; tries++) {
  const x = 100 + rnd() * (W - 200), y = 100 + rnd() * (H - 200);
  if (Math.abs(x - 2000) < 160 || Math.abs(y - 1400) < 160 || blocked(x, y, 75)) continue;
  if ([...items, ...cars].some(o => Math.hypot(o.x - x, o.y - y) < 110)) continue;
  walls.push({ x: x - 18, y: y - 18, w: 36, h: 36, tree: true });
  n++;
}
function sees(a, b) {
  const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 12);
  for (let i = 1; i < n; i++) if (blocked(a.x + (b.x - a.x) * i / n, a.y + (b.y - a.y) * i / n, 1)) return false;
  return true;
}
function move(p, dx, dy) {
  const x = p.x, y = p.y;
  if (!blocked(p.x + dx, p.y)) p.x += dx;
  if (!blocked(p.x, p.y + dy)) p.y += dy;
  if (p.x !== x || p.y !== y) return;
  // گیر کردن روی لبه: کمی به کنار سر بخور
  const len = Math.hypot(dx, dy);
  for (const off of [8, -8, 16, -16]) {
    const nx = -dy / len * off, ny = dx / len * off;
    if (!blocked(x + nx + dx, y + ny + dy)) {
      const k = len / Math.abs(off);
      if (!blocked(x + nx * k, y + ny * k)) { p.x += nx * k; p.y += ny * k; }
      return;
    }
  }
}
function freePoint() {
  let x, y;
  do { x = rand(40, W - 40); y = rand(40, H - 40); } while (blocked(x, y, 30));
  return { x, y };
}
function spawn(p) {
  let best, score = -1;
  for (let i = 0; i < 12; i++) {
    const s = freePoint();
    const d = Math.min(9999, ...Object.values(players).filter(o => o !== p && !o.dead).map(o => Math.hypot(o.x - s.x, o.y - s.y)));
    if (d > score) { score = d; best = s; }
  }
  Object.assign(p, best, { hp: 100, armor: 0, dead: 0, gun: 'pistol', primary: null, ammo: 12, stored: 0, reserve: 0,
    nades: 2, reloading: 0, next: 0, dashAt: 0, shield: Date.now() + 1500, streak: 0, car: null });
}
function create(id, name, bot) {
  const p = players[id] = { id, name, bot, kills: 0, deaths: 0, angle: 0, input: {} };
  spawn(p);
  return p;
}
function balanceBots() {
  const bots = Object.values(players).filter(p => p.bot);
  const want = phase === 'playing' ? opts.bots : 0;
  for (let i = bots.length; i < want; i++) {
    const id = 'bot' + (++botId);
    create(id, 'ربات ' + botId, true);
    brains[id] = { goal: freePoint(), path: [], repath: 0, side: 1, seen: 0, change: 0, last: null };
  }
  for (const b of bots.slice(want)) { delete players[b.id]; delete brains[b.id]; }
}
function start() {
  phase = 'playing'; overUntil = 0; endsAt = Date.now() + ROUND; shots = []; nades = [];
  resetCars(); balanceBots();
  for (const p of Object.values(players)) { p.kills = p.deaths = 0; p.ready = false; spawn(p); }
}
function leaveCar(p) {
  const c = cars[p.car];
  p.car = null;
  if (!c) return;
  c.driver = null;
  for (const a of [c.a + 1.57, c.a - 1.57, c.a + 3.14, c.a]) {
    const x = c.x + Math.cos(a) * 55, y = c.y + Math.sin(a) * 55;
    if (!blocked(x, y)) { p.x = x; p.y = y; return; }
  }
}
function useCar(p) {
  if (p.dead || phase !== 'playing') return;
  if (p.car !== null) return leaveCar(p);
  const i = cars.findIndex(c => c.hp > 0 && !c.driver && Math.hypot(c.x - p.x, c.y - p.y) < 75);
  if (i >= 0) { p.car = i; cars[i].driver = p.id; }
}
function hurtCar(c, dmg, by) {
  if (c.hp <= 0) return;
  c.hp -= dmg;
  if (c.hp > 0) return;
  c.back = Date.now() + 15000; c.v = 0;
  events.push({ t: 'boom', x: c.x, y: c.y });
  const d = players[c.driver];
  if (d) { leaveCar(d); d.shield = 0; hurt(d, 500, by); }
  c.driver = null;
}
function drive(p) {
  const c = cars[p.car], i = p.input;
  c.v = Math.max(-5, Math.min(13, (c.v + (i.up ? .45 : 0) - (i.down ? .35 : 0)) * .975));
  c.a += (!!i.right - !!i.left) * .065 * Math.max(-1, Math.min(1, c.v / 5));
  const x = c.x + Math.cos(c.a) * c.v, y = c.y + Math.sin(c.a) * c.v;
  if (blocked(x, y, 30)) c.v *= -.35; else { c.x = x; c.y = y; }
  p.x = c.x; p.y = c.y;
  if (Math.abs(c.v) > 4) for (const t of Object.values(players))
    if (t !== p && !t.dead && t.car === null && Math.hypot(t.x - c.x, t.y - c.y) < 44) hurt(t, Math.round(Math.abs(c.v) * 11), p.id);
}

function reload(p) {
  if (p.reloading || p.ammo >= GUNS[p.gun].mag || (p.gun !== 'pistol' && p.reserve <= 0)) return;
  p.reloading = Date.now() + GUNS[p.gun].reload;
}
function swap(p) {
  if (!p.primary) return;
  if (p.gun === 'pistol') { const s = p.stored; p.stored = p.ammo; p.ammo = s; p.gun = p.primary; }
  else { const s = p.stored; p.stored = p.ammo; p.ammo = s; p.gun = 'pistol'; }
  p.reloading = 0;
  p.next = Date.now() + 250;
}
function shoot(p) {
  const now = Date.now(), g = GUNS[p.gun];
  if (p.dead || p.car !== null || phase !== 'playing' || overUntil || p.reloading || now < p.next) return;
  if (p.ammo <= 0) return p.gun !== 'pistol' && !p.reserve ? swap(p) : reload(p);
  p.ammo--; p.next = now + g.cd; p.shield = 0;
  for (let i = 0; i < g.n; i++) {
    const a = p.angle + rand(-g.spread, g.spread);
    shots.push({ id: ++uid, owner: p.id, gun: p.gun, x: p.x, y: p.y, vx: Math.cos(a) * g.speed, vy: Math.sin(a) * g.speed, life: g.life, dmg: g.dmg });
  }
  events.push({ t: 'shot', id: p.id, x: p.x, y: p.y, a: p.angle, gun: p.gun });
}
function dash(p) {
  const now = Date.now();
  if (p.dead || p.car !== null || phase !== 'playing' || now < p.dashAt) return;
  p.dashAt = now + 2500;
  const i = p.input;
  let dx = !!i.right - !!i.left, dy = !!i.down - !!i.up;
  if (!dx && !dy) { dx = Math.cos(p.angle); dy = Math.sin(p.angle); }
  const len = Math.hypot(dx, dy);
  events.push({ t: 'dash', x: p.x, y: p.y });
  for (let k = 0; k < 12; k++) move(p, dx / len * 11, dy / len * 11);
}
function throwNade(p, dist) {
  if (p.dead || p.car !== null || phase !== 'playing' || overUntil || p.nades <= 0) return;
  p.nades--; p.shield = 0;
  const v = Math.max(100, Math.min(450, dist || 300)) * .1;
  nades.push({ id: ++uid, owner: p.id, x: p.x, y: p.y, vx: Math.cos(p.angle) * v, vy: Math.sin(p.angle) * v, at: Date.now() + 1000 });
}

function hurt(t, dmg, ownerId) {
  const now = Date.now(), o = players[ownerId];
  if (t.dead || overUntil || now < t.shield) return;
  const absorbed = Math.min(t.armor, Math.round(dmg * .6));
  t.armor -= absorbed;
  t.hp -= dmg - absorbed;
  const br = brains[t.id];
  if (br && o) { br.last = { x: o.x, y: o.y }; if (Math.random() < .12 * opts.level) dash(t); }
  events.push({ t: 'hit', id: t.id, by: ownerId, x: t.x, y: t.y, v: dmg });
  if (t.hp > 0) return;
  if (t.car !== null) leaveCar(t);
  t.hp = 0; t.dead = now + 3000; t.deaths++;
  events.push({ t: 'die', id: t.id, x: t.x, y: t.y });
  if (!o || o === t) return;
  o.kills++; o.streak++;
  const bonus = { 3: ' (سه‌تایی!)', 5: ' (توقف‌ناپذیر!)', 8: ' (افسانه‌ای!)' }[o.streak] || '';
  events.push({ t: 'feed', v: o.name + ' ◄ ' + t.name + bonus });
  if (o.kills >= LIMIT) finish();
}
function finish() {
  const top = Object.values(players).sort((a, b) => b.kills - a.kills)[0];
  winner = top ? top.name : '';
  overUntil = Date.now() + 8000;
}

// مسیریابی روی شبکه تا ربات‌ها دیوارها را دور بزنند
const COLS = W / CELL, ROWS = H / CELL;
const solid = Array.from({ length: COLS * ROWS }, (_, i) => blocked((i % COLS + .5) * CELL, (Math.floor(i / COLS) + .5) * CELL, 18));
const cellOf = p => Math.floor(p.y / CELL) * COLS + Math.floor(p.x / CELL);
function findPath(from, to) {
  const start = cellOf(from), end = cellOf(to), prev = new Int32Array(COLS * ROWS).fill(-1), queue = [end];
  prev[end] = end;
  for (let h = 0; h < queue.length && prev[start] < 0; h++) {
    const c = queue[h], x = c % COLS;
    for (const n of [x > 0 ? c - 1 : -1, x < COLS - 1 ? c + 1 : -1, c - COLS, c + COLS])
      if (n >= 0 && n < COLS * ROWS && prev[n] < 0 && (!solid[n] || n === start)) { prev[n] = c; queue.push(n); }
  }
  const path = [];
  if (prev[start] >= 0) for (let c = start; c !== end; c = prev[c])
    path.push({ x: (prev[c] % COLS + .5) * CELL, y: (Math.floor(prev[c] / COLS) + .5) * CELL });
  return path;
}
function think(p, now) {
  const b = brains[p.id], lv = opts.level;
  const dist = o => Math.hypot(o.x - p.x, o.y - p.y);
  let target, best = 1e9;
  for (const o of Object.values(players)) {
    if (o === p || o.dead || dist(o) > 600 + lv * 150 || !sees(p, o)) continue;
    // هدف نزدیک و کم‌جان در اولویت است
    const score = dist(o) + o.hp * 3;
    if (score < best) { best = score; target = o; }
  }
  if (now > b.change) { b.change = now + rand(300, 900); b.side = Math.random() < .5 ? -1 : 1; }
  const nearest = type => items.filter(i => now > i.back && type(i.type)).sort((x, y) => dist(x) - dist(y))[0];
  const need = p.hp < 45 ? nearest(t => t === 'health') : !p.primary || (!p.ammo && !p.reserve) ? nearest(t => GUNS[t]) : null;
  let dir = null;
  if (target) {
    const d = dist(target), lead = d / GUNS[p.gun].speed * (lv - 1) / 2;
    if (!b.seen) b.seen = now;
    b.last = { x: target.x, y: target.y };
    // نشانه‌گیری جلوتر از هدف متحرک
    p.angle = Math.atan2(target.y + (target.vy || 0) * lead - p.y, target.x + (target.vx || 0) * lead - p.x) + rand(-1, 1) * [.2, .09, .03][lv - 1];
    if (p.primary && p.gun === 'pistol' && (p.ammo || p.reserve)) swap(p);
    if (now - b.seen > [550, 300, 140][lv - 1]) shoot(p);
    const to = Math.atan2(target.y - p.y, target.x - p.x), ideal = p.gun === 'shotgun' ? 130 : p.gun === 'sniper' ? 600 : 300;
    dir = p.reloading || p.hp < 30 ? to + Math.PI + b.side * .7
      : to + (d > ideal + 80 ? b.side * .5 : d < ideal - 80 ? Math.PI - b.side * .5 : b.side * Math.PI / 2);
    if (d > 220 && Math.random() < .002 * lv) throwNade(p, d);
  } else {
    b.seen = 0;
    if (p.ammo < GUNS[p.gun].mag / 2) reload(p);
    if (b.last && dist(b.last) < 60) b.last = null;
    else if (b.last && lv === 3 && dist(b.last) < 400 && Math.random() < .01) { p.angle = Math.atan2(b.last.y - p.y, b.last.x - p.x); throwNade(p, dist(b.last)); }
  }
  const goal = need || (!target && b.last);
  if (goal || !target) {
    if (dist(b.goal) < 70 || Math.random() < .002) b.goal = freePoint();
    if (now > b.repath) { b.repath = now + rand(350, 600); b.path = findPath(p, goal || b.goal); if (!goal && !b.path.length) b.goal = freePoint(); }
    while (b.path.length && dist(b.path[0]) < 28) b.path.shift();
    const next = b.path[0] || goal || b.goal;
    dir = Math.atan2(next.y - p.y, next.x - p.x);
    if (!target) p.angle = dir;
  }
  if (dir !== null) move(p, Math.cos(dir) * (3.6 + lv * .4), Math.sin(dir) * (3.6 + lv * .4));
}

io.on('connection', socket => {
  const me = () => players[socket.id];
  socket.emit('init', { id: socket.id, W, H, walls });
  socket.on('join', name => {
    if (me()) return;
    create(socket.id, String(name || '').trim().slice(0, 14) || 'بازیکن ' + socket.id.slice(0, 3), false);
    if (!players[host]) host = socket.id;
  });
  socket.on('ready', () => {
    if (!me() || phase !== 'lobby') return;
    me().ready = !me().ready;
    if (Object.values(players).every(p => p.ready)) start();
  });
  socket.on('opts', d => {
    if (socket.id !== host || phase !== 'lobby' || !d) return;
    opts = { bots: Math.max(0, Math.min(15, Math.floor(d.bots) || 0)), level: [1, 2, 3].includes(d.level) ? d.level : 2 };
  });
  socket.on('car', () => me() && useCar(me()));
  socket.on('input', d => {
    const p = me();
    if (!p || !d) return;
    p.input = d.input || {};
    if (Number.isFinite(d.angle)) p.angle = d.angle;
    p.firing = !!d.firing;
    if (p.firing) shoot(p);
  });
  socket.on('reload', () => me() && !me().dead && reload(me()));
  socket.on('swap', () => me() && !me().dead && swap(me()));
  socket.on('dash', () => me() && dash(me()));
  socket.on('nade', d => me() && throwNade(me(), Number(d)));
  socket.on('disconnect', () => {
    if (me() && me().car !== null) leaveCar(me());
    delete players[socket.id];
    const humans = Object.values(players).filter(p => !p.bot);
    if (host === socket.id) host = humans[0]?.id || null;
    if (!humans.length) { phase = 'lobby'; overUntil = 0; balanceBots(); }
  });
});

function tick() {
  const now = Date.now();
  if (overUntil && now > overUntil) { overUntil = 0; phase = 'lobby'; balanceBots(); shots = []; nades = []; }
  if (phase === 'playing' && !overUntil && now > endsAt) finish();

  if (phase === 'playing' && !overUntil) for (const p of Object.values(players)) {
    if (p.dead) { if (now > p.dead) spawn(p); continue; }
    if (p.reloading && now > p.reloading) {
      const need = GUNS[p.gun].mag - p.ammo;
      const got = p.gun === 'pistol' ? need : Math.min(need, p.reserve);
      p.ammo += got;
      if (p.gun !== 'pistol') p.reserve -= got;
      p.reloading = 0;
    }
    const ox = p.x, oy = p.y;
    if (p.car !== null) drive(p);
    else if (p.bot) think(p, now);
    else {
      const i = p.input, dx = !!i.right - !!i.left, dy = !!i.down - !!i.up;
      if (dx || dy) move(p, dx / Math.hypot(dx, dy) * 5, dy / Math.hypot(dx, dy) * 5);
    }
    p.vx = p.x - ox; p.vy = p.y - oy;
    if (p.car !== null) continue;
    for (const it of items) {
      if (now < it.back || Math.hypot(p.x - it.x, p.y - it.y) > 32) continue;
      if (it.type === 'health') { if (p.hp >= 100) continue; p.hp = Math.min(100, p.hp + 50); }
      else if (it.type === 'armor') { if (p.armor >= 50) continue; p.armor = 50; p.nades = 2; }
      else {
        const g = GUNS[it.type];
        if (p.gun === 'pistol') p.stored = p.ammo;
        p.gun = p.primary = it.type; p.ammo = g.mag; p.reserve = g.mag * 3; p.reloading = 0;
      }
      it.back = now + 12000;
      events.push({ t: 'pick', id: p.id });
    }
  }

  cars.forEach(c => {
    if (c.hp <= 0 && now > c.back) { const [x, y, a] = c.home; Object.assign(c, { x, y, a, v: 0, hp: 300 }); }
    if (!c.driver) c.v = 0;
  });

  shots = shots.filter(s => {
    for (let k = 0; k < 4; k++) {
      s.x += s.vx / 4; s.y += s.vy / 4;
      if (blocked(s.x, s.y, 2)) { events.push({ t: 'spark', x: s.x, y: s.y }); return false; }
      const c = cars.find(c => c.hp > 0 && c.driver !== s.owner && Math.hypot(c.x - s.x, c.y - s.y) < 30);
      if (c) { hurtCar(c, s.dmg, s.owner); return false; }
      const t = Object.values(players).find(p => !p.dead && p.car === null && p.id !== s.owner && Math.hypot(p.x - s.x, p.y - s.y) < R + 3);
      if (t) { hurt(t, s.dmg, s.owner); return false; }
    }
    return --s.life > 0;
  });

  nades = nades.filter(n => {
    if (blocked(n.x + n.vx, n.y, 6)) n.vx *= -.6;
    if (blocked(n.x, n.y + n.vy, 6)) n.vy *= -.6;
    move(n, n.vx, n.vy);
    n.vx *= .9; n.vy *= .9;
    if (now < n.at) return true;
    events.push({ t: 'boom', x: n.x, y: n.y });
    for (const p of Object.values(players)) {
      const d = Math.hypot(p.x - n.x, p.y - n.y);
      if (p.car === null && d < 150 && sees(n, p)) hurt(p, Math.round(110 * (1 - d / 180)), n.owner);
    }
    for (const c of cars) if (Math.hypot(c.x - n.x, c.y - n.y) < 150) hurtCar(c, 160, n.owner);
    return false;
  });

  io.volatile.emit('state', { now, phase, host, opts, cars, players: Object.values(players).map(({ input, ...p }) => p), shots, nades,
    items: items.filter(i => now > i.back), left: Math.max(0, endsAt - now), over: overUntil ? winner : null });
  if (events.length) io.emit('fx', events.splice(0));
}

let last = performance.now(), lag = 0;
setInterval(() => {
  const t = performance.now();
  lag = Math.min(lag + t - last, 100); last = t;
  while (lag >= 1000 / 30) { tick(); lag -= 1000 / 30; }
}, 5);
const PORT = process.env.PORT || 3000;
server.listen(PORT, process.env.HOST, () => console.log(`Server running on http://localhost:${PORT}`));
