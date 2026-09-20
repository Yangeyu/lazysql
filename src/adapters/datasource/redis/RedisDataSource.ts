/**
 * RedisDataSource — Redis as a browsable key/value store, via ioredis (RESP2).
 *
 * Half of the capability model's litmus test (docs/adr/0005): Redis is
 * SchemaIntrospectable + Browsable + ValueReadable + RowEditable, NOT Queryable
 * (it speaks commands, not SQL) and NOT Transactional (MULTI/EXEC has no
 * rollback). The UI gates the SQL editor on the Query capability, so the absence
 * never leaks into the core — the adapter simply declares less.
 *
 * Mapping: Redis' flat keyspace is grouped into browsable "keyspace" objects by
 * the prefix before the first ':'. Each row is (key, type, ttl, value-preview),
 * so the ResultSet shape is 'keyvalue'. KEYS-based scanning is capped (dev-scale
 * tool); offset/limit pagination is applied in memory over the matched keys.
 */

import { Redis } from 'ioredis';
import type {
  DataSource,
  SchemaIntrospectable,
  Browsable,
  RowEditable,
  ValueReadable,
} from '../../../domain/datasource/DataSource.ts';
import type { ValueReference, ValueContent } from '../../../domain/datasource/value.ts';
import {
  Capability,
  CapabilitySet,
} from '../../../domain/datasource/capabilities.ts';
import type {
  ResultSet,
  ColumnMeta,
  Row,
} from '../../../domain/datasource/ResultSet.ts';
import type {
  SchemaSnapshot,
  ObjectRef,
  ObjectSchema,
  ColumnDef,
} from '../../../domain/datasource/schema.ts';
import type {
  RowKey,
  RowPatch,
  EditResult,
  FieldValue,
} from '../../../domain/datasource/edit.ts';
import type { BrowseSpec, Filter, Sort } from '../../../domain/query/Query.ts';
import { ok, err, type Result } from '../../../shared/Result.ts';
import {
  ConnectionError,
  DataSourceError,
} from '../../../domain/errors/errors.ts';

const ROOT = '(root)';
const MAX_KEYS = 5000;
const VALUE_PREVIEW = 200;
const VALUE_LIMIT = 64 * 1024;
const VALUE_MEMBERS = 100;

// TYPE and SET must be atomic: the key may change type after browsing.
const UPDATE_STRING = `
if redis.call('TYPE', KEYS[1]).ok ~= 'string' then
  return redis.error_reply('Value updates require an existing string key')
end
return redis.call('SET', KEYS[1], ARGV[1])
`;

const COLUMNS: ColumnMeta[] = [
  { name: 'key', dataType: 'string' },
  { name: 'type', dataType: 'string' },
  { name: 'ttl', dataType: 'integer' },
  { name: 'value', dataType: 'string' },
];

const SCHEMA_COLUMNS: ColumnDef[] = [
  { name: 'key', dataType: 'string', nullable: false, isPrimaryKey: true },
  { name: 'type', dataType: 'string', nullable: false, isPrimaryKey: false },
  { name: 'ttl', dataType: 'integer', nullable: true, isPrimaryKey: false },
  { name: 'value', dataType: 'string', nullable: true, isPrimaryKey: false },
];

const CONNECT_OPTS = {
  lazyConnect: true,
  connectTimeout: 2000,
  commandTimeout: 2000,
  retryStrategy: null,
  enableOfflineQueue: false,
  // PING establishes readiness without requiring INFO or CLIENT permissions.
  enableReadyCheck: false,
  disableClientInfo: true,
} as const;

