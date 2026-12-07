import { Module, forwardRef } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { StorageModule } from '../storage/storage.module';
import { StaffModule } from '../staff/staff.module';
import { PrivateFilesModule } from '../private-files/private-files.module';
import { SupportChatService } from './support-chat.service';
import { SupportVisitorService } from './support-visitor.service';
import { SupportChatGateway } from './support-chat.gateway';
import { SupportChatRetentionService } from './support-chat-retention.service';
import { SupportChatPublicController } from './support-chat-public.controller';
import { SupportChatAdminController } from './support-chat-admin.controller';
import { SupportChatFilesController } from './support-chat-files.controller';
import { SupportActorGuard } from '../../common/guards/support-actor.guard';

@Module({
  imports: [
    PrismaModule,
    StorageModule,
    StaffModule,
    PrivateFilesModule,
    forwardRef(() => AuthModule),
  ],
  controllers: [
    SupportChatPublicController,
    SupportChatAdminController,
    SupportChatFilesController,
  ],
  providers: [
    SupportChatService,
    SupportVisitorService,
    SupportChatGateway,
    SupportChatRetentionService,
    SupportActorGuard,
  ],
  exports: [SupportChatService, SupportVisitorService],
})
export class SupportChatModule {}
