import { createServer, Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';

import type { AddressInfo } from 'node:net';
import type { ConnectionOptions } from 'node:tls';

export interface FakeConnection {
  pid: number;
  startup: string;
  queries: string[];
  silent: boolean;
  /** What pg_stat_activity shows; undefined is no such backend. */
  state?: string | null;
}

export interface FakePostgres {
  url: string;
  connections: Set<FakeConnection>;
  probes: FakeConnection[];
  maxProbes: () => number;
  /** Queries that get no answer, ever; the connection stays open. */
  silentOn?: RegExp;
  /** Leaves every connection without an answer, new ones too. */
  deaf: boolean;
  slowMs: number;
  /** Waits this long after every chunk it reads. */
  readPauseMs: number;
  /**
   * Given the number of the connection attempt; true gets no TCP answer, a code
   * fails with it at once.
   */
  unreachable: (attempt: number) => boolean | string;
  /** For the pool's `stream` option, which `unreachable` needs. */
  stream: () => Socket;
  /** Answers the question about the backends with an error or other rows. */
  probeError?: string;
  hideProbe: boolean;
  /** Sends the answer to a query that contains 'late' at this probe. */
  lateAt?: { probe: number; afterIt: boolean };
  stopListening: () => void;
  close: () => void;
}

// A shared key, so that the tests need no certificate.
const PSK = { ciphers: 'PSK', maxVersion: 'TLSv1.2' } as const;
const PSK_KEY = Buffer.from('fake-postgres');
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);

/** For the pool's `ssl` option. */
export const fakeSsl: ConnectionOptions = {
  ...PSK,
  pskCallback: () => ({ psk: PSK_KEY, identity: 'test' }),
  checkServerIdentity: () => undefined
};

