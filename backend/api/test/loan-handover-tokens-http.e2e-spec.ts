import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { BadRequestException, ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module.js';
import { MailService } from '../src/mail/mail.service.js';
import { User, UserRole } from '../src/users/entities/user.entity.js';
import { Resource } from '../src/resources/entities/resource.entity.js';
import { ResourceCategory } from '../src/resources/entities/resource-category.entity.js';
import { BorrowRequestsService } from '../src/borrow-requests/borrow-requests.service.js';
import { BorrowExpiryService } from '../src/borrow-requests/borrow-expiry.service.js';
import { LoanHandoverToken } from '../src/borrow-requests/entities/loan-handover-token.entity.js';
import { HANDOVER_REJECTED, HANDOVER_TOKEN_PATTERN } from '../src/borrow-requests/loan-handover-tokens.js';
import { newOpaqueToken, sha256 } from '../src/verification/token.util.js';

// project.md INV-3 over the real HTTP stack and real MySQL: QR handover tokens are unpredictable,
// expiring, single-use, bound to one loan, one action and its participants, and only their hash is
// stored. Every redeem failure is the same 400. The raw token never reaches logs, audit rows, loan
// events, notifications or error responses. Test app has NO global "api" prefix.

const PASSWORD = 'correct-horse-battery';
const RUN = randomUUID().slice(0, 8);
const EMAIL_LIKE = `lht-%-${RUN}@example.com`;
const DAY = 86_400_000;

let app: INestApplication;
let ds: DataSource;
let categoryId = '';
let ipCounter = 0;

type Actor = { id: string; token: string; ip: string };
let owner: Actor;
let borrower: Actor;
let stranger: Actor;

// Everything that could leak a raw token: process output, and every HTTP response body.
const issued: string[] = [];
const output: string[] = [];
const responses: string[] = [];
const realWrite = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };
// Vitest intercepts console.* before it reaches process.stdout, so capture both paths.
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
const realConsole = Object.fromEntries(CONSOLE_METHODS.map((m) => [m, console[m]])) as Record<(typeof CONSOLE_METHODS)[number], (...a: unknown[]) => void>;

const server = () => app.getHttpServer();
const as = async (method: 'get' | 'post' | 'patch', url: string, who: Actor, body?: object) => {
  const req = request(server())[method](url).set('X-Forwarded-For', who.ip).set('Authorization', `Bearer ${who.token}`);
  const res = await (body ? req.send(body) : req);
  responses.push(res.text);
  return res;
};

async function makeUser(label: string): Promise<Actor> {
  ipCounter += 1;
  const ip = `198.51.103.${ipCounter}`;
  const email = `lht-${label}-${RUN}@example.com`;
  const repo = ds.getRepository(User);
  const user = await repo.save(
    repo.create({ name: `lht-${label}`, email, passwordHash: await bcrypt.hash(PASSWORD, 4), role: UserRole.STUDENT, campus: 'test', emailVerifiedAt: new Date() }),
  );
  const res = await request(server()).post('/auth/login').set('X-Forwarded-For', ip).send({ email, password: PASSWORD }).expect(201);
  return { id: user.id, token: res.body.accessToken as string, ip };
}

/** A fresh single-unit resource of the owner's, and a loan on it in the given state. */
async function newLoan(state: 'pending' | 'approved' | 'active'): Promise<string> {
  const repo = ds.getRepository(Resource);
  const resource = await repo.save(repo.create({ ownerId: owner.id, categoryId, title: `lht calculator ${randomUUID().slice(0, 6)}`, description: null, isListed: true }));
  const created = await as('post', '/borrow-requests', borrower, { resourceId: resource.id, dueDate: new Date(Date.now() + 3 * DAY).toISOString() });
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  if (state === 'pending') return id;
  expect((await as('patch', `/borrow-requests/${id}/approve`, owner)).status).toBe(200);
  if (state === 'approved') return id;
  const qr = await pickupQr(id);
  expect((await as('post', `/borrow-requests/${id}/confirm-pickup`, borrower, { token: qr })).status).toBe(201);
  return id;
}

async function pickupQr(loanId: string): Promise<string> {
  const res = await as('post', `/borrow-requests/${loanId}/pickup-qr`, owner);
  expect(res.status).toBe(201);
  issued.push(res.body.token as string);
  return res.body.token as string;
}

