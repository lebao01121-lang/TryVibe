import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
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
  type JwtAccessPayload,
  type Role,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import { redactBffLayer5Fields } from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import {
  CurrentUser,
  RequireAnyPermission,
  RequirePermissions,
} from '../security/auth-types';
import {
  AdminPortalGuard,
  CsrfOriginGuard,
  JwtAuthGuard,
} from '../security/guards';
import { SupplierOnboardingService } from './supplier-onboarding.service';

@Controller('api/v1/admin/procurement')
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class SupplierOnboardingController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(SupplierOnboardingService)
    private readonly onboarding: SupplierOnboardingService,
  ) {}

  private sendRedactedJson<T>(
    res: Response,
    statusCode: number,
    data: T,
    correlationId: string,
    roles: readonly Role[],
  ): void {
    const envelope = createApiResponse(data, {
      correlationId,
      service: this.config.serviceName,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(statusCode).json(redactBffLayer5Fields(envelope, roles));
  }

  private resolveClientIp(req: Request): string | undefined {
    return extractTrustedClientIp(req, this.config.trustProxyCidrs ?? []);
  }

  @Get('suppliers/:supId/portal-token')
  @RequireAnyPermission(
    Permission.INVENTORY_STOCK_READ,
    Permission.INVENTORY_PO_READ,
    Permission.INVENTORY_PO_CREATE,
  )
  async getSupplierPortalToken(
    @Param('supId') supId: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.onboarding.getSupplierPortalToken(
      supId,
      user,
      correlationId,
    );
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('suppliers/:supId/portal-token')
  @UseGuards(CsrfOriginGuard)
  @RequireAnyPermission(
    Permission.INVENTORY_PO_CREATE,
    Permission.INVENTORY_PO_APPROVE,
  )
  async issueSupplierPortalToken(
    @Param('supId') supId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const data = await this.onboarding.issueSupplierPortalToken(
      supId,
      body,
      user,
      correlationId,
      this.resolveClientIp(req),
    );
    this.sendRedactedJson(
      res,
      HttpStatus.CREATED,
      data,
      correlationId,
      user.roles,
    );
  }

  @Delete('suppliers/:supId/portal-token')
  @UseGuards(CsrfOriginGuard)
  @RequireAnyPermission(
    Permission.INVENTORY_PO_CREATE,
    Permission.INVENTORY_PO_APPROVE,
  )
  async revokeSupplierPortalToken(
    @Param('supId') supId: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const data = await this.onboarding.revokeSupplierPortalToken(
      supId,
      query,
      user,
      correlationId,
      this.resolveClientIp(req),
    );
    this.sendRedactedJson(res, HttpStatus.OK, data, correlationId, user.roles);
  }

  @Get('proposals')
  @RequireAnyPermission(
    Permission.INVENTORY_STOCK_READ,
    Permission.INVENTORY_PO_READ,
    Permission.INVENTORY_PO_CREATE,
  )
  async listProposals(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.onboarding.listProposals(
      query,
      user,
      correlationId,
    );
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(payload, user.roles),
    );
  }

  @Post('proposals')
  @UseGuards(CsrfOriginGuard)
  @RequireAnyPermission(
    Permission.INVENTORY_PO_CREATE,
    Permission.INVENTORY_PO_APPROVE,
  )
  async createProposal(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const data = await this.onboarding.createAdminProposal(
      body,
      user,
      correlationId,
      this.resolveClientIp(req),
    );
    this.sendRedactedJson(
      res,
      HttpStatus.CREATED,
      data,
      correlationId,
      user.roles,
    );
  }

  @Post('proposals/:id/approve')
  @HttpCode(HttpStatus.OK)
  @UseGuards(CsrfOriginGuard)
  @RequirePermissions(Permission.INVENTORY_PO_APPROVE)
  @RequireAnyPermission(
    Permission.CATALOG_PRODUCT_WRITE,
    Permission.PROCUREMENT_INBOUND_MANAGE,
  )
  async approveProposal(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const data = await this.onboarding.approveProposal(
      id,
      body,
      user,
      correlationId,
      this.resolveClientIp(req),
    );
    this.sendRedactedJson(res, HttpStatus.OK, data, correlationId, user.roles);
  }

  @Post('proposals/:id/reject')
  @HttpCode(HttpStatus.OK)
  @UseGuards(CsrfOriginGuard)
  @RequireAnyPermission(
    Permission.INVENTORY_PO_CREATE,
    Permission.INVENTORY_PO_APPROVE,
  )
  async rejectProposal(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const data = await this.onboarding.rejectProposal(
      id,
      body,
      user,
      correlationId,
      this.resolveClientIp(req),
    );
    this.sendRedactedJson(res, HttpStatus.OK, data, correlationId, user.roles);
  }

  @Delete('proposals/:id')
  @UseGuards(CsrfOriginGuard)
  @RequireAnyPermission(
    Permission.INVENTORY_PO_CREATE,
    Permission.INVENTORY_PO_APPROVE,
  )
  async deleteProposal(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const data = await this.onboarding.deleteProposal(
      id,
      user,
      correlationId,
      this.resolveClientIp(req),
    );
    this.sendRedactedJson(res, HttpStatus.OK, data, correlationId, user.roles);
  }
}
