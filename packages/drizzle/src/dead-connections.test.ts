import { EventEmitter } from 'node:events';
import { connect, createServer, Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDb } from './client.js';
import { fakePostgres, fakeSsl } from './fake-postgres.test-helper.js';

import type { AddressInfo } from 'node:net';
import type { MockInstance } from 'vitest';
import type { CreateDbOptions, DbClient } from './client.js';
import type { FakePostgres } from './fake-postgres.test-helper.js';

type Schema = Record<string, never>;

const LIMIT_MS = 300;
let key = 0;
let clients: DbClient<Schema>[] = [];
let warn: MockInstance<typeof console.warn>;

function open(
  connectionString: string,
  options: Partial<CreateDbOptions<Schema>> = {}
): DbClient<Schema> {
  key += 1;
  const client = createDb<Schema>({
    schema: {},
    connectionString,
    cacheKey: `dead-${key}`,
    deadConnectionMs: LIMIT_MS,
    pool: { max: 2 },
    ...options
  });
  clients.push(client);
  return client;
}

const outcome = (query: Promise<unknown>): Promise<string> =>
  query.then(
    () => 'ok',
    (error: Error) =>
      error.cause instanceof Error ? error.cause.message : error.message
  );

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('a server that goes silent', () => {
  let fake: FakePostgres;

  beforeEach(async () => {
    fake = await fakePostgres();
  });

  afterEach(async () => {
    fake.close();
    await Promise.all(clients.map((client) => client.closeDb()));
    clients = [];
    vi.restoreAllMocks();
  });

  it.each([
    ['BEGIN', /^begin/, false],
    ['a query', /select 1/, false],
    ['COMMIT', /^commit/, false],
    ['ROLLBACK', /^rollback/, true]
  ])(
    'gives both connections of a pool of 2 back after silence on %s',
    async (_name, silentOn, fails) => {
      const { db, getPool } = open(fake.url);
      fake.silentOn = silentOn;
      const run = (): Promise<unknown> =>
        db.transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          if (fails) throw new Error('from the app');
        });
      expect(await Promise.all([outcome(run()), outcome(run())])).toEqual(
        Array(2).fill(
          fails ? 'from the app' : 'Database connection went silent'
        )
      );
      expect(getPool().totalCount).toBe(0);
      expect(warn).toHaveBeenCalledTimes(2);

      fake.silentOn = undefined;
      const again = (): Promise<unknown> =>
        db.transaction((tx) => tx.execute(sql`select 1`));
      expect(await Promise.all([outcome(again()), outcome(again())])).toEqual([
        'ok',
        'ok'
      ]);
    }
  );

  it('covers pool.query, db.execute and a client the app took itself', async () => {
    const { db, getPool } = open(fake.url, { pool: { max: 3 } });
    fake.silentOn = /select 1/;
    const own = await getPool().connect();
    const results = await Promise.all([
      outcome(getPool().query('select 1')),
      outcome(db.execute(sql`select 1`)),
      outcome(own.query('select 1'))
    ]);
    own.release();
    expect(results).toEqual(Array(3).fill('Database connection went silent'));
    expect(getPool().totalCount).toBe(0);
  });

  it('never asks about the connections of a server that is quick', async () => {
    const { db } = open(fake.url);
    for (let i = 0; i < 10; i += 1) {
      await db.execute(sql`select 1`);
      await sleep(60);
    }
    expect(fake.probes).toHaveLength(0);
  });

  it('leaves queries alone that the server still runs, queued ones too', async () => {
    const { db, getPool } = open(fake.url);
    fake.slowMs = 700;
    const own = await getPool().connect();
    const results = await Promise.all([
      outcome(db.transaction((tx) => tx.execute(sql`select slow`))),
      outcome(own.query('select slow')),
      outcome(own.query('select slow'))
    ]);
    own.release();
    expect(results).toEqual(['ok', 'ok', 'ok']);
    expect(fake.probes.length).toBeGreaterThan(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['after the first finding', { probe: 1, afterIt: true }],
    ['during the second probe', { probe: 2, afterIt: false }]
  ])('takes an answer that comes in %s', async (_name, lateAt) => {
    const { db, getPool } = open(fake.url);
    fake.lateAt = lateAt;
    expect(await outcome(db.execute(sql`select late`))).toBe('ok');
    await sleep(60);
    expect(getPool().totalCount).toBe(1);
    expect(fake.probes).toHaveLength(lateAt.probe);
    expect(warn).not.toHaveBeenCalled();
  });

  it('drops a connection whose BEGIN ran into the query_timeout of the app', async () => {
    const { db, getPool } = open(fake.url, {
      deadConnectionMs: 0,
      pool: { max: 1, query_timeout: 100 }
    });
    fake.silentOn = /^begin/;
    const run = (): Promise<string> =>
      outcome(db.transaction((tx) => tx.execute(sql`select 1`)));
    expect(await run()).toBe('Query read timeout');
    expect(getPool().totalCount).toBe(0);
    fake.silentOn = undefined;
    expect(await run()).toBe('ok');
  });

  it('waits for as long as another backend happens to have the same pid', async () => {
    const { db } = open(fake.url);
    await db.execute(sql`select 1`);
    fake.silentOn = /select 2/;
    const query = outcome(db.execute(sql`select 2`));
    const [connection] = fake.connections;
    if (!connection) throw new Error('no connection');
    await vi.waitUntil(() => connection.silent);
    connection.state = 'active';
    await sleep(1000);
    expect(warn).not.toHaveBeenCalled();
    connection.state = 'idle in transaction';
    expect(await query).toBe('Database connection went silent');
  });

  it.each<[string, (fake: FakePostgres) => void]>([
    [
      'the state of the backend is hidden',
      ({ connections }) => {
        for (const connection of connections) connection.state = null;
      }
    ],
    [
      'the probe does not see itself, as behind a pooler',
      (server) => {
        server.hideProbe = true;
      }
    ],
    [
      'the server answers the probe with an error',
      (server) => {
        server.probeError = '53300';
      }
    ],
    [
      'the server refuses the probe',
      (server) => {
        server.stopListening();
      }
    ]
  ])('leaves a connection alone when %s', async (_name, arrange) => {
    const { db, getPool } = open(fake.url);
    await db.execute(sql`select 1`);
    fake.silentOn = /select 2/;
    const query = outcome(db.execute(sql`select 2`));
    await vi.waitUntil(() => [...fake.connections][0]?.silent);
    arrange(fake);
    await sleep(1700);
    expect(warn).not.toHaveBeenCalled();
    expect(getPool().totalCount).toBe(1);
    fake.close();
    expect(await query).not.toBe('ok');
  });

  it('gives up without a TCP connection six times in a row, and not before', async () => {
    let probes = 0;
    // The first attempt is the query's own; the fourth probe gets through.
    fake.unreachable = (attempt) => {
      probes = attempt - 1;
      return probes > 0 && probes !== 4;
    };
    fake.silentOn = /select 1/;
    const { db } = open(fake.url, { pool: { max: 2, stream: fake.stream } });
    const query = outcome(db.execute(sql`select 1`));
    await vi.waitUntil(() => [...fake.connections][0]?.silent);
    const [connection] = fake.connections;
    if (!connection) throw new Error('no connection');
    connection.state = 'active';
    expect(await query).toBe('Database connection went silent');
    expect(probes).toBe(10);
  });

  it('leaves a query alone while the server is slow to log the probe in', async () => {
    const { db } = open(fake.url);
    fake.slowMs = 2000;
    const query = outcome(db.execute(sql`select slow`));
    await vi.waitUntil(() => [...fake.connections][0]?.state === 'active');
    fake.deaf = true;
    expect(await query).toBe('ok');
    expect(fake.probes.length).toBeGreaterThan(6);
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves a query alone while the name of the server does not resolve', async () => {
    let probes = 0;
    fake.unreachable = (attempt) => {
      probes = attempt - 1;
      return probes > 0;
    };
    const { db } = open(fake.url.replace('127.0.0.1', 'localhost'), {
      pool: { max: 2, stream: fake.stream }
    });
    fake.slowMs = 2000;
    expect(await outcome(db.execute(sql`select slow`))).toBe('ok');
    expect(probes).toBeGreaterThan(6);
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves a query alone while the probe fails at once without a route', async () => {
    let probes = 0;
    fake.unreachable = (attempt) => {
      probes = attempt - 1;
      return probes > 0 && 'EHOSTUNREACH';
    };
    const { db } = open(fake.url, { pool: { max: 2, stream: fake.stream } });
    fake.slowMs = 2000;
    expect(await outcome(db.execute(sql`select slow`))).toBe('ok');
    expect(probes).toBeGreaterThan(6);
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves a query alone while one address is silent and the other refuses', async () => {
    const codes: unknown[] = [];
    let first = true;
    const stream = (): Socket => {
      const socket = new Socket();
      if (first) {
        first = false;
        return socket;
      }
      const dial = socket.connect.bind(socket);
      socket.on('error', (error) =>
        codes.push((error as { code?: string }).code)
      );
      socket.connect = (port: unknown): Socket =>
        dial({
          port: Number(port),
          host: 'two.invalid',
          autoSelectFamily: true,
          autoSelectFamilyAttemptTimeout: 10,
          lookup: (_host, _options, done) => {
            done(null, [
              { address: '192.0.2.1', family: 4 },
              { address: '::1', family: 6 }
            ]);
          }
        });
      return socket;
    };
    const { db } = open(fake.url, { pool: { max: 2, stream } });
    fake.slowMs = 2000;
    expect(await outcome(db.execute(sql`select slow`))).toBe('ok');
    expect(codes.length).toBeGreaterThan(6);
    expect(codes[0]).toBe('ETIMEDOUT');
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not watch a pool that was given one socket', async () => {
    const socket = new Socket();
    const { getPool } = open(fake.url, {
      // Not in the types, but `pg` takes it.
      pool: { max: 1, stream: socket as unknown as () => Socket }
    });
    fake.slowMs = 1500;
    expect(await outcome(getPool().query('select slow'))).toBe('ok');
    expect(fake.probes).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps a finding while the next probes get no connection', async () => {
    let probes = 0;
    fake.unreachable = (attempt) => {
      probes = attempt - 1;
      return probes > 0 && probes % 2 === 0;
    };
    fake.silentOn = /select 1/;
    const { db } = open(fake.url, { pool: { max: 2, stream: fake.stream } });
    expect(await outcome(db.execute(sql`select 1`))).toBe(
      'Database connection went silent'
    );
    expect(probes).toBe(3);
  });

  it.each([
    ['', undefined, 10, []],
    // Arrives in pieces a quarter of the size.
    [' over TLS', fakeSsl, 2, []],
    [' without the size of the queue', undefined, 10, ['writeQueueSize']],
    [' over TLS without the handle below', fakeSsl, 2, ['_parent']]
  ])(
    'leaves a large query%s alone while it is still on its way',
    async (_name, ssl, readPauseMs, missing) => {
      // The queue shrinks in steps, which must stay well below the limit.
      const deadConnectionMs = 2 * LIMIT_MS;
      const { getPool } = open(fake.url, {
        deadConnectionMs,
        pool: {
          max: 1,
          ssl
        }
      });
      const own = await getPool().connect();
      const { stream } = (
        own as unknown as {
          connection: { stream: Socket & { _handle: object } };
        }
      ).connection;
      for (const name of missing) {
        Object.defineProperty(stream._handle, name, { value: undefined });
      }
      fake.readPauseMs = readPauseMs;
      const startedAt = Date.now();
      const query = outcome(own.query(`select '${'x'.repeat(24_000_000)}'`));
      await vi.waitUntil(() => stream.writableLength === 0, {
        timeout: 15_000,
        interval: 5
      });
      const uploadMs = Date.now() - startedAt;
      // What the kernel still holds is out of sight; let the server read it.
      fake.readPauseMs = 0;
      expect(await query).toBe('ok');
      own.release();
      expect(uploadMs).toBeGreaterThan(3 * deadConnectionMs);
      expect(warn).not.toHaveBeenCalled();
    },
    20_000
  );

  it('leaves an answer alone that the app has paused', async () => {
    const { getPool } = open(fake.url);
    const own = await getPool().connect();
    const { stream } = (own as unknown as { connection: { stream: Socket } })
      .connection;
    fake.slowMs = 50;
    const query = outcome(own.query('select slow'));
    stream.pause();
    await sleep(1200);
    expect(warn).not.toHaveBeenCalled();
    stream.resume();
    expect(await query).toBe('ok');
    own.release();
  });

  it('still works when Node does not tell the size of the queue', async () => {
    const { getPool } = open(fake.url);
    const own = await getPool().connect();
    const { stream } = (
      own as unknown as { connection: { stream: { _handle: object } } }
    ).connection;
    Object.defineProperty(stream._handle, 'writeQueueSize', {
      value: undefined
    });
    fake.silentOn = /select 1/;
    expect(await outcome(own.query('select 1'))).toBe(
      'Database connection went silent'
    );
    own.release();
  });

  it('asks outside the pool, once at a time, and closes what it opened', async () => {
    const { db } = open(fake.url);
    fake.silentOn = /select 1/;
    const queries = [1, 2].map(() => outcome(db.execute(sql`select 1`)));
    await Promise.all(queries);
    expect(fake.probes[0]?.startup).toContain('ultimatelemon-drizzle-probe');
    expect(fake.maxProbes()).toBe(1);
    await vi.waitUntil(() => fake.connections.size === 0);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('dead-');
    expect(logged).not.toContain('hidden-password');
    expect(logged).not.toContain('127.0.0.1');
  });

  it('ends closeDb() with a silent query and leaves no timer behind', async () => {
    const started = vi.spyOn(globalThis, 'setInterval');
    const stopped = vi.spyOn(globalThis, 'clearInterval');
    const { db, closeDb } = open(fake.url);
    fake.silentOn = /select 1/;
    const query = outcome(db.execute(sql`select 1`));
    await vi.waitUntil(() => [...fake.connections][0]?.silent);
    const startedAt = Date.now();
    await closeDb();
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(await query).toBe('Database connection went silent');
    await vi.waitUntil(() => fake.connections.size === 0);
    expect(started).toHaveBeenCalledTimes(1);
    expect(stopped).toHaveBeenCalledWith(started.mock.results[0]?.value);
  });

  it('does nothing with deadConnectionMs 0', async () => {
    const { db } = open(fake.url, { deadConnectionMs: 0 });
    fake.silentOn = /select 1/;
    const query = outcome(db.execute(sql`select 1`));
    await sleep(1000);
    expect(fake.probes).toHaveLength(0);
    fake.close();
    expect(await query).not.toBe('ok');
  });

  it('watches a pool once and skips a client it does not know', () => {
    const { getPool } = open(fake.url);
    const pool = getPool();
    const listeners = pool.listenerCount('connect');
    createDb<Schema>({ schema: {}, cacheKey: `dead-${key}` }).getPool();
    expect(pool.listenerCount('connect')).toBe(listeners);
    const timers = vi.spyOn(globalThis, 'setInterval');
    expect(() => pool.emit('connect', new EventEmitter())).not.toThrow();
    expect(timers).not.toHaveBeenCalled();
  });

  it('keeps the connection after an error of the app, and passes that error on', async () => {
    const { db } = open(fake.url);
    const failure = new Error('from the app');
    await expect(
      db.transaction(
        async (tx) => {
          await tx.transaction(() => Promise.reject(failure)).catch(() => {});
          await tx.transaction((nested) => nested.execute(sql`select 1`));
          throw failure;
        },
        { isolationLevel: 'serializable', accessMode: 'read only' }
      )
    ).rejects.toBe(failure);
    await db.execute(sql`select 2`);
    expect([...fake.connections].map(({ queries }) => queries)).toEqual([
      [
        'begin isolation level serializable read only',
        'savepoint sp1',
        'rollback to savepoint sp1',
        'savepoint sp1',
        'select 1',
        'release savepoint sp1',
        'rollback',
        'select 2'
      ]
    ]);
  });
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? '';

describe.skipIf(!testDatabaseUrl)('dead connections against Postgres', () => {
  afterEach(async () => {
    await Promise.all(clients.map((client) => client.closeDb()));
    clients = [];
    vi.restoreAllMocks();
  });

  it('leaves a long transaction, a lock wait and queued queries alone', async () => {
    const { db, getPool } = open(testDatabaseUrl, {
      pool: { max: 4, statement_timeout: 500 }
    });
    const lock = Date.now();
    const holder = await getPool().connect();
    await holder.query(`select pg_advisory_lock(${lock})`);
    const queued = await getPool().connect();
    const results = Promise.all([
      outcome(
        db.transaction(async (tx) => {
          await tx.execute(sql`set local statement_timeout = '5s'`);
          await tx.execute(sql`select pg_sleep(1.2)`);
          await sleep(800);
          await tx.execute(sql`select 1`);
        })
      ),
      outcome(
        db.transaction(async (tx) => {
          await tx.execute(sql`set local statement_timeout = 0`);
          await tx.execute(sql`select pg_advisory_xact_lock(${lock})`);
        })
      ),
      outcome(queued.query('select pg_sleep(0.4)')),
      outcome(queued.query('select pg_sleep(0.4)')),
      outcome(queued.query('select pg_sleep(0.4)'))
    ]);
    await sleep(1200);
    holder.release(true);
    expect(await results).toEqual(Array(5).fill('ok'));
    queued.release();
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads an answer that came in while the event loop was blocked', async () => {
    const { db } = open(testDatabaseUrl);
    const query = outcome(db.execute(sql`select pg_sleep(0.2)`));
    await sleep(120);
    const until = Date.now() + 1500;
    while (Date.now() < until);
    expect(await query).toBe('ok');
    await sleep(300);
    expect(warn).not.toHaveBeenCalled();
  });

  it('closes a connection whose backend is gone', async () => {
    const target = new URL(testDatabaseUrl);
    const { hostname, port } = target;
    let cut = false;
    const upstreams: Socket[] = [];
    // Stops passing on what the first connections send, and never closes them.
    const proxy = createServer((socket) => {
      const lost = !cut;
      const upstream = connect(Number(port || 5432), hostname);
      upstreams.push(upstream);
      socket.on('error', () => {});
      upstream.on('error', () => {});
      socket.on('data', (data) => {
        if (!(lost && cut)) upstream.write(data);
      });
      upstream.on('data', (data) => socket.write(data));
      socket.on('close', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => {
      proxy.listen(0, '127.0.0.1', resolve);
    });
    target.hostname = '127.0.0.1';
    target.port = String((proxy.address() as AddressInfo).port);
    try {
      const { db } = open(target.href);
      await db.execute(sql`select 1`);
      cut = true;
      upstreams[0]?.destroy();
      expect(await outcome(db.execute(sql`select 1`))).toBe(
        'Database connection went silent'
      );
      expect(await outcome(db.execute(sql`select 1`))).toBe('ok');
    } finally {
      proxy.close();
    }
  });
});
