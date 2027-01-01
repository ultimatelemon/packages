import { sql } from 'drizzle-orm';
import { NodePgSession, NodePgTransaction } from 'drizzle-orm/node-postgres';

import type { SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

type Schema = Record<string, unknown>;
type SessionArgs = ConstructorParameters<typeof NodePgSession>;
type Config = Parameters<NodePgDatabase['transaction']>[1];

// Marked @internal in Drizzle's types.
interface Internals {
  session: {
    dialect: SessionArgs[1];
    schema: SessionArgs[2];
    options: SessionArgs[3];
  };
  getTransactionConfigSQL: (config: Config) => SQL;
}

/**
 * Drizzle 0.x never gives a connection back to the pool when BEGIN fails on it,
 * and puts one back whose ROLLBACK failed. This is the transaction of Drizzle
 * 1.0; remove this file once we are on that.
 */
export function releaseFailedTransactions<TSchema extends Schema>(
  db: NodePgDatabase<TSchema>,
  pool: Pool
): void {
  const { session } = db as unknown as Internals;
  // Drizzle 1.0 has `relations` instead, and releases by itself.
  if (!('schema' in session)) return;
  const { dialect, schema, options } = session;

  async function transaction<T>(
    run: (tx: NodePgTransaction<Schema, never>) => Promise<T>,
    config?: Config
  ): Promise<T> {
    const client = await pool.connect();
    let broken: Error | undefined;
    const onError = (error: Error): void => {
      broken ??= error;
    };
    client.on('error', onError);
    const tx = new NodePgTransaction<Schema, never>(
      dialect,
      new NodePgSession(client, dialect, schema, options),
      schema as never
    );
    try {
      try {
        const { getTransactionConfigSQL: toSql } = tx as unknown as Internals;
        await tx.execute(config ? sql`begin ${toSql(config)}` : sql`begin`);
      } catch (error: unknown) {
        broken ??= error as Error;
        throw error;
      }
      try {
        const result = await run(tx);
        await tx.execute(sql`commit`);
        return result;
      } catch (error: unknown) {
        if (!broken) await tx.execute(sql`rollback`).catch(onError);
        throw error;
      }
    } finally {
      client.off('error', onError);
      client.release(broken);
    }
  }

  db.transaction = transaction as unknown as typeof db.transaction;
}
