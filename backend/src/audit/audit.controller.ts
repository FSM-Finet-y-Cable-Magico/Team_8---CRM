import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuditService } from './audit.service';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { ACCESS_ROLES } from '../common/permissions';

@Controller('audit')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Get()
  @Roles(...ACCESS_ROLES.ADMIN_ONLY)
  async list(@Query('limit') limit?: string, @Query('search') search = '', @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string, @Query('offset') offset?: string) {
    if ([dateFrom, dateTo].some(value => value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      Number.isNaN(Date.parse(value)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value))
      || (dateFrom && dateTo && dateFrom > dateTo)) throw new BadRequestException('Período inválido');
    const take = limit === undefined ? 100 : Number(limit);
    const skip = offset === undefined ? 0 : Number(offset);
    if (!Number.isSafeInteger(take) || take < 1 || take > 200 || !Number.isSafeInteger(skip) || skip < 0 || search.length > 120)
      throw new BadRequestException('Filtros de auditoría inválidos');
    const [rows, total] = await Promise.all([
      this.auditService.list(take, search.trim(), dateFrom, dateTo, skip),
      this.auditService.count(search.trim(), dateFrom, dateTo),
    ]);
    return { rows, total };
  }
}
