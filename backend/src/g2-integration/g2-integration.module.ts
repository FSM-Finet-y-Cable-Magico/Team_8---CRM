import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { BillingModule } from '../billing/billing.module';
import { IntegrationAuthModule } from '../integration-auth/integration-auth.module';
import { TaxDocumentIssuanceModule } from '../tax-document-issuance/tax-document-issuance.module';
import { WebpayEventsController } from './webpay-events.controller';
import { G2IntegrationController } from './g2-integration.controller';
import { G2IntegrationService } from './g2-integration.service';

@Module({
  imports: [AuditModule, BillingModule, IntegrationAuthModule, TaxDocumentIssuanceModule],
  controllers: [G2IntegrationController, WebpayEventsController],
  providers: [G2IntegrationService],
})
export class G2IntegrationModule {}
