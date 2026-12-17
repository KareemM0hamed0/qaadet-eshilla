// «قعدة الشلة — ليلة العزومة» online API.
// No dependencies. Runs locally via ../server.js and on Vercel as a
// serverless function (POST /api/game with JSON {action, ...}).
//
// State is kept IN MEMORY in this process. That is perfect locally and for
// a single warm serverless instance, but on Vercel a cold start (or a
// second instance) resets rooms. For durable production state, persist
// `state` to Vercel Blob / Redis / a database in loadState()/saveState()
// below — the game logic itself does not change.
'use strict';
const crypto = require('crypto');

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const REACTIONS = ['😂', '🔥', '👏', '😱', '🤔', '👍', '🎉', '😎', '🙈', '💀', '🍉', '☕'];
const MOODS = ['رايق 😌', 'مبسوط 🙂', 'عادي 😐', 'متعصّب 😤', 'هيولّع 🤬'];
const MINI_GAMES = ['timing', 'memory', 'tap', 'math', 'shell', 'reaction'];
const ROUND_SECONDS = 180;
const CHEF_SECONDS = 60;

// Real stalls sell the shopping-list items; decoys sell nothing on any list.
const STALLS = [
  { id: 'veg',    name: 'خضار الحاج محمود', emoji: '🥦', items: [['طماطم', 40], ['خيار', 30], ['بطاطس', 35], ['بصل', 25]] },
  { id: 'meat',   name: 'جزارة أبو علي',    emoji: '🥩', items: [['لحمة بلدي', 320], ['فراخ', 180], ['كفتة', 240], ['سجق', 160]] },
  { id: 'spice',  name: 'عطارة الشام',      emoji: '🌶️', items: [['كمون', 60], ['شطة', 45], ['قرفة', 70], ['حبهان', 90]] },
  { id: 'bakery', name: 'فرن الحاجة فاطمة', emoji: '🥖', items: [['عيش بلدي', 20], ['فينو', 30], ['كحك', 120], ['بقسماط', 40]] },
  { id: 'sweets', name: 'حلواني النيل',     emoji: '🍰', items: [['كنافة', 150], ['بسبوسة', 110], ['أم علي', 130], ['جلاش', 100]] },
  { id: 'drinks', name: 'عصير القصب الملكي', emoji: '🧃', items: [['عصير قصب', 35], ['تمر هندي', 30], ['سوبيا', 40], ['ليمون بالنعناع', 45]] },
  { id: 'decoy1', name: 'إكسسوارات الحظ',   emoji: '🧿', decoy: true, items: [['خرزة زرقا', 200], ['تميمة حظ', 350]] },
  { id: 'decoy2', name: 'أنتيكات زمان',     emoji: '🏺', decoy: true, items: [['فازة قديمة', 500], ['ساعة حائط', 420]] },
];
const CHARACTERS = 12; // full definitions live in the frontend

