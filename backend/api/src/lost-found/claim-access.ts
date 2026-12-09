import { UserRole } from '../users/entities/user.entity.js';
import type { PhotoViewer } from './photo-access.js';

export interface ClaimSubject {
  reporterId: string;
  campus: string;
}

/**
 * Who may see a report's claims, with their private proof, and approve or reject them.
 * project.md §3 and §4.4: "the finder or a moderator validates".
 *
 * - The finder (the report's creator): always.
 * - Admins: on any campus (as for moderation reports).
 * - Moderators: on the report's campus.
 *
 * Nobody may review their own claim; the service checks that separately.
 */
export function canReviewClaims(report: ClaimSubject, viewer: PhotoViewer): boolean {
  if (report.reporterId === viewer.id) return true;
  if (viewer.role === UserRole.ADMIN) return true;
  return viewer.role === UserRole.MODERATOR && report.campus === viewer.campus;
}

/**
 * The status to answer with when canReviewClaims is false: a report on another campus is not
 * revealed (404); a same-campus student who is not the finder gets 403, as before.
 */
export function claimDenial(report: ClaimSubject, viewer: PhotoViewer): 'not-found' | 'forbidden' {
  return report.campus === viewer.campus ? 'forbidden' : 'not-found';
}
