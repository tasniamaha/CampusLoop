import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { ConflictException, NotFoundException, ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module.js';
import { MailService } from '../src/mail/mail.service.js';
import { User, UserRole } from '../src/users/entities/user.entity.js';
import { LostFoundService } from '../src/lost-found/lost-found.service.js';
import { LostFoundReport, LostFoundStatus, LostFoundType } from '../src/lost-found/entities/lost-found-report.entity.js';
import { LostFoundClaim, LostFoundClaimStatus } from '../src/lost-found/entities/lost-found-claim.entity.js';

// Lost-and-found claims against real MySQL: the report row lock that serialises submit, review and
// resolve (no two approved claims, no pending claim left on a resolved report), and who may review.
// The concurrency cases call the service directly (as borrow-concurrency does) so throttling does
// not interfere; the access cases go over HTTP. Test app has NO global "api" prefix.

const PASSWORD = 'correct-horse-battery';
const RUN = randomUUID().slice(0, 8);
const CAMPUS = `lfc-north-${RUN}`;
const PROOF = 'It has a sticker of a cat near the plug and a frayed cable.';
const ROUNDS = 10;

let app: INestApplication;
let ds: DataSource;
let service: LostFoundService;
let ipCounter = 0;
let userCounter = 0;
const userIds: string[] = [];

type Actor = { id: string; token: string; ip: string };

const server = () => app.getHttpServer();
const as = (method: 'get' | 'post' | 'patch', url: string, who?: Actor) => {
  const req = request(server())[method](url).set('X-Forwarded-For', who?.ip ?? '203.0.113.252');
  return who ? req.set('Authorization', `Bearer ${who.token}`) : req;
};

async function seedUser(opts: { role?: UserRole; campus?: string } = {}): Promise<User> {
  userCounter += 1;
  const repo = ds.getRepository(User);
  const user = await repo.save(
    repo.create({
      name: `lfc-${userCounter}`,
      email: `lfc-${userCounter}-${RUN}@example.com`,
      passwordHash: await bcrypt.hash(PASSWORD, 4),
      role: opts.role ?? UserRole.STUDENT,
      campus: opts.campus ?? CAMPUS,
      emailVerifiedAt: new Date(),
    }),
  );
  userIds.push(user.id);
  return user;
}

async function login(user: User): Promise<Actor> {
  ipCounter += 1;
  const ip = `198.51.102.${ipCounter}`;
  const res = await request(server()).post('/auth/login').set('X-Forwarded-For', ip).send({ email: user.email, password: PASSWORD }).expect(201);
  return { id: user.id, token: res.body.accessToken as string, ip };
}

const actor = async (opts: { role?: UserRole; campus?: string } = {}) => login(await seedUser(opts));

async function seedReport(reporterId: string, campus = CAMPUS): Promise<LostFoundReport> {
  const repo = ds.getRepository(LostFoundReport);
  return repo.save(
    repo.create({
      reporterId,
      campus,
      type: LostFoundType.FOUND,
      title: 'Grey laptop charger',
      description: 'Grey laptop charger left near the entrance',
      category: 'electronics',
      location: 'Library',
      itemDate: '2026-10-01',
      itemDateTo: null,
      color: null,
      brand: null,
      imageUrl: null,
      status: LostFoundStatus.OPEN,
      resolvedAt: null,
    }),
  );
}

async function seedClaim(reportId: string, claimantId: string, campus = CAMPUS): Promise<LostFoundClaim> {
  const repo = ds.getRepository(LostFoundClaim);
  return repo.save(
    repo.create({ reportId, claimantId, campus, proofDetails: PROOF, status: LostFoundClaimStatus.PENDING, reviewerNote: null, reviewedAt: null }),
  );
}

const claimsOf = (reportId: string) => ds.getRepository(LostFoundClaim).find({ where: { reportId } });
const statusOf = async (reportId: string) => (await ds.getRepository(LostFoundReport).findOneByOrFail({ id: reportId })).status;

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
  service = app.get(LostFoundService);
}, 90_000);

