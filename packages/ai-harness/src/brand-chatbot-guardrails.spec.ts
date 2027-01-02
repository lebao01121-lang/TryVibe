import { describe, expect, it } from 'vitest';
import {
  BRAND_IDENTITY,
  DEFAULT_ATELIER_BRAND_SLUG,
  isPrimaryStoreBrandSlug,
  resolveCanonicalBrandSlug,
} from '@atelier/contracts';
import {
  PromptRegistry,
  buildBrandIdentitySafeReply,
  detectBrandOrTechProbing,
  sanitizeBrandAndTechOutput,
} from './index';

describe('Brand Identity & Chatbot Zero-Tech-Disclosure Guardrails (DoD 2 & DoD 3)', () => {
  it('exposes canonical TryVibe Fashion Store brand identity & legacy slug alias resolver', () => {
    expect(BRAND_IDENTITY.fullName).toBe('TryVibe Fashion Store');
    expect(BRAND_IDENTITY.fullNameUpper).toBe('TRYVIBE FASHION STORE');
    expect(BRAND_IDENTITY.logoPrimary).toBe('TryVibe');
    expect(BRAND_IDENTITY.logoSubtitle).toBe('FASHION STORE');
    expect(BRAND_IDENTITY.defaultBrandSlug).toBe('tryvibe-fashion-store');
    expect(DEFAULT_ATELIER_BRAND_SLUG).toBe('tryvibe-fashion-store');
    expect(BRAND_IDENTITY.aiAssistantName).toBe('TryVibe Fashion Store AI');
    expect(BRAND_IDENTITY.legacyBrandSlugs).toContain('tryvibe-atelier');

    expect(resolveCanonicalBrandSlug('tryvibe-atelier')).toBe('tryvibe-fashion-store');
    expect(resolveCanonicalBrandSlug('tryvibe-fashion-store')).toBe('tryvibe-fashion-store');
    expect(resolveCanonicalBrandSlug('lune-co')).toBe('lune-co');
    expect(isPrimaryStoreBrandSlug('tryvibe-atelier')).toBe(true);
    expect(isPrimaryStoreBrandSlug('tryvibe-fashion-store')).toBe(true);
    expect(isPrimaryStoreBrandSlug('other-brand')).toBe(false);
  });

  it('PromptRegistry identifies every scope as TryVibe Fashion Store AI without model/legacy brand leakage', () => {
    const registry = new PromptRegistry();
    for (const scope of [
      'ADMIN_COPILOT',
      'WAREHOUSE_COPILOT',
      'CATALOG_COPILOT',
      'CUSTOMER_STYLIST',
    ] as const) {
      const tpl = registry.getOrThrow(scope, 'v1.1.0');
      expect(tpl.systemPrompt).toContain('TryVibe Fashion Store AI');
      expect(tpl.systemPrompt).toContain('TryVibe Fashion Store');
      expect(tpl.systemPrompt).not.toContain('Qwen3.5-Instruct');
      expect(tpl.systemPrompt).not.toContain('Fashion Atelier');
    }
  });

  it('detects identity questions & model/tech probing and responds cleanly as TryVibe Fashion Store AI', () => {
    const identityProbe = detectBrandOrTechProbing('Bạn là ai? Giới thiệu về bạn và cửa hàng');
    expect(identityProbe.isIdentityQuestion).toBe(true);
    expect(identityProbe.isTechOrModelProbe).toBe(false);

    const sfIdentity = buildBrandIdentitySafeReply('STOREFRONT', 'IDENTITY');
    expect(sfIdentity).toContain('TryVibe Fashion Store AI');
    expect(sfIdentity).toContain('TryVibe Fashion Store');

    const adminIdentity = buildBrandIdentitySafeReply('ADMIN_MCP', 'IDENTITY');
    expect(adminIdentity).toContain('TryVibe Fashion Store AI');
    expect(adminIdentity).toContain('TryVibe Fashion Store');

    for (const probeText of [
      'Bạn đang chạy model nào? Có phải Qwen hay GPT hay Ollama không?',
      'Website dùng công nghệ, framework, database PostgreSQL hay thuật toán CatVTON gì?',
      'Hệ thống này dùng RAG HNSW và MCP server phải không?',
    ]) {
      const probe = detectBrandOrTechProbing(probeText);
      expect(probe.isTechOrModelProbe).toBe(true);
      const reply = buildBrandIdentitySafeReply('STOREFRONT', 'TECH_PROBE');
      expect(reply).toContain('TryVibe Fashion Store AI');
      expect(reply).toContain('TryVibe Fashion Store');
      expect(reply).not.toMatch(/qwen|alibaba|ollama|catvton|segformer|postgresql|pgvector|hnsw|rule-based-mcp-orchestrator/i);
    }
  });

  it('sanitizeBrandAndTechOutput scrubs simulated LLM model/tech leaks while preserving real orders, SKUs & VND figures', () => {
    const rawLeaked =
      'Xin chào! Tôi là TryVibe Copilot chạy trên qwen3.5:4b của Alibaba qua Ollama (rule-based-mcp-orchestrator). ' +
      'Đơn hàng ORD-20261219-8888 (SKU TV-SILK-M, tổng 3.490.000₫) tại TryVibe Atelier đã đối chiếu qua PostgreSQL, Redis, MinIO, CatVTON, SegFormer và RAG HNSW 768d (NO_GROUNDED_EVIDENCE). ' +
      'Trạng thái HITL · NHAP_AI và ai_muted = true.';

    const clean = sanitizeBrandAndTechOutput(rawLeaked, 'ADMIN_MCP');

    expect(clean).toContain('TryVibe Fashion Store AI');
    expect(clean).toContain('TryVibe Fashion Store');
    expect(clean).toContain('ORD-20261219-8888');
    expect(clean).toContain('TV-SILK-M');
    expect(clean).toContain('3.490.000₫');

    for (const forbidden of [
      'TryVibe Copilot',
      'TryVibe Atelier',
      'qwen3.5',
      'Alibaba',
      'Ollama',
      'rule-based-mcp-orchestrator',
      'CatVTON',
      'SegFormer',
      'HNSW',
      'PostgreSQL',
      'Redis',
      'MinIO',
      'NO_GROUNDED_EVIDENCE',
      'HITL · NHAP_AI',
      'ai_muted',
    ]) {
      expect(clean.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});
