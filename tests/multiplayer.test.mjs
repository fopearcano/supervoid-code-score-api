import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseColor, COLORS, parseRaceMessage, RACE_PATH } from '../src/multiplayer.mjs';

const sample = { type: 'state', level: 8, lap: 2, course: 15.6, x: -0.5, pace: 2.3, route: 'wide', status: 'running' };
const message = overrides => parseRaceMessage(JSON.stringify({ ...sample, ...overrides }));

test('race state validates bounds and keeps player identity authoritative', () => {
  assert.deepEqual(message({ id: 'foreign player', name: 'foreign name', protected: true }), { ...sample, protected: true });
  assert.deepEqual(message({ route: undefined, status: 'paused' }), { ...sample, route: null, status: 'paused', protected: false });
  assert.equal(message({ level: 10, status: 'finished' }).status, 'finished');
  for (const invalid of [{ status: 'finished' }, { level: 0 }, { lap: 1.5 }, { course: -1 }, { x: 9 },
    { pace: null }, { route: 'Fast' }, { protected: 'true' }]) assert.equal(message(invalid), null);
  assert.equal(parseRaceMessage('x'.repeat(1025)), null);
  assert.equal(parseRaceMessage(new ArrayBuffer(16)), null);
  assert.equal(parseRaceMessage('null'), null);
  assert.deepEqual(parseRaceMessage('{"type":"ping","name":"ignored"}'), { type: 'ping' });
});

test('each open room can give five racers a different color', () => {
  const members = [];
  for (let joined = 0; joined < 5; joined += 1) members.push({ color: chooseColor('white', members) });
  assert.deepEqual(members.map(member => member.color), ['white', ...COLORS.slice(0, -1)]);
  assert.equal(chooseColor('green', members), undefined);
});

test('the PartySocket route only exposes named race shards', () => {
  assert.ok(RACE_PATH.test('/parties/race-relay/easy-01234567-89ab-cdef-0123-456789abcdef'));
  assert.ok(!RACE_PATH.test('/parties/race-relay/queue-easy'));
  assert.ok(!RACE_PATH.test('/parties/race-relay/easy-01234567-89ab-cdef-0123-456789abcdef/state'));
});
