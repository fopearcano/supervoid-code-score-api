import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DISTANCE_RULES, distancePacket, rankDistances } from '../src/distance-race.mjs';

const state = Object.freeze({ type: 'state', level: 1, lap: 1, course: 15.6, x: -0.5, pace: 2.3,
  route: 'wide', protected: false, status: 'running', stageTicks: 455, trackSide: 0, distance: 15.375 });
const packet = (changes = {}, prior, elapsedMs = 7650) => distancePacket({ ...state, ...changes }, prior, elapsedMs);
const finish = { level: 10, stageTicks: 10800, status: 'finished', distance: 5000.123 };
const endMs = 1_724_000;

test('distance-v1 derives the sample and only forwards real race fields', () => {
  assert.equal(DISTANCE_RULES, 'distance-v1');
  const raw = Object.freeze({ ...state, id: 'foreign', name: 'foreign', color: 'green', place: 1,
    sampleTick: 999, stageIndex: 9, finishedAt: 0, arbitrary: [] });
  assert.deepEqual(distancePacket(raw, undefined, 7700), { ...state, sampleTick: 450 });
  assert.deepEqual(packet({ route: undefined, protected: undefined, pace: 0, status: 'paused', trackSide: 1 }),
    { ...state, route: null, pace: 0, status: 'paused', trackSide: 1, sampleTick: 450 });
  assert.ok(packet({ route: 'fast', x: -2.5, pace: 4.5, lap: 64, course: 1000, protected: true }));
  assert.ok(packet({ x: 2.5, course: 0 }));
});

test('rejects invalid fields, legacy encoded positions and distances beyond three decimal places', () => {
  for (const raw of [null, undefined, false, [], 'state', 1, {}]) {
    assert.equal(distancePacket(raw, undefined, 7650), null);
  }
  for (const change of [
    { type: 'ping' }, { level: 0 }, { level: 1.5 }, { level: 11 }, { level: '1' },
    { lap: 0 }, { lap: 2.5 }, { lap: 65 }, { course: -1 }, { course: 1001 }, { course: null },
    { pace: -0.1 }, { pace: 4.501 }, { pace: 8.5 }, { pace: NaN }, { x: 3 }, { x: -2.501 }, { x: Infinity },
    { route: 'Fast' }, { protected: 1 }, { status: 'failed' }, { status: 'finished' },
    { trackSide: false }, { trackSide: 2 }, { trackSide: undefined }, { stageTicks: -1 },
    { stageTicks: 455.1 }, { stageTicks: undefined }, { distance: -1 }, { distance: 15.0001 },
    { distance: '1' }, { distance: NaN }, { distance: undefined }, { distance: Infinity },
  ]) assert.equal(packet(change), null, JSON.stringify(change));
});

test('only completed half-second checkpoints count across the full ten-level clock', () => {
  let seconds = 0;
  let previous;
  for (const [index, duration] of [160, 168, 165, 174, 170, 178, 173, 180, 176, 180].entries()) {
    const level = index + 1;
    for (let stageTicks = 0; stageTicks < duration * 60; stageTicks++) {
      const tick = seconds * 60 + stageTicks;
      const expected = tick - tick % 30;
      const current = packet({ level, stageTicks, distance: expected * 75 / 1000 }, previous, tick * 1000 / 60);
      assert.equal(current?.sampleTick, expected);
      previous = current;
    }
    seconds += duration;
    assert.equal(packet({ level, stageTicks: duration * 60, distance: seconds * 4.5 }, previous, seconds * 1000), null);
  }
  assert.equal(seconds * 1000, endMs);
  assert.equal(packet({ ...finish, distance: 7758 }, previous, endMs).sampleTick, 103440);
  assert.equal(packet({ ...finish, distance: 7758.001 }, undefined, endMs), null);
});

test('a repeated checkpoint may change positions but earns no extra distance', () => {
  assert.equal(packet({ stageTicks: 29, distance: 0.001 }, undefined, 500), null);
  assert.equal(packet({ distance: 33.751 }), null);
  const accepted = packet();
  const durable = Object.freeze({ sampleTick: accepted.sampleTick, distance: accepted.distance });
  for (const prior of [accepted, durable]) {
    assert.ok(packet({ stageTicks: 477, trackSide: 1, lap: 2, course: 1, protected: true }, prior, 7990));
    assert.equal(packet({ distance: 15.376 }, prior), null);
    assert.equal(packet({ stageTicks: 449 }, prior), null);
    assert.equal(packet({ stageTicks: 480, distance: 15.374 }, prior, 8000), null);
    assert.equal(packet({ stageTicks: 480, distance: 17.626 }, prior, 8000), null);
    assert.ok(packet({ stageTicks: 480, distance: 17.625 }, prior, 8000));
    assert.ok(packet({ stageTicks: 540, distance: 22.125 }, prior, 9100));
    assert.equal(packet({ stageTicks: 540, distance: 22.126 }, prior, 9100), null);
  }
});

test('clock tolerance bounds delayed packets and keeps the finish deadline through reconnects', () => {
  for (const elapsed of [-1, NaN, Infinity, null, '7650']) assert.equal(packet({}, undefined, elapsed), null);
  const start = { stageTicks: 0, distance: 0 };
  assert.equal(packet(start, undefined, -1), null);
  assert.ok(packet(start, undefined, 0));
  assert.ok(packet({ stageTicks: 450 }, undefined, 7000));
  assert.equal(packet({ stageTicks: 450 }, undefined, 6999), null);
  assert.ok(packet({ stageTicks: 450 }, undefined, 9500));
  assert.equal(packet({ stageTicks: 450 }, undefined, 9501), null);
  for (const change of [{ level: 9 }, { stageTicks: 10799 }, { stageTicks: 10801 },
    { status: 'running' }, { status: 'paused' }]) {
    assert.equal(packet({ ...finish, ...change }, undefined, endMs), null);
  }
  assert.equal(packet(finish, undefined, endMs - 501), null);
  const accepted = packet(finish, undefined, endMs - 500);
  assert.equal(accepted.sampleTick, 103440);
  assert.deepEqual(packet(finish, accepted, endMs + 45_000), accepted);
  assert.equal(packet({ ...finish, distance: 5000.124 }, accepted, endMs + 1), null);
  assert.equal(packet(finish, undefined, endMs + 45_001), null);
});

test('rankings use descending distance and deterministic IDs, preserving the original records', () => {
  const entries = Object.freeze([
    Object.freeze({ id: 'b', distance: 42, place: 1, finishedAt: 1 }),
    Object.freeze({ id: 'a', distance: 42, finishedAt: 3 }),
    Object.freeze({ id: 'c', distance: 42.001, finishedAt: 2 }),
  ]);
  const ranked = rankDistances(entries);
  assert.deepEqual(ranked, [{ ...entries[2], place: 1 }, { ...entries[1], place: 2 }, { ...entries[0], place: 3 }]);
  assert.deepEqual(rankDistances([...entries].reverse()), ranked);
  assert.notEqual(ranked[2], entries[0]);
  assert.deepEqual(rankDistances([]), []);
});