afterAll(async () => {
  if (ds?.isInitialized && userIds.length) {
    const marks = userIds.map(() => '?').join(',');
    await ds.query(`DELETE FROM lost_found_reports WHERE reporterId IN (${marks})`, userIds);
    await ds.query(`DELETE FROM refresh_tokens WHERE userId IN (${marks})`, userIds);
    await ds.query(`DELETE FROM users WHERE id IN (${marks})`, userIds);
  }
  await app?.close();
});

describe('claim concurrency (report row lock)', () => {
  it(`exactly one of 5 simultaneous approvals on one report succeeds (x${ROUNDS} rounds)`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const finder = await seedUser();
      const report = await seedReport(finder.id);
      const claims = [];
      for (let i = 0; i < 5; i++) claims.push(await seedClaim(report.id, (await seedUser()).id));

      const results = await Promise.allSettled(
        claims.map((c) => service.reviewClaim(c.id, finder.id, { status: LostFoundClaimStatus.APPROVED })),
      );
      const ok = results.filter((r) => r.status === 'fulfilled');
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(ok).toHaveLength(1);
      for (const f of failed) expect(f.reason).toBeInstanceOf(ConflictException);

      const rows = await claimsOf(report.id);
      expect(rows.filter((c) => c.status === LostFoundClaimStatus.APPROVED)).toHaveLength(1);
      expect(rows.filter((c) => c.status === LostFoundClaimStatus.REJECTED)).toHaveLength(4);
      expect(await statusOf(report.id)).toBe(LostFoundStatus.RESOLVED);
    }
  }, 120_000);

  it('a claim submitted while an approval holds the report row waits, then gets 404 (deterministic)', async () => {
    const finder = await seedUser();
    const report = await seedReport(finder.id);
    const first = await seedClaim(report.id, (await seedUser()).id);
    const latecomer = await seedUser();

    // This transaction plays the approval: it takes the report row lock first, so the order is
    // fixed. It writes what reviewClaim writes on approval rather than calling reviewClaim, which
    // would queue behind the same lock as the submit and make the order random again.
    const holder = ds.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    let submit: Promise<unknown> | undefined;
    try {
      await holder.query('SELECT id FROM lost_found_reports WHERE id = ? FOR UPDATE', [report.id]);

      let settled = false;
      submit = service.submitClaim(report.id, latecomer.id, { proofDetails: PROOF });
      submit.then(() => (settled = true), () => (settled = true));

      // The submit must be blocked on a row lock, not finished and not merely slow.
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [{ waiting }] = (await holder.query(
          "SELECT COUNT(*) AS waiting FROM information_schema.innodb_trx WHERE trx_state = 'LOCK WAIT'",
        )) as { waiting: string | number }[];
        if (Number(waiting) > 0) break;
        if (settled || Date.now() > deadline) throw new Error('submitClaim did not block on the report row lock');
        // INNODB_TRX is a cache refreshed only when 0.1 s have passed since the last read.
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(settled).toBe(false);

      const now = new Date();
      await holder.query("UPDATE lost_found_claims SET status = 'approved', reviewedAt = ? WHERE id = ?", [now, first.id]);
      await holder.query("UPDATE lost_found_reports SET status = 'resolved', resolvedAt = ? WHERE id = ?", [now, report.id]);
      await holder.query(
        "UPDATE lost_found_claims SET status = 'rejected', reviewedAt = ?, reviewerNote = 'Another claim was approved for this item.' WHERE reportId = ? AND status = 'pending'",
        [now, report.id],
      );
      await holder.commitTransaction();
    } catch (err) {
      await holder.rollbackTransaction();
      throw err;
    } finally {
      await holder.release();
    }

    await expect(submit).rejects.toBeInstanceOf(NotFoundException);
    const rows = await claimsOf(report.id);
    expect(rows.filter((c) => c.status === LostFoundClaimStatus.PENDING)).toHaveLength(0);
    expect(rows.map((c) => c.id)).toEqual([first.id]);
    expect(await statusOf(report.id)).toBe(LostFoundStatus.RESOLVED);
  }, 30_000);

  it(`a claim submitted while the finder resolves never stays pending (x${ROUNDS} rounds)`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const finder = await seedUser();
      const report = await seedReport(finder.id);
      const claimants = [await seedUser(), await seedUser(), await seedUser()];

      await Promise.allSettled([
        service.resolve(report.id, finder.id),
        ...claimants.map((u) => service.submitClaim(report.id, u.id, { proofDetails: PROOF })),
      ]);
      const rows = await claimsOf(report.id);
      expect(rows.filter((c) => c.status === LostFoundClaimStatus.PENDING)).toHaveLength(0);
      expect(await statusOf(report.id)).toBe(LostFoundStatus.RESOLVED);
    }
  }, 120_000);
});

