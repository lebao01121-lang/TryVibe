import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  createApiResponse,
  extractTrustedClientIp,
  Permission,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { redactBffLayer5Fields } from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { CurrentUser } from '../security/auth-types';
import {
  AdminPortalGuard,
  CsrfOriginGuard,
  JwtAuthGuard,
} from '../security/guards';
import { AdminFinancialReportsService } from './admin-financial-reports.service';

const REVENUE_ALLOWED_ROLES: ReadonlySet<Role> = new Set([
  Role.SUPER_ADMIN,
  Role.WAREHOUSE_MANAGER,
  Role.ORDER_STAFF,
  Role.CATALOG_AI_OPERATOR,
]);

const INBOUND_ALLOWED_ROLES: ReadonlySet<Role> = new Set([
  Role.SUPER_ADMIN,
  Role.WAREHOUSE_MANAGER,
]);

const CASHFLOW_ALLOWED_ROLES: ReadonlySet<Role> = new Set([
  Role.SUPER_ADMIN,
  Role.ORDER_STAFF,
  Role.WAREHOUSE_MANAGER,
]);

@Controller(['api/v1/admin/reports', 'bff/v1/admin/reports'])
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminFinancialReportsController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(AdminFinancialReportsService)
    private readonly reports: AdminFinancialReportsService,
  ) {}

  private assertRevenueAccess(user: JwtAccessPayload): void {
    if (!user.roles.some((role) => REVENUE_ALLOWED_ROLES.has(role))) {
      throw new ForbiddenException(
        'Tài khoản không có quyền truy cập báo cáo doanh thu.',
      );
    }
  }

  private hasDynamicPermission(user: JwtAccessPayload, permission: Permission): boolean {
    return (
      user.roles.includes(Role.SUPER_ADMIN) ||
      (Array.isArray(user.permissions) && user.permissions.includes(permission))
    );
  }

  private assertInboundAccess(user: JwtAccessPayload): void {
    const hasRole = user.roles.some((role) => INBOUND_ALLOWED_ROLES.has(role));
    if (!hasRole || !this.hasDynamicPermission(user, Permission.INVENTORY_PO_READ)) {
      throw new ForbiddenException(
        'Chỉ Quản trị cao nhất hoặc Quản lý kho mới có quyền xem biểu đồ nhập hàng và giá vốn.',
      );
    }
  }

  private assertCashflowReadAccess(user: JwtAccessPayload): void {
    const hasRole = user.roles.some((role) => CASHFLOW_ALLOWED_ROLES.has(role));
    const hasPerm =
      this.hasDynamicPermission(user, Permission.ORDER_READ) ||
      this.hasDynamicPermission(user, Permission.EINVOICE_READ) ||
      this.hasDynamicPermission(user, Permission.ORDER_REFUND_APPROVE);
    if (!hasRole || !hasPerm) {
      throw new ForbiddenException(
        'Tài khoản không có quyền truy cập sổ quỹ thu chi.',
      );
    }
  }

  private assertCashflowMutateAccess(user: JwtAccessPayload): void {
    const allowed = this.hasDynamicPermission(user, Permission.ORDER_REFUND_APPROVE);
    if (!allowed) {
      throw new ForbiddenException(
        'Tài khoản không có quyền lập hoặc xóa phiếu thu chi sổ quỹ.',
      );
    }
  }

  private sendJson<T>(
    res: Response,
    statusCode: number,
    data: T,
    correlationId: string,
    roles: readonly Role[],
  ): void {
    const envelope = {
      ...createApiResponse(data, {
        correlationId,
        service: this.config.serviceName,
      }),
      status: 'ok' as const,
    };
    res.setHeader('Cache-Control', 'no-store');
    res.status(statusCode).json(redactBffLayer5Fields(envelope, roles));
  }

  @Get('revenue-timeline')
  async getRevenueTimeline(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    this.assertRevenueAccess(user);
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const data = await this.reports.getRevenueTimeline(
      query,
      user,
      correlationId,
    );
    this.sendJson(res, HttpStatus.OK, data, correlationId, user.roles);
  }

  @Get('platform-product-revenue')
  async getPlatformProductRevenue(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    this.assertRevenueAccess(user);
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const data = await this.reports.getPlatformProductRevenue(
      query,
      user,
      correlationId,
    );
    this.sendJson(res, HttpStatus.OK, data, correlationId, user.roles);
  }

  @Get('inbound-timeline')
  async getInboundTimeline(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    this.assertInboundAccess(user);
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const data = await this.reports.getInboundTimeline(
      query,
      user,
      correlationId,
    );
    this.sendJson(res, HttpStatus.OK, data, correlationId, user.roles);
  }

  @Get('cashflow-ledger')
  async getCashflowLedger(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    this.assertCashflowReadAccess(user);
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const data = await this.reports.getCashflowLedger(
      query,
      user,
      correlationId,
    );
    this.sendJson(res, HttpStatus.OK, data, correlationId, user.roles);
  }

  @Post('cashflow-vouchers')
  @UseGuards(CsrfOriginGuard)
  async createCashflowVoucher(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    this.assertCashflowMutateAccess(user);
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const ipAddress = extractTrustedClientIp(
      req,
      this.config.trustProxyCidrs ?? [],
    );
    const data = await this.reports.createCashflowVoucher(
      body,
      user,
      correlationId,
      ipAddress,
    );
    this.sendJson(res, HttpStatus.CREATED, data, correlationId, user.roles);
  }

  @Delete('cashflow-vouchers/:id')
  @UseGuards(CsrfOriginGuard)
  async deleteCashflowVoucher(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    this.assertCashflowMutateAccess(user);
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const ipAddress = extractTrustedClientIp(
      req,
      this.config.trustProxyCidrs ?? [],
    );
    const data = await this.reports.deleteCashflowVoucher(
      id,
      user,
      correlationId,
      ipAddress,
    );
    this.sendJson(res, HttpStatus.OK, data, correlationId, user.roles);
  }
}
