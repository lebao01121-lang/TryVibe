import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  KolKpiContractStatus,
  KolKpiScopeType,
  KolVideoPayoutStatus,
  KolVideoPlatform,
  KolVideoVerificationMethod,
  type KolProductKpiContractDto,
  type KolVideoSubmissionDto,
} from '@atelier/contracts';
import {
  computeKpiContractProgress,
  computeUnsettledKolBonuses,
  extractHashtagsFromCaption,
  formatKolCommissionPct,
  parseHashtagInputList,
  validateOfficialHttpsVideoUrl,
} from '@/components/tabs/affiliates/kol-affiliate-helpers';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(THIS_DIR, '../..');

function readAdminSrc(relPath: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, relPath), 'utf8');
}

describe('Stage 2 & Stage 3 — KOL Volume KPI Contracts, Video View Anti-View-Bot & Standalone /kol-portal/[token]', () => {
  it('parses brand hashtags (Unicode-aware) and enforces strict official HTTPS video domains against SSRF', () => {
    assert.deepEqual(parseHashtagInputList('tryvibe, #ThoiTrangThuDong  #tryvibe'), [
      '#tryvibe',
      '#thoitrangthudong',
    ]);
    assert.deepEqual(parseHashtagInputList('   '), ['#tryvibe']);
    assert.equal(formatKolCommissionPct(850), '8.50%');
    assert.equal(formatKolCommissionPct(undefined), null);
    assert.equal(formatKolCommissionPct(null), null);
    assert.equal(formatKolCommissionPct(Number.NaN), null);

    assert.deepEqual(
      extractHashtagsFromCaption('Phối đồ công sở cùng #TryVibe và #ÁoSơMiLụa2026!'),
      ['#tryvibe', '#áosơmilụa2026'],
    );

    const okTikTok = validateOfficialHttpsVideoUrl(
      'https://www.tiktok.com/@linh_atelier/video/7429988776655443322',
    );
    assert.equal(okTikTok.valid, true);
    assert.equal(okTikTok.detectedPlatform, KolVideoPlatform.TIKTOK);

    const okReels = validateOfficialHttpsVideoUrl(
      'https://www.instagram.com/reel/C9xYz123Abc/',
    );
    assert.equal(okReels.valid, true);
    assert.equal(okReels.detectedPlatform, KolVideoPlatform.INSTAGRAM_REELS);

    const rejectHttp = validateOfficialHttpsVideoUrl(
      'http://www.tiktok.com/@linh/video/123',
    );
    assert.equal(rejectHttp.valid, false);
    assert.match(rejectHttp.errorVi ?? '', /https:\/\//i);

    const rejectPrivateHost = validateOfficialHttpsVideoUrl(
      'https://127.0.0.1:4007/internal/marketing/kol-videos',
    );
    assert.equal(rejectPrivateHost.valid, false);
    assert.match(rejectPrivateHost.errorVi ?? '', /TikTok|Facebook Reels/i);
  });

  it('computes KPI volume milestone progress and excludes fraudHold / anomalyFlag / settled rows from VietQR settlement preview', () => {
    const activeContract: KolProductKpiContractDto = {
      id: 'c-1',
      contractCode: 'KPI-001',
      affiliateId: 'aff-1',
      titleVi: 'KPI Áo Sơ Mi Lụa',
      scopeType: KolKpiScopeType.PRODUCT,
      targetProductIds: ['prod-1'],
      targetProductNames: ['Áo Sơ Mi Lụa Tơ Tằm'],
      milestones: [
        { tierOrder: 1, targetSoldQty: 100, bonusVnd: 2_000_000, labelVi: 'Mốc 100 chiếc' },
        { tierOrder: 2, targetSoldQty: 500, bonusVnd: 10_000_000, labelVi: 'Mốc 500 chiếc' },
      ],
      returnEscrowDays: 14,
      startsAt: '2026-12-01T00:00:00.000Z',
      pendingEscrowQty: 35,
      cancelledOrRmaQty: 8,
      qualifiedNetQty: 250,
      unlockedBonusVnd: 2_000_000,
      settledBonusVnd: 500_000,
      unlockedTiers: [1],
      fraudHold: false,
      status: KolKpiContractStatus.ACTIVE,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    };

    const fraudHeldContract: KolProductKpiContractDto = {
      ...activeContract,
      id: 'c-2',
      contractCode: 'KPI-002',
      unlockedBonusVnd: 15_000_000,
      settledBonusVnd: 0,
      fraudHold: true,
    };

    const progress = computeKpiContractProgress(activeContract);
    assert.equal(progress.qualifiedQty, 250);
    assert.equal(progress.activeTargetQty, 500);
    assert.equal(progress.percent, 50);

    const baseVideo: KolVideoSubmissionDto = {
      id: 'v-1',
      affiliateId: 'aff-1',
      platform: KolVideoPlatform.TIKTOK,
      videoUrl: 'https://www.tiktok.com/@kol/video/1',
      externalVideoId: '1',
      verificationMethod: KolVideoVerificationMethod.PORTAL_SUBMIT,
      captionText: '#tryvibe',
      detectedHashtags: ['#tryvibe'],
      hashtagMatched: true,
      isPublic: true,
      publishedAt: '2026-12-01T00:00:00.000Z',
      publicDaysCount: 10,
      viewsCount: 240_000,
      likesCount: 9_200,
      commentsCount: 410,
      sharesCount: 180,
      engagementRateBps: 408,
      attributedClicksCount: 95,
      attributedOrdersCount: 12,
      calculatedViewRewardVnd: 1_200_000,
      cappedViewRewardVnd: 1_200_000,
      anomalyFlag: false,
      payoutStatus: KolVideoPayoutStatus.APPROVED_FOR_PAYOUT,
      settlementId: null,
      lastSyncedAt: '2026-12-15T00:00:00.000Z',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    };

    const anomalyVideo: KolVideoSubmissionDto = {
      ...baseVideo,
      id: 'v-2',
      cappedViewRewardVnd: 5_000_000,
      anomalyFlag: true,
      payoutStatus: KolVideoPayoutStatus.ANOMALY_REVIEW,
    };

    const settledVideo: KolVideoSubmissionDto = {
      ...baseVideo,
      id: 'v-3',
      cappedViewRewardVnd: 3_000_000,
      settlementId: 'settle-99',
      payoutStatus: KolVideoPayoutStatus.SETTLED,
    };

    const bonuses = computeUnsettledKolBonuses({
      affiliateId: 'aff-1',
      kpiContracts: [activeContract, fraudHeldContract],
      videos: [baseVideo, anomalyVideo, settledVideo],
    });
    assert.equal(bonuses.unsettledKpiBonusVnd, 1_500_000);
    assert.equal(bonuses.eligibleContractCount, 1);
    assert.equal(bonuses.unsettledViewBonusVnd, 1_200_000);
    assert.equal(bonuses.eligibleVideoCount, 1);
  });

  it('enforces Table-First + Slide-Over Drawers, mandatory PaginationBar + overflow-x-auto w-full, and VietQR kpiBonusVnd + viewBonusVnd breakdown on /admin/affiliates', () => {
    const tabSrc = readAdminSrc('components/tabs/AffiliateReferralTab.tsx');
    const kpiSrc = readAdminSrc('components/tabs/affiliates/KolKpiContractsPanel.tsx');
    const videoSrc = readAdminSrc('components/tabs/affiliates/KolVideoViewRewardsPanel.tsx');
    const tokenDrawerSrc = readAdminSrc('components/tabs/affiliates/KolPortalTokenDrawer.tsx');

    assert.ok(tabSrc.includes('Hợp đồng KPI Sản lượng'));
    assert.ok(tabSrc.includes('Video & Thưởng View'));
    assert.ok(tabSrc.includes('Cấp link Cổng KOL'));
    assert.ok(tabSrc.includes('Thưởng đạt KPI sản lượng'));
    assert.ok(tabSrc.includes('Thưởng Lượt xem Video/Hashtag'));
    assert.ok(tabSrc.includes('Thuế TNCN khấu trừ 10%'));
    assert.ok(tabSrc.includes('Thực chi VietQR'));

    for (const [name, src] of [
      ['KolKpiContractsPanel.tsx', kpiSrc],
      ['KolVideoViewRewardsPanel.tsx', videoSrc],
      ['KolPortalTokenDrawer.tsx', tokenDrawerSrc],
    ] as const) {
      assert.ok(src.includes('usePagination('), `${name} must use usePagination`);
      assert.ok(src.includes('<PaginationBar'), `${name} must render PaginationBar`);
      assert.ok(src.includes('overflow-x-auto w-full'), `${name} must wrap tables in overflow-x-auto w-full`);
      assert.ok(src.includes('layout="drawer"'), `${name} must use AdminModalShell layout="drawer"`);
      assert.equal(
        /\p{Extended_Pictographic}/u.test(src),
        false,
        `${name} must contain 0 cartoon emojis`,
      );
    }

    assert.ok(kpiSrc.includes('/api/v1/admin/kol-kpi-contracts'));
    assert.ok(kpiSrc.includes('/api/v1/admin/kol-kpi-contracts/reconcile'));
    assert.ok(kpiSrc.includes('Cảnh báo đơn trùng bất thường'));

    assert.ok(videoSrc.includes('/api/v1/admin/kol-view-rules'));
    assert.ok(videoSrc.includes('/api/v1/admin/kol-videos'));
    assert.ok(videoSrc.includes('Cảnh báo nghi vấn buff view — Chờ duyệt tay'));
    assert.ok(videoSrc.includes('Duyệt mở khóa'));
    assert.ok(videoSrc.includes('Từ chối chi'));
  });

  it('enforces standalone isolation, robots noindex, Dark/Light html+body sync, credentials: omit, PaginationBar, and 0 emojis on /kol-portal/[token]', () => {
    const pageSrc = readAdminSrc('app/kol-portal/[token]/page.tsx');
    const viewSrc = readAdminSrc('components/kol-portal/PublicKolPortalView.tsx');

    assert.ok(pageSrc.includes('PublicKolPortalView'));
    assert.ok(pageSrc.includes('index: false'));
    assert.ok(pageSrc.includes('follow: false'));

    assert.equal(viewSrc.includes('AdminLedgerWorkspace'), false);
    assert.equal(viewSrc.includes('adminFetch('), false);
    assert.ok(viewSrc.includes("credentials: 'omit'"));
    assert.ok(viewSrc.includes('/api/v1/public/kol-portal/'));
    assert.ok(viewSrc.includes('atelier-admin-dark'));
    assert.ok(viewSrc.includes('TRYVIBE_KOL_CREATOR_OAUTH_RESULT'));
    assert.ok(viewSrc.includes('TikTok Display API'));
    assert.ok(viewSrc.includes('Facebook / Instagram Reels'));
    assert.ok(viewSrc.includes('usePagination('));
    assert.ok(viewSrc.includes('<PaginationBar'));
    assert.ok(viewSrc.includes('overflow-x-auto w-full'));
    assert.equal(
      /\p{Extended_Pictographic}/u.test(viewSrc),
      false,
      'PublicKolPortalView.tsx must contain 0 cartoon emojis',
    );
  });
});
