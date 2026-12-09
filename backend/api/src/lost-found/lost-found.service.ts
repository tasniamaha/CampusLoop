import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository, type EntityManager } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { isDuplicateEntry } from '../common/db-errors.js';
import { ImageStorageService } from '../images/image-storage.service.js';
import { detectImageType } from '../images/image-type.js';
import { MAX_IMAGES_PER_ITEM } from '../images/image-limits.js';
import { sanitizeImage, type SanitizedImage } from '../images/sanitize-image.js';
import type { UploadedImageFile } from '../images/uploaded-file.js';
import { LostFoundPhoto } from './entities/lost-found-photo.entity.js';
import { canViewPhotos, canViewReport, type PhotoViewer } from './photo-access.js';
import { canReviewClaims, claimDenial } from './claim-access.js';
import { ITEM_DATE_GRACE_DAYS, MAX_ITEM_WINDOW_DAYS } from './lost-found-attributes.js';
import { MATCH_LIMIT, rankMatches } from './matching/match-scorer.js';
import { User } from '../users/entities/user.entity.js';
import { ReportsService } from '../reports/reports.service.js';
import { ReportTarget } from '../reports/entities/report.entity.js';
import { CreateLostFoundReportDto } from './dto/create-lost-found-report.dto.js';
import { CreateLostFoundClaimDto } from './dto/create-lost-found-claim.dto.js';
import { ReviewLostFoundClaimDto } from './dto/review-lost-found-claim.dto.js';
import { LostFoundClaim, LostFoundClaimStatus } from './entities/lost-found-claim.entity.js';
import { ListLostFoundQueryDto } from './dto/list-lost-found-query.dto.js';
import {
  LostFoundReport,
  LostFoundStatus,
  LostFoundType,
} from './entities/lost-found-report.entity.js';

export const MAX_PHOTOS_PER_REPORT = MAX_IMAGES_PER_ITEM;
/** "My reports" returns at most this many of each list, newest first, plus a `truncated` flag. */
export const MY_LIST_LIMIT = 100;

const cleanText = (value: string) => value.trim().replace(/\s+/g, ' ');

const DAY_MS = 86_400_000;
const isCalendarDate = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/**
 * Validates the item's time window: real calendar dates, no later than ITEM_DATE_GRACE_DAYS past
 * today's UTC date, the end on or after the start and at most MAX_ITEM_WINDOW_DAYS later.
 * An end equal to the start is stored as null (a single day).
 */
export function checkItemWindow(itemDate: string, itemDateTo?: string, now = new Date()): { itemDate: string; itemDateTo: string | null } {
  if (!isCalendarDate(itemDate)) throw new BadRequestException('Item date must be a valid calendar date');
  if (itemDateTo !== undefined && !isCalendarDate(itemDateTo)) {
    throw new BadRequestException('Item end date must be a valid calendar date');
  }
  const latest = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + ITEM_DATE_GRACE_DAYS * DAY_MS;
  const start = Date.parse(`${itemDate}T00:00:00Z`);
  if (start > latest) throw new BadRequestException('Item date cannot be in the future');
  if (itemDateTo === undefined || itemDateTo === itemDate) return { itemDate, itemDateTo: null };
  const end = Date.parse(`${itemDateTo}T00:00:00Z`);
  if (end < start) throw new BadRequestException('Item end date cannot be before the item date');
  if (end > latest) throw new BadRequestException('Item end date cannot be in the future');
  if (end - start > MAX_ITEM_WINDOW_DAYS * DAY_MS) {
    throw new BadRequestException(`The item date range can span at most ${MAX_ITEM_WINDOW_DAYS} days`);
  }
  return { itemDate, itemDateTo };
}
// Same shape as resource image URLs; the web app loads it through its authenticated proxy.
const photoUrl = (reportId: string, photoId: string) => `/api/lost-found/${reportId}/photos/${photoId}`;

/**
 * `photosVisible` must come from canViewPhotos(). When false, both the photos and the legacy
 * imageUrl are withheld, and an empty list does not reveal whether the report has photos.
 */
