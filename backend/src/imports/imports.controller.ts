import {
  Controller,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AuthUser } from '../common/auth.types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { ACCESS_ROLES } from '../common/permissions';
import { ImportsService } from './imports.service';
import { ControlBookImportPreviewService } from './control-book-import-preview.service';

@Controller('imports')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ImportsController {
  constructor(
    private readonly importsService: ImportsService,
    private readonly controlBookPreview: ControlBookImportPreviewService,
  ) {}

  @Post('clients')
  @Roles(...ACCESS_ROLES.ADMIN_ONLY)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  importClients(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: AuthUser,
    @Query('idEmpresa') idEmpresa?: string,
    @Query('reviewId') reviewId?: string,
  ) {
    return this.importsService.importClients(file, user, idEmpresa ? Number(idEmpresa) : undefined, reviewId);
  }

  @Post('control-book/preview')
  @Roles(...ACCESS_ROLES.ADMIN_ONLY)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 15 * 1024 * 1024 } }))
  previewControlBook(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: AuthUser,
    @Query('idEmpresa') idEmpresa?: string,
    @Query('sheet') sheet?: string,
    @Query('review') review?: string,
  ) {
    if (review === 'clients') return this.importsService.previewClients(file, user, idEmpresa ? Number(idEmpresa) : undefined, sheet);
    return this.controlBookPreview.preview(file, user, idEmpresa ? Number(idEmpresa) : undefined, sheet);
  }
}
