import 'reflect-metadata';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { checkItemWindow, LostFoundService } from './lost-found.service.js';
import { LostFoundReport, LostFoundStatus, LostFoundType } from './entities/lost-found-report.entity.js';
import { LostFoundClaim, LostFoundClaimStatus } from './entities/lost-found-claim.entity.js';

const user = { id: 'user-1', campus: 'North Campus' };
const report = (overrides: Partial<LostFoundReport> = {}): LostFoundReport => ({
  id: 'report-1', reporterId: 'user-2', campus: 'North Campus', type: LostFoundType.FOUND,
  title: 'Black water bottle', description: 'Black metal bottle with silver lid',
  category: 'bottles-containers', legacyCategory: null, location: 'Library', itemDate: '2026-10-15', itemDateTo: null, color: null, brand: null, imageUrl: null,
  status: LostFoundStatus.OPEN, resolvedAt: null, createdAt: new Date('2026-10-15T10:00:00Z'),
  updatedAt: new Date('2026-10-15T10:00:00Z'), ...overrides,
});

function setup() {
  const reports = {
    findAndCount: vi.fn(), find: vi.fn(), findOne: vi.fn(), create: vi.fn((value: Partial<LostFoundReport>) => value), save: vi.fn(async (value: Partial<LostFoundReport>) => value),
  };
  const users = { findOne: vi.fn().mockResolvedValue(user) };
  const claims = { find: vi.fn(), findOne: vi.fn(), create: vi.fn((value: Partial<LostFoundClaim>) => value), save: vi.fn(async (value: Partial<LostFoundClaim> | Partial<LostFoundClaim>[]) => value) };
  // The transaction's manager. Set `locked.report` / `locked.claim` / `locked.existingClaim` per test.
  const locked: { report: LostFoundReport | null; claim: LostFoundClaim | null; existingClaim: LostFoundClaim | null } = {
    report: null, claim: null, existingClaim: null,
  };
  const manager = {
    findOne: vi.fn(async (entity: unknown, options: { where: Record<string, unknown> }) => {
      if (entity === LostFoundReport) return locked.report;
      if (entity === LostFoundClaim) return 'claimantId' in options.where ? locked.existingClaim : locked.claim;
      return null;
    }),
    update: vi.fn(async () => ({ affected: 0 })),
    create: vi.fn((_entity: unknown, value: Partial<LostFoundClaim>) => value),
    save: vi.fn(async (value: Partial<LostFoundClaim>) => ({ ...value, id: 'claim-1' })),
  };
  const dataSource = { transaction: vi.fn(async (work: (m: typeof manager) => unknown) => work(manager)) };
  const audit = { record: vi.fn(async () => undefined) };
  const service = new LostFoundService(
    reports as never,
    users as never,
    claims as never,
    dataSource as never,
    { create: vi.fn() } as never,
    { find: vi.fn().mockResolvedValue([]) } as never,
    {} as never,
    audit as never,
  );
  return { service, reports, users, claims, manager, locked, audit };
}

const claim = (overrides: Partial<LostFoundClaim> = {}): LostFoundClaim => ({
  id: 'claim-1', reportId: 'report-1', claimantId: 'user-3', campus: 'North Campus',
  proofDetails: 'Distinctive scratch and blue sticker inside the bottle.',
  status: LostFoundClaimStatus.PENDING, reviewerNote: null, reviewedAt: null,
  createdAt: new Date('2026-10-15T10:00:00Z'), updatedAt: new Date('2026-10-15T10:00:00Z'), ...overrides,
});

