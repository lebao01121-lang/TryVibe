import { describe, expect, it, vi } from 'vitest';
import {
  AgencySettingGroup,
  DecryptedAgencyRuntimeSnapshotSchema,
  ErrorCode,
} from '@atelier/contracts';
import { loadOrderRmaConfig } from '../config/env';
import { RuntimeShippingConfigController } from '../controllers/runtime-shipping-config.controller';
import { RuntimeShippingConfigSyncService } from './runtime-shipping-config-sync.service';
import { ShippingProviderRegistry } from './shipping-provider.registry';

describe('RuntimeShippingConfigSyncService & RuntimeShippingConfigController (:4006 0s Hot-Reload)', () => {
  function createHarness() {
    const config = loadOrderRmaConfig();
    config.nodeEnv = 'test';
    config.internalServiceSecret = 'Order_HotSync_Secret_2026!';
    config.shipping.ghn.token = null;
    config.shipping.ghn.shopId = null;
    config.shipping.ghtk.token = null;
    config.shipping.ahamove.token = null;
    if (config.shipping.viettelpost) {
      config.shipping.viettelpost.token = null;
    }

    const registry = new ShippingProviderRegistry(config);
    const syncService = new RuntimeShippingConfigSyncService(config, registry);
    const controller = new RuntimeShippingConfigController(config, syncService);
    return { config, registry, syncService, controller };
  }

  it('verifies x-internal-secret using constant-time check and skips startup fetch in test mode', async () => {
    const { config, syncService, controller } = createHarness();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await syncService.onModuleInit();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    expect(() => controller.applyRuntimeConfig({}, {})).toThrow(/x-internal-secret/i);
    expect(() =>
      controller.applyRuntimeConfig({}, { 'x-internal-secret': 'invalid-secret' }),
    ).toThrow(/x-internal-secret/i);

    await expect(
      controller.probeRuntimeConfig(
        { group: AgencySettingGroup.SHIPPING_WAREHOUSE },
        { 'x-internal-secret': 'invalid-secret' },
      ),
    ).rejects.toThrow(/x-internal-secret/i);
    expect(config.shipping.ghn.token).toBeNull();
  });

  it('probes origin warehouse & carrier tokens without mutating live config on failure', async () => {
    const { config, registry, controller } = createHarness();
    const originalOriginName = config.shipping.originName;

    // 1. GHN enabled without shopId/token -> fails probe cleanly without mutating live config
    const failedGhnProbe = await controller.probeRuntimeConfig(
      {
        group: AgencySettingGroup.SHIPPING_WAREHOUSE,
        provider: 'ghn',
        candidatePayload: {
          originWarehouseName: 'Kho Quận 1 Sài Gòn',
          ghnEnabled: true,
          ghnShopId: '',
          ghnToken: '',
        },
      },
      { 'x-internal-secret': config.internalServiceSecret },
    );

    expect(failedGhnProbe.success).toBe(true);
    expect(failedGhnProbe.data?.ok).toBe(false);
    expect(failedGhnProbe.data?.errorCode).toBe(ErrorCode.INTEGRATION_VERIFY_FAILED);
    expect(failedGhnProbe.data?.providerStatuses.ghn.mode).toBe('SANDBOX_LOCAL');
    expect(config.shipping.originName).toBe(originalOriginName);
    expect(registry.getProviderStatuses().ghn.mode).toBe('SANDBOX_LOCAL');

    // 2. Valid probe with GHN + GHTK enabled -> returns LIVE providerStatuses without mutating live config
    const okProbe = await controller.probeRuntimeConfig(
      {
        group: AgencySettingGroup.SHIPPING_WAREHOUSE,
        candidatePayload: {
          originWarehouseName: 'Kho Trung Tâm Quận 1',
          originPhone: '0909123456',
          originAddress: '45 Lý Tự Trọng, Phường Bến Nghé, Quận 1, TP.HCM',
          originProvinceCode: '79',
          originProvinceName: 'TP. Hồ Chí Minh',
          originDistrictCode: '760',
          originDistrictName: 'Quận 1',
          originWardCode: '26740',
          originWardName: 'Phường Bến Nghé',
          ghnEnabled: true,
          ghnShopId: '198877',
          ghnToken: 'ghn-live-token-xyz',
          ghtkEnabled: true,
          ghtkToken: 'ghtk-live-token-xyz',
        },
      },
      { 'x-internal-secret': config.internalServiceSecret },
    );

    expect(okProbe.data?.ok).toBe(true);
    expect(okProbe.data?.providerStatuses.ghn).toMatchObject({
      mode: 'LIVE',
      configured: true,
    });
    expect(okProbe.data?.providerStatuses.ghtk).toMatchObject({
      mode: 'LIVE',
      configured: true,
    });
    expect(okProbe.data?.providerStatuses.ahamove.mode).toBe('SANDBOX_LOCAL');
    // Live config still unmutated!
    expect(registry.getProviderStatuses().ghn.mode).toBe('SANDBOX_LOCAL');
  });

  it('mutates ORDER_CONFIG_TOKEN.shipping in-place and falls back to SANDBOX_LOCAL when <carrier>Enabled === false', () => {
    const { config, registry, controller } = createHarness();

    const snapshot = DecryptedAgencyRuntimeSnapshotSchema.parse({
      legal_einvoice: {},
      payment_banking: {},
      shipping_warehouse: {
        originWarehouseName: 'Kho Flagship Thảo Điền',
        originPhone: '02838889999',
        originAddress: '14 Xuân Thủy, Phường Thảo Điền, TP. Thủ Đức, TP.HCM',
        originProvinceCode: '79',
        originProvinceName: 'TP. Hồ Chí Minh',
        originDistrictCode: '769',
        originDistrictName: 'Thành phố Thủ Đức',
        originWardCode: '27088',
        originWardName: 'Phường Thảo Điền',
        ghnEnabled: true,
        ghnShopId: '246810',
        ghnToken: 'ghn-prod-token-2026',
        ghnFromDistrictId: 3695,
        ghnFromWardCode: '90737',
        ghnSandbox: false,
        ghtkEnabled: true,
        ghtkToken: 'ghtk-prod-token-2026',
        ahamoveEnabled: true,
        ahamoveToken: 'ahamove-prod-token-2026',
        viettelpostEnabled: true,
        viettelpostToken: 'vtp-prod-token-2026',
        viettelpostGroupAddressId: 556677,
      },
      omnichannel: {},
      email_oauth: {},
      generatedAt: new Date().toISOString(),
    });

    const applied = controller.applyRuntimeConfig(
      { snapshot },
      { 'x-internal-secret': config.internalServiceSecret },
    );

    expect(applied.success).toBe(true);
    expect(config.shipping.originName).toBe('Kho Flagship Thảo Điền');
    expect(config.shipping.originProvinceCode).toBe('79');
    expect(config.shipping.ghn.apiUrl).toBe(
      'https://online-gateway.ghn.vn/shiip/public-api',
    );
    expect(registry.getProviderStatuses()).toEqual({
      ghn: { mode: 'LIVE', configured: true },
      ghtk: { mode: 'LIVE', configured: true },
      ahamove: { mode: 'LIVE', configured: true },
      viettelpost: { mode: 'LIVE', configured: true },
    });

    // Disabling carriers sets active tokens in memory to null -> clean SANDBOX_LOCAL fallback
    const disabledSnapshot = DecryptedAgencyRuntimeSnapshotSchema.parse({
      ...snapshot,
      shipping_warehouse: {
        ...snapshot.shipping_warehouse,
        ghnEnabled: false,
        ghtkEnabled: false,
        ahamoveEnabled: false,
        viettelpostEnabled: false,
      },
    });

    controller.applyRuntimeConfig(disabledSnapshot, {
      'x-internal-secret': config.internalServiceSecret,
    });

    expect(config.shipping.ghn.token).toBeNull();
    expect(config.shipping.ghtk.token).toBeNull();
    expect(config.shipping.ahamove.token).toBeNull();
    expect(config.shipping.viettelpost?.token).toBeNull();
    expect(registry.getProviderStatuses()).toEqual({
      ghn: { mode: 'SANDBOX_LOCAL', configured: false },
      ghtk: { mode: 'SANDBOX_LOCAL', configured: false },
      ahamove: { mode: 'SANDBOX_LOCAL', configured: false },
      viettelpost: { mode: 'SANDBOX_LOCAL', configured: false },
    });
  });
});