const publicReport = (report: LostFoundReport, photos: LostFoundPhoto[], photosVisible: boolean) => ({
  id: report.id,
  type: report.type,
  title: report.title,
  description: report.description,
  category: report.category,
  location: report.location,
  itemDate: report.itemDate,
  itemDateTo: report.itemDateTo,
  color: report.color,
  brand: report.brand,
  /** @deprecated Read-only (phase 1 of retirement): no longer accepted on create. Use `photos`. */
  imageUrl: photosVisible ? report.imageUrl : null,
  photos: photosVisible ? photos.map((photo) => ({ id: photo.id, url: photoUrl(report.id, photo.id) })) : [],
  status: report.status,
  createdAt: report.createdAt,
  updatedAt: report.updatedAt,
});

@Injectable()
export class LostFoundService {
  constructor(
    @InjectRepository(LostFoundReport)
    private readonly reports: Repository<LostFoundReport>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    @InjectRepository(LostFoundClaim)
    private readonly claims: Repository<LostFoundClaim>,
    private readonly dataSource: DataSource,
    private readonly moderation: ReportsService,
    @InjectRepository(LostFoundPhoto)
    private readonly photos: Repository<LostFoundPhoto>,
    private readonly storage: ImageStorageService,
    private readonly audit: AuditService,
  ) {}

  /** Throws unless canReviewClaims allows the viewer; see claimDenial for which status. */
  private assertCanReviewClaims(report: LostFoundReport, viewer: PhotoViewer, notFoundMessage: string) {
    if (canReviewClaims(report, viewer)) return;
    if (claimDenial(report, viewer) === 'not-found') throw new NotFoundException(notFoundMessage);
    throw new ForbiddenException('Only the report creator or a moderator can review claims');
  }

  private readonly logger = new Logger(LostFoundService.name);

  /** Campus and CURRENT role from the database; the role claim in the token may be stale. */
  private async getViewer(userId: string): Promise<PhotoViewer> {
    const user = await this.users.findOne({
      where: { id: userId },
      select: { id: true, campus: true, role: true },
    });
    if (!user) throw new NotFoundException('Account not found');
    return { id: user.id, campus: user.campus, role: user.role };
  }

  private async getCampus(userId: string): Promise<string> {
    return (await this.getViewer(userId)).campus;
  }

  /** Photos grouped by report, in display order. Only call it for reports the viewer may see. */
  private async photosFor(reportIds: string[]): Promise<Map<string, LostFoundPhoto[]>> {
    const byReport = new Map<string, LostFoundPhoto[]>();
    if (!reportIds.length) return byReport;
    const rows = await this.photos.find({
      where: { reportId: In(reportIds) },
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
    });
    for (const row of rows) {
      const list = byReport.get(row.reportId) ?? [];
      list.push(row);
      byReport.set(row.reportId, list);
    }
    return byReport;
  }

  /** Response objects for reports, with photos only where canViewPhotos allows. */
  private async withPhotos(reports: LostFoundReport[], viewer: PhotoViewer) {
    const visible = new Set(reports.filter((r) => canViewPhotos(r, viewer)).map((r) => r.id));
    const photos = await this.photosFor([...visible]);
    return reports.map((r) => publicReport(r, photos.get(r.id) ?? [], visible.has(r.id)));
  }

  async list(userId: string, query: ListLostFoundQueryDto) {
    const viewer = await this.getViewer(userId);
    const { campus } = viewer;
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const [rows, total] = await this.reports.findAndCount({
      where: {
        campus,
        status: LostFoundStatus.OPEN,
        ...(query.type ? { type: query.type } : {}),
      },
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });

    const data = await this.withPhotos(rows, viewer);
    return {
      data: data.map((item, i) => ({ ...item, isMine: rows[i].reporterId === userId })),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    };
  }

