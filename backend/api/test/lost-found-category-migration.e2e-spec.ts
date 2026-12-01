import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { MIGRATIONS_GLOB } from '../src/database/migrations-glob.js';

// up()/down() of AddLostFoundCategoryList on the real test database. Always ends fully migrated.
// Free-text categories written before up() map to the fixed list (anything else to 'other'),
// keep their original text in legacyCategory, and come back unchanged after down().
const SCHEMA = process.env.TEST_DB_NAME ?? 'campusloop_test';
const NAME = 'AddLostFoundCategoryList1793900000000';
const conn = {
  host: process.env.TEST_DB_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT ?? 3317),
  username: process.env.TEST_DB_USER ?? 'root',
  password: process.env.TEST_DB_PASSWORD ?? 'root',
};

let ds: DataSource;
const userId = randomUUID();
const insertedIds: string[] = [];

// Free text written before the migration, and the list value up() must give it.
const LEGACY: Array<[string, string]> = [
  [' Bottle ', 'bottles-containers'],
  ['CLOTHES', 'clothing'],
  ['Mobile phone', 'electronics'],
  ['Audio', 'electronics'],
  ['ID card', 'id-cards'],
  ['Sunglasses', 'eyewear'],
  ['umbrella', 'umbrellas'],
  ['Personal items', 'other'],
  ['Accessories', 'other'],
  ['kitchen', 'other'],
  ['Others', 'other'],
];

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

const columns = async () =>
  ((await ds.query(
    `SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable, CHARACTER_MAXIMUM_LENGTH AS length
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'lost_found_reports' AND COLUMN_NAME IN ('category', 'legacyCategory')
     ORDER BY COLUMN_NAME`,
    [SCHEMA],
  )) as Array<{ name: string; nullable: string; length: string | number }>)
    // CHARACTER_MAXIMUM_LENGTH is a BIGINT, which the driver returns as a string.
    .map((c) => ({ ...c, length: Number(c.length) }));

const hasCheck = async () =>
  ((await ds.query(
    `SELECT COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'lost_found_reports' AND CONSTRAINT_NAME = 'CHK_lost_found_category'`,
    [SCHEMA],
  )) as Array<{ n: string | number }>).some((row) => Number(row.n) > 0);

/** Inserts a report directly, bypassing the service and the DTO. */
async function insert(category: string) {
  const id = randomUUID();
  insertedIds.push(id);
  await ds.query(
    `INSERT INTO lost_found_reports (id, reporterId, campus, type, title, description, category, location, itemDate)
     VALUES (?, ?, 'lfc-mig', 'found', 'Item', 'Seeded item', ?, 'Hall', '2026-10-01')`,
    [id, userId, category],
  );
  return id;
}

const rowsById = async (ids: string[]) =>
  new Map(
    ((await ds.query(
      `SELECT id, category, legacyCategory FROM lost_found_reports WHERE id IN (${ids.map(() => '?').join(',')})`,
      ids,
    )) as Array<{ id: string; category: string; legacyCategory: string | null }>).map((r) => [r.id, r]),
  );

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

  await ds.query(
    `INSERT INTO users (id, name, email, emailCanonical, passwordHash, campus) VALUES (?, 'lfc-mig', ?, ?, 'x', 'lfc-mig')`,
    [userId, `lfc-mig-${userId}@example.com`, `lfc-mig-${userId}@example.com`],
  );
}, 60_000);

afterAll(async () => {
  if (ds?.isInitialized) {
    await ds.runMigrations(); // always leave the test database fully migrated
    if (insertedIds.length) {
      await ds.query(`DELETE FROM lost_found_reports WHERE id IN (${insertedIds.map(() => '?').join(',')})`, insertedIds);
    }
    await ds.query('DELETE FROM users WHERE id = ?', [userId]);
    await ds.destroy();
  }
});

describe('AddLostFoundCategoryList migration', () => {
  let legacyIds: string[] = [];
  let createdAfterUpId = '';

  it('up() maps free text to the list, falls back to other and keeps the original in legacyCategory', async () => {
    await undoThrough(NAME);
    legacyIds = [];
    for (const [text] of LEGACY) legacyIds.push(await insert(text));

    await ds.runMigrations();
    const rows = await rowsById(legacyIds);
    LEGACY.forEach(([text, expected], i) => {
      expect(rows.get(legacyIds[i])).toMatchObject({ category: expected, legacyCategory: text });
    });
  });

  it('up() narrows category to varchar(30), adds a nullable legacyCategory and the check', async () => {
    expect(await columns()).toEqual([
      { name: 'category', nullable: 'NO', length: 30 },
      { name: 'legacyCategory', nullable: 'YES', length: 80 },
    ]);
    expect(await hasCheck()).toBe(true);
  });

  it('the check rejects, in the database, a category outside the list', async () => {
    createdAfterUpId = await insert('umbrellas');
    await expect(insert('Bottle')).rejects.toThrow(/CHK_lost_found_category/);
    insertedIds.pop();
    await expect(insert('Personal items')).rejects.toThrow(/CHK_lost_found_category/);
    insertedIds.pop();
  });

  it('down() restores the original free text, drops legacyCategory and the check, and keeps later reports', async () => {
    await undoThrough(NAME);
    expect(await columns()).toEqual([{ name: 'category', nullable: 'NO', length: 80 }]);
    expect(await hasCheck()).toBe(false);
    const rows = (await ds.query(
      `SELECT id, category FROM lost_found_reports WHERE id IN (${insertedIds.map(() => '?').join(',')})`,
      insertedIds,
    )) as Array<{ id: string; category: string }>;
    const byId = new Map(rows.map((r) => [r.id, r.category]));
    LEGACY.forEach(([text], i) => expect(byId.get(legacyIds[i])).toBe(text));
    expect(byId.get(createdAfterUpId)).toBe('umbrellas');
  });

  it('up() runs again cleanly', async () => {
    await ds.runMigrations();
    expect((await executedNewestFirst()).includes(NAME)).toBe(true);
    expect(await hasCheck()).toBe(true);
    expect((await rowsById([createdAfterUpId])).get(createdAfterUpId)).toMatchObject({ category: 'umbrellas', legacyCategory: 'umbrellas' });
  });
});