async function returnQr(loanId: string): Promise<string> {
  const res = await as('post', `/borrow-requests/${loanId}/return-qr`, borrower);
  expect(res.status).toBe(201);
  issued.push(res.body.token as string);
  return res.body.token as string;
}

const statusOf = async (loanId: string) =>
  ((await ds.query('SELECT status FROM borrow_requests WHERE id = ?', [loanId])) as { status: string }[])[0].status;
const eventCount = async (loanId: string, type: string) =>
  Number(((await ds.query('SELECT COUNT(*) AS n FROM loan_events WHERE borrowRequestId = ? AND eventType = ?', [loanId, type])) as { n: string }[])[0].n);
const tokenRow = (token: string) => ds.getRepository(LoanHandoverToken).findOneByOrFail({ tokenHash: sha256(token) });

function expectRejected(res: request.Response) {
  expect(res.status).toBe(400);
  expect(res.body.message).toBe(HANDOVER_REJECTED);
}

beforeAll(async () => {
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    output.push(String(chunk));
    return (realWrite.out as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    output.push(String(chunk));
    return (realWrite.err as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  for (const method of CONSOLE_METHODS) {
    console[method] = (...args: unknown[]) => {
      output.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a) ?? String(a))).join(' '));
      realConsole[method](...args);
    };
  }

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(MailService)
    .useValue({ send: async () => undefined })
    .compile();
  app = moduleRef.createNestApplication();
  app.getHttpAdapter().getInstance().set('trust proxy', true);
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.init();
  ds = app.get(DataSource);
  categoryId = (await ds.getRepository(ResourceCategory).findOneByOrFail({ slug: 'calculators' })).id;
  owner = await makeUser('owner');
  borrower = await makeUser('borrower');
  stranger = await makeUser('stranger');
}, 90_000);

afterAll(async () => {
  process.stdout.write = realWrite.out as typeof process.stdout.write;
  process.stderr.write = realWrite.err as typeof process.stderr.write;
  for (const method of CONSOLE_METHODS) console[method] = realConsole[method];
  if (ds?.isInitialized) {
    const scope = `JOIN borrow_requests br ON br.id = x.borrowRequestId JOIN resources r ON r.id = br.resourceId
                   JOIN users u ON u.id = r.ownerId WHERE u.email LIKE ?`;
    await ds.query(`DELETE x FROM loan_handover_tokens x ${scope}`, [EMAIL_LIKE]);
    await ds.query(`DELETE x FROM loan_events x ${scope}`, [EMAIL_LIKE]);
    await ds.query(`DELETE br FROM borrow_requests br JOIN resources r ON r.id = br.resourceId JOIN users u ON u.id = r.ownerId WHERE u.email LIKE ?`, [EMAIL_LIKE]);
    await ds.query(`DELETE FROM notifications WHERE userId IN (SELECT id FROM users WHERE email LIKE ?)`, [EMAIL_LIKE]);
    await ds.query(`DELETE FROM resources WHERE ownerId IN (SELECT id FROM users WHERE email LIKE ?)`, [EMAIL_LIKE]);
    await ds.query(`DELETE FROM refresh_tokens WHERE userId IN (SELECT id FROM users WHERE email LIKE ?)`, [EMAIL_LIKE]);
    await ds.query(`DELETE FROM users WHERE email LIKE ?`, [EMAIL_LIKE]);
  }
  await app?.close();
});

