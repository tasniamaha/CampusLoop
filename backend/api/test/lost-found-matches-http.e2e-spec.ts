import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module.js';
import { MailService } from '../src/mail/mail.service.js';
import { User, UserRole } from '../src/users/entities/user.entity.js';
import { LostFoundReport, LostFoundStatus, LostFoundType } from '../src/lost-found/entities/lost-found-report.entity.js';
import { LostFoundPhoto } from '../src/lost-found/entities/lost-found-photo.entity.js';

// GET /lost-found/:id/matches over the real HTTP stack and real MySQL (project.md §7): campus
// isolation, opposite type only, open reports only, the viewer's own reports excluded, every open
// candidate scored (not only the newest 100), at most 20 results with a per-signal breakdown, and
// found-item photos hidden. Test app has NO global "api" prefix.

const PASSWORD = 'correct-horse-battery';
const RUN = randomUUID().slice(0, 8);
const CAMPUS = `lfm-north-${RUN}`;
const OTHER_CAMPUS = `lfm-south-${RUN}`;

let app: INestApplication;
let ds: DataSource;
let ipCounter = 0;
const userIds: string[] = [];

type Actor = { id: string; token: string; ip: string };
type ReportBody = { id: string; imageUrl: string | null; photos: unknown[] };
type Breakdown = { signal: string; weight: number; points: number; explanation: string };
type MatchBody = { report: ReportBody & Record<string, unknown>; score: number; strong: boolean; reasons: string[]; breakdown: Breakdown[] };

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const as = (method: 'get' | 'post' | 'patch', url: string, who?: Actor) => {
  const req = request(app.getHttpServer())[method](url).set('X-Forwarded-For', who?.ip ?? '203.0.113.251');
  return who ? req.set('Authorization', `Bearer ${who.token}`) : req;
};
const bottle = (type: 'lost' | 'found', extra: object = {}) => ({
  type, title: 'Blue Milton steel bottle', description: 'Steel water bottle with a dent near the lid', category: 'bottles-containers',
  location: 'Central Library', itemDate: day(-3), color: 'blue', brand: 'Milton', ...extra,
});

async function makeUser(label: string, campus = CAMPUS): Promise<Actor> {
  ipCounter += 1;
  const ip = `198.51.103.${ipCounter}`;
  const email = `lfm-${label}-${RUN}@example.com`;
  const repo = ds.getRepository(User);
  const user = await repo.save(
    repo.create({
      name: `lfm-${label}`, email, passwordHash: await bcrypt.hash(PASSWORD, 4),
      role: UserRole.STUDENT, campus, emailVerifiedAt: new Date(),
    }),
  );
  userIds.push(user.id);
  const res = await request(app.getHttpServer()).post('/auth/login').set('X-Forwarded-For', ip).send({ email, password: PASSWORD }).expect(201);
  return { id: user.id, token: res.body.accessToken as string, ip };
}

const create = async (who: Actor, body: object) => (await as('post', '/lost-found', who).send(body).expect(201)).body as ReportBody;
const matchesFor = async (id: string, who: Actor) => (await as('get', `/lost-found/${id}/matches`, who).expect(200)).body as MatchBody[];

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(MailService)
    .useValue({ send: async () => undefined })
    .compile();
  app = moduleRef.createNestApplication();
  app.getHttpAdapter().getInstance().set('trust proxy', true);
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.init();
  ds = app.get(DataSource);
}, 90_000);

afterAll(async () => {
  if (ds?.isInitialized && userIds.length) {
    const marks = userIds.map(() => '?').join(',');
    await ds.query(
      `DELETE FROM lost_found_photos WHERE reportId IN (SELECT id FROM lost_found_reports WHERE reporterId IN (${marks}))`,
      userIds,
    );
    await ds.query(`DELETE FROM lost_found_reports WHERE reporterId IN (${marks})`, userIds);
    await ds.query(`DELETE FROM refresh_tokens WHERE userId IN (${marks})`, userIds);
    await ds.query(`DELETE FROM users WHERE id IN (${marks})`, userIds);
  }
  await app?.close();
});