class ApiError extends Error {}
const fail = m => { throw new ApiError(m); };
const now = () => Date.now();
const rid = () => crypto.randomBytes(9).toString('base64url');
const hash = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = n => crypto.randomInt(n);
function shuffle(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = rand(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }

// ---- state (in-memory; see header note about Blob/DB for production) ----
const state = global.__qaadaState || (global.__qaadaState = { rooms: {}, rev: 0 });
function prune() {
  const cutoff = now() - 24 * 3600e3;
  for (const c of Object.keys(state.rooms)) if (state.rooms[c].updatedAt < cutoff) delete state.rooms[c];
}
function newCode() {
  let code;
  do { code = Array.from({ length: 4 }, () => CODE_CHARS[rand(CODE_CHARS.length)]).join(''); }
  while (state.rooms[code]);
  return code;
}
function newPlayer(name, charId, bot) {
  const secret = rid() + rid();
  return {
    player: {
      id: rid(), name: String(name || 'لاعب').trim().slice(0, 24) || 'لاعب',
      charId: Math.max(0, Math.min(CHARACTERS - 1, charId | 0)), bot: !!bot,
      secretHash: hash(secret), lastSeen: now(),
      points: 0, stars: 0, savings: 0, energy: 100, patience: 100,
      list: [], bought: [], queueStall: null, haggling: null,
      finishedAt: null, decoyVisits: 0, chefScore: 0, nextBotAt: 0,
    },
    secret,
  };
}
function auth(room, a) {
  const p = room.players.find(x => x.id === a.playerId);
  if (!p || p.secretHash !== hash(a.secret || '')) fail('الجلسة مش صالحة — ادخل الغرفة تاني');
  p.lastSeen = now(); return p;
}
function freshStalls() {
  return STALLS.map(s => ({ id: s.id, mood: 0, queue: [], served: 0 }));
}
function makeList() {
  // 5 items, each from a different real stall.
  return shuffle(STALLS.filter(s => !s.decoy)).slice(0, 5).map(s => {
    const [item, price] = s.items[rand(s.items.length)];
    return { stallId: s.id, item, price, done: false, paid: null };
  });
}
function startRound(room) {
  room.phase = 'playing';
  room.roundStartedAt = now();
  room.roundEndsAt = now() + ROUND_SECONDS * 1000;
  room.stalls = freshStalls();
  for (const p of room.players) {
    p.list = makeList(); p.bought = []; p.energy = 100; p.patience = 100;
    p.queueStall = null; p.haggling = null; p.finishedAt = null;
    p.nextBotAt = now() + 1500 + rand(2500);
  }
  room.log.push({ t: now(), text: '🛒 بدأت الجولة ' + room.round + ' — يلا على السوق!' });
}
function stallOf(room, id) { return room.stalls.find(s => s.id === id); }
function leaveQueue(room, p) {
  if (!p.queueStall) return;
  const st = stallOf(room, p.queueStall);
  if (st) st.queue = st.queue.filter(id => id !== p.id);
  p.queueStall = null; p.haggling = null;
}
function serveFront(room, st) {
  // Vendor mood worsens as more people get served at this stall.
  st.served++;
  st.mood = Math.min(4, Math.floor(st.served / 2));
}
function completeBuy(room, p, entry, paid) {
  entry.done = true; entry.paid = paid;
  p.bought.push({ item: entry.item, paid, price: entry.price });
  const saved = Math.max(0, entry.price - paid);
  p.savings += saved;
  p.stars += 1;
  p.points += 100 + saved;
  if (p.list.every(e => e.done) && !p.finishedAt) {
    p.finishedAt = now();
    const elapsed = Math.max(0, (p.finishedAt - room.roundStartedAt) / 1000);
    const speedBonus = Math.max(0, Math.round((ROUND_SECONDS - elapsed) * 2));
    p.points += speedBonus;
    room.log.push({ t: now(), text: '🏁 ' + p.name + ' خلّص الليستة! بونص سرعة +' + speedBonus });
  }
}
function maybeEndRound(room) {
  if (room.phase !== 'playing') return;
  const allDone = room.players.every(p => p.finishedAt);
  if (!allDone && now() < room.roundEndsAt) return;
  for (const p of room.players) leaveQueue(room, p);
  if (room.round >= room.roundsTotal) {
    room.phase = 'chef';
    room.chefEndsAt = now() + CHEF_SECONDS * 1000;
    for (const p of room.players) p.chefScore = 0;
    room.log.push({ t: now(), text: '👨‍🍳 تحدي الشيف! ٦٠ ثانية تجمّع فيها مكوّنات' });
  } else {
    room.phase = 'roundEnd';
    room.log.push({ t: now(), text: '⏰ خلصت الجولة ' + room.round });
  }
}
function maybeEndChef(room) {
  if (room.phase === 'chef' && now() >= room.chefEndsAt) {
    room.phase = 'finished';
    for (const p of room.players) p.points += p.chefScore * 5;
    room.log.push({ t: now(), text: '🏆 خلصت العزومة! شوفوا الشهادة' });
  }
}
// Bots act on every request tick — labelled 🤖 everywhere, never fake humans.
function tickBots(room) {
  if (room.phase === 'chef') {
    for (const p of room.players) if (p.bot) p.chefScore = Math.min(60, p.chefScore + rand(2));
    return;
  }
  if (room.phase !== 'playing') return;
  for (const p of room.players) {
    if (!p.bot || p.finishedAt || now() < p.nextBotAt) continue;
    p.nextBotAt = now() + 2000 + rand(3000);
    const need = p.list.find(e => !e.done);
    if (!need) continue;
    const st = stallOf(room, need.stallId);
    if (p.queueStall !== need.stallId) {
      leaveQueue(room, p);
      st.queue.push(p.id); p.queueStall = need.stallId;
    } else if (st.queue[0] === p.id) {
      // Bot haggling: mood makes the vendor tougher.
      const skill = Math.max(0.1, 0.75 - st.mood * 0.12);
      const discount = Math.round(need.price * 0.4 * skill * Math.random());
      st.queue.shift(); p.queueStall = null;
      serveFront(room, st);
      completeBuy(room, p, need, need.price - discount);
    }
  }
}
function tick(room) { tickBots(room); maybeEndRound(room); maybeEndChef(room); }

function publicRoom(room, meId) {
  const sorted = room.players.slice().sort((a, b) => b.points - a.points);
  const awards = room.phase === 'finished' ? {
    champion: sorted[0] && sorted[0].name,
    hagglingKing: room.players.slice().sort((a, b) => b.savings - a.savings)[0].name,
    mostTrapped: room.players.slice().sort((a, b) => b.decoyVisits - a.decoyVisits)[0].name,
    chefStar: room.players.slice().sort((a, b) => b.chefScore - a.chefScore)[0].name,
  } : null;
  return {
    code: room.code, phase: room.phase, round: room.round, roundsTotal: room.roundsTotal,
    hostId: room.hostId, roundEndsAt: room.roundEndsAt || null, chefEndsAt: room.chefEndsAt || null,
    stalls: STALLS.map((s, i) => ({
      id: s.id, name: s.name, emoji: s.emoji, decoy: !!s.decoy,
      items: s.items.map(([item, price]) => ({ item, price })),
      mood: room.stalls[i].mood, moodLabel: MOODS[room.stalls[i].mood],
      queue: room.stalls[i].queue.map(id => {
        const q = room.players.find(p => p.id === id);
        return q ? { id: q.id, name: q.name, bot: q.bot } : null;
      }).filter(Boolean),
    })),
    players: room.players.map(p => ({
      id: p.id, name: p.name, charId: p.charId, bot: p.bot, points: p.points,
      stars: p.stars, savings: p.savings, energy: p.energy, patience: p.patience,
      boughtCount: p.bought.length, listCount: p.list.length,
      finished: !!p.finishedAt, queueStall: p.queueStall, chefScore: p.chefScore,
      list: p.id === meId ? p.list : undefined, // your list is yours only
    })),
    log: room.log.slice(-30),
    reactions: room.reactions.slice(-12),
    awards,
  };
}

const BOT_NAMES = ['روبوت سوقي', 'بوت الفصال', 'آلي الشلة', 'بوت العزومة', 'روبوت السوق', 'بوت الحارة', 'آلي المطبخ'];

const actions = {
  create(a) {
    prune();
    const { player, secret } = newPlayer(a.name, a.charId, false);
    const room = {
      code: newCode(), hostId: player.id, phase: 'lobby', round: 1,
      roundsTotal: [3, 6].includes(a.rounds | 0) ? a.rounds | 0 : 3,
      players: [player], stalls: freshStalls(), log: [], reactions: [],
      createdAt: now(), updatedAt: now(),
    };
    state.rooms[room.code] = room;
    return { code: room.code, playerId: player.id, secret, room: publicRoom(room, player.id) };
  },
  join(a) {
    const room = state.rooms[String(a.code || '').toUpperCase()];
    if (!room) fail('الغرفة دي مش موجودة — اتأكد من الكود');
    if (room.phase !== 'lobby') fail('الماتش بدأ خلاص، استنى اللي بعده');
    if (room.players.length >= 8) fail('الغرفة كملت ٨ لاعبين');
    const { player, secret } = newPlayer(a.name, a.charId, false);
    room.players.push(player); room.updatedAt = now();
    room.log.push({ t: now(), text: '👋 ' + player.name + ' دخل الشلة' });
    return { code: room.code, playerId: player.id, secret, room: publicRoom(room, player.id) };
  },
  state(a) {
    const room = getRoom(a); const me = auth(room, a); tick(room);
    return { room: publicRoom(room, me.id) };
  },
  setCharacter(a) {
    const room = getRoom(a); const me = auth(room, a);
    if (room.phase !== 'lobby') fail('الشخصية بتتغير في اللوبي بس');
    me.charId = Math.max(0, Math.min(CHARACTERS - 1, a.charId | 0));
    return { room: publicRoom(room, me.id) };
  },
  start(a) {
    const room = getRoom(a); const me = auth(room, a);
    if (room.hostId !== me.id) fail('صاحب الغرفة بس اللي يبدأ');
    if (room.phase !== 'lobby') fail('الماتش شغال أصلًا');
    if (a.fillBots) {
      let i = 0;
      while (room.players.length < Math.min(8, Math.max(4, a.fillTo | 0 || 4))) {
        const { player } = newPlayer('🤖 ' + BOT_NAMES[i % BOT_NAMES.length], rand(CHARACTERS), true);
        room.players.push(player); i++;
      }
    }
    if (room.players.length < 2) fail('محتاج لاعب تاني على الأقل — أو فعّل البوتات الموسومة');
    room.round = 1; startRound(room); room.updatedAt = now();
    return { room: publicRoom(room, me.id) };
  },
  queue(a) {
    const room = getRoom(a); const me = auth(room, a); tick(room);
    if (room.phase !== 'playing') fail('مفيش سوق دلوقتي');
    if (me.finishedAt) fail('انت خلّصت الليستة، ارتاح يا بطل');
    const st = stallOf(room, a.stallId);
    if (!st) fail('الكشك ده مش موجود');
    if (me.energy < 5) fail('طاقتك خلصت — دوس استراحة الأول');
    leaveQueue(room, me);
    st.queue.push(me.id); me.queueStall = a.stallId; me.energy -= 3;
    const def = STALLS.find(s => s.id === a.stallId);
    if (def.decoy) {
      me.decoyVisits++; me.patience = Math.max(0, me.patience - 15);
      room.log.push({ t: now(), text: '🧿 ' + me.name + ' وقع في كشك مالوش لازمة!' });
    }
    room.updatedAt = now();
    return { room: publicRoom(room, me.id) };
  },
  leaveQueue(a) {
    const room = getRoom(a); const me = auth(room, a);
    leaveQueue(room, me);
    return { room: publicRoom(room, me.id) };
  },
  rest(a) {
    const room = getRoom(a); const me = auth(room, a);
    leaveQueue(room, me);
    me.energy = Math.min(100, me.energy + 40);
    me.patience = Math.min(100, me.patience + 30);
    return { room: publicRoom(room, me.id) };
  },
  haggle(a) {
    const room = getRoom(a); const me = auth(room, a); tick(room);
    if (room.phase !== 'playing') fail('مفيش فصال دلوقتي');
    const st = stallOf(room, me.queueStall || '');
    if (!st || st.queue[0] !== me.id) fail('استنى دورك في الطابور الأول');
    const entry = me.list.find(e => !e.done && e.stallId === st.id);
    if (!entry) fail('الكشك ده مفيهوش حاجة من ليستتك');
    const type = MINI_GAMES[rand(MINI_GAMES.length)];
    me.haggling = { stallId: st.id, item: entry.item, type, startedAt: now() };
    return { miniGame: type, item: entry.item, price: entry.price, mood: st.mood, room: publicRoom(room, me.id) };
  },
  haggleResult(a) {
    const room = getRoom(a); const me = auth(room, a);
    if (!me.haggling) fail('مفيش فصال شغال');
    const st = stallOf(room, me.haggling.stallId);
    const entry = me.list.find(e => !e.done && e.stallId === st.id && e.item === me.haggling.item);
    if (!entry) { me.haggling = null; fail('الحاجة دي اتشرت خلاص'); }
    // Client reports mini-game score 0..1; server owns the money math.
    // Vendor mood caps the discount: a furious vendor barely budges.
    const score = Math.max(0, Math.min(1, Number(a.score) || 0));
    const maxDiscountPct = 0.45 - st.mood * 0.08;
    const discount = Math.round(entry.price * maxDiscountPct * score);
    const paid = entry.price - discount;
    st.queue = st.queue.filter(id => id !== me.id);
    me.queueStall = null; me.haggling = null;
    me.energy = Math.max(0, me.energy - 5);
    serveFront(room, st);
    completeBuy(room, me, entry, paid);
    room.log.push({ t: now(), text: '🤝 ' + me.name + ' فاصل على ' + entry.item + ' ودفع ' + paid + ' بدل ' + entry.price });
    tick(room); room.updatedAt = now();
    return { paid, saved: discount, room: publicRoom(room, me.id) };
  },
  buyDirect(a) {
    const room = getRoom(a); const me = auth(room, a); tick(room);
    const st = stallOf(room, me.queueStall || '');
    if (!st || st.queue[0] !== me.id) fail('استنى دورك في الطابور الأول');
    const entry = me.list.find(e => !e.done && e.stallId === st.id);
    if (!entry) fail('الكشك ده مفيهوش حاجة من ليستتك');
    st.queue = st.queue.filter(id => id !== me.id);
    me.queueStall = null; me.haggling = null;
    serveFront(room, st);
    completeBuy(room, me, entry, entry.price);
    tick(room);
    return { paid: entry.price, saved: 0, room: publicRoom(room, me.id) };
  },
  reaction(a) {
    const room = getRoom(a); const me = auth(room, a);
    const emoji = REACTIONS.includes(a.emoji) ? a.emoji : '😂';
    room.reactions.push({ name: me.name, emoji, t: now() });
    return { room: publicRoom(room, me.id) };
  },
  chefScore(a) {
    const room = getRoom(a); const me = auth(room, a); tick(room);
    if (room.phase !== 'chef') fail('تحدي الشيف مش شغال');
    // Server caps the claim: at most ~1 ingredient/second over the window.
    me.chefScore = Math.max(me.chefScore, Math.min(CHEF_SECONDS, a.score | 0));
    return { room: publicRoom(room, me.id) };
  },
  nextRound(a) {
    const room = getRoom(a); const me = auth(room, a);
    if (room.hostId !== me.id) fail('صاحب الغرفة بس اللي يكمّل');
    if (room.phase !== 'roundEnd') fail('الجولة لسه مخلصتش');
    room.round++; startRound(room);
    return { room: publicRoom(room, me.id) };
  },
  rematch(a) {
    const room = getRoom(a); const me = auth(room, a);
    if (room.hostId !== me.id) fail('صاحب الغرفة بس اللي يعيد');
    if (room.phase !== 'finished') fail('الماتش لسه مخلصش');
    for (const p of room.players) { p.points = 0; p.stars = 0; p.savings = 0; p.decoyVisits = 0; p.chefScore = 0; }
    room.round = 1; startRound(room);
    return { room: publicRoom(room, me.id) };
  },
};
function getRoom(a) {
  const room = state.rooms[String(a.code || '').toUpperCase()];
  if (!room) fail('الغرفة دي مش موجودة — يمكن السيرفر عمل ريستارت');
  room.updatedAt = now();
  return room;
}

async function handler(req, res) {
  const send = (status, obj) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(obj));
  };
  try {
    let body = req.body;
    if (!body || typeof body === 'string') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    }
    const fn = actions[body.action];
    if (!fn) return send(400, { ok: false, error: 'أكشن مش معروف' });
    state.rev++;
    return send(200, { ok: true, data: fn(body) });
  } catch (e) {
    if (e instanceof ApiError) return send(400, { ok: false, error: e.message });
    return send(500, { ok: false, error: 'حصلت مشكلة في السيرفر' });
  }
}

module.exports = handler;
module.exports._test = { actions, state, STALLS, MINI_GAMES };
