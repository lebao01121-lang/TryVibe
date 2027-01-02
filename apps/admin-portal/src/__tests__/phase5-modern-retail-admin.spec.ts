import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SPEC_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = resolve(SPEC_DIR, '..');

function readAdminSrc(relPath: string): string {
  return readFileSync(resolve(SRC_ROOT, relPath), 'utf8');
}

const LEGACY_ANTIQUE_HEXES = [
  '#FBF7EF',
  '#F4EBDA',
  '#EBCF8F',
  '#1C1410',
  '#B08A4A',
] as const;

function assertZeroLegacyAntiqueHexes(relPath: string, src: string): void {
  const upper = src.toUpperCase();
  for (const hex of LEGACY_ANTIQUE_HEXES) {
    assert.equal(
      upper.includes(hex),
      false,
      `${relPath} must not contain legacy antique hex ${hex}`,
    );
  }
}

describe('UI Redesign Phase 5 — Modern Retail Ops Admin Portal (:3001)', () => {
  it('defines Modern Retail Ops Light & Dark semantic tokens in globals.css with zero legacy #FFFDF9/#16100C topbar leftovers', () => {
    const css = readAdminSrc('app/globals.css');
    const upper = css.toUpperCase();

    for (const token of [
      '@custom-variant dark',
      '.atelier-admin-dark',
      '--adm-sidebar-bg: #111214',
      '--adm-canvas: #F6F6F7',
      '--adm-surface: #FFFFFF',
      '--adm-border:',
      '--adm-text:',
      '--adm-text-muted:',
      '--adm-canvas: #0F1012',
      '--adm-surface: #17181C',
      'prefers-reduced-motion: reduce',
      "data-perf-tier='LOW'",
    ]) {
      assert.ok(css.includes(token), `globals.css missing "${token}"`);
    }

    assert.equal(
      upper.includes('#FFFDF9'),
      false,
      'globals.css must not keep legacy #FFFDF9 topbar override',
    );
    assert.equal(
      upper.includes('#16100C'),
      false,
      'globals.css must not keep legacy #16100C dark topbar override',
    );
  });

  it('exposes Cmd/Ctrl+K Command Palette, live numeric badges (0 static text pills), and BRAND_IDENTITY.fullName in AdminLedgerWorkspace.tsx', () => {
    const src = readAdminSrc('components/AdminLedgerWorkspace.tsx');

    assert.ok(src.includes('data-testid="admin-command-palette-trigger"'));
    assert.ok(src.includes('data-testid="admin-command-palette-modal"'));
    assert.match(
      src,
      /(?:metaKey\s*\|\|\s*[a-zA-Z_$][\w$]*\.ctrlKey|ctrlKey\s*\|\|\s*[a-zA-Z_$][\w$]*\.metaKey)/,
      'AdminLedgerWorkspace.tsx must listen for Cmd/Ctrl+K shortcut',
    );
    assert.match(
      src,
      /(?:toLowerCase\(\)\s*===\s*['"]k['"]|\.key\s*===\s*['"]k['"])/i,
      'AdminLedgerWorkspace.tsx must handle the K key for Cmd/Ctrl+K',
    );

    for (const badgeExpr of [
      'pendingOrdersRma > 0',
      'lowStockCount > 0',
      'openPoCount > 0',
    ]) {
      assert.ok(
        src.includes(badgeExpr),
        `AdminLedgerWorkspace.tsx must preserve live numeric badge "${badgeExpr}"`,
      );
    }

    assert.equal(src.includes('item.badgeText'), false);
    assert.equal(src.includes('getBadgeToneClasses'), false);
    assert.ok(src.includes('BRAND_IDENTITY.fullName'));
    assert.equal(src.includes('TryVibe Atelier'), false);
    assert.equal(src.includes('TRYVIBE ATELIER'), false);
    assert.equal(src.includes('qwen3.5:4b'), false);
    assertZeroLegacyAntiqueHexes('components/AdminLedgerWorkspace.tsx', src);
  });

  it('verifies representative tabs across all 4 Phase 5 slices have 0 legacy hexes, preserve PaginationBar + overflow-x-auto, and align 5-tier VIP in CRM', () => {
    const representativeTabs: ReadonlyArray<{
      relPath: string;
      expectsPaginationBar: boolean;
    }> = [
      { relPath: 'components/tabs/DashboardOverviewTab.tsx', expectsPaginationBar: true },
      { relPath: 'components/tabs/OrdersRmaTab.tsx', expectsPaginationBar: true },
      { relPath: 'components/tabs/InventoryLedgerTab.tsx', expectsPaginationBar: true },
      { relPath: 'components/tabs/CatalogMatrixTab.tsx', expectsPaginationBar: true },
      { relPath: 'components/tabs/CrmModerationTab.tsx', expectsPaginationBar: true },
      { relPath: 'components/tabs/ChatbotSessionsTab.tsx', expectsPaginationBar: false },
      { relPath: 'components/tabs/AnalyticsBiTab.tsx', expectsPaginationBar: true },
      { relPath: 'components/tabs/IamAuditTab.tsx', expectsPaginationBar: true },
      { relPath: 'components/tabs/SystemAuditLogsTab.tsx', expectsPaginationBar: true },
    ];

    for (const { relPath, expectsPaginationBar } of representativeTabs) {
      const src = readAdminSrc(relPath);
      assertZeroLegacyAntiqueHexes(relPath, src);
      assert.doesNotMatch(src, /Math\.random\s*\(/, `${relPath} must not call Math.random()`);
      assert.equal(src.includes('TryVibe Atelier'), false, `${relPath} leaked TryVibe Atelier`);
      assert.equal(src.includes('TRYVIBE ATELIER'), false, `${relPath} leaked TRYVIBE ATELIER`);

      if (expectsPaginationBar) {
        assert.ok(src.includes('<PaginationBar'), `${relPath} must preserve <PaginationBar`);
      }

      const tableCount = (src.match(/<table\b/g) ?? []).length;
      if (tableCount > 0) {
        const overflowWrapperCount = (
          src.match(
            /(?:overflow-x-auto[^"'`]*\bw-full\b|\bw-full\b[^"'`]*overflow-x-auto)/g,
          ) ?? []
        ).length;
        assert.ok(
          overflowWrapperCount >= tableCount,
          `${relPath} must wrap every <table> in overflow-x-auto w-full (${overflowWrapperCount}/${tableCount})`,
        );
      }
    }

    // ChatbotSessionsTab delegates list pagination to ChatbotSessionListPanel
    const sessionListSrc = readAdminSrc('components/tabs/chatbot/ChatbotSessionListPanel.tsx');
    assert.ok(sessionListSrc.includes('<PaginationBar'));
    assertZeroLegacyAntiqueHexes('components/tabs/chatbot/ChatbotSessionListPanel.tsx', sessionListSrc);

    // CRM 5-tier VIP alignment (MEMBER -> SILVER -> GOLD -> PLATINUM -> DIAMOND)
    const crmSrc = readAdminSrc('components/tabs/CrmModerationTab.tsx');
    for (const tier of ['MEMBER', 'SILVER', 'GOLD', 'PLATINUM', 'DIAMOND']) {
      assert.ok(crmSrc.includes(tier), `CrmModerationTab.tsx must surface VIP tier ${tier}`);
    }
  });

  it('verifies PaginationBar.tsx uses Modern Retail Ops semantic tokens and AI/RAG/BI/Chatbot panels are 100% legacy-hex free', () => {
    const paginationSrc = readAdminSrc('components/PaginationBar.tsx');
    for (const token of [
      'var(--adm-text)',
      'var(--adm-surface)',
      'var(--adm-surface-subtle)',
      'var(--adm-border)',
      'var(--adm-text-muted)',
    ]) {
      assert.ok(paginationSrc.includes(token), `PaginationBar.tsx missing "${token}"`);
    }
    assertZeroLegacyAntiqueHexes('components/PaginationBar.tsx', paginationSrc);

    const ownedAiBiRagChatbotFiles = [
      'components/tabs/AiOpsHealthTab.tsx',
      'components/tabs/RagKnowledgeBaseTab.tsx',
      'components/tabs/chatbot/AdminPrivateAttachmentImage.tsx',
      'components/tabs/chatbot/ChatbotAgentWorkloadBar.tsx',
      'components/tabs/chatbot/ChatbotKpiDashboard.tsx',
      'components/tabs/chatbot/ChatbotTranscriptInspector.tsx',
      'components/tabs/chatbot/ChatbotDossierRightSidebar.tsx',
      'components/tabs/chatbot/ChatbotInspectorModals.tsx',
      'components/tabs/chatbot/OmnichannelLiveConnectModal.tsx',
      'components/tabs/chatbot/WhisperAssistMessageCard.tsx',
      'components/tabs/chatbot/WhisperMentionPopover.tsx',
      'components/tabs/bi/BiInventoryAgingHeatmapPanel.tsx',
      'components/tabs/bi/BiPnlWaterfallPanel.tsx',
      'components/tabs/bi/BiProfitabilityExportPanel.tsx',
      'components/tabs/bi/bi-utils.ts',
      'components/AdminChatMarkdown.tsx',
      'components/copilot/copilot-ui-helpers.ts',
    ];

    for (const relPath of ownedAiBiRagChatbotFiles) {
      const src = readAdminSrc(relPath);
      assertZeroLegacyAntiqueHexes(relPath, src);
      assert.doesNotMatch(src, /Math\.random\s*\(/, `${relPath} must not call Math.random()`);
    }

    const toastBannerSrc = readAdminSrc('components/PortalToastBanner.tsx');
    assert.doesNotMatch(
      toastBannerSrc,
      /Math\.random\s*\(/,
      'components/PortalToastBanner.tsx must not call Math.random()',
    );
  });
});