describe('lost-and-found matches', () => {
  let owner: Actor;
  let finder: Actor;
  let elsewhere: Actor;
  let lost: ReportBody;
  let found: ReportBody;
  let ownFound: ReportBody;
  let sameTypeLost: ReportBody;
  let resolvedFound: ReportBody;
  let otherCampusFound: ReportBody;
  let oldFoundId: string;

  beforeAll(async () => {
    owner = await makeUser('owner');
    finder = await makeUser('finder');
    elsewhere = await makeUser('elsewhere', OTHER_CAMPUS);

    lost = await create(owner, bottle('lost'));
    found = await create(finder, bottle('found'));
    ownFound = await create(owner, bottle('found'));
    sameTypeLost = await create(finder, bottle('lost'));
    resolvedFound = await create(finder, bottle('found'));
    await as('patch', `/lost-found/${resolvedFound.id}/resolve`, finder).expect(200);
    otherCampusFound = await create(elsewhere, bottle('found'));

    // A found photo and a legacy imageUrl that the owner of the LOST report must not see.
    await ds.getRepository(LostFoundPhoto).save({
      reportId: found.id, storageKey: `lfm-${RUN}.jpg`, mimeType: 'image/jpeg', sizeBytes: 1000, sortOrder: 0,
    });
    await ds.query('UPDATE lost_found_reports SET imageUrl = ? WHERE id = ?', ['https://example.com/lfm.jpg', found.id]);

    // The right report, filed 60 days ago, behind 105 newer unrelated open FOUND reports. The
    // previous algorithm only looked at the newest 100 and never saw it.
    const reports = ds.getRepository(LostFoundReport);
    const base = {
      reporterId: finder.id, campus: CAMPUS, type: LostFoundType.FOUND, status: LostFoundStatus.OPEN,
      itemDateTo: null, imageUrl: null, resolvedAt: null,
    };
    const old = await reports.save(reports.create({
      ...base, title: 'Blue Milton steel bottle', description: 'Steel water bottle with a dent near the lid',
      category: 'bottles-containers', location: 'Central Library', itemDate: day(-3), color: 'blue', brand: 'Milton',
    }));
    oldFoundId = old.id;
    await ds.query('UPDATE lost_found_reports SET createdAt = ? WHERE id = ?', [new Date(Date.now() - 60 * 86_400_000), old.id]);
    await reports.save(Array.from({ length: 105 }, (_, i) => reports.create({
      ...base, title: `Umbrella ${i}`, description: 'Folding umbrella with a hook handle', category: 'umbrellas',
      location: 'Gymnasium', itemDate: day(-40), color: 'red', brand: 'Cello',
    })));
  }, 60_000);

  it('returns at most 20 matches, best first, each with score, reasons and a five-signal breakdown', async () => {
    const matches = await matchesFor(lost.id, owner);
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.length).toBeLessThanOrEqual(20);
    const scores = matches.map((m) => m.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    for (const match of matches) {
      expect(match.breakdown.map((b) => [b.signal, b.weight])).toEqual([
        ['text', 35], ['category', 25], ['attributes', 15], ['location', 15], ['time', 10],
      ]);
      expect(match.report).not.toHaveProperty('reporterId');
      // Display threshold, not a filter: weaker matches are returned too, flagged strong: false.
      expect(match.strong).toBe(match.score >= 31);
    }
    const top = matches.find((m) => m.report.id === found.id)!;
    expect(top.score).toBe(100);
    expect(top.strong).toBe(true);
    expect(top.reasons).toContain('Same colour and brand');
    expect(top.breakdown.find((b) => b.signal === 'attributes')!.explanation).toBe('Both blue; both Milton');
  });

  it('scores every open candidate, so a report older than the newest 100 still matches', async () => {
    const ids = (await matchesFor(lost.id, owner)).map((m) => m.report.id);
    expect(ids).toContain(oldFoundId);
    expect(ids.slice(0, 2).sort()).toEqual([found.id, oldFoundId].sort());
  });

  it('returns only open opposite-type reports on the viewer campus, never the viewer own reports', async () => {
    const ids = (await matchesFor(lost.id, owner)).map((m) => m.report.id);
    expect(ids).not.toContain(lost.id);
    expect(ids).not.toContain(ownFound.id);
    expect(ids).not.toContain(sameTypeLost.id);
    expect(ids).not.toContain(resolvedFound.id);
    expect(ids).not.toContain(otherCampusFound.id);
  });

  it('hides found-item photos and the legacy imageUrl from the owner of the lost report', async () => {
    const match = (await matchesFor(lost.id, owner)).find((m) => m.report.id === found.id)!;
    expect(match.report.photos).toEqual([]);
    expect(match.report.imageUrl).toBeNull();
  });

  it('matches a found report against lost reports too', async () => {
    const ids = (await matchesFor(found.id, finder)).map((m) => m.report.id);
    expect(ids).toContain(lost.id);
    expect(ids).not.toContain(sameTypeLost.id);
  });

  it('404s for an unknown, resolved or other-campus report, and 401s without a token', async () => {
    await as('get', `/lost-found/${randomUUID()}/matches`, owner).expect(404);
    await as('get', `/lost-found/${resolvedFound.id}/matches`, finder).expect(404);
    await as('get', `/lost-found/${lost.id}/matches`, elsewhere).expect(404);
    await as('get', `/lost-found/${lost.id}/matches`).expect(401);
  });
});