  async create(userId: string, dto: CreateLostFoundReportDto) {
    const { itemDate, itemDateTo } = checkItemWindow(dto.itemDate, dto.itemDateTo);
    const campus = await this.getCampus(userId);
    const report = this.reports.create({
      reporterId: userId,
      campus,
      type: dto.type,
      title: cleanText(dto.title),
      description: dto.description.trim(),
      category: dto.category,
      location: cleanText(dto.location),
      itemDate,
      itemDateTo,
      color: dto.color ?? null,
      brand: dto.brand ?? null,
      imageUrl: null, // retired: photos are uploaded to POST /lost-found/:id/photos
      status: LostFoundStatus.OPEN,
      resolvedAt: null,
    });
    return publicReport(await this.reports.save(report), [], true);
  }

  /**
   * One report, for its own page. Visibility: canViewReport (404 otherwise, so existence is not
   * revealed). Photos still follow canViewPhotos. `myClaim` is the viewer's own claim, without the
   * private proof details, or null; other people's claims are never included.
   */
  /**
   * The caller's own lost-and-found activity. Built only from rows they own: reports they filed
   * (any status) and claims they filed. Never includes other people's claims, and never proof
   * details (not even the caller's own, same as `myClaim`). Claimed reports carry photos only
   * where canViewPhotos allows, so a claimant never sees a found item's photos here either.
   */
  async mine(userId: string) {
    const viewer = await this.getViewer(userId);
    const [filed, filedTotal] = await this.reports.findAndCount({
      where: { reporterId: viewer.id },
      order: { createdAt: 'DESC' },
      take: MY_LIST_LIMIT,
    });
    const [claims, claimsTotal] = await this.claims.findAndCount({
      where: { claimantId: viewer.id },
      order: { createdAt: 'DESC' },
      take: MY_LIST_LIMIT,
    });

    const claimed = claims.length
      ? await this.reports.find({ where: { id: In([...new Set(claims.map((c) => c.reportId))]) } })
      : [];
    const [filedResponses, claimedResponses] = await Promise.all([
      this.withPhotos(filed, viewer),
      this.withPhotos(claimed, viewer),
    ]);
    const claimedById = new Map(claimedResponses.map((r) => [r.id, r]));

    return {
      reports: {
        items: filedResponses.map((r) => ({ ...r, isMine: true })),
        truncated: filedTotal > MY_LIST_LIMIT,
      },
      claims: {
        items: claims.flatMap((claim) => {
          const report = claimedById.get(claim.reportId);
          return report ? [{ claim: this.claimResponse(claim), report: { ...report, isMine: false } }] : [];
        }),
        truncated: claimsTotal > MY_LIST_LIMIT,
      },
    };
  }

  async get(id: string, userId: string) {
    const viewer = await this.getViewer(userId);
    const report = await this.reports.findOne({ where: { id } });
    if (!report) throw new NotFoundException('Lost-and-found report not found');
    const myClaim =
      report.reporterId === viewer.id
        ? null
        : await this.claims.findOne({ where: { reportId: id, claimantId: viewer.id } });
    if (!canViewReport(report, viewer, myClaim !== null)) {
      throw new NotFoundException('Lost-and-found report not found');
    }
    const [response] = await this.withPhotos([report], viewer);
    return {
      ...response,
      isMine: report.reporterId === viewer.id,
      myClaim: myClaim ? this.claimResponse(myClaim) : null,
      /** True for the finder, a moderator on the report's campus and admins (canReviewClaims). */
      canReviewClaims: canReviewClaims(report, viewer),
    };
  }

  async report(userId: string, id: string, reason: string) {
    const campus = await this.getCampus(userId);
    const notice = await this.reports.findOne({
      where: { id, campus, status: LostFoundStatus.OPEN },
    });
    if (!notice) throw new NotFoundException('Open lost-and-found report not found');
    if (notice.reporterId === userId) {
      throw new BadRequestException('You cannot report your own notice');
    }

    await this.dataSource.transaction((manager) =>
      this.moderation.create(manager, userId, ReportTarget.LOST_FOUND, id, reason),
    );
    return { reported: true };
  }

