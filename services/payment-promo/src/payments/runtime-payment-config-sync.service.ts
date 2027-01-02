import {
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  AgencySettingGroup,
  DecryptedAgencyRuntimeSnapshotSchema,
  ErrorCode,
  findNapasBankByCodeOrBin,
  LegalEinvoiceRuntimeConfigSchema,
  normalizeVietnamTaxCode,
  PaymentBankingRuntimeConfigSchema,
  TestAgencyIntegrationRequestSchema,
  TT78_SERIES_SYMBOL_REGEX,
  validateVietnamTaxCode,
  type AgencySettingGroup as AgencySettingGroupType,
  type LegalEinvoiceRuntimeConfig,
  type PaymentBankingRuntimeConfig,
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
import { PaymentApiException } from '../common/payment-api.exception';
import {
  DEV_DEFAULT_SECRETS,
  isInsecureSePayWebhookKey,
  PAYMENT_CONFIG_TOKEN,
  resolveEInvoiceConfig,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';
import {
  buildSePayQrImageUrl,
  buildSePayTransferContent,
  resolveSePayBankMeta,
  SEPAY_BANK_DIRECTORY,
} from './adapters/sepay.adapter';
import {
  buildVietQrPayload,
  renderVietQrArtifacts,
  verifyVietQrEmvCoCrc16,
} from './payment-helpers';
import { PaymentsService } from './payments.service';

export interface RuntimePaymentConfigApplyResult {
  applied: true;
  appliedGroups: AgencySettingGroupType[];
  appliedAt: string;
  vietqrProvider: PaymentPromoConfig['vietqrProvider'];
  bankInfo: {
    bankCode: string;
    bankBin: string;
    bankName: string;
    accountNo: string;
    accountName: string;
  };
  providers: {
    sepayLive: boolean;
    payosLive: boolean;
    vnpayLive: boolean;
    vnpayLiveApi: boolean;
    momoLive: boolean;
    einvoiceProvider: NonNullable<PaymentPromoConfig['einvoice']>['provider'];
  };
  legalProfile: {
    agencyDisplayName: string;
    sellerLegalName: string;
    sellerTaxCode: string;
    defaultSymbol: string;
    defaultVatRatePct: number;
  };
}

interface ParsedPaymentRuntimeSnapshot {
  paymentBanking: PaymentBankingRuntimeConfig | null;
  legalEinvoice: LegalEinvoiceRuntimeConfig | null;
}

const LEGAL_SECRET_KEYS = ['misaPassword', 'vnptAcPass', 'vnptPassword', 'viettelPassword'] as const;
const PAYMENT_SECRET_KEYS = [
  'sepayWebhookApiKey',
  'sepayApiToken',
  'payosApiKey',
  'payosChecksumKey',
  'vnpayHashSecret',
  'momoSecretKey',
] as const;

function isKnownBankToken(code?: string | null, bin?: string | null): boolean {
  const cleanCode = (code ?? '').trim();
  const cleanBin = (bin ?? '').trim();
  if ((cleanBin && /^\d{6}$/.test(cleanBin)) || findNapasBankByCodeOrBin(cleanBin || cleanCode)) {
    return true;
  }
  if (!cleanCode) return false;
  const upper = cleanCode.toUpperCase();
  return SEPAY_BANK_DIRECTORY.some(
    (e) =>
      e.bankCode.toUpperCase() === upper ||
      e.bankBin === cleanCode ||
      e.aliases.some((alias) => alias.toUpperCase() === upper),
  );
}

function buildProbeResponse(
  group: AgencySettingGroupType,
  provider: string,
  startedAt: number,
  checkedAt: string,
  ok: boolean,
  summaryVi: string,
  errorCode: ErrorCode | null,
  errorDetail: string | null,
  previewPayload: Record<string, unknown> | null = null,
): TestAgencyIntegrationResponse {
  return {
    group,
    provider,
    ok,
    latencyMs: Math.max(0, Date.now() - startedAt),
    summaryVi,
    checkedAt,
    errorCode,
    errorDetail,
    previewPayload,
  };
}

@Injectable()
export class RuntimePaymentConfigSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(`${SERVICE_NAME}:runtime-config`);
  private readonly engine: RuntimeConfigSyncEngine<
    ParsedPaymentRuntimeSnapshot,
    RuntimePaymentConfigApplyResult,
    TestAgencyIntegrationResponse
  >;

  constructor(
    @Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig,
    @Optional() private readonly paymentsService?: PaymentsService,
  ) {
    this.engine = new RuntimeConfigSyncEngine({
      serviceName: SERVICE_NAME,
      authBaseUrl: () => this.config.upstreams.authCustomerServiceUrl,
      internalSecret: () => this.config.internalServiceSecret,
      nodeEnv: this.config.nodeEnv,
      logger: this.logger,
      invalidSnapshotError: () =>
        new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu đồng bộ cấu hình runtime không hợp lệ.',
        ),
      parseSnapshot: (candidate) => this.parseSnapshotCandidate(candidate),
      onApply: (parsed) => this.applyParsedSnapshot(parsed),
      onProbe: (ctx) => this.handleProbe(ctx),
    });
  }

  async onModuleInit(): Promise<void> {
    await this.engine.init();
  }

  onModuleDestroy(): void {
    this.engine.stopPolling();
  }

  private extractCurrentPaymentBankingRuntime(): PaymentBankingRuntimeConfig {
    return PaymentBankingRuntimeConfigSchema.parse({
      livePaymentEnabled: Boolean(
        this.config.sepay.isLiveConfigured || this.config.payos.isLiveConfigured,
      ),
      vietqrProvider: this.config.vietqrProvider,
      bankCode: this.config.sepay.bankCode,
      bankBin: this.config.vietqr.bankBin || this.config.sepay.bankBin,
      bankAccountNo: this.config.sepay.accountNo || this.config.vietqr.accountNo,
      bankAccountName: this.config.sepay.accountName || this.config.vietqr.accountName,
      sepayOrderPrefix: this.config.sepay.orderPrefix,
      sepayAutoPollEnabled: this.config.sepay.autoPollEnabled,
      sepayWebhookApiKey: this.config.sepay.webhookApiKeyConfigured
        ? this.config.sepay.webhookApiKey
        : '',
      sepayApiToken: this.config.sepay.apiToken,
      payosClientId: this.config.payos.clientId,
      payosApiKey: this.config.payos.apiKey,
      payosChecksumKey: this.config.payos.checksumKey,
      vnpayEnabled: this.config.vnpay.isLiveConfigured,
      vnpayTmnCode: this.config.vnpay.isLiveConfigured ? this.config.vnpay.tmnCode : '',
      vnpayHashSecret: this.config.vnpay.isLiveConfigured ? this.config.vnpay.hashSecret : '',
      vnpaySandbox: this.config.vnpay.paymentUrl.toLowerCase().includes('sandbox'),
      momoEnabled: this.config.momo.isLiveConfigured,
      momoPartnerCode: this.config.momo.isLiveConfigured ? this.config.momo.partnerCode : '',
      momoAccessKey: this.config.momo.isLiveConfigured ? this.config.momo.accessKey : '',
      momoSecretKey: this.config.momo.isLiveConfigured ? this.config.momo.secretKey : '',
      momoSandbox: this.config.momo.apiUrl.toLowerCase().includes('test-payment'),
    });
  }

  private extractCurrentLegalEinvoiceRuntime(): LegalEinvoiceRuntimeConfig {
    const einv = resolveEInvoiceConfig(this.config);
    return LegalEinvoiceRuntimeConfigSchema.parse({
      agencyDisplayName: einv.agencyDisplayName || 'TRYVIBE FASHION STORE',
      sellerLegalName: einv.sellerLegalName,
      sellerTaxCode: einv.sellerTaxCode,
      sellerAddress: einv.sellerAddress,
      hotlinePhone: einv.hotlinePhone || '02438882026',
      billingEmail: einv.billingEmail || 'billing@tryvibe.local',
      defaultVatRatePct: einv.defaultVatRatePct,
      defaultSymbol: einv.defaultSymbol,
      einvoiceProvider: einv.provider,
      misaApiUrl: einv.misa.apiUrl,
      misaAppId: einv.misa.appId,
      misaUsername: einv.misa.username,
      misaPassword: einv.misa.password,
      vnptApiUrl: einv.vnpt.apiUrl,
      vnptAccount: einv.vnpt.account,
      vnptAcPass: einv.vnpt.acPass,
      vnptUsername: einv.vnpt.username,
      vnptPassword: einv.vnpt.password,
      viettelApiUrl: einv.viettel.apiUrl,
      viettelUsername: einv.viettel.username,
      viettelPassword: einv.viettel.password,
    });
  }

  private applyPaymentBankingInPlace(pb: PaymentBankingRuntimeConfig): void {
    const napasEntry =
      findNapasBankByCodeOrBin(pb.bankBin) ?? findNapasBankByCodeOrBin(pb.bankCode);
    const sepayMeta = resolveSePayBankMeta(
      pb.bankCode || napasEntry?.code,
      pb.bankBin || napasEntry?.bin,
    );
    const resolvedBankBin = napasEntry?.bin || sepayMeta.bankBin;
    const resolvedBankCode = sepayMeta.bankCode;
    const resolvedBankName = napasEntry?.nameVi || sepayMeta.bankName;
    const accountNo = pb.bankAccountNo.trim() || '0000000000';
    const accountName = pb.bankAccountName.trim() || 'TRYVIBE FASHION STORE';
    const orderPrefix =
      pb.sepayOrderPrefix.trim().replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'TRYVIBE';

    this.config.vietqrProvider = pb.vietqrProvider;
    this.config.vietqr.bankBin = resolvedBankBin;
    this.config.vietqr.accountNo = accountNo;
    this.config.vietqr.accountName = accountName;

    const isProd = isProductionRuntime(this.config.nodeEnv);
    const rawWebhookKey = pb.sepayWebhookApiKey.trim();
    const existingWebhookKey = this.config.sepay.webhookApiKey.trim();
    // Never downgrade a production SePay webhook key to the public dev default when vault key is blank
    const effectiveWebhookKey = rawWebhookKey
      ? isProd && isInsecureSePayWebhookKey(rawWebhookKey)
        ? !isInsecureSePayWebhookKey(existingWebhookKey)
          ? existingWebhookKey
          : ''
        : rawWebhookKey
      : isProd
        ? !isInsecureSePayWebhookKey(existingWebhookKey)
          ? existingWebhookKey
          : ''
        : DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY;
    const webhookApiKeyConfigured = Boolean(
      effectiveWebhookKey &&
        effectiveWebhookKey !== DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY &&
        (!isProd || !isInsecureSePayWebhookKey(effectiveWebhookKey)),
    );
    const rawApiToken = pb.sepayApiToken.trim();
    const hasRealAccount = Boolean(accountNo && accountNo !== '0000000000' && accountNo.length >= 4);
    const activeApiToken = pb.livePaymentEnabled ? rawApiToken : '';
    const activeApiTokenConfigured = Boolean(pb.livePaymentEnabled && rawApiToken);

    Object.assign(this.config.sepay, {
      bankCode: resolvedBankCode,
      bankBin: resolvedBankBin,
      bankName: resolvedBankName,
      accountNo,
      accountName,
      orderPrefix,
      webhookApiKey: effectiveWebhookKey,
      webhookApiKeyConfigured: Boolean(pb.livePaymentEnabled && webhookApiKeyConfigured),
      apiToken: activeApiToken,
      apiTokenConfigured: activeApiTokenConfigured,
      autoPollEnabled: Boolean(pb.sepayAutoPollEnabled),
      isLiveConfigured: Boolean(
        pb.livePaymentEnabled &&
          (activeApiTokenConfigured || (webhookApiKeyConfigured && hasRealAccount)),
      ),
    });

    const payosClientId = pb.payosClientId.trim();
    const payosApiKey = pb.payosApiKey.trim();
    const payosChecksumKey = pb.payosChecksumKey.trim();
    Object.assign(this.config.payos, {
      clientId: payosClientId,
      apiKey: payosApiKey,
      checksumKey: payosChecksumKey,
      isLiveConfigured: Boolean(
        pb.livePaymentEnabled && payosClientId && payosApiKey && payosChecksumKey,
      ),
    });

    const rawVnpayTmn = pb.vnpayTmnCode.trim();
    const rawVnpayHash = pb.vnpayHashSecret.trim();
    const vnpayReady = Boolean(pb.vnpayEnabled && rawVnpayTmn && rawVnpayHash);
    Object.assign(this.config.vnpay, {
      tmnCode: vnpayReady ? rawVnpayTmn : 'ATELIER01',
      hashSecret: vnpayReady ? rawVnpayHash : this.config.webhookSecrets.VNPAY,
      paymentUrl: pb.vnpaySandbox
        ? 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html'
        : 'https://pay.vnpay.vn/vpcpay.html',
      apiUrl: pb.vnpaySandbox
        ? 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction'
        : 'https://merchant.vnpay.vn/merchant_webapi/api/transaction',
      isLiveConfigured: vnpayReady,
      liveApiEnabled: Boolean(vnpayReady && !pb.vnpaySandbox),
    });

    const rawMomoPartner = pb.momoPartnerCode.trim();
    const rawMomoAccess = pb.momoAccessKey.trim();
    const rawMomoSecret = pb.momoSecretKey.trim();
    const momoReady = Boolean(pb.momoEnabled && rawMomoPartner && rawMomoAccess && rawMomoSecret);
    Object.assign(this.config.momo, {
      partnerCode: momoReady ? rawMomoPartner : 'ATELIER_MOMO',
      accessKey: momoReady ? rawMomoAccess : 'ATELIER_MOMO_ACCESS_KEY',
      secretKey: momoReady ? rawMomoSecret : this.config.webhookSecrets.MOMO,
      apiUrl: pb.momoSandbox ? 'https://test-payment.momo.vn' : 'https://payment.momo.vn',
      isLiveConfigured: momoReady,
    });

    this.config.einvoice ??= resolveEInvoiceConfig(this.config);
    this.config.einvoice.sellerBankAccount = `${accountNo} (${accountName}) - ${resolvedBankName}`;
  }

  private applyLegalEinvoiceInPlace(le: LegalEinvoiceRuntimeConfig): void {
    this.config.einvoice ??= resolveEInvoiceConfig(this.config);
    const einv = this.config.einvoice;
    const normalizedTaxCode = normalizeVietnamTaxCode(le.sellerTaxCode) || le.sellerTaxCode.trim();

    Object.assign(einv, {
      provider: le.einvoiceProvider,
      defaultVatRatePct: le.defaultVatRatePct,
      defaultSymbol: le.defaultSymbol.trim().toUpperCase() || '1C26TTR',
      agencyDisplayName: le.agencyDisplayName.trim() || 'TRYVIBE FASHION STORE',
      sellerTaxCode: normalizedTaxCode,
      sellerLegalName: le.sellerLegalName.trim(),
      sellerAddress: le.sellerAddress.trim(),
      hotlinePhone: le.hotlinePhone.trim(),
      billingEmail: le.billingEmail.trim(),
      sellerBankAccount: `${this.config.sepay.accountNo} (${this.config.sepay.accountName}) - ${this.config.sepay.bankName}`,
    });

    Object.assign(einv.misa, {
      apiUrl: (le.misaApiUrl.trim() || 'https://testapi.meinvoice.vn').replace(/\/+$/, ''),
      appId: le.misaAppId.trim(),
      taxCode: normalizedTaxCode,
      username: le.misaUsername.trim(),
      password: le.misaPassword,
    });
    Object.assign(einv.vnpt, {
      apiUrl: le.vnptApiUrl.trim().replace(/\/+$/, ''),
      account: le.vnptAccount.trim(),
      acPass: le.vnptAcPass,
      username: le.vnptUsername.trim(),
      password: le.vnptPassword,
    });
    Object.assign(einv.viettel, {
      apiUrl: (
        le.viettelApiUrl.trim() || 'https://api-vinvoice.viettel.vn/services/einvoiceapplication/api'
      ).replace(/\/+$/, ''),
      username: le.viettelUsername.trim(),
      password: le.viettelPassword,
      supplierTaxCode: normalizedTaxCode,
    });
  }

  private parseSnapshotCandidate(candidate: Record<string, unknown>): ParsedPaymentRuntimeSnapshot {
    const fullParsed = DecryptedAgencyRuntimeSnapshotSchema.safeParse(candidate);
    if (fullParsed.success) {
      return {
        paymentBanking: fullParsed.data.payment_banking,
        legalEinvoice: fullParsed.data.legal_einvoice,
      };
    }

    let paymentBanking: PaymentBankingRuntimeConfig | null = null;
    let legalEinvoice: LegalEinvoiceRuntimeConfig | null = null;

    if (candidate.payment_banking !== undefined) {
      const pbParsed = PaymentBankingRuntimeConfigSchema.safeParse(candidate.payment_banking);
      if (!pbParsed.success) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          pbParsed.error.issues[0]?.message || 'Cấu hình payment_banking không hợp lệ.',
          { issues: pbParsed.error.issues },
        );
      }
      paymentBanking = pbParsed.data;
    }
    if (candidate.legal_einvoice !== undefined) {
      const leParsed = LegalEinvoiceRuntimeConfigSchema.safeParse(candidate.legal_einvoice);
      if (!leParsed.success) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          leParsed.error.issues[0]?.message || 'Cấu hình legal_einvoice không hợp lệ.',
          { issues: leParsed.error.issues },
        );
      }
      legalEinvoice = leParsed.data;
    }

    if (!paymentBanking && !legalEinvoice) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        fullParsed.error.issues[0]?.message ||
          'Thiếu cấu hình payment_banking hoặc legal_einvoice hợp lệ để đồng bộ.',
        { issues: fullParsed.error.issues },
      );
    }
    return { paymentBanking, legalEinvoice };
  }

  private applyParsedSnapshot(
    parsed: ParsedPaymentRuntimeSnapshot,
  ): RuntimePaymentConfigApplyResult {
    const appliedGroups: AgencySettingGroupType[] = [];
    if (parsed.paymentBanking) {
      this.applyPaymentBankingInPlace(parsed.paymentBanking);
      appliedGroups.push(AgencySettingGroup.PAYMENT_BANKING);
    }
    if (parsed.legalEinvoice) {
      this.applyLegalEinvoiceInPlace(parsed.legalEinvoice);
      appliedGroups.push(AgencySettingGroup.LEGAL_EINVOICE);
    }

    this.paymentsService?.reconcileSePayAutoPoller();
    const einv = resolveEInvoiceConfig(this.config);
    const appliedAt = new Date().toISOString();
    this.logger.info(
      {
        appliedGroups,
        vietqrProvider: this.config.vietqrProvider,
        bankCode: this.config.sepay.bankCode,
        bankBin: this.config.sepay.bankBin,
        sepayLive: this.config.sepay.isLiveConfigured,
        payosLive: this.config.payos.isLiveConfigured,
        vnpayLive: this.config.vnpay.isLiveConfigured,
        momoLive: this.config.momo.isLiveConfigured,
        einvoiceProvider: einv.provider,
        sellerTaxCode: einv.sellerTaxCode,
      },
      'Hot-applied agency runtime configuration in payment-promo (0ms restart)',
    );

    return {
      applied: true,
      appliedGroups,
      appliedAt,
      vietqrProvider: this.config.vietqrProvider,
      bankInfo: {
        bankCode: this.config.sepay.bankCode,
        bankBin: this.config.sepay.bankBin,
        bankName: this.config.sepay.bankName,
        accountNo: this.config.sepay.accountNo,
        accountName: this.config.sepay.accountName,
      },
      providers: {
        sepayLive: this.config.sepay.isLiveConfigured,
        payosLive: this.config.payos.isLiveConfigured,
        vnpayLive: this.config.vnpay.isLiveConfigured,
        vnpayLiveApi: this.config.vnpay.liveApiEnabled,
        momoLive: this.config.momo.isLiveConfigured,
        einvoiceProvider: einv.provider,
      },
      legalProfile: {
        agencyDisplayName: einv.agencyDisplayName || 'TRYVIBE FASHION STORE',
        sellerLegalName: einv.sellerLegalName,
        sellerTaxCode: einv.sellerTaxCode,
        defaultSymbol: einv.defaultSymbol,
        defaultVatRatePct: einv.defaultVatRatePct,
      },
    };
  }

  applySnapshot(rawInput: unknown): RuntimePaymentConfigApplyResult {
    const candidate = unwrapRuntimeSnapshotCandidate(rawInput);
    if (!candidate) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu đồng bộ cấu hình runtime không hợp lệ.',
      );
    }
    return this.applyParsedSnapshot(this.parseSnapshotCandidate(candidate));
  }

  probeIntegration(rawInput: unknown): Promise<TestAgencyIntegrationResponse> {
    return this.engine.probe(rawInput);
  }

  private handleProbe(ctx: RuntimeConfigProbeContext): Promise<TestAgencyIntegrationResponse> | TestAgencyIntegrationResponse {
    const parsedReq = TestAgencyIntegrationRequestSchema.safeParse(ctx.rawObject);
    if (!parsedReq.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        parsedReq.error.issues[0]?.message ||
          'Yêu cầu kiểm tra kết nối thanh toán / pháp lý không hợp lệ.',
        { issues: parsedReq.error.issues },
      );
    }
    const req = parsedReq.data;
    const isLegal =
      req.group === AgencySettingGroup.LEGAL_EINVOICE ||
      req.category === AgencySettingGroup.LEGAL_EINVOICE;

    if (isLegal) {
      return this.probeLegalEinvoice(
        ctx,
        req.provider,
        asObjectRecord(ctx.snapshot?.legal_einvoice),
        req.candidatePayload ?? null,
      );
    }
    return this.probePaymentBanking(
      ctx,
      req.provider,
      req.amountVnd ?? 10_000,
      asObjectRecord(ctx.snapshot?.payment_banking),
      req.candidatePayload ?? null,
    );
  }

  private probeLegalEinvoice(
    ctx: RuntimeConfigProbeContext,
    providerHint: string | undefined,
    snapshotLegal: Record<string, unknown> | null,
    candidatePayload: Record<string, unknown> | null,
  ): TestAgencyIntegrationResponse {
    const group = AgencySettingGroup.LEGAL_EINVOICE;
    const mergedRaw = mergeRuntimeCandidatePayload(
      this.extractCurrentLegalEinvoiceRuntime(),
      snapshotLegal,
      candidatePayload,
      LEGAL_SECRET_KEYS,
    );
    const parsed = LegalEinvoiceRuntimeConfigSchema.safeParse(mergedRaw);
    if (!parsed.success) {
      return buildProbeResponse(
        group,
        providerHint?.trim() || 'SANDBOX_LOCAL',
        ctx.startedAt,
        ctx.checkedAt,
        false,
        parsed.error.issues[0]?.message ||
          'Thông tin pháp lý hoặc cấu hình Hóa đơn điện tử chưa hợp lệ.',
        ErrorCode.VALIDATION_ERROR,
        parsed.error.issues.map((i) => i.message).join('; '),
      );
    }

    const candidate = parsed.data;
    const provider = (
      providerHint?.trim().toUpperCase() || candidate.einvoiceProvider
    ) as LegalEinvoiceRuntimeConfig['einvoiceProvider'];

    if (candidate.sellerLegalName.trim().length < 3) {
      return buildProbeResponse(group, provider, ctx.startedAt, ctx.checkedAt, false, 'Tên pháp lý doanh nghiệp / hộ kinh doanh không được để trống.', ErrorCode.VALIDATION_ERROR, 'INVALID_SELLER_LEGAL_NAME');
    }

    const mstCheck = validateVietnamTaxCode(candidate.sellerTaxCode);
    if (!mstCheck.valid) {
      return buildProbeResponse(group, provider, ctx.startedAt, ctx.checkedAt, false, mstCheck.error || 'Mã số thuế đơn vị bán hàng không đúng định dạng Việt Nam.', ErrorCode.VALIDATION_ERROR, 'INVALID_VIETNAM_TAX_CODE');
    }

    const normalizedSymbol = candidate.defaultSymbol.trim().toUpperCase();
    if (!TT78_SERIES_SYMBOL_REGEX.test(normalizedSymbol)) {
      return buildProbeResponse(group, provider, ctx.startedAt, ctx.checkedAt, false, 'Ký hiệu hóa đơn điện tử không đúng chuẩn Thông tư 78/2021/TT-BTC (ví dụ hợp lệ: 1C26TTR).', ErrorCode.VALIDATION_ERROR, 'INVALID_TT78_SYMBOL');
    }

    const previewPayload: Record<string, unknown> = {
      agencyDisplayName: candidate.agencyDisplayName,
      sellerLegalName: candidate.sellerLegalName,
      sellerTaxCode: mstCheck.normalized,
      sellerAddress: candidate.sellerAddress,
      hotlinePhone: candidate.hotlinePhone,
      billingEmail: candidate.billingEmail,
      defaultSymbol: normalizedSymbol,
      defaultVatRatePct: candidate.defaultVatRatePct,
      einvoiceProvider: provider,
    };

    const requiredByProvider: Record<string, { fields: string[]; summary: string; detail: string }> = {
      MISA_MEINVOICE: {
        fields: [candidate.misaApiUrl, candidate.misaAppId, candidate.misaUsername, candidate.misaPassword],
        summary: 'Chưa đủ thông tin kết nối MISA meInvoice (cần Địa chỉ API, App ID, Tài khoản và Mật khẩu).',
        detail: 'MISSING_MISA_CREDENTIALS',
      },
      VNPT_INVOICE: {
        fields: [candidate.vnptApiUrl, candidate.vnptAccount, candidate.vnptAcPass, candidate.vnptUsername, candidate.vnptPassword],
        summary: 'Chưa đủ thông tin kết nối VNPT Invoice (cần Địa chỉ Portal API, Tài khoản AC, Mật khẩu AC, Tài khoản phát hành và Mật khẩu).',
        detail: 'MISSING_VNPT_CREDENTIALS',
      },
      VIETTEL_SINVOICE: {
        fields: [candidate.viettelApiUrl, candidate.viettelUsername, candidate.viettelPassword],
        summary: 'Chưa đủ thông tin kết nối Viettel S-Invoice (cần Địa chỉ API, Tài khoản và Mật khẩu).',
        detail: 'MISSING_VIETTEL_CREDENTIALS',
      },
    };
    const reqCheck = requiredByProvider[provider];
    if (reqCheck && reqCheck.fields.some((f) => !f.trim())) {
      return buildProbeResponse(group, provider, ctx.startedAt, ctx.checkedAt, false, reqCheck.summary, ErrorCode.INTEGRATION_VERIFY_FAILED, reqCheck.detail, previewPayload);
    }

    return buildProbeResponse(
      group,
      provider,
      ctx.startedAt,
      ctx.checkedAt,
      true,
      provider === 'SANDBOX_LOCAL'
        ? `Hồ sơ pháp lý (${candidate.sellerLegalName} · MST ${mstCheck.normalized}) và chứng từ nội bộ hợp lệ.`
        : `Thông tin pháp lý (MST ${mstCheck.normalized}) và cấu hình ${provider} hợp lệ, sẵn sàng phát hành HĐĐT.`,
      null,
      null,
      previewPayload,
    );
  }

  private async probePaymentBanking(
    ctx: RuntimeConfigProbeContext,
    providerHint: string | undefined,
    rawAmountVnd: number,
    snapshotBanking: Record<string, unknown> | null,
    candidatePayload: Record<string, unknown> | null,
  ): Promise<TestAgencyIntegrationResponse> {
    const group = AgencySettingGroup.PAYMENT_BANKING;
    const explicitBankInputProvided = Boolean(
      candidatePayload &&
        (candidatePayload.bankCode !== undefined || candidatePayload.bankBin !== undefined),
    );
    const mergedRaw = mergeRuntimeCandidatePayload(
      this.extractCurrentPaymentBankingRuntime(),
      snapshotBanking,
      candidatePayload,
      PAYMENT_SECRET_KEYS,
    );

    const parsed = PaymentBankingRuntimeConfigSchema.safeParse(mergedRaw);
    if (!parsed.success) {
      return buildProbeResponse(
        group,
        providerHint?.trim() || 'vietqr',
        ctx.startedAt,
        ctx.checkedAt,
        false,
        parsed.error.issues[0]?.message || 'Thông tin cấu hình ngân hàng / cổng thanh toán không hợp lệ.',
        ErrorCode.VALIDATION_ERROR,
        parsed.error.issues.map((i) => i.message).join('; '),
      );
    }

    const candidate = parsed.data;
    const provider = providerHint?.trim().toLowerCase() || candidate.vietqrProvider || 'vietqr';
    const rawCandidateBin =
      candidatePayload && typeof candidatePayload.bankBin === 'string'
        ? candidatePayload.bankBin.trim()
        : candidate.bankBin.trim();
    const rawCandidateCode =
      candidatePayload && typeof candidatePayload.bankCode === 'string'
        ? candidatePayload.bankCode.trim()
        : candidate.bankCode.trim();

    if (explicitBankInputProvided && rawCandidateBin && !/^\d{6}$/.test(rawCandidateBin)) {
      return buildProbeResponse(group, provider, ctx.startedAt, ctx.checkedAt, false, 'Mã BIN ngân hàng NAPAS phải gồm đúng 6 chữ số (ví dụ: 970422, 970436).', ErrorCode.VALIDATION_ERROR, 'INVALID_NAPAS_BANK_BIN');
    }
    if (explicitBankInputProvided && !isKnownBankToken(rawCandidateCode, rawCandidateBin)) {
      return buildProbeResponse(group, provider, ctx.startedAt, ctx.checkedAt, false, 'Ngân hàng đã chọn không nằm trong danh mục hỗ trợ chuyển khoản nhanh NAPAS 247.', ErrorCode.VALIDATION_ERROR, 'UNKNOWN_NAPAS_BANK');
    }

    const accountNo = candidate.bankAccountNo.trim().replace(/\s+/g, '');
    if (!accountNo || !/^[A-Za-z0-9]{4,24}$/.test(accountNo)) {
      return buildProbeResponse(group, provider, ctx.startedAt, ctx.checkedAt, false, 'Số tài khoản ngân hàng không hợp lệ (chỉ gồm chữ hoặc số viết liền, từ 4 đến 24 ký tự).', ErrorCode.VALIDATION_ERROR, 'INVALID_BANK_ACCOUNT_NO');
    }
    if (candidate.livePaymentEnabled && /^0+$/.test(accountNo)) {
      return buildProbeResponse(group, provider, ctx.startedAt, ctx.checkedAt, false, 'Vui lòng nhập số tài khoản ngân hàng nhận tiền thật trước khi bật chế độ Thanh toán Live.', ErrorCode.VALIDATION_ERROR, 'PLACEHOLDER_BANK_ACCOUNT_NO');
    }

    const accountName = candidate.bankAccountName.trim().toUpperCase();
    if (accountName.length < 2) {
      return buildProbeResponse(group, provider, ctx.startedAt, ctx.checkedAt, false, 'Tên chủ tài khoản ngân hàng không được để trống.', ErrorCode.VALIDATION_ERROR, 'INVALID_BANK_ACCOUNT_NAME');
    }

    const gatewayChecks: Array<{
      active: boolean;
      targetProvider: string;
      fields: string[];
      summary: string;
      detail: string;
    }> = [
      {
        active: provider === 'payos' || (candidate.livePaymentEnabled && candidate.vietqrProvider === 'payos'),
        targetProvider: 'payos',
        fields: [candidate.payosClientId, candidate.payosApiKey, candidate.payosChecksumKey],
        summary: 'Chưa đủ thông tin kết nối PayOS (cần Client ID, API Key và Checksum Key).',
        detail: 'MISSING_PAYOS_CREDENTIALS',
      },
      {
        active: provider === 'vnpay' || candidate.vnpayEnabled,
        targetProvider: 'vnpay',
        fields: [candidate.vnpayTmnCode, candidate.vnpayHashSecret],
        summary: 'Đã bật cổng VNPay nhưng thiếu Mã website (TMN Code) hoặc Chuỗi bí mật (Hash Secret).',
        detail: 'MISSING_VNPAY_CREDENTIALS',
      },
      {
        active: provider === 'momo' || candidate.momoEnabled,
        targetProvider: 'momo',
        fields: [candidate.momoPartnerCode, candidate.momoAccessKey, candidate.momoSecretKey],
        summary: 'Đã bật Ví điện tử MoMo nhưng thiếu Partner Code, Access Key hoặc Secret Key.',
        detail: 'MISSING_MOMO_CREDENTIALS',
      },
    ];
    for (const check of gatewayChecks) {
      if (check.active && check.fields.some((f) => !f.trim())) {
        return buildProbeResponse(group, check.targetProvider, ctx.startedAt, ctx.checkedAt, false, check.summary, ErrorCode.INTEGRATION_VERIFY_FAILED, check.detail);
      }
    }

    const napasEntry =
      findNapasBankByCodeOrBin(rawCandidateBin) ?? findNapasBankByCodeOrBin(rawCandidateCode);
    const sepayMeta = resolveSePayBankMeta(
      rawCandidateCode || napasEntry?.code,
      rawCandidateBin || napasEntry?.bin,
    );
    const bankBin = napasEntry?.bin || sepayMeta.bankBin;
    const bankCode = napasEntry?.code || sepayMeta.bankCode;
    const bankName = napasEntry?.nameVi || sepayMeta.bankName;
    const orderPrefix =
      candidate.sepayOrderPrefix.trim().replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'TRYVIBE';
    const amountVnd = Math.max(1_000, Math.round(rawAmountVnd));
    const transferContent = buildSePayTransferContent('KT2026', orderPrefix);
    const emvPayload = buildVietQrPayload('KT2026', amountVnd, {
      bankBin,
      accountNo,
      accountName,
      description: transferContent,
    });
    const emvCoCrcValid = verifyVietQrEmvCoCrc16(emvPayload);
    if (!emvCoCrcValid) {
      return buildProbeResponse(group, provider, ctx.startedAt, ctx.checkedAt, false, 'Không thể sinh chuỗi mã VietQR chuẩn EMVCo NAPAS 247 với thông tin đã nhập.', ErrorCode.INTEGRATION_VERIFY_FAILED, 'EMVCO_CRC16_BUILD_FAILED');
    }

    const qrArtifacts = await renderVietQrArtifacts('KT2026', amountVnd, emvPayload);
    const vietqrQuicklinkQuery = new URLSearchParams({
      amount: String(amountVnd),
      addInfo: transferContent,
      accountName,
    });

    return buildProbeResponse(
      group,
      provider,
      ctx.startedAt,
      ctx.checkedAt,
      true,
      `Đã tạo mã VietQR kiểm tra chuẩn NAPAS 247 cho tài khoản ${accountNo} (${bankName}) — số tiền ${amountVnd.toLocaleString('vi-VN')} ₫.`,
      null,
      null,
      {
        bankCode,
        bankBin,
        bankName,
        accountNo,
        accountName,
        amountVnd,
        transferContent,
        qrImageUrl: `https://img.vietqr.io/image/${encodeURIComponent(bankBin)}-${encodeURIComponent(accountNo)}-compact2.png?${vietqrQuicklinkQuery.toString()}`,
        sepayQrImageUrl: buildSePayQrImageUrl({
          accountNo,
          bankCode: sepayMeta.bankCode,
          amountVnd,
          transferContent,
          template: 'compact2',
        }),
        qrSvgDataUrl: qrArtifacts.qrSvgDataUrl,
        qrPayload: emvPayload,
        emvCoCrcValid,
        livePaymentEnabled: candidate.livePaymentEnabled,
      },
    );
  }
}
