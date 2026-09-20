import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Redis } from 'ioredis';
import { RedisDataSource } from '../RedisDataSource.ts';
import { Capability } from '../../../../domain/datasource/capabilities.ts';

// Set this only to an isolated test server; never probe the default Redis port.
const url = process.env.LAZYSQL_REDIS_URL;
const source = new RedisDataSource('value-test', url ?? '');
const available = url ? (await source.connect()).ok : false;
const redisTest = test.skipIf(!available);
const prefix = `value-test-${crypto.randomUUID()}`;
const key = (name: string) => `${prefix}:${name}`;
const ref = { name: prefix, kind: 'keyspace' as const };
const reference = (name: string) => ({ title: key(name), path: [key(name)] });
let seed: Redis | undefined;

beforeAll(async () => {
  if (!available || !url) return;
  seed = new Redis(url, { lazyConnect: true, retryStrategy: null });
  seed.on('error', () => {});
  await seed.connect();
});

afterAll(async () => {
  if (seed) {
    const keys = await seed.keys(`${prefix}:*`);
    if (keys.length) await seed.del(...keys);
    seed.disconnect();
  }
  await source.disconnect();
});

redisTest('normalizes every Redis type without retyping stored strings or scores', async () => {
  if (!seed) throw new Error('missing test connection');
  const json = '{"number":9007199254740993,"message":"' + '你好'.repeat(100) + '"}';
  const strings = [json, '9007199254740993', 'true', 'null', ''];
  await seed.set(key('string'), json);
  await seed.hset(key('hash'), ...strings.flatMap((value, index) => [String(index), value]));
  await seed.rpush(key('list'), ...strings);
  await seed.sadd(key('set'), ...strings);
  await seed.zadd(key('zset'), '-inf', json, '1.5', 'true', '+inf', 'null');
  expect(source.capabilities().has(Capability.ValueRead)).toBe(true);
  const browse = await source.browse(ref, { page: { offset: 0, limit: 100 } });
  for (const [index, row] of browse.rows.entries()) {
    expect(browse.valueRefs?.[index]?.[3]?.path).toEqual([String(row[0])]);
  }
  expect(browse.rows.find((row) => row[0] === key('string'))?.[3]).not.toEqual(json);
  expect(await source.readValue(reference('string'))).toEqual({ value: json, truncated: false });
  const expected: Record<string, unknown> = {
    hash: Object.fromEntries(strings.map((value, index) => [String(index), value])),
    list: strings,
    set: strings,
    zset: [{ member: json, score: '-inf' }, { member: 'true', score: '1.5' }, { member: 'null', score: 'inf' }],
  };
  for (const name of ['hash', 'list', 'set', 'zset']) {
    const content = await source.readValue(reference(name));
    expect(content.truncated).toBe(false);
    const parsed = JSON.parse(String(content.value));
    if (name === 'set') expect(new Set(parsed)).toEqual(new Set(strings));
    else expect(parsed).toEqual(expected[name]);
  }
  await expect(source.readValue(reference('missing'))).rejects.toThrow();
});

redisTest('byte and member limits explicitly mark incomplete content', async () => {
  if (!seed) throw new Error('missing test connection');
  const large = '界'.repeat(30000);
  await seed.set(key('large-string'), large);
  await seed.hset(key('large-value'), 'field', large);
  for (const name of ['large-string', 'large-value']) {
    const content = await source.readValue(reference(name));
    expect(content.truncated).toBe(true);
    expect(content.notice).toContain('65536');
    expect(Buffer.byteLength(String(content.value))).toBeLessThanOrEqual(65536);
  }
  const members = Array.from({ length: 125 }, (_, index) => String(index));
  await seed.hset(key('many-hash'), ...members.flatMap((member) => [member, member]));
  await seed.rpush(key('many-list'), ...members);
  await seed.sadd(key('many-set'), ...members);
  await seed.zadd(key('many-zset'), ...members.flatMap((member) => [member, member]));
  for (const name of ['many-hash', 'many-list', 'many-set', 'many-zset']) {
    const content = await source.readValue(reference(name));
    expect(content.truncated).toBe(true);
    expect(content.notice).toContain('125');
    expect(content.notice).toContain('Incomplete');
    expect(Object.keys(JSON.parse(String(content.value))).length).toBeLessThanOrEqual(100);
  }
});

redisTest('value updates never replace collections, but still update strings', async () => {
  if (!seed) throw new Error('missing test connection');
  await seed.hset(key('guard-hash'), 'field', 'original');
  await seed.rpush(key('guard-list'), 'original');
  await seed.sadd(key('guard-set'), 'original');
  await seed.zadd(key('guard-zset'), 1, 'original');
  for (const type of ['hash', 'list', 'set', 'zset']) {
    await expect(source.update(ref, [{ column: 'key', value: key(`guard-${type}`) }], [
      { column: 'value', value: 'replacement' },
    ])).rejects.toThrow(/string/);
    expect(await seed.type(key(`guard-${type}`))).toBe(type);
  }
  await seed.set(key('guard-string'), 'original');
  expect(await source.update(ref, [{ column: 'key', value: key('guard-string') }], [
    { column: 'value', value: 'replacement' },
  ])).toEqual({ affected: 1 });
  expect(await seed.get(key('guard-string'))).toBe('replacement');
});
