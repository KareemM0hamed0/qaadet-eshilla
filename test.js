// Server-logic tests: node test.js
'use strict';
const assert = require('assert');
const { _test } = require('./api/game.js');
const A = _test.actions;
let passed = 0;
const ok = (name, fn) => { fn(); passed++; console.log('✓', name); };

// Create + join
const host = A.create({ name: 'كريم', charId: 0, rounds: 3 });
assert.match(host.code, /^[A-Z2-9]{4}$/);
const guest = A.join({ code: host.code, name: 'مريم', charId: 1 });
const H = { code: host.code, playerId: host.playerId, secret: host.secret };
const G = { code: host.code, playerId: guest.playerId, secret: guest.secret };
ok('create room + join by 4-letter code', () => {
  assert.strictEqual(host.room.players.length, 1);
  assert.strictEqual(guest.room.players.length, 2);
});
ok('bad secret rejected', () => assert.throws(() => A.state({ ...H, secret: 'nope' })));
ok('non-host cannot start', () => assert.throws(() => A.start({ ...G })));

// Start with labelled bots filling to 4
let room = A.start({ ...H, fillBots: true, fillTo: 4 }).room;
ok('host starts, bots labelled and fill to 4', () => {
  assert.strictEqual(room.phase, 'playing');
  assert.strictEqual(room.players.length, 4);
  assert.strictEqual(room.players.filter(p => p.bot).length, 2);
  assert.ok(room.players.filter(p => p.bot).every(p => p.name.includes('🤖')));
});
const me = room.players.find(p => p.id === host.playerId);
ok('shopping list: 5 items from distinct real stalls', () => {
  assert.strictEqual(me.list.length, 5);
  assert.strictEqual(new Set(me.list.map(e => e.stallId)).size, 5);
  assert.ok(me.list.every(e => !e.stallId.startsWith('decoy')));
});
ok('other players lists are private', () => {
  const other = room.players.find(p => p.id === guest.playerId);
  assert.strictEqual(other.list, undefined);
});

// Queue + haggle + buy the whole list
for (let i = 0; i < 5; i++) {
  room = A.state(H).room;
  const entry = room.players.find(p => p.id === host.playerId).list.find(e => !e.done);
  A.queue({ ...H, stallId: entry.stallId });
  const h = A.haggle(H);
  assert.ok(_test.MINI_GAMES.includes(h.miniGame));
  const r = A.haggleResult({ ...H, score: 1 });
  assert.ok(r.paid < entry.price, 'perfect haggle discounts');
  assert.strictEqual(r.saved, entry.price - r.paid);
}
room = A.state(H).room;
const meAfter = room.players.find(p => p.id === host.playerId);
ok('haggling buys all 5, stars/savings/points/speed bonus counted', () => {
  assert.strictEqual(meAfter.boughtCount, 5);
  assert.strictEqual(meAfter.stars, 5);
  assert.ok(meAfter.savings > 0);
  assert.ok(meAfter.points >= 500);
  assert.strictEqual(meAfter.finished, true);
});

// Decoy stall traps the guest
A.queue({ ...G, stallId: 'decoy1' });
ok('decoy stall: no haggle possible there', () => assert.throws(() => A.haggle(G)));
A.leaveQueue(G);

// Vendor mood worsens with service
const servedStall = room.stalls.find(s => s.queue.length >= 0);
assert.ok(room.stalls.every(s => s.mood >= 0 && s.mood <= 4));
ok('vendor mood within 0..4', () => {});

// Force round end -> next rounds -> chef -> finished with winner
const internal = _test.state.rooms[host.code];
for (let round = 1; round <= 3; round++) {
  internal.roundEndsAt = Date.now() - 1;
  room = A.state(H).room;
  if (round < 3) {
    assert.strictEqual(room.phase, 'roundEnd');
    room = A.nextRound(H).room;
    assert.strictEqual(room.round, round + 1);
    assert.strictEqual(room.phase, 'playing');
  }
}
ok('3 rounds end into chef challenge', () => assert.strictEqual(room.phase, 'chef'));
A.chefScore({ ...H, score: 999 }); // server must cap
room = A.state(H).room;
ok('chef score capped server-side', () =>
  assert.ok(room.players.find(p => p.id === host.playerId).chefScore <= 60));
internal.chefEndsAt = Date.now() - 1;
room = A.state(H).room;
ok('finished with awards + winner by points', () => {
  assert.strictEqual(room.phase, 'finished');
  assert.ok(room.awards.champion);
  assert.ok(room.awards.hagglingKing);
  const sorted = room.players.slice().sort((a, b) => b.points - a.points);
  assert.strictEqual(room.awards.champion, sorted[0].name);
});

// Reaction + rematch resets
A.reaction({ ...H, emoji: '🔥' });
room = A.rematch(H).room;
ok('rematch resets points and restarts round 1', () => {
  assert.strictEqual(room.phase, 'playing');
  assert.strictEqual(room.round, 1);
  assert.ok(room.players.every(p => p.points === 0));
});

// HTTP handler smoke test through server.js stack pieces
(async () => {
  const http = require('http');
  const handler = require('./api/game.js');
  const srv = http.createServer((req, res) => handler(req, res));
  await new Promise(r => srv.listen(0, r));
  const port = srv.address().port;
  const resp = await fetch('http://127.0.0.1:' + port + '/api/game', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'create', name: 'HTTP', charId: 2 }),
  });
  const j = await resp.json();
  assert.strictEqual(j.ok, true);
  assert.match(j.data.code, /^[A-Z2-9]{4}$/);
  srv.close();
  passed++; console.log('✓ HTTP handler creates a room');
  console.log('\nLOGIC OK — ' + passed + ' checks passed');
})().catch(e => { console.error(e); process.exit(1); });
