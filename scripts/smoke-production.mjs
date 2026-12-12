import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const worker = new URL(process.env.WORKER_URL ?? '');
assert.equal(worker.protocol, 'https:');
assert.equal(worker.username + worker.password, '');

let failure;
for (let attempt = 0; attempt < 5; attempt += 1) {
  try {
    const result = await fetch(new URL('/v1/games', worker), { signal: AbortSignal.timeout(12000) });
    assert.equal(result.status, 200);
    const { games } = await result.json();
    assert.ok(games.some(game => game.slug === 'almost-c'), 'ALMOST-C is missing from the published catalog.');
    console.log(`Worker and D1 catalog verified at ${worker.origin}.`);
    process.exitCode = 0;
    failure = null;
    break;
  } catch (error) {
    failure = error;
    if (attempt < 4) await sleep(2000);
  }
}
if (failure) throw failure;
