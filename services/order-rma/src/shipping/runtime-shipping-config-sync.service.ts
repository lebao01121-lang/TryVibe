import {
  HttpStatus,
  Inject,
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  AgencySettingGroup,
  DecryptedAgencyRuntimeSnapshotSchema,
  ErrorCode,
  ShippingWarehouseRuntimeConfigSchema,
  TestAgencyIntegrationRequestSchema,
  type ShippingWarehouseRuntimeConfig,
  type TestAgencyIntegrationResponse,
} from '@atelier/contracts';
import {
  asObjectRecord,
  createLogger,
  isProductionRuntime,
  mergeRuntimeCandidatePayload,
  RuntimeConfigSyncEngine,
  unwrapRuntimeSnapshotCandidate,
  type RuntimeConfigProbeContext,
} from '@atelier/observability';
import { ApiDomainException } from '../common/api-exception';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import { ShippingProviderRegistry } from './shipping-provider.registry';
import { resolveVnLocation } from './vn-location.helper';

export type CarrierProviderStatusesMap = Record<
  'ghn' | 'ghtk' | 'ahamove' | 'viettelpost',
  { mode: 'LIVE' | 'SANDBOX_LOCAL'; configured: boolean; enabled?: boolean }
>;

export interface RuntimeShippingConfigApplyResult {
  applied: true;
  appliedAt: string;
  origin: {
    originName: string;
    originPhone: string;
    originAddress: string;
    originProvinceCode: string;
    originProvinceName: string;
    originDistrictCode: string;
    originDistrictName: string;
    originWardCode: string;
    originWardName: string;
  };
  providerStatuses: CarrierProviderStatusesMap;
}

export type ShippingProbeResponseWithStatuses = TestAgencyIntegrationResponse & {
  providerStatuses: CarrierProviderStatusesMap;
};

const SHIPPING_SECRET_KEYS = ['ghnToken', 'ghtkToken', 'ahamoveToken', 'viettelpostToken'] as const;

function isValidVietnamPhone(raw: string): boolean {
  return /^(\+?84|0)\d{8,10}$/.test(raw.trim().replace(/[\s.-]+/g, ''));
}

function makeCarrierStatus(configured: boolean, enabled: boolean) {
  return { mode: configured ? ('LIVE' as const) : ('SANDBOX_LOCAL' as const), configured, enabled };
}