function message(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

const text = (value: string): Buffer => Buffer.from(`${value}\0`);
const int = (value: number, size: 2 | 4): Buffer => {
  const buffer = Buffer.alloc(size);
  buffer.writeIntBE(value, 0, size);
  return buffer;
};
const ready = message('Z', Buffer.from('I'));

function rowsAnswer(rows: (string | null)[][]): Buffer {
  const columns: [string, number][] = [
    ['pid', 23],
    ['state', 25],
    ['self', 16]
  ];
  return Buffer.concat([
    message(
      'T',
      int(columns.length, 2),
      ...columns.flatMap(([name, type]) => [
        text(name),
        int(0, 4),
        int(0, 2),
        int(type, 4),
        int(-1, 2),
        int(-1, 4),
        int(0, 2)
      ])
    ),
    ...rows.map((row) =>
      message(
        'D',
        int(row.length, 2),
        ...row.flatMap((value) =>
          value === null
            ? [int(-1, 4)]
            : [int(value.length, 4), Buffer.from(value)]
        )
      )
    ),
    message('C', text(`SELECT ${rows.length}`)),
    ready
  ]);
}

/** Speaks just enough of the protocol to go silent without closing. */
export async function fakePostgres(): Promise<FakePostgres> {
  const sockets = new Set<Socket>();
  let nextPid = 100;
  let probing = 0;
  let attempts = 0;
  let maxProbing = 0;
  let sendLate = (): void => {};

  const accept = (socket: Socket): void => {
    sockets.add(socket);
    const connection: FakeConnection = {
      pid: nextPid++,
      startup: '',
      queries: [],
      silent: false,
      state: 'idle'
    };
    let buffer: Buffer = Buffer.alloc(0);
    let chunks: Buffer[] = [];
    let size = 0;
    let needed = 0;
    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
      fake.connections.delete(connection);
      if (fake.probes.includes(connection)) probing -= 1;
    });

    function start(body: Buffer): void {
      connection.startup = body.toString().replaceAll('\0', ' ');
      if (connection.startup.includes('drizzle-probe')) {
        fake.probes.push(connection);
        probing += 1;
        maxProbing = Math.max(maxProbing, probing);
      } else {
        fake.connections.add(connection);
      }
      if (fake.deaf) return;
      socket.write(
        Buffer.concat([
          message('R', int(0, 4)),
          message('K', int(connection.pid, 4), int(1, 4)),
          ready
        ])
      );
    }

    function answer(query: string): void {
      connection.queries.push(query);
      if (query.includes('pg_stat_activity')) {
        if (fake.probeError) {
          socket.write(
            Buffer.concat([
              message(
                'E',
                Buffer.from('SERROR\0'),
                text(`C${fake.probeError}`),
                text('Mno'),
                Buffer.from('\0')
              ),
              ready
            ])
          );
          return;
        }
        const rows = [...fake.connections]
          .filter(({ state }) => state !== undefined)
          .map(({ pid, state }) => [String(pid), state ?? null, 'f']);
        if (!fake.hideProbe) rows.push([String(connection.pid), 'active', 't']);
        const answerProbe = (): void => void socket.write(rowsAnswer(rows));
        if (fake.lateAt?.probe !== fake.probes.length) {
          answerProbe();
        } else if (fake.lateAt.afterIt) {
          answerProbe();
          setTimeout(sendLate, 20);
        } else {
          sendLate();
          setTimeout(answerProbe, 20);
        }
        return;
      }
      if (fake.silentOn?.test(query)) {
        connection.silent = true;
        connection.state = undefined;
        return;
      }
      const reply = (): void => {
        connection.state = 'idle';
        socket.write(Buffer.concat([message('C', text('SELECT 0')), ready]));
      };
      if (query.includes('late')) {
        sendLate = reply;
        return;
      }
      if (!query.includes('slow')) {
        reply();
        return;
      }
      connection.state = 'active';
      setTimeout(reply, fake.slowMs);
    }

    socket.on('data', (data) => {
      if (fake.readPauseMs > 0) {
        socket.pause();
        setTimeout(() => socket.resume(), fake.readPauseMs);
      }
      chunks.push(data as Buffer);
      size += data.length;
      if (size < needed) return;
      buffer = Buffer.concat([buffer, ...chunks]);
      chunks = [];
      size = 0;
      needed = 0;
      while (buffer.length >= 5) {
        const started = connection.startup !== '';
        const length = buffer.readInt32BE(started ? 1 : 0) + (started ? 1 : 0);
        if (buffer.length < length) {
          needed = length - buffer.length;
          return;
        }
        const packet = buffer.subarray(0, length);
        buffer = buffer.subarray(length);
        if (!started && packet.equals(SSL_REQUEST)) {
          socket.removeAllListeners('data');
          socket.write('S');
          tlsServer.emit('connection', socket);
          return;
        }
        if (!started) start(packet.subarray(8));
        else if (fake.deaf || connection.silent) continue;
        else if (packet[0] === 0x51)
          answer(packet.toString('utf8', 5, length - 1));
        else if (packet[0] === 0x58) socket.end();
      }
    });
  };
  const server = createServer(accept);
  const tlsServer = createTlsServer(
    { ...PSK, pskCallback: () => PSK_KEY },
    accept
  );

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  const fake: FakePostgres = {
    url: `postgresql://user:hidden-password@127.0.0.1:${port}/app`,
    connections: new Set(),
    probes: [],
    maxProbes: () => maxProbing,
    deaf: false,
    slowMs: 0,
    readPauseMs: 0,
    unreachable: () => false,
    stream: () => {
      const socket = new Socket();
      const connect = socket.connect.bind(socket) as (
        ...args: unknown[]
      ) => Socket;
      attempts += 1;
      const lost = fake.unreachable(attempts);
      socket.connect = (...args: unknown[]): Socket => {
        if (!lost) return connect(...args);
        if (typeof lost === 'string') {
          return socket.destroy(Object.assign(new Error(lost), { code: lost }));
        }
        Object.assign(socket, { connecting: true });
        return socket;
      };
      return socket;
    },
    hideProbe: false,
    stopListening: () => void server.close(),
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    }
  };
  return fake;
}
