import assert from 'node:assert/strict';
import test from 'node:test';
import { Revalidation } from '../../src/server/revalidation';
import { LIMITS } from '../../src/server/shared';

test('failed background probes back off exponentially, cap at 30s, then reset after success', async (t) => {
  let now = 30_000;
  t.mock.method(Date, 'now', () => now);
  const cache = new Revalidation<string>();
  const tasks: Promise<unknown>[] = [];
  let fail = true;
  const read = () =>
    cache.read(
      'one',
      'stale',
      0,
      30_000,
      async () => {
        if (fail) throw new Error('unavailable');
        return 'fresh';
      },
      (p) => tasks.push(p),
    );
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    const count = tasks.length;
    assert.equal(await read(), 'stale');
    assert.equal(tasks.length, count + 1);
    await tasks.at(-1);
    now += delay - 1;
    for (let i = 0; i < 10; i++) assert.equal(await read(), 'stale');
    assert.equal(tasks.length, count + 1);
    now++;
  }
  fail = false;
  await read();
  await tasks.at(-1);
  fail = true;
  await read();
  await tasks.at(-1);
  now += 1000;
  await read();
  assert.equal(tasks.length, 10);
  now = LIMITS.maxStaleMs;
  await assert.rejects(read(), /unavailable/);
});

test('a lost request cannot strand an expired reader or hold a background lease forever', async (t) => {
  let now = 30_000;
  t.mock.method(Date, 'now', () => now);
  const cache = new Revalidation<string>();
  const lost = () => new Promise<string>(() => {});
  await cache.read('one', 'warm', 0, 30_000, lost);
  now += 30_000;
  let probes = 0;
  await cache.read('one', 'warm', 0, 30_000, async () => {
    probes++;
    return 'replacement';
  });
  assert.equal(probes, 1);
  now = LIMITS.maxStaleMs;
  const client = new AbortController();
  const first = cache.read('one', 'expired', 0, 30_000, lost, undefined, client.signal);
  const second = cache.read('one', 'expired', 0, 30_000, async () => 'current');
  client.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(await second, 'current');
});

test('a late failure cannot shorten the lease of a replacement refresh', async (t) => {
  let now = 30_000;
  t.mock.method(Date, 'now', () => now);
  const cache = new Revalidation<string>();
  const tasks: Promise<unknown>[] = [];
  let reject!: (error: Error) => void;
  const lost = new Promise<string>((_, fail) => {
    reject = fail;
  });
  const read = (load: () => Promise<string>) =>
    cache.read('one', 'warm', 0, 30_000, load, (task) => tasks.push(task));
  await read(() => lost);
  now += 30_000;
  await read(() => new Promise<string>(() => {}));
  reject(new Error('late'));
  await tasks[0];
  now += 2_000;
  await read(async () => 'unnecessary');
  assert.equal(tasks.length, 2);
});
