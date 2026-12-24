import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { ImportsController } from './imports.controller';
import { ImportsService } from './imports.service';
import { ControlBookImportPreviewService } from './control-book-import-preview.service';
import { HistoricalBookImportService } from './historical-book-import.service';
import { CurrentPortfolioService } from './current-portfolio.service';

@Module({
  imports: [AuditModule],
  controllers: [ImportsController],
  providers: [ImportsService, ControlBookImportPreviewService, HistoricalBookImportService, CurrentPortfolioService],
})
export class ImportsModule {}
