import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Role } from '@atelier/contracts';
import {
  ALL_ADMIN_NAV_ITEMS,
  canAccessAdminTab,
  resolveAdminWorkspaceTarget,
} from '@/lib/admin-navigation';

const ADMIN_SRC_ROOT = path.resolve(import.meta.dirname, '../..');

function readAdminSrc(relPath: string): string {
  return fs.readFileSync(path.join(ADMIN_SRC_ROOT, relPath), 'utf8');
}

describe('Admin App Shell Viewport Lock, Dark/Light Canvas Sync & /admin/* F5 Route Lock', () => {
  it('mounts optional catch-all /admin/[[...slug]]/page.tsx and resolves all 33 canonical /admin/<tab> routes cleanly', () => {
    const catchAllPagePath = path.join(
      ADMIN_SRC_ROOT,
      'app/admin/[[...slug]]/page.tsx',
    );
    assert.equal(
      fs.existsSync(catchAllPagePath),
      true,
      'app/admin/[[...slug]]/page.tsx must exist so direct /admin/<tab> URLs and F5 reloads return 200 OK',
    );
    const catchAllSrc = fs.readFileSync(catchAllPagePath, 'utf8');
    assert.ok(catchAllSrc.includes("from '../../page'"));
    assert.ok(catchAllSrc.includes('dynamic'));
    assert.ok(catchAllSrc.includes('default'));

    assert.equal(ALL_ADMIN_NAV_ITEMS.length, 33);
    for (const item of ALL_ADMIN_NAV_ITEMS) {
      const resolved = resolveAdminWorkspaceTarget(item.pathSlug);
      assert.deepEqual(resolved, { tab: item.key });
      assert.equal(canAccessAdminTab([Role.SUPER_ADMIN], item.key), true);
    }
  });

  it('uses semantic --adm-canvas / --adm-text tokens in layout.tsx & globals.css with html[data-admin-shell-locked="true"] 100dvh lock', () => {
    const layoutSrc = readAdminSrc('app/layout.tsx');
    assert.equal(
      layoutSrc.includes('bg-[#F6F6F7]'),
      false,
      'layout.tsx must not hardcode light #F6F6F7 on <body>',
    );
    assert.ok(layoutSrc.includes('min-h-dvh'));
    assert.ok(layoutSrc.includes('bg-[var(--adm-canvas)]'));
    assert.ok(layoutSrc.includes('text-[var(--adm-text)]'));

    const cssSrc = readAdminSrc('app/globals.css');
    assert.ok(cssSrc.includes('html[data-admin-shell-locked="true"]'));
    assert.ok(cssSrc.includes('height: 100dvh;'));
    assert.ok(cssSrc.includes('overflow: clip !important;'));
    assert.ok(cssSrc.includes('.adm-main-scroll'));
  });

  it('locks AdminLedgerWorkspace to h-dvh, syncs html/body dark class, resets mainScrollRef on tab change, and locks visible aria-modal dialogs', () => {
    const workspaceSrc = readAdminSrc('components/AdminLedgerWorkspace.tsx');
    assert.ok(workspaceSrc.includes('h-dvh max-h-dvh overflow-hidden overscroll-none'));
    assert.ok(workspaceSrc.includes('dataset.adminShellLocked'));
    assert.ok(workspaceSrc.includes("classList.toggle('atelier-admin-dark', isDark)"));
    assert.ok(workspaceSrc.includes('style.colorScheme'));
    assert.ok(workspaceSrc.includes("cleanPathname.startsWith('/admin/')"));
    assert.ok(workspaceSrc.includes('mainScrollRef.current?.scrollTo({ top: 0, left: 0'));
    assert.ok(workspaceSrc.includes('el.getClientRects().length > 0'));
    assert.ok(
      workspaceSrc.includes("attributeFilter: ['role', 'aria-modal', 'class', 'hidden', 'style']"),
    );
    assert.ok(workspaceSrc.includes("mainEl.style.overflowY = 'hidden'"));
    assert.ok(workspaceSrc.includes('relative adm-main-scroll'));
    assert.ok(workspaceSrc.includes('aria-label="Menu điều hướng quản trị"'));

    const dashboardSrc = readAdminSrc('components/tabs/DashboardOverviewTab.tsx');
    assert.equal(
      dashboardSrc.includes('-right-20'),
      false,
      'DashboardOverviewTab welcome banner glow must stay clipped inside card bounds without -right-20 horizontal overflow',
    );

    const supplierPortalSrc = readAdminSrc(
      'components/supplier-portal/PublicSupplierPortalView.tsx',
    );
    assert.ok(
      supplierPortalSrc.includes("classList.toggle('atelier-admin-dark', darkMode)"),
    );
    assert.ok(supplierPortalSrc.includes('style.colorScheme'));
  });
});
