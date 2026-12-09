import { EntityManager } from 'typeorm';
import { BorrowStatus } from './entities/borrow-request.entity.js';
import { LoanEvent, LoanEventType } from './entities/loan-event.entity.js';
import { revokeOpenHandoverTokens, TERMINAL_STATUSES } from './loan-handover-tokens.js';

export interface LoanEventInput {
  borrowRequestId: string;
  resourceId: string;
  actorId: string | null;
  eventType: LoanEventType;
  fromStatus: BorrowStatus | null;
  toStatus: BorrowStatus;
  note?: string;
}

/**
 * Always pass the SAME EntityManager as the state change, so the status update and its
 * event commit or roll back together.
 *
 * Every status change records an event here (project.md §5.1), so this is also where a loan that
 * reaches a terminal status has its open QR handover tokens revoked, in the same transaction.
 */
export async function recordLoanEvent(manager: EntityManager, input: LoanEventInput) {
  const repo = manager.getRepository(LoanEvent);
  await repo.save(repo.create({ ...input, note: input.note ?? null }));
  if (TERMINAL_STATUSES.includes(input.toStatus)) {
    await revokeOpenHandoverTokens(manager, input.borrowRequestId, new Date());
  }
}