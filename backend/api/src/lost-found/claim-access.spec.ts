import { describe, expect, it } from 'vitest';
import { UserRole } from '../users/entities/user.entity.js';
import { canReviewClaims, claimDenial } from './claim-access.js';

const report = { reporterId: 'finder', campus: 'north' };
const viewer = (id: string, role: UserRole, campus = 'north') => ({ id, role, campus });

describe('canReviewClaims', () => {
  it.each([
    ['the finder', viewer('finder', UserRole.STUDENT), true],
    ['a moderator on the report campus', viewer('mod', UserRole.MODERATOR), true],
    ['a moderator on another campus', viewer('mod2', UserRole.MODERATOR, 'south'), false],
    ['an admin on another campus', viewer('admin', UserRole.ADMIN, 'south'), true],
    ['another student on the campus', viewer('student', UserRole.STUDENT), false],
    ['a student on another campus', viewer('student2', UserRole.STUDENT, 'south'), false],
  ])('%s: %s', (_label, who, expected) => {
    expect(canReviewClaims(report, who)).toBe(expected);
  });
});

describe('claimDenial', () => {
  it('hides reports on another campus and forbids same-campus students', () => {
    expect(claimDenial(report, viewer('mod2', UserRole.MODERATOR, 'south'))).toBe('not-found');
    expect(claimDenial(report, viewer('student', UserRole.STUDENT))).toBe('forbidden');
  });
});
