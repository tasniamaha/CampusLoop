import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * QR handover tokens (project.md INV-3): unpredictable, expiring, single-use, bound to one loan,
 * one action (pickup or return) and its participants. Only the SHA-256 hash of a token is stored.
 *
 * - tokenHash is unique; the raw token is never stored.
 * - issuedById is the participant who showed the QR; redeemerId the only one who may scan it.
 * - usedAt marks the one redemption; revokedAt a token replaced by a newer one or left open when
 *   the loan reached a terminal status. Rows are kept until the "Data retention" decision.
 * - Foreign keys are ON DELETE RESTRICT, as on borrow_requests and loan_events: loan history and
 *   its participants are never deleted from under it.
 */
export class CreateLoanHandoverTokens1794000000000 implements MigrationInterface {
  name = 'CreateLoanHandoverTokens1794000000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE \`loan_handover_tokens\` (
        \`id\` varchar(36) NOT NULL,
        \`borrowRequestId\` varchar(36) NOT NULL,
        \`purpose\` enum('pickup','return') NOT NULL,
        \`tokenHash\` char(64) NOT NULL,
        \`issuedById\` varchar(36) NOT NULL,
        \`redeemerId\` varchar(36) NOT NULL,
        \`expiresAt\` datetime(6) NOT NULL,
        \`usedAt\` datetime(6) NULL,
        \`revokedAt\` datetime(6) NULL,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`UQ_loan_handover_tokens_hash\` (\`tokenHash\`),
        INDEX \`IDX_loan_handover_tokens_request_purpose\` (\`borrowRequestId\`, \`purpose\`),
        CONSTRAINT \`FK_loan_handover_tokens_request\` FOREIGN KEY (\`borrowRequestId\`) REFERENCES \`borrow_requests\`(\`id\`) ON DELETE RESTRICT,
        CONSTRAINT \`FK_loan_handover_tokens_issuer\` FOREIGN KEY (\`issuedById\`) REFERENCES \`users\`(\`id\`) ON DELETE RESTRICT,
        CONSTRAINT \`FK_loan_handover_tokens_redeemer\` FOREIGN KEY (\`redeemerId\`) REFERENCES \`users\`(\`id\`) ON DELETE RESTRICT
      )
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE `loan_handover_tokens`');
  }
}