  async matches(id: string, userId: string) {
    const viewer = await this.getViewer(userId);
    const { campus } = viewer;
    const report = await this.reports.findOne({ where: { id, campus, status: LostFoundStatus.OPEN } });
    if (!report) throw new NotFoundException('Open lost-and-found report not found');

    const oppositeType = report.type === LostFoundType.LOST
      ? LostFoundType.FOUND
      : LostFoundType.LOST;
    // Every open candidate is scored (project.md §7), not just the newest: an older report can be
    // the right one. Only the top MATCH_LIMIT are returned.
    const candidates = await this.reports.find({
      where: {
        campus,
        type: oppositeType,
        status: LostFoundStatus.OPEN,
      },
    });

    const eligible = candidates.filter((candidate) => candidate.id !== report.id && candidate.reporterId !== userId);
    const ranked = rankMatches(report, eligible, MATCH_LIMIT);
    // Matching a LOST report surfaces FOUND reports: their photos must stay hidden here too.
    const responses = await this.withPhotos(ranked.map((match) => match.candidate), viewer);
    return ranked.map(({ score, strong, reasons, breakdown }, i) => ({ report: responses[i], score, strong, reasons, breakdown }));
  }

  /**
   * Locks a report row for a claim decision. Every path that changes a report's claims or status
   * (submit, review, resolve) takes this lock first, so they run one at a time per report and
   * never leave a pending claim on a resolved report.
   */
  private lockReport(m: EntityManager, reportId: string) {
    return m.findOne(LostFoundReport, { where: { id: reportId }, lock: { mode: 'pessimistic_write' } });
  }

  /** Rejects every still-pending claim on a report. Call it under lockReport(). */
  private async rejectPendingClaims(m: EntityManager, reportId: string, reviewedAt: Date, reviewerNote: string) {
    const result = await m.update(
      LostFoundClaim,
      { reportId, status: LostFoundClaimStatus.PENDING },
      { status: LostFoundClaimStatus.REJECTED, reviewerNote, reviewedAt },
    );
    return result.affected ?? 0;
  }

  async submitClaim(reportId: string, userId: string, dto: CreateLostFoundClaimDto) {
    const campus = await this.getCampus(userId);
    try {
      const saved = await this.dataSource.transaction(async (m) => {
        // Waits for a review or resolve in progress, then sees the report's current status.
        const report = await this.lockReport(m, reportId);
        if (!report || report.campus !== campus || report.status !== LostFoundStatus.OPEN) {
          throw new NotFoundException('Open campus lost-and-found report not found');
        }
        if (report.type !== LostFoundType.FOUND) {
          throw new BadRequestException('Claims can only be submitted for found items');
        }
        if (report.reporterId === userId) {
          throw new BadRequestException('You cannot claim your own report');
        }
        const existing = await m.findOne(LostFoundClaim, { where: { reportId, claimantId: userId } });
        if (existing) throw new ConflictException('You have already submitted a claim for this item');

        return m.save(m.create(LostFoundClaim, {
          reportId,
          claimantId: userId,
          campus,
          proofDetails: dto.proofDetails.trim(),
          status: LostFoundClaimStatus.PENDING,
          reviewerNote: null,
          reviewedAt: null,
        }));
      });
      return this.claimResponse(saved, true);
    } catch (err) {
      // UQ_lost_found_claim_report_claimant is the last word on duplicates.
      if (isDuplicateEntry(err)) throw new ConflictException('You have already submitted a claim for this item');
      throw err;
    }
  }

  async listClaims(reportId: string, userId: string) {
    const viewer = await this.getViewer(userId);
    const report = await this.reports.findOne({ where: { id: reportId } });
    if (!report) throw new NotFoundException('Lost-and-found report not found');
    this.assertCanReviewClaims(report, viewer, 'Lost-and-found report not found');
    const claims = await this.claims.find({
      where: { reportId },
      order: { createdAt: 'DESC' },
    });
    return claims.map((claim) => this.claimResponse(claim, true));
  }

