import 'dotenv/config';
import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity.js';
import { Resource } from '../resources/entities/resource.entity.js';
import { BorrowRequest } from '../borrow-requests/entities/borrow-request.entity.js';
import { ResourceCategory } from '../resources/entities/resource-category.entity.js';
import { ResourceImage } from '../resources/entities/resource-image.entity.js';
import { ResourceFavorite } from '../resources/entities/resource-favorite.entity.js';
import { LoanEvent } from '../borrow-requests/entities/loan-event.entity.js';
import { VerificationToken } from '../verification/entities/verification-token.entity.js';
import { AuditLog } from '../audit/entities/audit-log.entity.js';
import { LostFoundReport } from '../lost-found/entities/lost-found-report.entity.js';
import { LostFoundPhoto } from '../lost-found/entities/lost-found-photo.entity.js';
import { StudyGroup } from '../study-groups/entities/study-group.entity.js';
import { StudyGroupMember } from '../study-groups/entities/study-group-member.entity.js';
import { Notification } from '../notifications/entities/notification.entity.js';
import { Review } from '../reviews/entities/review.entity.js';
import { Report } from '../reports/entities/report.entity.js';
import { RefreshToken } from '../auth/entities/refresh-token.entity.js';
import { LoanHandoverToken } from '../borrow-requests/entities/loan-handover-token.entity.js';
// entities: [User, Resource, BorrowRequest, ResourceCategory, ResourceImage, ResourceFavorite, LoanEvent, VerificationToken],
export default new DataSource({
  type: 'mariadb',
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 3306),
  username: process.env.DB_USERNAME,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_DATABASE,
  timezone: 'Z',
  entities: [User, Resource, BorrowRequest, ResourceCategory, ResourceImage, ResourceFavorite,LoanEvent, VerificationToken,AuditLog,LostFoundReport,LostFoundPhoto,StudyGroup,StudyGroupMember,Notification,Review,Report,RefreshToken,LoanHandoverToken],
  migrations: ['src/database/migrations/*.ts'],
  synchronize: false,
});