describe('issuing a QR handover token', () => {
  it('returns an opaque 43-character token and stores only its hash, bound to the loan and participants', async () => {
    const loan = await newLoan('approved');
    const before = Date.now();
    const res = await as('post', `/borrow-requests/${loan}/pickup-qr`, owner);
    expect(res.status).toBe(201);
    const token = res.body.token as string;
    issued.push(token);
    expect(res.body).toEqual({ token, expiresInSeconds: 300, purpose: 'pickup' });
    expect(token).toMatch(HANDOVER_TOKEN_PATTERN);

    const rows = (await ds.query('SELECT * FROM loan_handover_tokens WHERE borrowRequestId = ?', [loan])) as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.tokenHash).toBe(sha256(token));
    expect(Object.values(row).map(String)).not.toContain(token);
    expect(row).toMatchObject({ purpose: 'pickup', issuedById: owner.id, redeemerId: borrower.id, usedAt: null, revokedAt: null });
    const expiresAt = new Date(row.expiresAt as string).getTime();
    expect(expiresAt).toBeGreaterThanOrEqual(before + 299_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 301_000);
  });

  it('only the owner issues a pickup QR, only the borrower a return QR, and only in the right status', async () => {
    const approved = await newLoan('approved');
    expect((await as('post', `/borrow-requests/${approved}/pickup-qr`, borrower)).status).toBe(403);
    expect((await as('post', `/borrow-requests/${approved}/pickup-qr`, stranger)).status).toBe(403);
    expect((await as('post', `/borrow-requests/${approved}/return-qr`, borrower)).status).toBe(409);
    const pending = await newLoan('pending');
    expect((await as('post', `/borrow-requests/${pending}/pickup-qr`, owner)).status).toBe(409);
    const active = await newLoan('active');
    expect((await as('post', `/borrow-requests/${active}/return-qr`, owner)).status).toBe(403);
    expect((await as('post', `/borrow-requests/${randomUUID()}/pickup-qr`, owner)).status).toBe(404);
  });

  it('re-issuing revokes the older unused token for the same loan and purpose', async () => {
    const loan = await newLoan('approved');
    const first = await pickupQr(loan);
    const second = await pickupQr(loan);
    expect((await tokenRow(first)).revokedAt).not.toBeNull();
    expectRejected(await as('post', `/borrow-requests/${loan}/confirm-pickup`, borrower, { token: first }));
    expect((await as('post', `/borrow-requests/${loan}/confirm-pickup`, borrower, { token: second })).status).toBe(201);
  });
});

describe('redeeming a QR handover token', () => {
  it('works once; a replay is the generic 400 and changes nothing', async () => {
    const loan = await newLoan('approved');
    const token = await pickupQr(loan);
    expect((await as('post', `/borrow-requests/${loan}/confirm-pickup`, borrower, { token })).status).toBe(201);
    expect(await statusOf(loan)).toBe('active');
    expect((await tokenRow(token)).usedAt).not.toBeNull();

    expectRejected(await as('post', `/borrow-requests/${loan}/confirm-pickup`, borrower, { token }));
    expect(await statusOf(loan)).toBe('active');
    expect(await eventCount(loan, 'handed_over')).toBe(1);
  });

  it('the return QR works once and completes the loan', async () => {
    const loan = await newLoan('active');
    const token = await returnQr(loan);
    expect((await as('patch', `/borrow-requests/${loan}/return`, owner, { token })).status).toBe(200);
    expect(await statusOf(loan)).toBe('returned');
    expectRejected(await as('patch', `/borrow-requests/${loan}/return`, owner, { token }));
  });

  it('an expired token is refused', async () => {
    const loan = await newLoan('approved');
    const token = await pickupQr(loan);
    await ds.query('UPDATE loan_handover_tokens SET expiresAt = ? WHERE tokenHash = ?', [new Date(Date.now() - 1000), sha256(token)]);
    expectRejected(await as('post', `/borrow-requests/${loan}/confirm-pickup`, borrower, { token }));
    expect(await statusOf(loan)).toBe('approved');
  });

  it('a token for the other action is refused', async () => {
    const loan = await newLoan('approved');
    // A RETURN token with the pickup participants, so only the purpose is wrong.
    const token = newOpaqueToken();
    issued.push(token);
    await ds.getRepository(LoanHandoverToken).insert({
      borrowRequestId: loan, purpose: 'return' as LoanHandoverToken['purpose'], tokenHash: sha256(token),
      issuedById: owner.id, redeemerId: borrower.id, expiresAt: new Date(Date.now() + 300_000), usedAt: null, revokedAt: null,
    });
    expectRejected(await as('post', `/borrow-requests/${loan}/confirm-pickup`, borrower, { token }));
    expect(await statusOf(loan)).toBe('approved');
  });

  it("a token for another loan is refused and stays usable on its own loan", async () => {
    const a = await newLoan('approved');
    const b = await newLoan('approved');
    const tokenA = await pickupQr(a);
    expectRejected(await as('post', `/borrow-requests/${b}/confirm-pickup`, borrower, { token: tokenA }));
    expect(await statusOf(b)).toBe('approved');
    expect((await as('post', `/borrow-requests/${a}/confirm-pickup`, borrower, { token: tokenA })).status).toBe(201);
  });

  it('anyone but the bound redeemer is refused, and the token stays usable', async () => {
    const loan = await newLoan('approved');
    const token = await pickupQr(loan);
    expectRejected(await as('post', `/borrow-requests/${loan}/confirm-pickup`, stranger, { token }));
    expectRejected(await as('post', `/borrow-requests/${loan}/confirm-pickup`, owner, { token }));
    expect((await tokenRow(token)).usedAt).toBeNull();
    expect((await as('post', `/borrow-requests/${loan}/confirm-pickup`, borrower, { token })).status).toBe(201);
  });

  it('a well-formed but unknown token and an unknown loan get the same generic 400', async () => {
    const loan = await newLoan('approved');
    const unknown = newOpaqueToken();
    expectRejected(await as('post', `/borrow-requests/${loan}/confirm-pickup`, borrower, { token: unknown }));
    expectRejected(await as('post', `/borrow-requests/${randomUUID()}/confirm-pickup`, borrower, { token: unknown }));
  });

  it('a token that is not the exact format fails validation without echoing it', async () => {
    const loan = await newLoan('approved');
    for (const bad of ['abc', `${newOpaqueToken()}x`, 'a'.repeat(42) + '!', 'eyJhbGciOiJIUzI1NiJ9.e30.sig']) {
      const res = await as('post', `/borrow-requests/${loan}/confirm-pickup`, borrower, { token: bad });
      expect(res.status).toBe(400);
      expect(res.text).not.toContain(bad);
    }
  });

  it('five simultaneous redeems of one token: exactly one succeeds, one handed_over event', async () => {
    const service = app.get(BorrowRequestsService);
    const loan = await newLoan('approved');
    const token = await pickupQr(loan);
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => service.confirmPickup(loan, borrower.id, token)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(BadRequestException);
    expect(await eventCount(loan, 'handed_over')).toBe(1);
    expect(await statusOf(loan)).toBe('active');
  }, 30_000);
});

