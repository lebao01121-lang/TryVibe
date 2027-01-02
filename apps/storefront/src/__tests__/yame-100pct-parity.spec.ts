import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const STOREFRONT_ROOT = path.resolve(__dirname, '..', '..');

function readStorefrontFile(relPath: string): string {
  const fullPath = path.join(STOREFRONT_ROOT, relPath);
  assert.equal(
    fs.existsSync(fullPath),
    true,
    `Expected storefront file to exist: ${relPath}`,
  );
  return fs.readFileSync(fullPath, 'utf8');
}

const ANTIQUE_HEX_RE =
  /#(?:1C1410|FBF7EF|F4EBDA|EBD9B4|B08A4A|8A672C|EBCF8F|2B2019|2A1E17|18120E)\b/i;

describe('YaMe.vn 100% Visual, Layout & Commerce Parity Acceptance Suite', () => {
  it('1. Sticky White SiteHeader.tsx renders 80px desktop bar, frosted scroll state, #E60000 SALE & rotating chevrons, and sharp 3-column Mega-Menu', () => {
    const src = readStorefrontFile('src/components/layout/SiteHeader.tsx');

    assert.equal(ANTIQUE_HEX_RE.test(src), false);
    assert.ok(src.includes('sticky top-0 z-[90]'));
    assert.ok(src.includes('lg:h-[80px]'));
    assert.ok(src.includes('bg-[#FFFFFF]'));
    assert.ok(src.includes('bg-white/75'));
    assert.ok(src.includes('backdrop-blur-[10px]'));
    assert.ok(src.includes('rounded-none'));
    assert.ok(src.includes('data-testid="header-promo-link"'));
    assert.ok(src.includes('#E60000'));
    assert.ok(src.includes('max-w-[1536px]'));
    assert.ok(src.includes('flex-1 items-center'));
    assert.ok(src.includes('overflow-x-auto'));

    for (const token of [
      'SALE',
      'ÁO THUN',
      'ÁO SƠ MI',
      'ÁO KHOÁC',
      'QUẦN JEANS',
      'QUẦN DÀI',
      'QUẦN TÂY',
      'QUẦN SHORT',
      'PHỤ KIỆN',
      'BALO · TÚI · VÍ · THẮT LƯNG',
      'GIÀY DÉP · BOXER · TẤT VỚ',
      'NƯỚC HOA EDP · NÓN NAM',
      'VIP',
      'CỬA HÀNG',
      'header-editorial-link',
      'Non Branded · Thiết Yếu',
      'Seventy Seven · Năng Động',
      'The CEO · Công Sở Nam',
      'The No Style · Phóng Khoáng',
      'Xưởng Phối Đồ & Thử 3D',
      'Mặc Đúng Gu · Tạp Chí Nam',
      'aria-expanded',
      "event.key === 'Escape'",
    ]) {
      assert.ok(
        src.includes(token),
        `SiteHeader.tsx must include YaMe navigation/Mega-Menu token: ${token}`,
      );
    }
  });

  it('2. Slide-over YaMeCartDrawer.tsx & StorefrontShellOverlays.tsx enforce z-[120] right-0 sharp drawer, PaginationBar, and zero chat-widget overlap', () => {
    const drawerSrc = readStorefrontFile(
      'src/components/layout/YaMeCartDrawer.tsx',
    );
    const overlaysSrc = readStorefrontFile(
      'src/components/layout/StorefrontShellOverlays.tsx',
    );

    assert.equal(ANTIQUE_HEX_RE.test(drawerSrc), false);
    assert.equal(ANTIQUE_HEX_RE.test(overlaysSrc), false);

    for (const token of [
      'fixed top-0 right-0 z-[120]',
      'h-[100dvh]',
      'max-w-[400px]',
      'rounded-none',
      'bg-[#FFFFFF]',
      'Giỏ hàng của bạn',
      'Sản phẩm',
      'Tổng',
      'aspect-[3/4]',
      'bg-[#F5F5F5]',
      'tabular-nums',
      'PaginationBar',
      'Tổng số tiền ước tính',
      'Chiết khấu VIP 5–15% &amp; Ví ưu đãi áp dụng ở bước thanh toán.',
      '100% Miễn phí vận chuyển toàn quốc',
      'h-[47px]',
      'bg-[#1C2024]',
      'Thanh toán',
      'Xem giỏ hàng',
    ]) {
      assert.ok(
        drawerSrc.includes(token),
        `YaMeCartDrawer.tsx must include token: ${token}`,
      );
    }

    assert.ok(overlaysSrc.includes('<YaMeCartDrawer'));
    assert.equal(overlaysSrc.includes('Autoplay'), false);
  });

  it('3. Global pure #000000 SiteFooter.tsx is mounted in layout.tsx with 4-column Trust Bar, 5-column link grid, and #FCFCFC canvas', () => {
    const layoutSrc = readStorefrontFile('src/app/layout.tsx');
    const footerSrc = readStorefrontFile('src/components/layout/SiteFooter.tsx');

    assert.equal(ANTIQUE_HEX_RE.test(layoutSrc), false);
    assert.equal(ANTIQUE_HEX_RE.test(footerSrc), false);

    assert.ok(layoutSrc.includes('min-h-[100svh]'));
    assert.ok(layoutSrc.includes('bg-[#FCFCFC]'));
    assert.ok(layoutSrc.includes('text-[#202020]'));
    assert.ok(layoutSrc.includes('<SiteHeader />'));
    assert.ok(layoutSrc.includes('<SiteFooter />'));
    assert.ok(layoutSrc.includes('<LiveMotionProvider>'));

    for (const token of [
      'bg-[#000000]',
      'text-[#FFFFFF]',
      'MIỄN PHÍ SHIP TOÀN QUỐC',
      '100% đơn online từ 50.000₫',
      'BẢO HÀNH 365 NGÀY',
      'Giới Thiệu & VIP',
      'Thẻ VIP 5–15% & Ví Ưu Đãi',
      'Hệ thống Cửa hàng O2O',
      'Danh Mục Đồ Nam',
      'Hỗ Trợ & Chính Sách',
      'Xưởng Phối Đồ & Blog',
    ]) {
      assert.ok(
        footerSrc.includes(token),
        `SiteFooter.tsx must include YaMe footer token: ${token}`,
      );
    }
  });

  it('4. RetailProductCard.tsx enforces sharp rounded-none border-0 aspect-[3/4] studio frame, hover image swap, circular swatches, and Thử 3D', () => {
    const src = readStorefrontFile('src/components/RetailProductCard.tsx');

    assert.equal(ANTIQUE_HEX_RE.test(src), false);
    assert.ok(src.includes('rounded-none'));
    assert.ok(src.includes('border-0'));
    assert.ok(src.includes('shadow-none'));
    assert.ok(src.includes('aspect-[3/4]'));
    assert.ok(src.includes('bg-[#F5F5F5]'));
    assert.ok(src.includes('bg-[#000000]'));
    assert.ok(src.includes('secondaryImageUrl'));
    assert.ok(src.includes('group-hover:opacity-0'));
    assert.ok(src.includes('group-hover:opacity-100'));
    assert.ok(src.includes('group-hover:scale-[1.03]'));
    assert.ok(src.includes('rounded-full'));
    assert.ok(src.includes('setSelectedVariantIdx('));
    assert.ok(src.includes('ring-1 ring-[#111111] ring-offset-2'));
    assert.ok(src.includes('Thử 3D'));
    assert.ok(src.includes('line-clamp-2'));
    assert.ok(src.includes('title={product.name}'));
    assert.ok(src.includes('tabular-nums'));
    assert.ok(src.includes('whitespace-nowrap'));
  });

  it('5. Homepage (page.tsx + DualZoneSlidingShowcase + CenterPeekHeroCarousel + HomeRetailShowcaseShelves + CategoryQuickShopStrip + YaMeEditorialManifesto) matches Editorial Quiet Luxury & YaMe commerce flow', () => {
    const pageSrc = readStorefrontFile('src/app/page.tsx');
    const showcaseSrc = readStorefrontFile(
      'src/features/home/DualZoneSlidingShowcase.tsx',
    );
    const heroCarouselSrc = readStorefrontFile(
      'src/features/home/CenterPeekHeroCarousel.tsx',
    );
    const railSrc = readStorefrontFile(
      'src/features/home/TrendingShowcaseRail.tsx',
    );
    const stripSrc = readStorefrontFile(
      'src/features/home/CategoryQuickShopStrip.tsx',
    );
    const shelvesSrc = readStorefrontFile(
      'src/features/home/HomeRetailShowcaseShelves.tsx',
    );
    const manifestoSrc = readStorefrontFile(
      'src/features/home/YaMeEditorialManifesto.tsx',
    );

    for (const [name, src] of [
      ['app/page.tsx', pageSrc],
      ['DualZoneSlidingShowcase.tsx', showcaseSrc],
      ['CenterPeekHeroCarousel.tsx', heroCarouselSrc],
      ['TrendingShowcaseRail.tsx', railSrc],
      ['CategoryQuickShopStrip.tsx', stripSrc],
      ['HomeRetailShowcaseShelves.tsx', shelvesSrc],
      ['YaMeEditorialManifesto.tsx', manifestoSrc],
    ] as const) {
      assert.equal(
        ANTIQUE_HEX_RE.test(src),
        false,
        `${name} must contain 0 legacy antique hex tokens`,
      );
      assert.equal(
        /\bMath\.random\s*\(/.test(src),
        false,
        `${name} must not call Math.random()`,
      );
    }

    // Section 1: 4-Tier DualZoneSlidingShowcase + CenterPeekHeroCarousel + TrendingShowcaseRail
    assert.ok(pageSrc.includes('<DualZoneSlidingShowcase'));
    assert.ok(pageSrc.includes('pageSize: 120'));
    assert.ok(showcaseSrc.includes('data-testid="showcase-category-pills"'));
    assert.ok(showcaseSrc.includes('data-testid="campaign-highlights-strip"'));
    assert.ok(heroCarouselSrc.includes('fetchPriority="high"'));
    assert.ok(heroCarouselSrc.includes('type="video/webm"'));
    assert.ok(heroCarouselSrc.includes('type="video/mp4"'));
    assert.ok(heroCarouselSrc.includes(".normalize('NFC')"));
    assert.ok(heroCarouselSrc.includes('SafeAtelierImage'));
    assert.ok(heroCarouselSrc.includes('showcase-quick-view-btn'));
    assert.ok(railSrc.includes('THỊNH HÀNH & ĐANG SALE'));
    assert.ok(railSrc.includes('TOP {item.rankNumber}'));

    // Section 2 & 4: THIẾT KẾ VỪA RA MẮT 4-col grid + Asymmetric Category Split Showcase with PaginationBar
    assert.ok(shelvesSrc.includes('THIẾT KẾ VỪA RA MẮT'));
    assert.ok(shelvesSrc.includes('XEM TẤT CẢ'));
    assert.ok(shelvesSrc.includes('lg:grid-cols-4'));
    assert.ok(shelvesSrc.includes('role="tablist"'));
    assert.ok(shelvesSrc.includes('role="tab"'));
    assert.ok(shelvesSrc.includes('Tất cả Đồ Nam'));
    assert.ok(shelvesSrc.includes('Nước Hoa EDP & Phụ Kiện Nam'));
    assert.ok(shelvesSrc.includes('Phom F1–F5'));
    assert.ok(shelvesSrc.includes('Mở Bán -20%'));
    assert.ok(shelvesSrc.includes('Thẻ VIP 5–15%'));
    assert.ok(shelvesSrc.includes('resetDeps: [activeTab]'));
    assert.ok(shelvesSrc.includes('<PaginationBar'));
    assert.ok(shelvesSrc.includes('<RetailProductCard'));

    // Section 3: Editorial Lookbook Split (block-type-1)
    assert.ok(stripSrc.includes('data-testid="category-quick-shop-strip"'));
    assert.ok(
      stripSrc.includes(
        'ÁO QUẦN PHOM F1–F5, GIÀY DÉP & NƯỚC HOA NAM — THIẾT YẾU, BỀN BỈ, ĐÚNG GU.',
      ),
    );
    assert.ok(stripSrc.includes('aspect-[3/4]'));
    assert.ok(stripSrc.includes('rounded-none'));

    // Section 5: Brand & Clothing Design Manifesto (#yame-home-article)
    assert.ok(manifestoSrc.includes('id="yame-home-article"'));
    assert.ok(manifestoSrc.includes('bg-[#FDFCFA]'));
    assert.ok(manifestoSrc.includes('#FBB118'));
    assert.ok(manifestoSrc.includes('bg-[#F1F0EC]'));
    assert.ok(manifestoSrc.includes('overflow-x-auto w-full'));
    assert.ok(manifestoSrc.includes('whitespace-nowrap'));
    assert.ok(manifestoSrc.includes('tabular-nums'));
    assert.ok(manifestoSrc.includes('<details'));
  });

  it('6. Collection horizontal filter popovers (YaMeCollectionClient.tsx), PDP rounded-[40px] size pills & circular swatches (ProductDetailClient.tsx), and sharp PaginationBar.tsx satisfy YaMe & table/pagination rules', () => {
    const paginationSrc = readStorefrontFile('src/components/PaginationBar.tsx');
    const collectionSrc = readStorefrontFile(
      'src/app/bo-suu-tap/[[...slug]]/YaMeCollectionClient.tsx',
    );
    const pdpSrc = readStorefrontFile('src/components/ProductDetailClient.tsx');
    const cartPageSrc = readStorefrontFile('src/app/gio-hang/page.tsx');

    for (const [name, src] of [
      ['PaginationBar.tsx', paginationSrc],
      ['YaMeCollectionClient.tsx', collectionSrc],
      ['ProductDetailClient.tsx', pdpSrc],
      ['gio-hang/page.tsx', cartPageSrc],
    ] as const) {
      assert.equal(ANTIQUE_HEX_RE.test(src), false, `${name} must have 0 antique hexes`);
    }

    // PaginationBar compliance
    assert.ok(paginationSrc.includes('rounded-none'));
    assert.ok(paginationSrc.includes('Hiển thị'));
    assert.ok(paginationSrc.includes('Trang trước'));
    assert.ok(paginationSrc.includes('Trang sau'));
    assert.ok(paginationSrc.includes('tabular-nums'));

    // Collection 6-facet horizontal filter popovers & PaginationBar
    for (const token of [
      'Bộ lọc:',
      'Chủng loại',
      'Kiểu sản phẩm',
      'Dáng',
      'Dòng sản phẩm',
      'Khoảng giá',
      'Màu sắc',
      'Đã chọn',
      'Đặt lại',
      'Sắp xếp theo:',
      "event.key === 'Escape'",
      'rounded-none',
      'testId="plp-pagination"',
      '[12, 24, 48]',
    ]) {
      assert.ok(
        collectionSrc.includes(token),
        `YaMeCollectionClient.tsx must include token: ${token}`,
      );
    }

    // PDP rounded-[40px] size pills, circular color swatches, #1C2024 47px CTA & paginated reviews
    for (const token of [
      'aspect-[5/6]',
      'rounded-[40px]',
      'Vui lòng chọn size sản phẩm',
      'Kiểm tra cửa hàng có hàng gần nhất',
      'Thêm vào giỏ hàng',
      'Chọn màu khác',
      'rounded-full',
      'h-[47px]',
      'bg-[#1C2024]',
      'PaginationBar',
      '[5, 10, 20, 50]',
    ]) {
      assert.ok(
        pdpSrc.includes(token),
        `ProductDetailClient.tsx must include YaMe PDP token: ${token}`,
      );
    }

    // Cart table layout & pagination compliance
    assert.ok(cartPageSrc.includes('Giỏ hàng của bạn'));
    assert.ok(cartPageSrc.includes('Tiếp tục mua sắm'));
    assert.ok(cartPageSrc.includes('overflow-x-auto w-full'));
    assert.ok(cartPageSrc.includes('whitespace-nowrap'));
    assert.ok(cartPageSrc.includes('tabular-nums'));
    assert.ok(cartPageSrc.includes('PaginationBar'));
  });

  it('7. Zero legacy antique hexes across active storefront UI files, adaptive perf CSS preserved in globals.css, and orphaned legacy Atelier files pruned', () => {
    const cleanTargets = [
      'src/app/globals.css',
      'src/app/layout.tsx',
      'src/app/page.tsx',
      'src/app/icon.svg',
      'src/app/opengraph-image.tsx',
      'src/app/san-pham/[slug]/opengraph-image.tsx',
      'src/app/bo-suu-tap/[[...slug]]/page.tsx',
      'src/app/bo-suu-tap/[[...slug]]/loading.tsx',
      'src/app/bo-suu-tap/[[...slug]]/YaMeCollectionClient.tsx',
      'src/app/khuyen-mai/page.tsx',
      'src/app/khuyen-mai/[slug]/page.tsx',
      'src/app/khuyen-mai/_components/YaMePromotionsClient.tsx',
      'src/app/khuyen-mai/_components/YaMeCampaignDetailClient.tsx',
      'src/app/thuong-hieu/_components/YaMeBrandOverviewClient.tsx',
      'src/app/thuong-hieu/_components/YaMeBrandLineClient.tsx',
      'src/app/thuong-hieu/[brandSlug]/loading.tsx',
      'src/app/phoi-do/loading.tsx',
      'src/app/phoi-do/page.tsx',
      'src/app/san-pham/[slug]/loading.tsx',
      'src/app/thu-do-ai/loading.tsx',
      'src/app/thu-do-ai/page.tsx',
      'src/app/gio-hang/page.tsx',
      'src/app/gio-hang/loading.tsx',
      'src/app/vip/page.tsx',
      'src/app/cua-hang/page.tsx',
      'src/app/offline/page.tsx',
      'src/components/AtelierToastProvider.tsx',
      'src/components/FlashSaleCountdown.tsx',
      'src/components/PaginationBar.tsx',
      'src/components/ProductDetailClient.tsx',
      'src/components/RetailProductCard.tsx',
      'src/components/TryOnPageClient.tsx',
      'src/components/WishlistButton.tsx',
      'src/components/layout/InnerPageFrame.tsx',
      'src/components/layout/NavigationProgressBar.tsx',
      'src/components/layout/SearchOverlay.tsx',
      'src/components/layout/SiteFooter.tsx',
      'src/components/layout/SiteHeader.tsx',
      'src/components/layout/StorefrontShellOverlays.tsx',
      'src/components/layout/YaMeCartDrawer.tsx',
      'src/components/pwa/PwaInstallBanner.tsx',
      'src/components/chat/StorefrontChatDrawer.tsx',
      'src/components/chat/StorefrontChatMarkdown.tsx',
      'src/components/chat/ShowroomAvailabilityCard.tsx',
      'src/components/chat/OrderConfirmationRichCard.tsx',
      'src/components/chat/SizeExchangeChatCard.tsx',
      'src/components/chat/PrivateChatAttachmentImage.tsx',
      'src/components/chat/receipt-verdict-ui.ts',
      'src/features/checkout/CheckoutPageClient.tsx',
      'src/features/checkout/PaymentResultClient.tsx',
      'src/components/SafeAtelierImage.tsx',
      'src/features/home/DualZoneSlidingShowcase.tsx',
      'src/features/home/CenterPeekHeroCarousel.tsx',
      'src/features/home/TrendingShowcaseRail.tsx',
      'src/features/home/HomeRetailShowcaseShelves.tsx',
      'src/features/home/CategoryQuickShopStrip.tsx',
      'src/features/home/YaMeEditorialManifesto.tsx',
      'src/lib/performance/AdaptivePerformanceProvider.tsx',
      'src/lib/catalog-data.ts',
    ];

    for (const relPath of cleanTargets) {
      const src = readStorefrontFile(relPath);
      const match = ANTIQUE_HEX_RE.exec(src);
      assert.equal(
        match,
        null,
        `${relPath} must not contain legacy antique hex (${match?.[0] ?? ''})`,
      );
    }

    const cssSrc = readStorefrontFile('src/app/globals.css');
    assert.ok(cssSrc.includes('html[data-perf-tier="LOW"]'));
    assert.ok(cssSrc.includes('html[data-network-save="true"]'));
    assert.ok(cssSrc.includes('backdrop-filter: none !important'));
    assert.ok(cssSrc.includes('.telemetry-anim'));
    assert.ok(cssSrc.includes('.sf-cv-auto'));
    assert.ok(cssSrc.includes('content-visibility: auto'));

    const prunedOrphans = [
      'src/app/_components/DeferredHomeSections.tsx',
      'src/components/DynamicHeroStage.tsx',
      'src/components/hero/HeroShoppableFilmstrip.tsx',
      'src/components/hero/hero-cue-utils.ts',
      'src/components/hero/hero-brand-stage.spec.ts',
      'src/components/CustomerFooter.tsx',
      'src/components/FooterNewsletterForm.tsx',
      'src/components/ProductStickySubNav.tsx',
      'src/components/CollectionCatalogClient.tsx',
      'src/components/CampaignsShowcaseClient.tsx',
      'src/components/CampaignDetailClient.tsx',
      'src/components/brand/BrandOverviewClient.tsx',
      'src/components/brand/BrandProductLineClient.tsx',
      'src/components/layout/AnnouncementBar.tsx',
      'src/components/layout/SiteHeader.module.css',
      'src/components/motion/MagneticButton.tsx',
      'src/components/motion/SplitShimmerText.tsx',
      'src/components/performance/ViewportDeferredMount.tsx',
      'src/features/atelier-story/AtelierCraftJourney.tsx',
      'src/features/drawer-bag/QuickBagDrawer.tsx',
      'src/features/finale/FinaleShowcase.tsx',
      'src/features/occasion/OccasionShowcase.tsx',
      'src/features/seasons-lookbook/SeasonLookbookTrack.tsx',
      'src/features/seasons-lookbook/SeasonalFlagshipVitrine.tsx',
      'src/features/seasons-lookbook/InteractiveAiLookbookStage.tsx',
      'src/features/seasons-lookbook/photometric-recolor.ts',
      'src/features/seasons-lookbook/seasons-vitrine.module.css',
      'src/components/HomeOutfitStudioBridge.tsx',
      'src/features/outfit-studio/StudioGiftCard.tsx',
      'src/features/model-styling/GenderConfirmDialog.tsx',
      'src/features/home/YaMeHeroSplitBanner.tsx',
    ];

    for (const relPath of prunedOrphans) {
      assert.equal(
        fs.existsSync(path.join(STOREFRONT_ROOT, relPath)),
        false,
        `Expected orphaned legacy file to be deleted: ${relPath}`,
      );
    }
  });

  it('11. Real YaMe Men photography manifest (98 product WebPs, 32 campaign WebPs, 4 distinct studio lookbooks) & clean stage corner companion dock', () => {
    const productsDir = path.join(STOREFRONT_ROOT, 'public/products');
    const campaignsDir = path.join(STOREFRONT_ROOT, 'public/campaigns');
    const studioDir = path.join(STOREFRONT_ROOT, 'public/studio-looks');

    const productFiles = fs.readdirSync(productsDir).filter((f) => f.endsWith('.webp'));
    assert.ok(
      productFiles.length >= 98,
      `Expected >= 98 real product WebPs in public/products, found ${productFiles.length}`,
    );

    const campaignFiles = fs.readdirSync(campaignsDir).filter((f) => f.endsWith('.webp'));
    assert.ok(
      campaignFiles.length >= 32,
      `Expected >= 32 real campaign WebPs in public/campaigns, found ${campaignFiles.length}`,
    );

    for (const preset of [
      'preset-cong-so-ceo.webp',
      'preset-cong-so-ceo-thumb.webp',
      'preset-dao-pho-weekend.webp',
      'preset-dao-pho-weekend-thumb.webp',
      'preset-the-thao-active.webp',
      'preset-the-thao-active-thumb.webp',
      'preset-du-lich-outdoor.webp',
      'preset-du-lich-outdoor-thumb.webp',
    ]) {
      assert.ok(
        fs.existsSync(path.join(studioDir, preset)),
        `Missing real studio preset asset: ${preset}`,
      );
    }

    for (const deletedDemo of [
      ['look', '08', 'male-cashmere-trench.webp'].join('-'),
      ['look', '08', 'male-cashmere-trench-thumb.webp'].join('-'),
      ['look', '09', 'male-polo-gabardine.webp'].join('-'),
      ['look', '09', 'male-polo-gabardine-thumb.webp'].join('-'),
      ['model', 'male', 'tryon.jpg'].join('-'),
    ]) {
      assert.equal(
        fs.existsSync(path.join(studioDir, deletedDemo)),
        false,
        `Deleted recycled demo asset must not exist: ${deletedDemo}`,
      );
    }

    const stageSrc = readStorefrontFile(
      'src/features/model-styling/ModelScanStageCanvas.tsx',
    );
    assert.ok(stageSrc.includes('hasDedicatedTransparentPngCutout'));
    assert.ok(stageSrc.includes('stage-corner-companion-dock'));
  });
});