type AuditRow = { actorId: string; targetId: string; metadata: string | Record<string, unknown> };
async function auditFor(claimId: string) {
  const rows = (await ds.query(
    `SELECT actorId, targetId, metadata FROM audit_logs WHERE action = 'lost_found.claim_reviewed' AND targetId = ?`,
    [claimId],
  )) as AuditRow[];
  return rows.map((r) => ({ ...r, metadata: typeof r.metadata === 'string' ? (JSON.parse(r.metadata) as Record<string, unknown>) : r.metadata }));
}

describe('who may list and review claims (HTTP)', () => {
  const OTHER_CAMPUS = `lfc-south-${RUN}`;
  let finder: Actor;
  let bystander: Actor;
  let moderator: Actor;
  let otherModerator: Actor;
  let admin: Actor;
  let report: LostFoundReport;
  let claimA: LostFoundClaim;
  let claimB: LostFoundClaim;

  beforeAll(async () => {
    finder = await actor();
    bystander = await actor();
    moderator = await actor({ role: UserRole.MODERATOR });
    otherModerator = await actor({ role: UserRole.MODERATOR, campus: OTHER_CAMPUS });
    admin = await actor({ role: UserRole.ADMIN, campus: OTHER_CAMPUS });
    report = await seedReport(finder.id);
    claimA = await seedClaim(report.id, (await seedUser()).id);
    claimB = await seedClaim(report.id, (await seedUser()).id);
  });

  it('requires authentication and a valid body', async () => {
    await as('get', `/lost-found/${report.id}/claims`).expect(401);
    await as('patch', `/lost-found/claims/${claimA.id}/review`).send({ status: 'approved' }).expect(401);
    await as('patch', `/lost-found/claims/${claimA.id}/review`, moderator).send({ status: 'maybe' }).expect(400);
    await as('patch', `/lost-found/claims/${claimA.id}/review`, moderator).send({ status: 'approved', claimantId: finder.id }).expect(400);
  });

  it('a same-campus student who is not the finder gets 403 and sees canReviewClaims false', async () => {
    await as('get', `/lost-found/${report.id}/claims`, bystander).expect(403);
    await as('patch', `/lost-found/claims/${claimA.id}/review`, bystander).send({ status: 'approved' }).expect(403);
    const res = await as('get', `/lost-found/${report.id}`, bystander).expect(200);
    expect(res.body.canReviewClaims).toBe(false);
  });

  it('a moderator on another campus gets 404', async () => {
    await as('get', `/lost-found/${report.id}/claims`, otherModerator).expect(404);
    await as('patch', `/lost-found/claims/${claimA.id}/review`, otherModerator).send({ status: 'approved' }).expect(404);
  });

  it('the finder and a same-campus moderator see canReviewClaims true; the moderator sees the proof', async () => {
    expect((await as('get', `/lost-found/${report.id}`, finder).expect(200)).body.canReviewClaims).toBe(true);
    expect((await as('get', `/lost-found/${report.id}`, moderator).expect(200)).body.canReviewClaims).toBe(true);
    const res = await as('get', `/lost-found/${report.id}/claims`, moderator).expect(200);
    const listed = res.body as { id: string; proofDetails: string }[];
    expect(listed.map((c) => c.id).sort()).toEqual([claimA.id, claimB.id].sort());
    expect(listed[0].proofDetails).toBe(PROOF);
  });

  it('a same-campus moderator rejects a claim, and the review is audited without the proof', async () => {
    const res = await as('patch', `/lost-found/claims/${claimA.id}/review`, moderator)
      .send({ status: 'rejected', reviewerNote: 'Proof did not match.' })
      .expect(200);
    expect(res.body.status).toBe('rejected');
    expect(await statusOf(report.id)).toBe(LostFoundStatus.OPEN);
    const audit = await auditFor(claimA.id);
    expect(audit).toHaveLength(1);
    expect(audit[0].actorId).toBe(moderator.id);
    expect(audit[0].metadata).toEqual({ decision: 'rejected', reportId: report.id, claimId: claimA.id, reviewerRole: 'moderator', autoRejected: 0 });
    expect(JSON.stringify(audit[0])).not.toContain(PROOF);
  });

  it('an admin on another campus approves a claim, which resolves the report, audited', async () => {
    await as('patch', `/lost-found/claims/${claimB.id}/review`, admin).send({ status: 'approved' }).expect(200);
    expect(await statusOf(report.id)).toBe(LostFoundStatus.RESOLVED);
    const audit = await auditFor(claimB.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: admin.id, metadata: { decision: 'approved', reviewerRole: 'admin' } });
  });

  it('a reviewed claim cannot be reviewed again', async () => {
    await as('patch', `/lost-found/claims/${claimA.id}/review`, finder).send({ status: 'approved' }).expect(409);
  });

  it("the finder's own review is audited as the finder", async () => {
    const own = await seedReport(finder.id);
    const pending = await seedClaim(own.id, (await seedUser()).id);
    await as('patch', `/lost-found/claims/${pending.id}/review`, finder).send({ status: 'approved' }).expect(200);
    const audit = await auditFor(pending.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: finder.id, metadata: { decision: 'approved', reportId: own.id, reviewerRole: 'finder' } });
  });

  it('a moderator cannot review their own claim', async () => {
    const other = await seedReport(finder.id);
    const own = await seedClaim(other.id, moderator.id);
    await as('patch', `/lost-found/claims/${own.id}/review`, moderator).send({ status: 'approved' }).expect(403);
    expect((await ds.getRepository(LostFoundClaim).findOneByOrFail({ id: own.id })).status).toBe(LostFoundClaimStatus.PENDING);
    expect(await auditFor(own.id)).toHaveLength(0);
  });
});

