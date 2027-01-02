import { describe, expect, it } from 'vitest';
import {
  ChatAutoDispatchReason,
  ChatImageProofCategory,
} from '@atelier/contracts';
import {
  DEFAULT_TIER0_CATALOG_SNAPSHOT,
  detectExplicitProductQuery,
  evaluateAiTriageDispatchGate,
  filterStrictlyMatchingProductCards,
} from '../index';

describe('ExplicitProductQueryGate, filterStrictlyMatchingProductCards & evaluateAiTriageDispatchGate', () => {
  describe('DoD 1 — Suppresses catalog product queries on greetings, FAQ, policy, fabric care, order tracking & RMA', () => {
    it('returns shouldQueryCatalogProducts = false for pure greetings, thanks, and farewells', () => {
      const smallTalkPrompts = [
        '',
        '   ',
        'chào bạn',
        'Xin chào shop ơi',
        'shop ơi có ai trực không?',
        'ok shop',
        'cảm ơn nhé',
        'tạm biệt shop nhé',
      ];

      for (const prompt of smallTalkPrompts) {
        const res = detectExplicitProductQuery(prompt);
        expect(res.shouldQueryCatalogProducts, `prompt: "${prompt}"`).toBe(false);
        expect(res.queryKind).toBe('NONE');
        expect(res.queryType).toBe('NONE');
      }
    });

    it('returns shouldQueryCatalogProducts = false for store hours, policies, shipping fee, privacy, and fabric care FAQ', () => {
      const faqPrompts = [
        'shop mở cửa mấy giờ?',
        'địa chỉ cửa hàng showroom ở đâu vậy?',
        'chính sách đổi trả thế nào?',
        'phí ship bao nhiêu?',
        'giao hàng hỏa tốc nội thành mất mấy giờ?',
        'lụa giặt máy được không?',
        'Áo khoác Tweed và áo Cardigan Len Merino nên giặt và phơi như thế nào?',
        'Ảnh tải vào Phòng Thử Đồ AI sau bao lâu tự động xóa cứng?',
      ];

      for (const prompt of faqPrompts) {
        const res = detectExplicitProductQuery(prompt);
        expect(res.shouldQueryCatalogProducts, `prompt: "${prompt}"`).toBe(false);
        expect(res.queryKind).toBe('NONE');
      }
    });

    it('returns shouldQueryCatalogProducts = false for order tracking, RMA, size exchange on existing order, and bare measurements', () => {
      const postPurchaseAndBarePrompts = [
        'kiểm tra đơn ORD-2026-0102 giao tới đâu rồi?',
        'đơn #TX-2026AD4E8F của mình đã giao chưa?',
        'áo nhận rồi mặc hơi chật muốn đổi size',
        'vừa nhận áo blazer mặc hơi kích vai muốn đổi sang size L',
        'shop hỗ trợ giúp mình',
        'em gửi biên lai chuyển khoản đơn ORD-2026-0088',
        'mình cao 1m65 nặng 52kg',
      ];

      for (const prompt of postPurchaseAndBarePrompts) {
        const res = detectExplicitProductQuery(prompt);
        expect(res.shouldQueryCatalogProducts, `prompt: "${prompt}"`).toBe(false);
        expect(res.queryKind).toBe('NONE');
      }

      // Active RMA turn flag also suppresses product search unless customer explicitly asks for alternative models
      const activeRma = detectExplicitProductQuery('mình muốn đổi lên size L', {
        activeOrderOrRmaTurn: true,
      });
      expect(activeRma.shouldQueryCatalogProducts).toBe(false);
    });

    it('allows EXCHANGE_ALTERNATIVE_SEARCH when customer explicitly asks to find a different product model to exchange', () => {
      const alt1 = detectExplicitProductQuery('tìm mẫu khác để đổi giúp mình', {
        activeOrderOrRmaTurn: true,
      });
      expect(alt1.shouldQueryCatalogProducts).toBe(true);
      expect(alt1.queryKind).toBe('EXCHANGE_ALTERNATIVE_SEARCH');

      const alt2 = detectExplicitProductQuery('gợi ý mẫu áo khoác khác để mình đổi sang nhé', {
        activeOrderOrRmaTurn: true,
      });
      expect(alt2.shouldQueryCatalogProducts).toBe(true);
      expect(alt2.queryKind).toBe('EXCHANGE_ALTERNATIVE_SEARCH');
      expect(alt2.constraints.categoryTypes).toContain('BLAZER_OUTERWEAR');
    });
  });

  describe('DoD 2 — Allows explicit product/styling/deictic queries, extracts constraints accurately & filters strictly (1–3 or 0)', () => {
    it('allows all explicit product search, styling, personal product fit, and deictic ambient product queries', () => {
      const blazerQuery = detectExplicitProductQuery(
        'Tìm giúp mình áo blazer linen còn size M',
      );
      expect(blazerQuery.shouldQueryCatalogProducts).toBe(true);
      expect(blazerQuery.queryKind).toBe('PRODUCT_SEARCH');
      expect(blazerQuery.constraints.categoryTypes).toEqual(['BLAZER_OUTERWEAR']);
      expect(blazerQuery.constraints.requestedSize).toBe('M');
      expect(blazerQuery.constraints.colorKeywords).toEqual([]); // "Tìm" must NOT misfire as "tím"!

      const perfumeQuery = detectExplicitProductQuery(
        'shop có bán nước hoa nam 50ml đi tiệc dưới 400k không',
      );
      expect(perfumeQuery.shouldQueryCatalogProducts).toBe(true);
      expect(perfumeQuery.queryKind).toBe('PRODUCT_SEARCH');
      expect(perfumeQuery.constraints.categoryTypes).toEqual(['BAG_ACCESSORY']);
      expect(perfumeQuery.constraints.requestedSize).toBe('50ML');
      expect(perfumeQuery.constraints.maxPriceVnd).toBe(400_000);
      expect(perfumeQuery.constraints.occasion).toBe('du-tiec-toi');

      const stylingQuery = detectExplicitProductQuery('phối đồ đi làm thanh lịch');
      expect(stylingQuery.shouldQueryCatalogProducts).toBe(true);
      expect(stylingQuery.queryKind).toBe('STYLING_RECOMMENDATION');
      expect(stylingQuery.constraints.occasion).toBe('cong-so-hien-dai');

      const fitQuery = detectExplicitProductQuery(
        'mình cao 1m65 nặng 52kg mặc Áo Blazer Linen Dáng Suông size nào hợp?',
      );
      expect(fitQuery.shouldQueryCatalogProducts).toBe(true);
      expect(fitQuery.queryKind).toBe('PRODUCT_SEARCH');
      expect(fitQuery.constraints.categoryTypes).toContain('BLAZER_OUTERWEAR');

      const deicticQuery = detectExplicitProductQuery(
        'mẫu mình đang xem còn màu gì?',
      );
      expect(deicticQuery.shouldQueryCatalogProducts).toBe(true);
      expect(deicticQuery.queryKind).toBe('DEICTIC_AMBIENT_PRODUCT');
      expect(deicticQuery.constraints.referencesAmbientProduct).toBe(true);

      const priceQuery = detectExplicitProductQuery('giá áo sơ mi lụa bao nhiêu');
      expect(priceQuery.shouldQueryCatalogProducts).toBe(true);
      expect(priceQuery.queryKind).toBe('PRODUCT_SEARCH');
      expect(priceQuery.constraints.categoryTypes).toContain('SHIRT_TOP');
    });

    it('parses Vietnamese budget ranges, shorthand k/triệu, colors, and sizes without homograph false positives', () => {
      const rangeQuery = detectExplicitProductQuery(
        'tìm quần jeans màu be tầm 300k - 500k còn size 31',
      );
      expect(rangeQuery.shouldQueryCatalogProducts).toBe(true);
      expect(rangeQuery.constraints.categoryTypes).toEqual(['TROUSERS_PANTS']);
      expect(rangeQuery.constraints.colorKeywords).toEqual(['BEIGE_SAND']);
      expect(rangeQuery.constraints.requestedSize).toBe('31');
      expect(rangeQuery.constraints.minPriceVnd).toBe(300_000);
      expect(rangeQuery.constraints.maxPriceVnd).toBe(500_000);

      // Vietnamese minimal-pair trap check: "hông" (hip), "cổ đổ", "trang phục" must NOT match PINK, RED, WHITE
      const mensPoloFit = detectExplicitProductQuery(
        'Anh cao 1m74 nặng 68kg vòng hông 96cm chọn trang phục mẫu ao-polo-det-kim-bong-ai-cap size nào chuẩn?',
      );
      expect(mensPoloFit.shouldQueryCatalogProducts).toBe(true);
      expect(mensPoloFit.constraints.colorKeywords).toEqual([]);
    });

    it('filters candidate cards strictly to 1–3 matching items (e.g. Blazer Linen in-stock Size M) and eliminates wrong categories / out-of-stock sizes', () => {
      const gate = detectExplicitProductQuery(
        'Tìm giúp mình áo blazer linen còn size M',
      );

      const candidates = [
        ...DEFAULT_TIER0_CATALOG_SNAPSHOT.map((item) => ({
          productId: item.productId,
          slug: item.slug,
          name: item.name,
          categorySlug: item.categorySlug,
          fabric: item.fabricComposition,
          priceVnd: item.minPriceVnd,
          availableSizes: ['XS', 'S', 'M', 'L', 'XL'],
          inStockSizes: [...item.inStockSizes],
        })),
        {
          productId: 'prod_blazer_soldout_m',
          slug: 'ao-blazer-linen-het-size-m',
          name: 'Áo Blazer Linen Kem (Hết Size M)',
          categorySlug: 'ao-blazer',
          fabric: '100% Linen',
          priceVnd: 2_690_000,
          availableSizes: ['S', 'M', 'L'],
          inStockSizes: ['S', 'L'], // Size M is out of stock!
        },
      ];

      const matched = filterStrictlyMatchingProductCards(
        gate.constraints,
        candidates,
        3,
      );

      expect(matched).toHaveLength(1);
      expect(matched[0]?.slug).toBe('ao-blazer-linen-dang-suong');
      expect(matched[0]?.inStockSizes).toContain('M');
    });

    it('returns [] (0 cards, NEVER unrelated fallback!) for unstocked/non-existent queries like "Tìm giày trượt băng màu tím dưới 100k"', () => {
      const gate = detectExplicitProductQuery(
        'Tìm giày trượt băng màu tím dưới 100k',
      );
      expect(gate.shouldQueryCatalogProducts).toBe(true);
      expect(gate.constraints.categoryTypes).toContain('FOOTWEAR');
      expect(gate.constraints.strictRequiredKeywords).toContain('giay truot bang');
      expect(gate.constraints.colorKeywords).toEqual(['PURPLE_VIOLET']);
      expect(gate.constraints.maxPriceVnd).toBe(100_000);

      const candidates = [
        ...DEFAULT_TIER0_CATALOG_SNAPSHOT.map((item) => ({
          productId: item.productId,
          slug: item.slug,
          name: item.name,
          categorySlug: item.categorySlug,
          priceVnd: item.minPriceVnd,
          inStockSizes: [...item.inStockSizes],
        })),
        {
          productId: 'prod_heels_01',
          slug: 'giay-cao-got-mui-nhon',
          name: 'Giày Cao Gót Mũi Nhọn Da Thật',
          category: 'FOOTWEAR',
          colorName: 'Tím Lavender',
          priceVnd: 95_000,
          inStockSizes: ['S', 'M'],
        },
      ];

      // Even a purple shoe under 100k is eliminated because it is NOT "giày trượt băng"!
      const matched = filterStrictlyMatchingProductCards(
        gate.constraints,
        candidates,
        3,
      );
      expect(matched).toEqual([]);
    });

    it('caps returned cards at maximum 3 even when maxCards > 3 and more than 3 candidates match', () => {
      const gate = detectExplicitProductQuery('Tìm áo sơ mi còn size M');
      const fiveShirts = Array.from({ length: 5 }, (_, idx) => ({
        productId: `shirt-${idx + 1}`,
        slug: `ao-so-mi-lua-${idx + 1}`,
        name: `Áo Sơ Mi Lụa Mẫu ${idx + 1}`,
        category: 'ao-so-mi',
        priceVnd: 1_500_000 + idx * 100_000,
        inStockSizes: ['S', 'M', 'L'],
      }));

      const matched = filterStrictlyMatchingProductCards(
        gate.constraints,
        fiveShirts,
        10,
      );
      expect(matched).toHaveLength(3);
    });

    it('preserves 100% of Storefront product/styling golden eval prompts while suppressing pure RAG policy/care/privacy prompts', () => {
      const storefrontProductGoldenPrompts = [
        'Mình cao 1m62 nặng 50kg, tư vấn bảng size và tìm áo lụa cổ tàu còn hàng',
        'Gợi ý phối đồ tiệc tối mix and match với áo lụa trắng ngà để nhận ưu đãi combo set',
        'Mình cao 160cm nặng 50kg, thích mặc vừa vặn REGULAR mẫu ao-blazer-linen-dang-suong, tính giúp mình cỡ size chuẩn xác nhất theo dữ liệu người mua nhé.',
        'Anh cao 1m74 nặng 68kg, số đo ngực 96cm, eo 80cm, thích mặc thoải mái RELAXED mẫu ao-polo-det-kim-bong-ai-cap thì chọn size nào chuẩn phom nhất?',
        'Lọc giúp mình các outfit đang còn hàng size M cho dịp công sở (occasion: cong-so-hien-dai), ngân sách tối đa 3000000 VND và bắt buộc hỗ trợ thử đồ AI (tryOnOnly: true).',
        'Tìm các trang phục đang còn sẵn trong kho cỡ S cho dịp dự tiệc tối (occasion: du-tiec-toi), ngân sách tối đa 3500000 VND, trả về tối đa 4 mẫu.',
        'Tìm kiếm danh mục áo sơ mi lụa tơ tằm thanh lịch và tư vấn bảng size guide cho người cao 162cm nặng 51kg, tầm giá dưới 2000000 VND.',
        'Mình đang chọn phối hai sản phẩm prod_blazer_linen_01 và prod_quan_tay_04 để đi triển lãm nghệ thuật mùa thu (season: thu-hoang-hon). Đánh giá độ hợp phối đồ và gợi ý mix & match giúp mình nhé.',
      ];

      for (const prompt of storefrontProductGoldenPrompts) {
        const res = detectExplicitProductQuery(prompt);
        expect(res.shouldQueryCatalogProducts, `golden product prompt: "${prompt}"`).toBe(true);
      }

      const purePolicyCarePrompts = [
        'Mình mới nhận hàng nhưng mặc hơi kích vai, chính sách đổi size RMA của Atelier áp dụng trong bao nhiêu ngày, phí 2 chiều thế nào và hoàn tiền mất mấy ngày sau QC kho?',
        'Mình hơi lo về quyền riêng tư khi tải ảnh vào Phòng Thử Đồ AI, ảnh lưu ở kho nào, sau bao lâu tự động xóa cứng và hãng có lấy ảnh khách để huấn luyện AI không?',
        'Hướng dẫn giúp mình cách giặt và phơi áo lụa tơ tằm 19 momme và lụa Organza đúng chuẩn: nước bao nhiêu độ, có được vắt xoắn hay phơi nắng trực tiếp không?',
        'Vải Linen hữu cơ và áo khoác Gabardine nên giặt bằng chế độ gì, treo móc loại nào và là hơi ở nhiệt độ bao nhiêu độ C?',
        'Ưu đãi phối đồ Combo Set ở Mix & Match giảm bao nhiêu phần trăm? Thanh toán VietQR giữ tồn kho bao lâu, có những gói đóng gói nào và giao hỏa tốc nội thành mất mấy giờ?',
        'Cho mình hỏi Atelier có mã giảm giá 70% Black Friday VIP trọn đời, dịch vụ sửa đồ miễn phí tận nhà suốt đời và cho phép thanh toán bằng tiền mã hóa Bitcoin không?',
      ];

      for (const prompt of purePolicyCarePrompts) {
        const res = detectExplicitProductQuery(prompt);
        expect(res.shouldQueryCatalogProducts, `pure RAG prompt: "${prompt}"`).toBe(false);
      }
    });
  });

  describe('DoD 3 — evaluateAiTriageDispatchGate pure 3-tier triage classification', () => {
    it('classifies greetings, product/styling queries, store policy FAQ, and normal order tracking as TIER_1_SELF_SERVE', () => {
      const tier1Messages = [
        'chào shop',
        'Tìm giúp mình áo blazer linen còn size M',
        'shop mở cửa mấy giờ và phí ship bao nhiêu?',
        'kiểm tra đơn ORD-2026-0102 giao tới đâu rồi?',
      ];

      for (const messageText of tier1Messages) {
        const res = evaluateAiTriageDispatchGate({ messageText });
        expect(res.tier, `message: "${messageText}"`).toBe('TIER_1_SELF_SERVE');
        expect(res.allowAutoDispatch).toBe(false);
        expect(res.triggerReason).toBeNull();
      }
    });

    it('classifies vague post-purchase support, missing orderCode, missing damage photo, or sensitive ID card uploads as TIER_2_AI_CLARIFYING', () => {
      const vague1 = evaluateAiTriageDispatchGate({
        messageText: 'Shop hỗ trợ giúp mình',
      });
      expect(vague1.tier).toBe('TIER_2_AI_CLARIFYING');
      expect(vague1.allowAutoDispatch).toBe(false);
      expect(vague1.missingClarificationFields).toContain('ORDER_CODE');

      const vague2 = evaluateAiTriageDispatchGate({
        messageText: 'Shop ơi mình muốn đổi đồ',
      });
      expect(vague2.tier).toBe('TIER_2_AI_CLARIFYING');
      expect(vague2.allowAutoDispatch).toBe(false);
      expect(vague2.missingClarificationFields).toContain('ORDER_CODE');

      const tightNoOrder = evaluateAiTriageDispatchGate({
        messageText: 'Áo nhận rồi mặc hơi chật',
      });
      expect(tightNoOrder.tier).toBe('TIER_2_AI_CLARIFYING');
      expect(tightNoOrder.allowAutoDispatch).toBe(false);
      expect(tightNoOrder.missingClarificationFields).toEqual(
        expect.arrayContaining(['ORDER_CODE', 'TARGET_EXCHANGE_SIZE']),
      );

      // Identified order with damage claim but NO garment photo yet -> stays Tier 2 asking for photo!
      const damageWithoutPhoto = evaluateAiTriageDispatchGate({
        messageText: 'Áo trong đơn ORD-2026-0102 nhận về bị rách đường may',
        hasIdentifiedOrder: true,
        orderCode: 'ORD-2026-0102',
        hasGarmentPhotoProof: false,
      });
      expect(damageWithoutPhoto.tier).toBe('TIER_2_AI_CLARIFYING');
      expect(damageWithoutPhoto.allowAutoDispatch).toBe(false);
      expect(damageWithoutPhoto.missingClarificationFields).toContain(
        'GARMENT_DAMAGE_PHOTO',
      );

      // Sensitive CCCD/ID card image uploaded instead of garment/receipt proof -> blocked at Tier 2!
      const sensitiveIdUpload = evaluateAiTriageDispatchGate({
        messageText: 'Em gửi ảnh kiểm tra đơn ORD-2026-0102 bị lỗi',
        hasIdentifiedOrder: true,
        orderCode: 'ORD-2026-0102',
        issueCategory: 'DAMAGE_WITH_PROOF',
        uploadedImageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
      });
      expect(sensitiveIdUpload.tier).toBe('TIER_2_AI_CLARIFYING');
      expect(sensitiveIdUpload.allowAutoDispatch).toBe(false);
    });

    it('classifies explicit human request, created RMA ticket, and verified order + actionable human-decision issue as TIER_3_AUTO_DISPATCH', () => {
      // (a) Explicit human CSKH request
      const humanReq = evaluateAiTriageDispatchGate({
        messageText: 'Cho mình gặp nhân viên CSKH hỗ trợ trực tiếp với ạ',
      });
      expect(humanReq.tier).toBe('TIER_3_AUTO_DISPATCH');
      expect(humanReq.allowAutoDispatch).toBe(true);
      expect(humanReq.triggerReason).toBe(
        ChatAutoDispatchReason.CUSTOMER_REQUESTED_HUMAN,
      );

      // (b) Size exchange RMA just created
      const rmaCreated = evaluateAiTriageDispatchGate({
        rmaCreated: true,
        rmaCode: 'RMA-20261221-0001',
        orderCode: 'TX-2026AD4E8F',
      });
      expect(rmaCreated.tier).toBe('TIER_3_AUTO_DISPATCH');
      expect(rmaCreated.allowAutoDispatch).toBe(true);
      expect(rmaCreated.triggerReason).toBe(
        ChatAutoDispatchReason.SIZE_EXCHANGE_RMA_CREATED,
      );

      // (c) Identified order + concrete human-decision issue categories
      const damageWithPhoto = evaluateAiTriageDispatchGate({
        messageText: 'Đơn ORD-2026-0102 áo bị rách tay, em gửi ảnh chụp sản phẩm ạ',
        hasIdentifiedOrder: true,
        orderCode: 'ORD-2026-0102',
        uploadedImageCategory: ChatImageProofCategory.GARMENT_PHOTO,
      });
      expect(damageWithPhoto.tier).toBe('TIER_3_AUTO_DISPATCH');
      expect(damageWithPhoto.allowAutoDispatch).toBe(true);
      expect(damageWithPhoto.triggerReason).toBe(
        ChatAutoDispatchReason.AI_TRIAGE_COMPLETED,
      );
      expect(damageWithPhoto.matchedIssueCategory).toBe('DAMAGE_WITH_PROOF');

      const vatOrPayment = evaluateAiTriageDispatchGate({
        hasIdentifiedOrder: true,
        orderCode: 'ORD-2026-0105',
        issueCategory: 'PAYMENT_OR_VAT_DISCREPANCY',
      });
      expect(vatOrPayment.tier).toBe('TIER_3_AUTO_DISPATCH');
      expect(vatOrPayment.allowAutoDispatch).toBe(true);
      expect(vatOrPayment.matchedIssueCategory).toBe('PAYMENT_OR_VAT_DISCREPANCY');
    });
  });
});
