import { IsNull, MoreThan, type EntityManager } from 'typeorm';
import { newOpaqueToken, sha256 } from '../verification/token.util.js';
import { BorrowStatus } from './entities/borrow-request.entity.js';
import { HandoverPurpose, LoanHandoverToken } from './entities/loan-handover-token.entity.js';

// QR handover tokens, project.md INV-3: unpredictable (32 random bytes), expiring, single-use, and
// bound to one loan, one action and its participants. Only sha256(token) is stored. The raw token
// is returned once to the issuer and must never be logged, audited or put in an error message.

export const HANDOVER_TOKEN_TTL_SECONDS = 300;

/** The exact shape of newOpaqueToken(): 32 bytes as base64url, no padding. */
export const HANDOVER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The one answer to every failed redeem, so a caller never learns which check failed. */
export const HANDOVER_REJECTED = 'QR code is invalid, expired or already used';

/** A loan in one of these never transitions again, so its open tokens are revoked. */
export const TERMINAL_STATUSES: readonly BorrowStatus[] = [
  BorrowStatus.RETURNED, BorrowStatus.REJECTED, BorrowStatus.CANCELLED, BorrowStatus.EXPIRED,
];

/**
 * Revokes a loan's unused, unrevoked tokens (of one purpose, or all). Run it in the transaction
 * that holds the loan's row lock.
 */
export async function revokeOpenHandoverTokens(
  manager: EntityManager,
  borrowRequestId: string,
  now: Date,
  purpose?: HandoverPurpose,
): Promise<number> {
  const result = await manager.update(
    LoanHandoverToken,
    { borrowRequestId, usedAt: IsNull(), revokedAt: IsNull(), ...(purpose ? { purpose } : {}) },
    { revokedAt: now },
  );
  return result.affected ?? 0;
}

/**
 * Issues a token and stores only its hash. Older open tokens for the same loan and purpose are
 * revoked first, so only the newest QR works. Call it under the loan's row lock.
 */
export async function issueHandoverToken(
  manager: EntityManager,
  input: { borrowRequestId: string; purpose: HandoverPurpose; issuedById: string; redeemerId: string },
  now = new Date(),
): Promise<{ token: string; expiresInSeconds: number; purpose: HandoverPurpose }> {
  await revokeOpenHandoverTokens(manager, input.borrowRequestId, now, input.purpose);
  const token = newOpaqueToken();
  await manager.insert(LoanHandoverToken, {
    ...input,
    tokenHash: sha256(token),
    expiresAt: new Date(now.getTime() + HANDOVER_TOKEN_TTL_SECONDS * 1000),
    usedAt: null,
    revokedAt: null,
  });
  return { token, expiresInSeconds: HANDOVER_TOKEN_TTL_SECONDS, purpose: input.purpose };
}

/**
 * Marks a token used, in one conditional update: it must match the loan, the action, the issuer
 * and the redeemer, and be unused, unrevoked and unexpired. True only for the one caller whose
 * update changed the row, so a replay or a concurrent duplicate gets false. Run it in the same
 * transaction as the status change it authorises.
 */
export async function consumeHandoverToken(
  manager: EntityManager,
  input: { token: string; borrowRequestId: string; purpose: HandoverPurpose; issuedById: string; redeemerId: string },
  now = new Date(),
): Promise<boolean> {
  const result = await manager.update(
    LoanHandoverToken,
    {
      tokenHash: sha256(input.token),
      borrowRequestId: input.borrowRequestId,
      purpose: input.purpose,
      issuedById: input.issuedById,
      redeemerId: input.redeemerId,
      usedAt: IsNull(),
      revokedAt: IsNull(),
      expiresAt: MoreThan(now),
    },
    { usedAt: now },
  );
  return result.affected === 1;
}