describe('PATCH /lost-found/:id/resolve', () => {
  it('rejects the pending claims with a note, and later claims and reviews are refused', async () => {
    const finder = await actor();
    const claimant = await actor();
    const late = await actor();
    const report = await seedReport(finder.id);
    const pending = await seedClaim(report.id, claimant.id);

    await as('patch', `/lost-found/${report.id}/resolve`, finder).expect(200);

    const row = await ds.getRepository(LostFoundClaim).findOneByOrFail({ id: pending.id });
    expect(row.status).toBe(LostFoundClaimStatus.REJECTED);
    expect(row.reviewerNote).toBe('The finder closed this report without approving this claim.');
    expect(row.reviewedAt).not.toBeNull();

    await as('post', `/lost-found/${report.id}/claims`, late).send({ proofDetails: PROOF }).expect(404);
    await as('patch', `/lost-found/claims/${pending.id}/review`, finder).send({ status: 'approved' }).expect(409);
  });

  it('a second submit of the same claim is a 409', async () => {
    const finder = await actor();
    const claimant = await actor();
    const report = await seedReport(finder.id);
    await as('post', `/lost-found/${report.id}/claims`, claimant).send({ proofDetails: PROOF }).expect(201);
    await as('post', `/lost-found/${report.id}/claims`, claimant).send({ proofDetails: PROOF }).expect(409);
  });
});
