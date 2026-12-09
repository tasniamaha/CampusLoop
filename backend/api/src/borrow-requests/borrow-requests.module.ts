import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BorrowRequest } from './entities/borrow-request.entity.js';
import { Resource } from '../resources/entities/resource.entity.js';
import { BorrowRequestsService } from './borrow-requests.service.js';
import { BorrowExpiryService } from './borrow-expiry.service.js';
import { BorrowRequestsController } from './borrow-requests.controller.js';
import { LoanEvent } from './entities/loan-event.entity.js';
import { LoanHandoverToken } from './entities/loan-handover-token.entity.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { AuthModule } from '../auth/auth.module.js';
@Module({
  imports: [forwardRef(() => NotificationsModule), AuthModule,TypeOrmModule.forFeature([BorrowRequest, Resource, LoanEvent, LoanHandoverToken])],
  controllers: [BorrowRequestsController],
  providers: [BorrowRequestsService, BorrowExpiryService],
  exports: [BorrowExpiryService],
})
export class BorrowRequestsModule {}