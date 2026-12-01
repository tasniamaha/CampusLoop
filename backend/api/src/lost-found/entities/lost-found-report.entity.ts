import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum LostFoundType {
  LOST = 'lost',
  FOUND = 'found',
}

export enum LostFoundStatus {
  OPEN = 'open',
  RESOLVED = 'resolved',
}

@Entity('lost_found_reports')
@Index('IDX_lost_found_campus_status_type', ['campus', 'status', 'type'])
@Index('IDX_lost_found_campus_category', ['campus', 'category'])
@Index('IDX_lost_found_reporter_created', ['reporterId', 'createdAt'])
export class LostFoundReport {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 36 })
  reporterId!: string;

  // Snapshot the campus at report creation so matching/listing remains scoped.
  @Column({ type: 'varchar', length: 100 })
  campus!: string;

  @Column({ type: 'enum', enum: LostFoundType })
  type!: LostFoundType;

  @Column({ type: 'varchar', length: 150 })
  title!: string;

  @Column({ type: 'text' })
  description!: string;

  /** One of LOST_FOUND_CATEGORIES (CHK_lost_found_category). */
  @Column({ type: 'varchar', length: 30 })
  category!: string;

  /**
   * The free-text category a report had before the fixed list (migration 1793900000000), or null
   * for reports created since. Never returned by the API and not loaded by default.
   */
  @Column({ type: 'varchar', length: 80, nullable: true, select: false })
  legacyCategory!: string | null;

  @Column({ type: 'varchar', length: 180 })
  location!: string;

  /** The day the item was lost or found, or the start of the time window. */
  @Column({ type: 'date' })
  itemDate!: string;

  /** The end of the time window, or null for a single day. */
  @Column({ type: 'date', nullable: true })
  itemDateTo!: string | null;

  /** One of LOST_FOUND_COLORS, or null when not given. */
  @Column({ type: 'varchar', length: 30, nullable: true })
  color!: string | null;

  @Column({ type: 'varchar', length: 60, nullable: true })
  brand!: string | null;

  /**
   * @deprecated Retirement phase 1: no longer written; existing values are returned only under
   * canViewPhotos. A later migration drops the column. Use LostFoundPhoto instead.
   */
  @Column({ type: 'varchar', length: 500, nullable: true })
  imageUrl!: string | null;

  @Column({ type: 'enum', enum: LostFoundStatus, default: LostFoundStatus.OPEN })
  status!: LostFoundStatus;

  @Column({ type: 'datetime', precision: 6, nullable: true })
  resolvedAt!: Date | null;

  @CreateDateColumn({ type: 'datetime', precision: 6 })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'datetime', precision: 6 })
  updatedAt!: Date;
}
