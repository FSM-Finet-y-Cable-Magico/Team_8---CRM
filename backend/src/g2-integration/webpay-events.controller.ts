import { Body, Controller, HttpCode, Inject, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';
import { IntegrationApiKeyGuard } from '../integration-auth/integration-api-key.guard';
import { IntegrationCompanyScope, IntegrationGroups } from '../integration-auth/integration-auth.types';
import { PrismaService } from '../prisma/prisma.service';
import { TAX_DOCUMENT_ISSUER, TaxDocumentIssuer } from '../tax-document-issuance/tax-document-issuer.types';
import { receiveWebpayEvent, WebpayEventDto } from './webpay-events';

@Controller('integrations/g2')
@UseGuards(IntegrationApiKeyGuard)
@IntegrationGroups('G2')
export class WebpayEventsController {
  constructor(private readonly prisma: PrismaService,
    @Inject(TAX_DOCUMENT_ISSUER) private readonly issuer: TaxDocumentIssuer) {}

  @Post('payments/:id/events')
  @HttpCode(200)
  @IntegrationCompanyScope('body')
  receive(@Param('id', ParseIntPipe) id: number, @Body() event: WebpayEventDto) {
    return receiveWebpayEvent(this.prisma, this.issuer, id, event);
  }
}
