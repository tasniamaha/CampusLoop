import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataSource } from 'typeorm';
import { MIGRATIONS_GLOB } from '../src/database/migrations-glob.js';

// up()/down() of CreateLoanHandoverTokens on the real test database. Always ends fully migrated.
const SCHEMA = process.env.TEST_DB_NAME ?? 'campusloop_test';
const NAME = 'CreateLoanHandoverTokens1794000000000';
const conn = {
  host: process.env.TEST_DB_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT ?? 3317),
  username: process.env.TEST_DB_USER ?? 'root',
  password: process.env.TEST_DB_PASSWORD ?? 'root',
};

let ds: DataSource;

const tableExists = async () =>
  ((await ds.query(
    `SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'loan_handover_tokens'`,
    [SCHEMA],
  )) as Array<{ n: string | number }>)[0].n == 1;

const executedNewestFirst = async () =>
  ((await ds.query('SELECT name FROM migrations ORDER BY id DESC')) as Array<{ name: string }>).map((r) => r.name);

/** Undo by name, so newer migrations added later do not break this test. */
async function undoThrough(name: string) {
  for (;;) {
    const executed = await executedNewestFirst();
    if (!executed.includes(name)) throw new Error(`Migration ${name} is not applied`);
    const newest = executed[0];
    await ds.undoLastMigration();
    if (newest === name) return;
  }
}

beforeAll(async () => {
  ds = new DataSource({
    type: 'mysql',
    timezone: 'Z',
    ...conn,
    database: SCHEMA,
    entities: [],
    migrations: [MIGRATIONS_GLOB],
    synchronize: false,
    dropSchema: false,
  });
  await ds.initialize();
  await ds.runMigrations();
}, 60_000);

afterAll(async () => {
  if (ds?.isInitialized) {
    await ds.runMigrations(); // always leave the test database fully migrated
    await ds.destroy();
  }
});

describe(NAME, () => {
  it('up(): the table, its unique hash key and RESTRICT foreign keys to the loan and both users', async () => {
    expect(await tableExists()).toBe(true);
    const keys = (await ds.query(
      `SELECT CONSTRAINT_NAME AS name, REFERENCED_TABLE_NAME AS ref, DELETE_RULE AS onDelete
         FROM information_schema.REFERENTIAL_CONSTRAINTS
        WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = 'loan_handover_tokens' ORDER BY CONSTRAINT_NAME`,
      [SCHEMA],
    )) as Array<{ name: string; ref: string; onDelete: string }>;
    expect(keys).toEqual([
      { name: 'FK_loan_handover_tokens_issuer', ref: 'users', onDelete: 'RESTRICT' },
      { name: 'FK_loan_handover_tokens_redeemer', ref: 'users', onDelete: 'RESTRICT' },
      { name: 'FK_loan_handover_tokens_request', ref: 'borrow_requests', onDelete: 'RESTRICT' },
    ]);
    const unique = (await ds.query(
      `SELECT DISTINCT INDEX_NAME AS i FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'loan_handover_tokens' AND NON_UNIQUE = 0`,
      [SCHEMA],
    )) as Array<{ i: string }>;
    expect(unique.map((r) => r.i).sort()).toEqual(['PRIMARY', 'UQ_loan_handover_tokens_hash']);
  });

  it('down() drops the table, and up() again restores it', async () => {
    await undoThrough(NAME);
    expect(await tableExists()).toBe(false);
    expect(await executedNewestFirst()).not.toContain(NAME);
    await ds.runMigrations();
    expect(await tableExists()).toBe(true);
    expect(await executedNewestFirst()).toContain(NAME);
  });
});