export class RedisDataSource
  implements DataSource, SchemaIntrospectable, Browsable, RowEditable, ValueReadable
{
  readonly id: string;
  private readonly url: string;
  private client: Redis | null = null;

  constructor(id: string, url: string) {
    this.id = id;
    this.url = url;
  }

  capabilities(): CapabilitySet {
    // Note the omissions: no Query (no SQL), no Transaction (no rollback).
    return new CapabilitySet([
      Capability.SchemaIntrospect,
      Capability.Browse,
      Capability.ValueRead,
      Capability.RowEdit,
    ]);
  }

  async connect(): Promise<Result<void, ConnectionError>> {
    let client: Redis | null = null;
    let connectionError: Error | undefined;
    try {
      client = new Redis(this.url, CONNECT_OPTS);
      const { username, password, db } = client.options;
      // Without INFO readiness checks, ioredis does not await implicit AUTH/SELECT.
      // Own their acknowledgments instead; automatic reconnect is disabled.
      client.options.username = undefined;
      client.options.password = undefined;
      client.options.db = 0;
      client.on('error', (error: Error) => { connectionError = error; });
      await client.connect();
      if (username) await client.auth(username, password ?? '');
      else if (password) await client.auth(password);
      if (db) await client.select(db);
      await client.ping();
      if (connectionError) throw connectionError;
      this.client = client;
      return ok(undefined);
    } catch (e) {
      client?.disconnect();
      return err(new ConnectionError(`redis connect failed: ${message(connectionError ?? e)}`));
    }
  }

  async disconnect(): Promise<void> {
    this.client?.disconnect();
    this.client = null;
  }

  async ping(): Promise<boolean> {
    try {
      return await this.db().ping() === 'PONG';
    } catch {
      return false;
    }
  }

  // ── SchemaIntrospectable ──────────────────────────────────────────────────

  async introspect(): Promise<SchemaSnapshot> {
    const prefixes = new Set<string>();
    for (const k of await this.db().keys('*')) {
      const i = k.indexOf(':');
      prefixes.add(i === -1 ? ROOT : k.slice(0, i));
    }
    const objects: ObjectRef[] = [...prefixes]
      .sort()
      .map((name) => ({ name, kind: 'keyspace' as const }));
    return { objects };
  }

  async describe(ref: ObjectRef): Promise<ObjectSchema> {
    return { ref, detail: [{ kind: 'columns', columns: SCHEMA_COLUMNS }] };
  }

  // ── Browsable ─────────────────────────────────────────────────────────────

  async browse(ref: ObjectRef, spec: BrowseSpec): Promise<ResultSet> {
    const t0 = performance.now();
    let keys = sortKeys(filterKeys(await this.keysFor(ref), spec.filter), spec.sort);
    const capped = keys.length > MAX_KEYS;
    if (capped) keys = keys.slice(0, MAX_KEYS);

    const window = keys.slice(
      spec.page.offset,
      spec.page.offset + spec.page.limit,
    );
    const rows: Row[] = [];
    for (const key of window) {
      const type = await this.db().type(key);
      const ttl = await this.db().ttl(key);
      rows.push([key, type, ttl, await this.preview(key, type)]);
    }
    return {
      shape: 'keyvalue',
      columns: COLUMNS,
      rows,
      valueRefs: window.map((key) => [null, null, null, { title: key, path: [key] }]),
      truncated: capped,
      elapsedMs: Math.round(performance.now() - t0),
    };
  }

  async count(ref: ObjectRef, filter?: Filter | null): Promise<number> {
    return filterKeys(await this.keysFor(ref), filter ?? null).length;
  }

  // ── ValueReadable ─────────────────────────────────────────────────────────

  async readValue(
    reference: ValueReference,
    signal?: AbortSignal,
  ): Promise<ValueContent> {
    signal?.throwIfAborted();
    const [key] = reference.path;
    if (key === undefined || reference.path.length !== 1) {
      throw new DataSourceError('redis: invalid value reference');
    }
    const db = this.db();
    const type = await db.type(key);
    signal?.throwIfAborted();
    let content: ValueContent;
    switch (type) {
      case 'string': {
        const value = await db.getrangeBuffer(key, 0, VALUE_LIMIT);
        content = textContent(value, Math.max(value.length, await db.strlen(key)));
        break;
      }
      case 'hash': {
        const [cursor, entries] = await db.hscan(key, '0', 'COUNT', VALUE_MEMBERS);
        const fields: Array<[string, string]> = [];
        // COUNT is only a hint; clipping a scan chunk must be marked incomplete.
        for (let index = 0; index < Math.min(entries.length, VALUE_MEMBERS * 2); index += 2) {
          const field = entries[index];
          const value = entries[index + 1];
          if (field !== undefined && value !== undefined) fields.push([field, value]);
        }
        content = collectionContent(
          Object.fromEntries(fields), fields.length, await db.hlen(key),
          cursor !== '0' || entries.length > VALUE_MEMBERS * 2,
        );
        break;
      }
      case 'zset': {
        const entries = await db.zrange(key, 0, VALUE_MEMBERS - 1, 'WITHSCORES');
        const members: Array<{ member: string; score: string }> = [];
        for (let index = 0; index < entries.length; index += 2) {
          const member = entries[index];
          const score = entries[index + 1];
          if (member !== undefined && score !== undefined) members.push({ member, score });
        }
        content = collectionContent(members, members.length, await db.zcard(key));
        break;
      }
      case 'list': {
        const members = await db.lrange(key, 0, VALUE_MEMBERS - 1);
        content = collectionContent(members, members.length, await db.llen(key));
        break;
      }
      case 'set': {
        const [cursor, entries] = await db.sscan(key, '0', 'COUNT', VALUE_MEMBERS);
        const members = entries.slice(0, VALUE_MEMBERS);
        content = collectionContent(
          members, members.length, await db.scard(key),
          cursor !== '0' || entries.length > VALUE_MEMBERS,
        );
        break;
      }
      case 'none':
        throw new DataSourceError('redis: key no longer exists');
      default:
        throw new DataSourceError(`redis: value inspection does not support type "${type}"`);
    }
    // Reads are not a snapshot, but deletion must not masquerade as an empty value.
    if (await db.type(key) !== type) throw new DataSourceError('redis: key disappeared or changed type');
    signal?.throwIfAborted();
    return content;
  }

  // ── RowEditable (single-key ops are atomic; no transaction needed) ─────────

  async insert(_ref: ObjectRef, row: RowPatch): Promise<EditResult> {
    const key = field(row, 'key');
    if (!key) throw new DataSourceError('redis insert requires a "key" value');
    await this.db().set(key, field(row, 'value') ?? '');
    return { affected: 1 };
  }

  async update(
    _ref: ObjectRef,
    key: RowKey,
    patch: RowPatch,
  ): Promise<EditResult> {
    const name = field(key, 'key');
    if (!name) throw new DataSourceError('redis update requires the row key');
    for (const f of patch) {
      if (f.column === 'value') {
        await this.db().eval(UPDATE_STRING, 1, name, String(f.value ?? ''));
      } else if (f.column === 'ttl') {
        const n = Number(f.value);
        if (Number.isFinite(n) && n >= 0) await this.db().expire(name, n);
        else await this.db().persist(name);
      } else if (f.column === 'key') {
        const to = String(f.value);
        if (to && to !== name) await this.db().rename(name, to);
      } else {
        throw new DataSourceError(`redis: column "${f.column}" is not editable`);
      }
    }
    return { affected: 1 };
  }

  async delete(_ref: ObjectRef, key: RowKey): Promise<EditResult> {
    const name = field(key, 'key');
    if (!name) throw new DataSourceError('redis delete requires the row key');
    return { affected: await this.db().del(name) };
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private db(): Redis {
    if (!this.client) throw new DataSourceError('redis not connected');
    return this.client;
  }

  private async keysFor(ref: ObjectRef): Promise<string[]> {
    if (ref.name === ROOT) {
      return (await this.db().keys('*')).filter((k) => !k.includes(':'));
    }
    return this.db().keys(`${ref.name}:*`);
  }

  private async preview(key: string, type: string): Promise<string> {
    try {
      if (type === 'string') {
        const value = await this.db().getrangeBuffer(key, 0, VALUE_PREVIEW);
        const preview = textContent(value, undefined, VALUE_PREVIEW);
        return `${preview.value}${preview.truncated ? '…' : ''}`;
      }
      const sizeCmd: Record<string, string> = {
        hash: 'HLEN',
        list: 'LLEN',
        set: 'SCARD',
        zset: 'ZCARD',
      };
      const cmd = sizeCmd[type];
      if (cmd) return `(${type}: ${await this.db().call(cmd, key)})`;
      return `(${type})`;
    } catch {
      return `(${type})`;
    }
  }
}

const textContent = (
  value: Buffer,
  totalBytes = value.length,
  limit = VALUE_LIMIT,
): ValueContent => {
  const truncated = totalBytes > limit;
  return {
    // Streaming decode leaves a split trailing UTF-8 character out of a preview.
    value: new TextDecoder('utf-8', { ignoreBOM: true }).decode(value.subarray(0, limit), { stream: truncated }),
    truncated,
    ...(truncated ? { notice: `Text clipped at ${limit} bytes (${totalBytes} bytes before clipping).` } : {}),
  };
};

const collectionContent = (
  value: object,
  shown: number,
  total: number,
  scanIncomplete = false,
): ValueContent => {
  const content = textContent(Buffer.from(JSON.stringify(value)));
  if (!scanIncomplete && shown >= total) return content;
  return {
    ...content,
    truncated: true,
    notice: `Incomplete collection: read ${shown} of ${total} members (member limit ${VALUE_MEMBERS}${scanIncomplete ? ', scan not fully retained' : ''}).${content.notice ? ` ${content.notice}` : ''}`,
  };
};

const field = (fields: ReadonlyArray<FieldValue>, name: string): string | null => {
  const f = fields.find((x) => x.column === name);
  return f === undefined || f.value === null || f.value === undefined
    ? null
    : String(f.value);
};

/**
 * Filter the matched keys before pagination. Only conditions on the "key" column
 * are honoured (Redis filters by key name); conditions on derived columns
 * (type/ttl/value) are ignored. (docs/adr/0005)
 */
const filterKeys = (
  keys: string[],
  filter: Filter | null | undefined,
): string[] => {
  const conds = filter?.conditions.filter((c) => c.column === 'key') ?? [];
  if (conds.length === 0) return keys;
  return keys.filter((k) =>
    conds.every((c) => {
      switch (c.op) {
        case 'contains':
          return k.includes(c.value);
        case 'eq':
          return k === c.value;
        case 'ne':
          return k !== c.value;
        default:
          return true;
      }
    }),
  );
};

const sortKeys = (keys: string[], sort: Sort | null | undefined): string[] => {
  const sorted = [...keys].sort();
  return sort?.column === 'key' && sort.direction === 'desc'
    ? sorted.reverse()
    : sorted;
};

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);