describe('terminal statuses revoke open tokens in the same transaction', () => {
  it('cancel', async () => {
    const loan = await newLoan('approved');
    const token = await pickupQr(loan);
    expect((await as('patch', `/borrow-requests/${loan}/cancel`, borrower)).status).toBe(200);
    expect((await tokenRow(token)).revokedAt).not.toBeNull();
    expectRejected(await as('post', `/borrow-requests/${loan}/confirm-pickup`, borrower, { token }));
  });

  it('expiry', async () => {
    const loan = await newLoan('approved');
    const token = await pickupQr(loan);
    await ds.query('UPDATE borrow_requests SET dueDate = ? WHERE id = ?', [new Date(Date.now() - DAY), loan]);
    await app.get(BorrowExpiryService).expireStale();
    expect(await statusOf(loan)).toBe('expired');
    expect((await tokenRow(token)).revokedAt).not.toBeNull();
  });
});

describe('the raw token never leaks', () => {
  it('is absent from process output, responses other than its issue, audit rows, loan events and notifications', async () => {
    expect(issued.length).toBeGreaterThan(10);
    const issueResponses = new Set(responses.filter((text) => text.includes('"expiresInSeconds"')));
    const otherResponses = responses.filter((text) => !issueResponses.has(text)).join('\n');
    const logs = output.join('');
    const audit = JSON.stringify(await ds.query('SELECT * FROM audit_logs'));
    const events = JSON.stringify(await ds.query('SELECT note FROM loan_events WHERE note IS NOT NULL'));
    const notes = JSON.stringify(await ds.query('SELECT * FROM notifications'));
    for (const token of issued) {
      expect(logs.includes(token), 'process output').toBe(false);
      expect(otherResponses.includes(token), 'HTTP responses').toBe(false);
      expect(audit.includes(token), 'audit_logs').toBe(false);
      expect(events.includes(token), 'loan_events').toBe(false);
      expect(notes.includes(token), 'notifications').toBe(false);
    }
  });
});
