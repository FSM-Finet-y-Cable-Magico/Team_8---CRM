import { Module } from '@nestjs/common';
import { MailModule } from '../mail/mail.module';
import { PublicUserAccessController, UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  imports: [MailModule],
  controllers: [UsersController, PublicUserAccessController],
  providers: [UsersService],
})
export class UsersModule {}
