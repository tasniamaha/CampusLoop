import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export enum HandoverPurpose {
  PICKUP = 'pickup',
  RETURN = 'return',
}

/**
 * One row per issued QR handover token (project.md INV-3). Only the SHA-256 hash is stored.
 * Created by migration 1794000000000; see loan-handover-tokens.ts for issue and redeem.
 */
@Entity('loan_handover_tokens')
@Index('UQ_loan_handover_tokens_hash', ['tokenHash'], { unique: true })
@Index('IDX_loan_handover_tokens_request_purpose', ['borrowRequestId', 'purpose'])
export class LoanHandoverToken {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 36 })
  borrowRequestId!: string;

  @Column({ type: 'enum', enum: HandoverPurpose })
  purpose!: HandoverPurpose;

  @Column({ type: 'char', length: 64 })
  tokenHash!: string;

  /** The participant who showed the QR. */
  @Column({ type: 'varchar', length: 36 })
  issuedById!: string;

  /** The only participant who may scan it. */
  @Column({ type: 'varchar', length: 36 })
  redeemerId!: string;

  @Column({ type: 'datetime', precision: 6 })
  expiresAt!: Date;

  @Column({ type: 'datetime', precision: 6, nullable: true })
  usedAt!: Date | null;

  @Column({ type: 'datetime', precision: 6, nullable: true })
  revokedAt!: Date | null;

  @CreateDateColumn({ type: 'datetime', precision: 6 })
  createdAt!: Date;
}
