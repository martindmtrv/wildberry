import { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';
import { dataDir, databaseSsl, databaseUrl } from '../config';

export interface QueryResultRow {
  [key: string]: any;
}

export interface QueryResult<T = QueryResultRow> {
  rows: T[];
  rowCount: number;
}

export interface DbClient {
  query(text: string, params?: unknown[]): Promise<QueryResult>;
  /** Runs SQL that may hold several statements; takes no parameters. */
  exec(sql: string): Promise<void>;
}

interface Driver extends DbClient {
  transaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** A Postgres server, for deployments that set DATABASE_URL. */
function postgresDriver(connectionString: string): Driver {
  const pool = new Pool({
    connectionString,
    ssl: databaseSsl ? { rejectUnauthorized: false } : false,
    max: 10,
    idleTimeoutMillis: 30000,
  });
  pool.on('error', (err) => console.error('Unexpected error on idle client', err));

  const wrap = (target: { query: (text: string, params?: any[]) => Promise<any> }): DbClient => ({
    query: async (text, params) => {
      const result = await target.query(text, params as any[]);
      return { rows: result.rows, rowCount: result.rowCount ?? result.rows.length };
    },
    exec: async (sql) => {
      await target.query(sql);
    },
  });

  return {
    ...wrap(pool),
    transaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/**
 * Embedded Postgres (PGlite), the default. Without PGLITE_DATA_DIR the
 * database lives in memory and is lost when the process exits.
 */
function pgliteDriver(directory?: string): Driver {
  const db = new PGlite(directory);

  const wrap = (target: Pick<PGlite, 'query' | 'exec'>): DbClient => ({
    query: async (text, params) => {
      const result = await target.query<QueryResultRow>(text, params as any[]);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    },
    exec: async (sql) => {
      await target.exec(sql);
    },
  });

  return {
    ...wrap(db),
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx))) as Promise<any>,
    close: async () => {
      if (!db.closed) await db.close();
    },
  };
}

const driver: Driver = databaseUrl ? postgresDriver(databaseUrl) : pgliteDriver(dataDir);

export const databaseKind = databaseUrl ? 'postgres' : dataDir ? 'pglite' : 'pglite (in memory)';

export const query = async (
  text: string,
  params?: unknown[]
): Promise<QueryResult> => {
  try {
    return await driver.query(text, params);
  } catch (error) {
    console.error('Database query error:', error);
    throw error;
  }
};

/**
 * Runs fn in a transaction: committed when it resolves, rolled back when it
 * throws. Use the client passed to fn for every query inside it; with
 * PGlite the module-level query() waits for the transaction to finish.
 */
export const transaction = <T>(fn: (client: DbClient) => Promise<T>): Promise<T> =>
  driver.transaction(fn);

export const shutdownDatabase = () => driver.close();

const shutdown = async (signal: string) => {
  console.log(`${signal} received. Shutting down gracefully...`);
  try {
    await shutdownDatabase();
  } catch (error) {
    console.error('Error during shutdown:', error);
  } finally {
    process.exit(0);
  }
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
