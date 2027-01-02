import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BRAND_IDENTITY } from '@atelier/contracts';

const ADMIN_SRC_ROOT = path.resolve(process.cwd(), 'src');

function readAdminSrc(relPath: string): string {
  return fs.readFileSync(path.join(ADMIN_SRC_ROOT, relPath), 'utf8');
}

describe('TryVibe Fashion Store — Admin Portal (:3001) Brand & Chatbot Zero-Tech-Leak DoD', () => {
  it('DoD 1: Admin layout & workspace display TryVibe Fashion Store without TryVibe Atelier or qwen3.5 leaks', () => {
    const adminLayout = readAdminSrc('app/layout.tsx');
    assert.ok(adminLayout.includes(BRAND_IDENTITY.fullName));

    const adminWorkspace = readAdminSrc('components/AdminLedgerWorkspace.tsx');
    assert.ok(adminWorkspace.includes(BRAND_IDENTITY.fullName));
    assert.equal(adminWorkspace.includes('TRYVIBE ATELIER'), false);
    assert.equal(adminWorkspace.includes('TryVibe Atelier'), false);
    assert.equal(adminWorkspace.includes('qwen3.5:4b'), false);
  });

  it('DoD 2: McpCopilotDrawer & ChatbotSessionsTab identify as TryVibe Fashion Store AI and hide all internal model/engine strings', () => {
    const drawerSrc = readAdminSrc('components/McpCopilotDrawer.tsx');
    assert.ok(drawerSrc.includes('BRAND_IDENTITY.aiAssistantName'));
    assert.ok(drawerSrc.includes('Đang hoạt động · Trợ lý Điều hành'));
    assert.ok(drawerSrc.includes('Bảo mật nội bộ {BRAND_IDENTITY.fullName}'));
    assert.ok(drawerSrc.includes('Đề xuất qua bước duyệt quản trị'));

    for (const forbidden of [
      'TryVibe Copilot',
      'TryVibe Admin Copilot',
      'kết nối trực tiếp với hệ thống qua',
      'Local AI · {ollamaInfo.activeMainModel} · 0₫',
      '<span>HITL · NHAP_AI</span>',
      'Đang phân tích &amp; gọi công cụ MCP...',
    ]) {
      assert.equal(
        drawerSrc.includes(forbidden),
        false,
        `McpCopilotDrawer.tsx must not render "${forbidden}"`,
      );
    }

    const sessionListSrc = readAdminSrc(
      'components/tabs/chatbot/ChatbotSessionListPanel.tsx',
    );
    assert.equal(sessionListSrc.includes('qwen3.5:4b'), false);

    const kpiSrc = readAdminSrc('components/tabs/chatbot/ChatbotKpiDashboard.tsx');
    assert.equal(kpiSrc.includes('NO_GROUNDED_EVIDENCE'), false);

    const sessionsTabSrc = readAdminSrc('components/tabs/ChatbotSessionsTab.tsx');
    assert.equal(sessionsTabSrc.includes('ai_muted = true'), false);
    assert.equal(sessionsTabSrc.includes('ai_muted = false'), false);
  });
});