@Injectable()
export class RuntimeShippingConfigSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(`${SERVICE_NAME}:runtime-config`);
  private readonly engine: RuntimeConfigSyncEngine<
    ShippingWarehouseRuntimeConfig,
    RuntimeShippingConfigApplyResult,
    ShippingProbeResponseWithStatuses
  >;

  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly shippingRegistry: ShippingProviderRegistry,
  ) {
    this.engine = new RuntimeConfigSyncEngine({
      serviceName: SERVICE_NAME,
      authBaseUrl: () => this.config.upstreams.authCustomerServiceUrl,
      internalSecret: () => this.config.internalServiceSecret,
      nodeEnv: this.config.nodeEnv,
      logger: this.logger,
      invalidSnapshotError: () =>
        new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu đồng bộ cấu hình vận chuyển runtime không hợp lệ.',
        ),
      parseSnapshot: (candidate) => this.parseShippingSnapshot(candidate),
      onApply: (sw) => this.applyShippingConfig(sw),
      onProbe: (ctx) => this.handleProbe(ctx),
    });
  }

  async onModuleInit(): Promise<void> {
    await this.engine.init();
  }

  onModuleDestroy(): void {
    this.engine.stopPolling();
  }

  private extractCurrentShippingRuntime(): ShippingWarehouseRuntimeConfig {
    const s = this.config.shipping;
    const vtp = s.viettelpost ?? {
      token: null,
      apiUrl: 'https://partner.viettelpost.vn/v2',
      webhookSecret: isProductionRuntime(this.config.nodeEnv)
        ? ''
        : 'Atelier_ViettelPost_Webhook_2026!',
      groupAddressId: 10001,
    };
    return ShippingWarehouseRuntimeConfigSchema.parse({
      originWarehouseName: s.originName || 'TryVibe Fashion Store',
      originPhone: s.originPhone || '02438882026',
      originAddress:
        s.originAddress || '18 Phố Phan Đình Phùng, Phường Quán Thánh, Quận Ba Đình, Hà Nội',
      originProvinceCode: s.originProvinceCode || '01',
      originProvinceName: s.originProvinceName || 'Thành phố Hà Nội',
      originDistrictCode: s.originDistrictCode || '001',
      originDistrictName: s.originDistrictName || 'Quận Ba Đình',
      originWardCode: s.originWardCode || '00013',
      originWardName: s.originWardName || 'Phường Quán Thánh',
      ghnEnabled: Boolean(s.ghn.token && s.ghn.shopId),
      ghnShopId: s.ghn.shopId ?? '',
      ghnToken: s.ghn.token ?? '',
      ghnFromDistrictId: s.ghn.fromDistrictId || 1482,
      ghnFromWardCode: s.ghn.fromWardCode || '1A0107',
      ghnSandbox: s.ghn.apiUrl.toLowerCase().includes('dev-online-gateway'),
      ghtkEnabled: Boolean(s.ghtk.token),
      ghtkToken: s.ghtk.token ?? '',
      ahamoveEnabled: Boolean(s.ahamove.token),
      ahamoveToken: s.ahamove.token ?? '',
      viettelpostEnabled: Boolean(vtp.token),
      viettelpostToken: vtp.token ?? '',
      viettelpostGroupAddressId: vtp.groupAddressId || 10001,
    });
  }

  private computeCandidateProviderStatuses(
    c: ShippingWarehouseRuntimeConfig,
  ): CarrierProviderStatusesMap {
    return {
      ghn: makeCarrierStatus(
        Boolean(c.ghnEnabled && c.ghnToken.trim() && c.ghnShopId.trim()),
        c.ghnEnabled,
      ),
      ghtk: makeCarrierStatus(Boolean(c.ghtkEnabled && c.ghtkToken.trim()), c.ghtkEnabled),
      ahamove: makeCarrierStatus(
        Boolean(c.ahamoveEnabled && c.ahamoveToken.trim()),
        c.ahamoveEnabled,
      ),
      viettelpost: makeCarrierStatus(
        Boolean(c.viettelpostEnabled && c.viettelpostToken.trim()),
        c.viettelpostEnabled,
      ),
    };
  }

  private parseShippingSnapshot(
    candidate: Record<string, unknown>,
  ): ShippingWarehouseRuntimeConfig {
    const fullParsed = DecryptedAgencyRuntimeSnapshotSchema.safeParse(candidate);
    if (fullParsed.success) return fullParsed.data.shipping_warehouse;

    if (candidate.shipping_warehouse !== undefined) {
      const swParsed = ShippingWarehouseRuntimeConfigSchema.safeParse(
        candidate.shipping_warehouse,
      );
      if (!swParsed.success) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          swParsed.error.issues[0]?.message || 'Cấu hình shipping_warehouse không hợp lệ.',
          { issues: swParsed.error.issues },
        );
      }
      return swParsed.data;
    }

    const directParsed = ShippingWarehouseRuntimeConfigSchema.safeParse(candidate);
    if (
      directParsed.success &&
      ['originWarehouseName', 'ghnEnabled', 'ghtkEnabled', 'ahamoveEnabled', 'viettelpostEnabled'].some(
        (k) => k in candidate,
      )
    ) {
      return directParsed.data;
    }

    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      fullParsed.error.issues[0]?.message || 'Thiếu cấu hình shipping_warehouse hợp lệ để đồng bộ.',
    );
  }

  private applyShippingConfig(
    sw: ShippingWarehouseRuntimeConfig,
  ): RuntimeShippingConfigApplyResult {
    const s = this.config.shipping;
    s.originName = sw.originWarehouseName.trim() || 'TryVibe Fashion Store';
    s.originPhone = sw.originPhone.trim() || '02438882026';
    s.originAddress =
      sw.originAddress.trim() ||
      '18 Phố Phan Đình Phùng, Phường Quán Thánh, Quận Ba Đình, Hà Nội';
    s.originProvinceCode = sw.originProvinceCode.trim() || '01';
    s.originProvinceName = sw.originProvinceName.trim() || 'Thành phố Hà Nội';
    s.originDistrictCode = sw.originDistrictCode.trim() || '001';
    s.originDistrictName = sw.originDistrictName.trim() || 'Quận Ba Đình';
    s.originWardCode = sw.originWardCode.trim() || '00013';
    s.originWardName = sw.originWardName.trim() || 'Phường Quán Thánh';

    // Clear tokens to null when disabled -> clean SANDBOX_LOCAL fallback
    const ghnTokenClean = sw.ghnToken.trim();
    const ghnShopClean = sw.ghnShopId.trim();
    s.ghn.token = sw.ghnEnabled && ghnTokenClean ? ghnTokenClean : null;
    s.ghn.shopId = sw.ghnEnabled && ghnShopClean ? ghnShopClean : null;
    s.ghn.apiUrl = sw.ghnSandbox
      ? 'https://dev-online-gateway.ghn.vn/shiip/public-api'
      : 'https://online-gateway.ghn.vn/shiip/public-api';
    s.ghn.fromDistrictId =
      Number.isFinite(sw.ghnFromDistrictId) && sw.ghnFromDistrictId > 0
        ? sw.ghnFromDistrictId
        : 1482;
    s.ghn.fromWardCode = sw.ghnFromWardCode.trim() || '1A0107';

    s.ghtk.token = sw.ghtkEnabled && sw.ghtkToken.trim() ? sw.ghtkToken.trim() : null;
    s.ahamove.token = sw.ahamoveEnabled && sw.ahamoveToken.trim() ? sw.ahamoveToken.trim() : null;

    s.viettelpost ??= {
      token: null,
      apiUrl: 'https://partner.viettelpost.vn/v2',
      webhookSecret: isProductionRuntime(this.config.nodeEnv)
        ? ''
        : 'Atelier_ViettelPost_Webhook_2026!',
      groupAddressId: 10001,
    };
    s.viettelpost.token =
      sw.viettelpostEnabled && sw.viettelpostToken.trim() ? sw.viettelpostToken.trim() : null;
    s.viettelpost.groupAddressId =
      Number.isFinite(sw.viettelpostGroupAddressId) && sw.viettelpostGroupAddressId > 0
        ? sw.viettelpostGroupAddressId
        : 10001;

    const providerStatuses = this.shippingRegistry.getProviderStatuses();
    const appliedAt = new Date().toISOString();
    this.logger.info(
      { originName: s.originName, originProvinceCode: s.originProvinceCode, providerStatuses },
      'Hot-applied agency shipping & warehouse configuration in order-rma (0ms restart)',
    );

    return {
      applied: true,
      appliedAt,
      origin: {
        originName: s.originName,
        originPhone: s.originPhone,
        originAddress: s.originAddress,
        originProvinceCode: s.originProvinceCode,
        originProvinceName: s.originProvinceName,
        originDistrictCode: s.originDistrictCode,
        originDistrictName: s.originDistrictName,
        originWardCode: s.originWardCode,
        originWardName: s.originWardName,
      },
      providerStatuses,
    };
  }

  applySnapshot(rawInput: unknown): RuntimeShippingConfigApplyResult {
    const candidate = unwrapRuntimeSnapshotCandidate(rawInput);
    if (!candidate) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu đồng bộ cấu hình vận chuyển runtime không hợp lệ.',
      );
    }
    return this.applyShippingConfig(this.parseShippingSnapshot(candidate));
  }

  probeIntegration(rawInput: unknown): Promise<ShippingProbeResponseWithStatuses> {
    return this.engine.probe(rawInput);
  }

  private handleProbe(ctx: RuntimeConfigProbeContext): ShippingProbeResponseWithStatuses {
    const parsedReq = TestAgencyIntegrationRequestSchema.safeParse(ctx.rawObject);
    if (!parsedReq.success) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        parsedReq.error.issues[0]?.message || 'Yêu cầu kiểm tra kết nối vận chuyển không hợp lệ.',
        { issues: parsedReq.error.issues },
      );
    }

    const req = parsedReq.data;
    const mergedRaw = mergeRuntimeCandidatePayload(
      this.extractCurrentShippingRuntime(),
      asObjectRecord(ctx.snapshot?.shipping_warehouse),
      req.candidatePayload ?? null,
      SHIPPING_SECRET_KEYS,
    );

    const candidateParsed = ShippingWarehouseRuntimeConfigSchema.safeParse(mergedRaw);
    if (!candidateParsed.success) {
      const fallbackStatuses = this.shippingRegistry.getProviderStatuses();
      return {
        group: AgencySettingGroup.SHIPPING_WAREHOUSE,
        provider: req.provider?.trim() || 'shipping_warehouse',
        ok: false,
        latencyMs: Math.max(0, Date.now() - ctx.startedAt),
        summaryVi:
          candidateParsed.error.issues[0]?.message ||
          'Thông tin kho xuất hàng hoặc hãng vận chuyển không hợp lệ.',
        checkedAt: ctx.checkedAt,
        errorCode: ErrorCode.VALIDATION_ERROR,
        errorDetail: candidateParsed.error.issues.map((i) => i.message).join('; '),
        previewPayload: { providerStatuses: fallbackStatuses },
        providerStatuses: fallbackStatuses,
      };
    }

    const candidate = candidateParsed.data;
    const providerStatuses = this.computeCandidateProviderStatuses(candidate);
    const normalizedProvider = (req.provider?.trim().toLowerCase() || 'all').replace(/[\s-]+/g, '_');

    const fail = (
      provider: string,
      errorCode: ErrorCode,
      summaryVi: string,
      errorDetail: string,
    ): ShippingProbeResponseWithStatuses => ({
      group: AgencySettingGroup.SHIPPING_WAREHOUSE,
      provider,
      ok: false,
      latencyMs: Math.max(0, Date.now() - ctx.startedAt),
      summaryVi,
      checkedAt: ctx.checkedAt,
      errorCode,
      errorDetail,
      previewPayload: { providerStatuses },
      providerStatuses,
    });

    if (candidate.originWarehouseName.trim().length < 2) {
      return fail(normalizedProvider, ErrorCode.VALIDATION_ERROR, 'Tên kho xuất hàng mặc định không được để trống.', 'INVALID_ORIGIN_WAREHOUSE_NAME');
    }
    if (!isValidVietnamPhone(candidate.originPhone)) {
      return fail(normalizedProvider, ErrorCode.VALIDATION_ERROR, 'Số điện thoại liên hệ kho xuất hàng không đúng định dạng số điện thoại Việt Nam.', 'INVALID_ORIGIN_PHONE');
    }
    if (candidate.originAddress.trim().length < 5) {
      return fail(normalizedProvider, ErrorCode.VALIDATION_ERROR, 'Địa chỉ chi tiết kho xuất hàng phải có tối thiểu 5 ký tự.', 'INVALID_ORIGIN_ADDRESS');
    }
    if (!candidate.originProvinceName.trim() || !candidate.originDistrictName.trim() || !candidate.originWardName.trim()) {
      return fail(normalizedProvider, ErrorCode.VALIDATION_ERROR, 'Vui lòng điền đầy đủ Tỉnh/Thành phố, Quận/Huyện và Phường/Xã của kho xuất hàng.', 'MISSING_ORIGIN_ADMINISTRATIVE_LOCATION');
    }

    const carrierChecks: Record<'ghn' | 'ghtk' | 'ahamove' | 'viettelpost', () => ShippingProbeResponseWithStatuses | null> = {
      ghn: () => {
        if (!candidate.ghnShopId.trim() || candidate.ghnToken.trim().length < 4) {
          return fail('ghn', ErrorCode.INTEGRATION_VERIFY_FAILED, 'Chưa đủ thông tin kết nối Giao Hàng Nhanh (GHN): cần nhập Mã cửa hàng (Shop ID) và Mã kết nối (Token).', 'MISSING_GHN_CREDENTIALS');
        }
        if (!candidate.ghnFromDistrictId || !candidate.ghnFromWardCode.trim()) {
          return fail('ghn', ErrorCode.VALIDATION_ERROR, 'Vui lòng nhập Mã Quận/Huyện và Mã Phường/Xã lấy hàng theo chuẩn Giao Hàng Nhanh (GHN).', 'MISSING_GHN_PICKUP_CODES');
        }
        return null;
      },
      ghtk: () =>
        candidate.ghtkToken.trim().length < 4
          ? fail('ghtk', ErrorCode.INTEGRATION_VERIFY_FAILED, 'Chưa đủ thông tin kết nối Giao Hàng Tiết Kiệm (GHTK): vui lòng nhập Mã kết nối API Token.', 'MISSING_GHTK_TOKEN')
          : null,
      ahamove: () =>
        candidate.ahamoveToken.trim().length < 4
          ? fail('ahamove', ErrorCode.INTEGRATION_VERIFY_FAILED, 'Chưa đủ thông tin kết nối AhaMove Hỏa tốc 2H: vui lòng nhập Mã kết nối API Token.', 'MISSING_AHAMOVE_TOKEN')
          : null,
      viettelpost: () =>
        candidate.viettelpostToken.trim().length < 4
          ? fail('viettelpost', ErrorCode.INTEGRATION_VERIFY_FAILED, 'Chưa đủ thông tin kết nối ViettelPost: vui lòng nhập Mã kết nối Partner Token.', 'MISSING_VIETTELPOST_TOKEN')
          : null,
    };

    const providerAliasMap: Record<string, keyof typeof carrierChecks> = {
      ghn: 'ghn',
      ghtk: 'ghtk',
      ahamove: 'ahamove',
      ahamove_2h: 'ahamove',
      viettelpost: 'viettelpost',
      viettel_post: 'viettelpost',
      vtp: 'viettelpost',
    };
    const explicitCarrier = providerAliasMap[normalizedProvider];
    const toCheck: Array<keyof typeof carrierChecks> = explicitCarrier
      ? [explicitCarrier]
      : (['ghn', 'ghtk', 'ahamove', 'viettelpost'] as const).filter((k) =>
          k === 'ghn'
            ? candidate.ghnEnabled
            : k === 'ghtk'
              ? candidate.ghtkEnabled
              : k === 'ahamove'
                ? candidate.ahamoveEnabled
                : candidate.viettelpostEnabled,
        );
    for (const key of toCheck) {
      const err = carrierChecks[key]();
      if (err) return err;
    }

    const originLoc = resolveVnLocation({
      provinceCode: candidate.originProvinceCode,
      provinceName: candidate.originProvinceName,
      districtCode: candidate.originDistrictCode,
      districtName: candidate.originDistrictName,
      wardCode: candidate.originWardCode,
      wardName: candidate.originWardName,
    });
    const liveCarriers = (Object.entries(providerStatuses) as Array<[keyof CarrierProviderStatusesMap, CarrierProviderStatusesMap['ghn']]>)
      .filter(([, st]) => st.configured)
      .map(([slug]) => slug.toUpperCase());

    return {
      group: AgencySettingGroup.SHIPPING_WAREHOUSE,
      provider: normalizedProvider === 'all' ? 'shipping_warehouse' : normalizedProvider,
      ok: true,
      latencyMs: Math.max(0, Date.now() - ctx.startedAt),
      summaryVi:
        liveCarriers.length > 0
          ? `Kho xuất hàng "${candidate.originWarehouseName}" (${originLoc.provinceName}) hợp lệ · Đang kết nối Live: ${liveCarriers.join(', ')}.`
          : `Kho xuất hàng "${candidate.originWarehouseName}" (${originLoc.provinceName}) hợp lệ · Đang dùng bảng cước tiêu chuẩn nội bộ an toàn (SANDBOX_LOCAL).`,
      checkedAt: ctx.checkedAt,
      errorCode: null,
      errorDetail: null,
      previewPayload: {
        origin: {
          originWarehouseName: candidate.originWarehouseName,
          originPhone: candidate.originPhone,
          originAddress: candidate.originAddress,
          originProvinceCode: candidate.originProvinceCode,
          originProvinceName: candidate.originProvinceName,
          originDistrictCode: candidate.originDistrictCode,
          originDistrictName: candidate.originDistrictName,
          originWardCode: candidate.originWardCode,
          originWardName: candidate.originWardName,
          region: originLoc.region,
        },
        providerStatuses,
      },
      providerStatuses,
    };
  }
}