  /**
   * Approve or reject a claim: the finder, a moderator on the report's campus, or an admin
   * (canReviewClaims), never the claimant. Every review is audited as lost_found.claim_reviewed,
   * without the proof text.
   */
  async reviewClaim(claimId: string, userId: string, dto: ReviewLostFoundClaimDto) {
    const viewer = await this.getViewer(userId);
    const claim = await this.dataSource.transaction(async (m) => {
      const found = await m.findOne(LostFoundClaim, { where: { id: claimId } });
      if (!found) throw new NotFoundException('Claim not found');

      // Lock the report first (the same order as submitClaim and resolve), then re-read the claim
      // under that lock: a concurrent review of this report has committed or not started.
      const report = await this.lockReport(m, found.reportId);
      if (!report) throw new NotFoundException('Claim not found');
      this.assertCanReviewClaims(report, viewer, 'Claim not found');
      if (found.claimantId === viewer.id) throw new ForbiddenException('You cannot review your own claim');
      const current = await m.findOne(LostFoundClaim, { where: { id: claimId }, lock: { mode: 'pessimistic_write' } });
      if (!current || current.status !== LostFoundClaimStatus.PENDING) {
        throw new ConflictException('This claim has already been reviewed');
      }
      if (report.status !== LostFoundStatus.OPEN) {
        throw new ConflictException('This item is no longer open for claims');
      }

      const reviewedAt = new Date();
      current.status = dto.status;
      current.reviewerNote = dto.reviewerNote?.trim() || null;
      current.reviewedAt = reviewedAt;
      await m.update(
        LostFoundClaim,
        { id: current.id },
        { status: current.status, reviewerNote: current.reviewerNote, reviewedAt },
      );

      let autoRejected = 0;
      if (dto.status === LostFoundClaimStatus.APPROVED) {
        await m.update(LostFoundReport, { id: report.id }, { status: LostFoundStatus.RESOLVED, resolvedAt: reviewedAt });
        // Once ownership is verified, close any competing pending claims.
        autoRejected = await this.rejectPendingClaims(m, report.id, reviewedAt, 'Another claim was approved for this item.');
      }
      await this.audit.record(m, {
        actorId: viewer.id,
        action: 'lost_found.claim_reviewed',
        targetType: 'lost_found_claim',
        targetId: current.id,
        // Never the proof text or the reviewer note: both can identify the item's owner.
        metadata: {
          decision: dto.status,
          reportId: report.id,
          claimId: current.id,
          reviewerRole: report.reporterId === viewer.id ? 'finder' : viewer.role,
          autoRejected,
        },
      });
      return current;
    });
    return this.claimResponse(claim, true);
  }

  private claimResponse(claim: LostFoundClaim, includePrivateDetails = false) {
    return {
      id: claim.id,
      reportId: claim.reportId,
      status: claim.status,
      createdAt: claim.createdAt,
      reviewedAt: claim.reviewedAt,
      reviewerNote: claim.reviewerNote,
      ...(includePrivateDetails ? {
        claimantId: claim.claimantId,
        proofDetails: claim.proofDetails,
      } : {}),
    };
  }

  async resolve(id: string, userId: string) {
    const campus = await this.getCampus(userId);
    const report = await this.dataSource.transaction(async (m) => {
      const locked = await this.lockReport(m, id);
      if (!locked || locked.campus !== campus) throw new NotFoundException('Lost-and-found report not found');
      if (locked.reporterId !== userId) {
        throw new ForbiddenException('Only the person who created this report can resolve it');
      }
      if (locked.status !== LostFoundStatus.RESOLVED) {
        const resolvedAt = new Date();
        await m.update(LostFoundReport, { id: locked.id }, { status: LostFoundStatus.RESOLVED, resolvedAt });
        // A resolved report takes no more decisions, so no claim may stay pending on it.
        await this.rejectPendingClaims(m, locked.id, resolvedAt, 'The finder closed this report without approving this claim.');
        locked.status = LostFoundStatus.RESOLVED;
        locked.resolvedAt = resolvedAt;
      }
      return locked;
    });
    const photos = await this.photosFor([report.id]);
    return publicReport(report, photos.get(report.id) ?? [], true);
  }

  // ---------------- photos ----------------

  /** Locks the caller's own report. Someone else's report is reported as not found. */
  private async lockOwnReport(m: EntityManager, reportId: string, viewer: PhotoViewer) {
    const report = await m.findOne(LostFoundReport, {
      where: { id: reportId, campus: viewer.campus },
      lock: { mode: 'pessimistic_write' },
    });
    if (!report || report.reporterId !== viewer.id) {
      throw new NotFoundException('Lost-and-found report not found');
    }
    return report;
  }

