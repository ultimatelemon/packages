import { isIP } from 'node:net';

import { Client } from 'pg';

import type { Pool, PoolClient } from 'pg';
import type { Socket } from 'node:net';

const MAX_STEP_MS = 5000;
// In a row, and up to a minute: an overloaded server looks the same.
const UNANSWERED_PROBES = 6;

interface Handle {
  writeQueueSize?: number;
  _parent?: Handle | null;
}

// `pg` does not type or document these. A client without them is not watched.
interface Internals {
  connection?: {
    stream?: Socket & { _handle?: Handle | null; encrypted?: boolean };
    prependListener?: (event: string, listener: () => void) => void;
  };
  processID?: unknown;
}

type Stream = NonNullable<NonNullable<Internals['connection']>['stream']>;

interface Watched {
  pid: number;
  stream: () => Stream;
  writtenWhenReady: number;
  progress: string;
  since: number;
  suspect: boolean;
}

interface Activity {
  pid: number;
  state: string | null;
  self: boolean;
}

type Answer = Set<number> | 'unanswered' | 'unknown';

function watched(client: PoolClient): Watched | undefined {
  const { connection, processID } = client as unknown as Internals;
  const stream = connection?.stream;
  if (
    typeof processID !== 'number' ||
    typeof stream?.bytesRead !== 'number' ||
    typeof stream.bytesWritten !== 'number' ||
    typeof connection?.prependListener !== 'function'
  ) {
    return undefined;
  }
  const entry: Watched = {
    pid: processID,
    stream: () => connection.stream as Stream,
    writtenWhenReady: stream.bytesWritten,
    progress: '',
    since: 0,
    suspect: false
  };
  // Before pg's own listener, which sends the next queued query at once.
  connection.prependListener('readyForQuery', () => {
    entry.writtenWhenReady = entry.stream().bytesWritten;
  });
  return entry;
}

/**
 * Whether the client has waited `limitMs` for an answer without a byte. A
 * paused stream has a reader that is behind, so its answer may be there.
 */
function isSilent(entry: Watched, limitMs: number): boolean {
  const stream = entry.stream();
  const { bytesRead, bytesWritten } = stream;
  // bytesWritten counts a large query at once; the queue shows it leaving. With
  // TLS only the TCP handle below it does.
  const handle = stream.encrypted ? stream._handle?._parent : stream._handle;
  const queued = handle?.writeQueueSize;
  const progress = `${bytesRead}/${bytesWritten}/${queued}`;
  if (
    progress !== entry.progress ||
    bytesWritten === entry.writtenWhenReady ||
    // Node does not tell the queue: what it still holds may be on its way.
    (queued === undefined && stream.writableLength > 0) ||
    stream.isPaused()
  ) {
    entry.progress = progress;
    entry.since = Date.now();
    entry.suspect = false;
  }
  return Date.now() - entry.since >= limitMs;
}

/**
 * Asks the server, over a connection of its own, which of `pids` no longer work
 * on a query. Whatever does not prove that is 'unknown'.
 */
async function findGone(
  pool: Pool,
  pids: number[],
  timeoutMs: number
): Promise<Answer> {
  const probe = new Client({
    ...pool.options,
    // pg-pool makes it non-enumerable.
    password: pool.options.password,
    application_name: 'ultimatelemon-drizzle-probe',
    statement_timeout: timeoutMs,
    connectionTimeoutMillis: 0,
    query_timeout: 0
  });
  probe.on('error', () => {});
  const internals = probe as unknown as Internals;
  let noAnswer = false;
  let resolved = isIP(probe.host) !== 0;
  internals.connection?.stream?.once('lookup', () => {
    resolved = true;
  });
  // Also ends the goodbye below when nobody answers it.
  const timer = setTimeout(() => {
    const stream = internals.connection?.stream;
    // Once connected, the host is up and only slow: no proof of anything.
    noAnswer = resolved && stream?.connecting === true;
    stream?.destroy();
  }, timeoutMs).unref();
  probe.once('end', () => clearTimeout(timer));
  try {
    await probe.connect();
    const { rows } = await probe.query<Activity>(
      `select pid, state, pid = pg_backend_pid() as self from pg_stat_activity
       where pid in (${pids.join(', ')}) or pid = pg_backend_pid()`
    );
    // Behind a pooler the pids are not the server's, and without
    // track_activities there are no states.
    const self = rows.find((row) => row.self);
    if (self?.pid !== internals.processID || self?.state !== 'active') {
      return 'unknown';
    }
    // A state that is hidden (null) counts as busy.
    const busy = rows
      .filter((row) => !row.state?.startsWith('idle'))
      .map((row) => row.pid);
    return new Set(pids.filter((pid) => !busy.includes(pid)));
  } catch {
    // Not by the error: a firewall or one of several addresses gives
    // EHOSTUNREACH or ETIMEDOUT at once while the server is fine.
    return noAnswer ? 'unanswered' : 'unknown';
  } finally {
    void probe.end().catch(() => {});
  }
}

/**
 * Closes connections whose query will never be answered. Silence alone is no
 * proof: a slow query is silent too, so the server is asked, twice.
 */
export function closeDeadConnections(
  pool: Pool,
  limitMs: number,
  name: string
): void {
  // `pg` also takes a socket here, which the probe would share with the query.
  const { stream } = pool.options as { stream?: unknown };
  if (stream && typeof stream !== 'function') return;

  const stepMs = Math.min(limitMs / 3, MAX_STEP_MS);
  const entries = new Set<Watched>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let probing = false;
  let unanswered = 0;

  async function check(): Promise<void> {
    const silent = [...entries].filter((entry) => isSilent(entry, limitMs));
    if (silent.length === 0) unanswered = 0;
    if (silent.length === 0 || probing) return;

    probing = true;
    const answer = await findGone(
      pool,
      silent.map((entry) => entry.pid),
      stepMs
    );
    probing = false;

    unanswered = answer === 'unanswered' ? unanswered + 1 : 0;
    const givenUp = unanswered >= UNANSWERED_PROBES;

    for (const entry of silent) {
      // An answer may have come in during the probe.
      if (!entries.has(entry) || !isSilent(entry, limitMs)) continue;
      const gone = answer instanceof Set && answer.has(entry.pid);
      if (givenUp || (gone && entry.suspect)) {
        console.warn(
          `createDb(cacheKey=${name}): closed a database connection that ` +
            `stopped answering (${gone ? 'the server no longer runs its query' : 'the server does not answer at all'}).`
        );
        entry.stream().destroy(new Error('Database connection went silent'));
      }
      // Without an answer an earlier finding still stands.
      if (answer instanceof Set) entry.suspect = gone;
    }
  }

  pool.on('connect', (client) => {
    const entry = watched(client);
    if (!entry) return;
    entries.add(entry);
    timer ??= setInterval(() => {
      // Never the app's problem: at worst nothing is watched any more.
      check().catch(() => {});
    }, stepMs).unref();
    client.once('end', () => {
      entries.delete(entry);
      if (entries.size > 0) return;
      clearInterval(timer);
      timer = undefined;
    });
  });
}