describe('LostFoundService', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('lists only open reports in the signed-in user campus and hides reporter ids', async () => {
    const { service, reports } = setup();
    reports.findAndCount.mockResolvedValue([[report()], 1]);
    const result = await service.list('user-1', { page: 1, limit: 20 });
    expect(reports.findAndCount).toHaveBeenCalledWith(expect.objectContaining({
      where: { campus: 'North Campus', status: LostFoundStatus.OPEN }, skip: 0, take: 20,
    }));
    expect(result.pagination.total).toBe(1);
    expect(result.data[0]).not.toHaveProperty('reporterId');
    expect(result.data[0]).toMatchObject({ isMine: false, title: 'Black water bottle' });
  });

  it('creates a normalized report tied to the authenticated user and their campus', async () => {
    const { service, reports } = setup();
    reports.save.mockImplementation(async (value: Partial<LostFoundReport>) => ({ ...value, id: 'new-id' }));
    const result = await service.create('user-1', {
      type: LostFoundType.LOST, title: '  Laptop  ', description: ' silver laptop ', category: 'electronics',
      location: ' Main hall ', itemDate: '2026-10-15',
    });
    expect(reports.create).toHaveBeenCalledWith(expect.objectContaining({
      reporterId: 'user-1', campus: 'North Campus', title: 'Laptop', description: 'silver laptop',
      category: 'electronics', location: 'Main hall', status: LostFoundStatus.OPEN,
    }));
    expect(result).not.toHaveProperty('reporterId');
  });

  it('stores colour, brand and the time window, and returns them', async () => {
    const { service, reports } = setup();
    reports.save.mockImplementation(async (value: Partial<LostFoundReport>) => ({ ...value, id: 'new-id' }));
    const result = await service.create('user-1', {
      type: LostFoundType.LOST, title: 'Bottle', description: 'Steel bottle', category: 'bottles-containers',
      location: 'Library', itemDate: '2026-10-13', itemDateTo: '2026-10-15', color: 'blue', brand: 'Milton',
    });
    expect(reports.create).toHaveBeenCalledWith(expect.objectContaining({
      itemDate: '2026-10-13', itemDateTo: '2026-10-15', color: 'blue', brand: 'Milton',
    }));
    expect(result).toMatchObject({ itemDateTo: '2026-10-15', color: 'blue', brand: 'Milton' });
  });

  it('stores missing attributes as null', async () => {
    const { service, reports } = setup();
    await service.create('user-1', {
      type: LostFoundType.FOUND, title: 'Bottle', description: 'Steel bottle', category: 'bottles-containers',
      location: 'Library', itemDate: '2026-10-13',
    });
    expect(reports.create).toHaveBeenCalledWith(expect.objectContaining({ itemDateTo: null, color: null, brand: null }));
  });

  it('rejects future dates', async () => {
    const { service } = setup();
    await expect(service.create('user-1', {
      type: LostFoundType.LOST, title: 'Laptop', description: 'Silver laptop', category: 'electronics',
      location: 'Main hall', itemDate: '2999-01-01',
    })).rejects.toThrow('Item date cannot be in the future');
  });

  it('does not allow another user to resolve a report', async () => {
    const { service, manager, locked } = setup();
    locked.report = report({ reporterId: 'someone-else' });
    await expect(service.resolve('report-1', 'user-1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('returns not found for a report outside the user campus', async () => {
    const { service, locked } = setup();
    locked.report = report({ reporterId: 'user-1', campus: 'South Campus' });
    await expect(service.resolve('report-1', 'user-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('resolves under a row lock and rejects the pending claims in the same transaction', async () => {
    const { service, manager, locked } = setup();
    locked.report = report({ reporterId: 'user-1' });
    const result = await service.resolve('report-1', 'user-1');
    expect(manager.findOne).toHaveBeenCalledWith(LostFoundReport, expect.objectContaining({ lock: { mode: 'pessimistic_write' } }));
    expect(manager.update).toHaveBeenCalledWith(LostFoundReport, { id: 'report-1' }, expect.objectContaining({ status: LostFoundStatus.RESOLVED }));
    expect(manager.update).toHaveBeenCalledWith(
      LostFoundClaim,
      { reportId: 'report-1', status: LostFoundClaimStatus.PENDING },
      expect.objectContaining({ status: LostFoundClaimStatus.REJECTED }),
    );
    expect(result.status).toBe(LostFoundStatus.RESOLVED);
  });

  it('leaves an already resolved report and its claims alone', async () => {
    const { service, manager, locked } = setup();
    locked.report = report({ reporterId: 'user-1', status: LostFoundStatus.RESOLVED });
    await service.resolve('report-1', 'user-1');
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('submits private ownership evidence for an open found item in the same campus', async () => {
    const { service, manager, locked } = setup();
    locked.report = report({ reporterId: 'user-2', type: LostFoundType.FOUND });
    const result = await service.submitClaim('report-1', 'user-1', {
      proofDetails: 'It has a small scratch near the bottom and a blue sticker inside.',
    });
    expect(manager.findOne).toHaveBeenCalledWith(LostFoundReport, expect.objectContaining({ lock: { mode: 'pessimistic_write' } }));
    expect(manager.create).toHaveBeenCalledWith(LostFoundClaim, expect.objectContaining({
      reportId: 'report-1', claimantId: 'user-1', campus: 'North Campus', status: LostFoundClaimStatus.PENDING,
    }));
    expect(result).toMatchObject({ id: 'claim-1', status: LostFoundClaimStatus.PENDING });
    expect(result).toHaveProperty('proofDetails');
  });

  it('does not allow a report creator to claim their own found item', async () => {
    const { service, manager, locked } = setup();
    locked.report = report({ reporterId: 'user-1', type: LostFoundType.FOUND });
    await expect(service.submitClaim('report-1', 'user-1', {
      proofDetails: 'This is enough detail to prove that the item is mine.',
    })).rejects.toThrow('You cannot claim your own report');
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('refuses a claim once the locked report is no longer open', async () => {
    const { service, manager, locked } = setup();
    locked.report = report({ status: LostFoundStatus.RESOLVED });
    await expect(service.submitClaim('report-1', 'user-1', {
      proofDetails: 'It has a small scratch near the bottom and a blue sticker inside.',
    })).rejects.toBeInstanceOf(NotFoundException);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('maps a duplicate-key race on the claim insert to 409', async () => {
    const { service, manager, locked } = setup();
    locked.report = report();
    manager.save.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' }));
    await expect(service.submitClaim('report-1', 'user-1', {
      proofDetails: 'It has a small scratch near the bottom and a blue sticker inside.',
    })).rejects.toBeInstanceOf(ConflictException);
  });

  it('does not let another student on the campus list claims', async () => {
    const { service, reports } = setup();
    reports.findOne.mockResolvedValue(report({ reporterId: 'different-user' }));
    await expect(service.listClaims('report-1', 'user-1')).rejects.toBeInstanceOf(ForbiddenException);
  });


  it('approves a pending claim only for the report creator and resolves the item', async () => {
    const { service, manager, locked } = setup();
    locked.claim = claim();
    locked.report = report({ reporterId: 'user-1', status: LostFoundStatus.OPEN });
    const result = await service.reviewClaim('claim-1', 'user-1', {
      status: LostFoundClaimStatus.APPROVED,
      reviewerNote: 'Ownership details matched.',
    });
    expect(result).toMatchObject({ status: LostFoundClaimStatus.APPROVED, reviewerNote: 'Ownership details matched.' });
    expect(manager.update).toHaveBeenCalledWith(LostFoundReport, { id: 'report-1' }, expect.objectContaining({ status: LostFoundStatus.RESOLVED }));
    expect(manager.update).toHaveBeenCalledWith(
      LostFoundClaim,
      { reportId: 'report-1', status: LostFoundClaimStatus.PENDING },
      expect.objectContaining({ status: LostFoundClaimStatus.REJECTED, reviewerNote: 'Another claim was approved for this item.' }),
    );
  });

  it('audits every review with the decision and ids, never the proof or the note', async () => {
    const { service, manager, locked, audit } = setup();
    locked.claim = claim();
    locked.report = report({ reporterId: 'user-1' });
    manager.update.mockResolvedValue({ affected: 2 });
    await service.reviewClaim('claim-1', 'user-1', { status: LostFoundClaimStatus.APPROVED, reviewerNote: 'Matched the sticker.' });
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(manager, {
      actorId: 'user-1',
      action: 'lost_found.claim_reviewed',
      targetType: 'lost_found_claim',
      targetId: 'claim-1',
      metadata: { decision: 'approved', reportId: 'report-1', claimId: 'claim-1', reviewerRole: 'finder', autoRejected: 2 },
    });
    expect(JSON.stringify(audit.record.mock.calls)).not.toMatch(/sticker/);
  });

  it('lets a moderator on the report campus review, and records the role', async () => {
    const { service, users, locked, audit } = setup();
    users.findOne.mockResolvedValue({ id: 'mod-1', campus: 'North Campus', role: 'moderator' });
    locked.claim = claim();
    locked.report = report({ reporterId: 'user-2' });
    await service.reviewClaim('claim-1', 'mod-1', { status: LostFoundClaimStatus.REJECTED });
    expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      actorId: 'mod-1', metadata: expect.objectContaining({ reviewerRole: 'moderator', decision: 'rejected' }),
    }));
  });

  it('hides a claim on another campus from a moderator', async () => {
    const { service, users, locked, manager } = setup();
    users.findOne.mockResolvedValue({ id: 'mod-2', campus: 'South Campus', role: 'moderator' });
    locked.claim = claim();
    locked.report = report({ reporterId: 'user-2' });
    await expect(service.reviewClaim('claim-1', 'mod-2', { status: LostFoundClaimStatus.APPROVED }))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('does not let a moderator review their own claim', async () => {
    const { service, users, locked, manager } = setup();
    users.findOne.mockResolvedValue({ id: 'user-3', campus: 'North Campus', role: 'moderator' });
    locked.claim = claim({ claimantId: 'user-3' });
    locked.report = report({ reporterId: 'user-2' });
    await expect(service.reviewClaim('claim-1', 'user-3', { status: LostFoundClaimStatus.APPROVED }))
      .rejects.toThrow('You cannot review your own claim');
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('rejecting a claim leaves the report open and other claims pending', async () => {
    const { service, manager, locked } = setup();
    locked.claim = claim();
    locked.report = report({ reporterId: 'user-1' });
    await service.reviewClaim('claim-1', 'user-1', { status: LostFoundClaimStatus.REJECTED });
    expect(manager.update).toHaveBeenCalledTimes(1);
    expect(manager.update).toHaveBeenCalledWith(LostFoundClaim, { id: 'claim-1' }, expect.objectContaining({ status: LostFoundClaimStatus.REJECTED }));
  });

  it('refuses a claim that was decided while waiting for the report lock', async () => {
    const { service, manager, locked } = setup();
    locked.claim = claim({ status: LostFoundClaimStatus.REJECTED });
    locked.report = report({ reporterId: 'user-1' });
    await expect(service.reviewClaim('claim-1', 'user-1', { status: LostFoundClaimStatus.APPROVED }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('scores an identical opposite-type report 100 with a full breakdown and no reporter identifiers', async () => {
    const { service, reports } = setup();
    const same = { title: 'Black water bottle', color: 'black', brand: 'Milton' };
    reports.findOne.mockResolvedValue(report({ id: 'lost-1', type: LostFoundType.LOST, reporterId: 'user-1', ...same }));
    reports.find.mockResolvedValue([report({ id: 'found-1', type: LostFoundType.FOUND, reporterId: 'user-2', ...same })]);
    const matches = await service.matches('lost-1', 'user-1');
    expect(matches[0]).toMatchObject({ report: { id: 'found-1' }, score: 100, strong: true });
    expect(matches[0].breakdown.map((b) => [b.signal, b.weight, b.points])).toEqual([
      ['text', 35, 35], ['category', 25, 25], ['attributes', 15, 15], ['location', 15, 15], ['time', 10, 10],
    ]);
    expect(matches[0].reasons).toEqual(['Similar description keywords', 'Same category', 'Same colour and brand', 'Similar location', 'Dates overlap']);
    expect(matches[0].report).not.toHaveProperty('reporterId');
  });

  it('loads every open opposite-type candidate, drops the viewer own reports and returns at most 20', async () => {
    const { service, reports } = setup();
    reports.findOne.mockResolvedValue(report({ id: 'lost-1', type: LostFoundType.LOST, reporterId: 'user-1' }));
    reports.find.mockResolvedValue([
      ...Array.from({ length: 25 }, (_, i) => report({ id: `found-${i}`, reporterId: 'user-2' })),
      report({ id: 'mine', reporterId: 'user-1' }),
    ]);
    const matches = await service.matches('lost-1', 'user-1');
    const query = reports.find.mock.calls[0][0] as { where: unknown; take?: number };
    expect(query.where).toEqual({ campus: 'North Campus', type: LostFoundType.FOUND, status: LostFoundStatus.OPEN });
    expect(query.take).toBeUndefined();
    expect(matches).toHaveLength(20);
    expect(matches.map((m) => m.report.id)).not.toContain('mine');
  });
});

describe('checkItemWindow', () => {
  // 2026-11-14 at 20:00 UTC: already 2026-11-15 in UTC+6.
  const now = new Date('2026-11-14T20:00:00Z');
  const check = (from: string, to?: string) => checkItemWindow(from, to, now);

  it('treats a missing end, or an end equal to the start, as a single day', () => {
    expect(check('2026-11-10')).toEqual({ itemDate: '2026-11-10', itemDateTo: null });
    expect(check('2026-11-10', '2026-11-10')).toEqual({ itemDate: '2026-11-10', itemDateTo: null });
  });

  it('accepts a window of up to 30 days', () => {
    expect(check('2026-10-12', '2026-11-11')).toEqual({ itemDate: '2026-10-12', itemDateTo: '2026-11-11' });
  });

  it('allows dates one day past the UTC date, for users ahead of UTC', () => {
    expect(check('2026-11-15')).toEqual({ itemDate: '2026-11-15', itemDateTo: null });
    expect(check('2026-11-13', '2026-11-15').itemDateTo).toBe('2026-11-15');
  });

  it.each([
    ['2026-11-16', undefined, 'Item date cannot be in the future'],
    ['2026-11-10', '2026-11-16', 'Item end date cannot be in the future'],
    ['2026-11-10', '2026-11-09', 'Item end date cannot be before the item date'],
    ['2026-10-11', '2026-11-11', 'The item date range can span at most 30 days'],
    ['2026-02-30', undefined, 'Item date must be a valid calendar date'],
    ['2026-11-10', '2026-11-31', 'Item end date must be a valid calendar date'],
    ['2026-11-10', '2026-11-11T00:00:00Z', 'Item end date must be a valid calendar date'],
  ])('rejects %s to %s', (from, to, message) => {
    expect(() => check(from, to)).toThrow(message);
  });
});