  async addPhotos(reportId: string, userId: string, files: UploadedImageFile[]) {
    if (!files || files.length === 0) throw new BadRequestException('No files uploaded');
    const detected = files.map((file, i) => {
      const type = detectImageType(file.buffer);
      if (!type) throw new BadRequestException(`File #${i + 1} is not a supported image. Please use JPG, PNG or WebP.`);
      return type;
    });

    const viewer = await this.getViewer(userId);
    // Cheap ownership check first, so nobody can make the server re-encode images for a report that isn't theirs.
    const owned = await this.reports.findOne({ where: { id: reportId, campus: viewer.campus } });
    if (!owned || owned.reporterId !== viewer.id) throw new NotFoundException('Lost-and-found report not found');

    // Strip metadata before anything touches disk. Sequential to bound memory.
    const clean: SanitizedImage[] = [];
    for (let i = 0; i < files.length; i++) {
      clean.push(await sanitizeImage(files[i].buffer, detected[i], `File #${i + 1}`));
    }

    // 1) write the files, 2) insert the rows in one transaction, 3) delete the files if that fails.
    const savedKeys: string[] = [];
    try {
      for (const image of clean) savedKeys.push(await this.storage.save('lost-found', image.buffer, image.ext));

      const rows = await this.dataSource.transaction(async (m) => {
        // The lock serialises concurrent uploads, which keeps the photo cap exact.
        const report = await this.lockOwnReport(m, reportId, viewer);
        if (report.status !== LostFoundStatus.OPEN) {
          throw new ConflictException('Photos can only be added to open reports');
        }
        const existing = await m.find(LostFoundPhoto, { where: { reportId } });
        if (existing.length + clean.length > MAX_PHOTOS_PER_REPORT) {
          throw new ConflictException(`A report can have at most ${MAX_PHOTOS_PER_REPORT} photos`);
        }
        const nextOrder = existing.length ? Math.max(...existing.map((e) => e.sortOrder)) + 1 : 0;
        return m.save(
          clean.map((image, i) =>
            m.create(LostFoundPhoto, {
              reportId,
              storageKey: savedKeys[i],
              mimeType: image.mime,
              sizeBytes: image.buffer.length,
              sortOrder: nextOrder + i,
            }),
          ),
        );
      });
      return rows.map((row) => ({ id: row.id, url: photoUrl(reportId, row.id) }));
    } catch (err) {
      await Promise.all(savedKeys.map((key) => this.storage.remove('lost-found', key)));
      throw err;
    }
  }

  async removePhoto(reportId: string, photoId: string, userId: string) {
    const viewer = await this.getViewer(userId);
    const key = await this.dataSource.transaction(async (m) => {
      await this.lockOwnReport(m, reportId, viewer);
      const photo = await m.findOne(LostFoundPhoto, { where: { id: photoId, reportId } });
      if (!photo) throw new NotFoundException('Photo not found');
      await m.delete(LostFoundPhoto, { id: photo.id });
      return photo.storageKey;
    });
    // After commit: a rolled-back delete must never lose the file.
    await this.storage.remove('lost-found', key);
    return { deleted: true };
  }

  /**
   * Resolves a photo for the access-checked endpoint. Anything the viewer may not see is a 404,
   * so the response does not reveal whether a hidden report has photos.
   */
  async photoFile(reportId: string, photoId: string, userId: string): Promise<{ path: string; mime: string }> {
    const viewer = await this.getViewer(userId);
    const report = await this.reports.findOne({ where: { id: reportId } });
    if (!report || !canViewPhotos(report, viewer)) throw new NotFoundException('Photo not found');
    const photo = await this.photos.findOne({ where: { id: photoId, reportId } });
    const path = photo ? this.storage.pathFor('lost-found', photo.storageKey) : null;
    if (!photo || !path) {
      if (photo) this.logger.error(`Photo ${photo.id} has an invalid storage key`);
      throw new NotFoundException('Photo not found');
    }
    return { path, mime: photo.mimeType };
  }
}
