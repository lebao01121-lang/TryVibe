import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { ALL_PERMISSIONS, LoyaltyTier, Permission, Role, UserStatus } from '@atelier/contracts';
import {
  AdminChatMarkdown,
  isSafeHref as isSafeAdminChatHref,
} from '../components/AdminChatMarkdown';
import {
  PERMISSION_GROUPS,
  PERMISSION_LABEL_VI,
} from '../components/tabs/IamAuditTab';
import { canAccessAdminTab } from '../lib/admin-navigation';
import {
  clearAdminSession,
  hasAdminPermission,
  hasAnyAdminPermission,
  isSafeExternalHttpUrl,
  setAdminSession,
} from '../lib/api-client';

(globalThis as { React?: typeof React }).React = React;

function collectAnchorHrefs(node: unknown): string[] {
  const found: string[] = [];
  const visit = (item: unknown): void => {
    if (!item || typeof item !== 'object') return;
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    const element = item as {
      type?: unknown;
      props?: { href?: unknown; children?: unknown };
    };
    if (element.type === 'a' && typeof element.props?.href === 'string') {
      found.push(element.props.href);
    }
    if (element.props && 'children' in element.props) {
      visit(element.props.children);
    }
  };
  visit(node);
  return found;
}

describe('SEC-18 — AdminChatMarkdown Backslash Authority & Off-Origin Link Prevention', () => {
  it('blocks /\\evil.com, /%5Cevil.com, //evil.com, control chars, and dangerous schemes in isSafeHref and rendered output', () => {
    const unsafeHrefs = [
      '/\\evil.com',
      '/\\evil.com/orders',
      '/%5Cevil.com',
      '/%5cevil.com/orders',
      '//evil.com',
      '///evil.com',
      '/\t/evil.com',
      '/orders\r\nx=1',
      'javascript:alert(1)',
      'data:text/html,hi',
      'vbscript:msgbox(1)',
    ];

    for (const href of unsafeHrefs) {
      assert.equal(
        isSafeAdminChatHref(href),
        false,
        `Expected AdminChatMarkdown isSafeHref to reject ${JSON.stringify(href)}`,
      );
    }

    assert.equal(isSafeAdminChatHref('/orders?code=ORD-1'), true);
    assert.equal(isSafeAdminChatHref('https://admin.tryvibe.vn/copilot'), true);

    const markdownSample =
      'Xem [Đơn giả mạo 1](/\\evil.com), [Đơn giả mạo 2](/%5Cevil.com), [Đơn giả mạo 3](//evil.com) và [Đơn thật](/orders?code=ORD-1).';

    const adminTree = AdminChatMarkdown({ content: markdownSample });
    assert.deepEqual(collectAnchorHrefs(adminTree), ['/orders?code=ORD-1']);
  });

  it('R2-M08: IamAuditTab PERMISSION_GROUPS covers 100% of ALL_PERMISSIONS with Vietnamese labels and hasAdminPermission honors dynamic session.user.permissions revocation', () => {
    const groupedPerms = PERMISSION_GROUPS.flatMap((g) => [...g.items]);
    assert.equal(new Set(groupedPerms).size, groupedPerms.length, 'No duplicate permissions in PERMISSION_GROUPS');
    for (const perm of ALL_PERMISSIONS) {
      assert.ok(groupedPerms.includes(perm), `IamAuditTab matrix must include ${perm}`);
      assert.ok(
        typeof PERMISSION_LABEL_VI[perm] === 'string' && PERMISSION_LABEL_VI[perm]!.length > 0,
        `Missing Vietnamese label for ${perm}`,
      );
    }

    try {
      // Static fallback when no session is loaded: ORDER_STAFF has ORDER_READ
      clearAdminSession('logout');
      assert.equal(hasAdminPermission([Role.ORDER_STAFF], Permission.ORDER_READ), true);
      assert.equal(canAccessAdminTab([Role.ORDER_STAFF], 'orders'), true);

      // Dynamic DB revocation reflected in session.user.permissions -> immediately revokes UI capability
      setAdminSession({
        accessToken: 'a.b.c',
        csrfToken: 'csrf-1',
        mfaRequired: false,
        mfaVerified: false,
        user: {
          id: 'staff-revoked-1',
          email: 'staff@tryvibe.vn',
          fullName: 'Nhân viên Đơn hàng',
          roles: [Role.ORDER_STAFF],
          permissions: [Permission.CHATBOT_SESSION_READ],
          permissionVersion: 2,
          status: UserStatus.ACTIVE,
          mfaEnabled: false,
          mfaVerified: false,
          supplierId: null,
          loyaltyTier: LoyaltyTier.MEMBER,
          createdAt: '2026-12-01T00:00:00.000Z',
        },
      });
      assert.equal(hasAdminPermission([Role.ORDER_STAFF], Permission.ORDER_READ), false);
      assert.equal(
        hasAnyAdminPermission([Role.ORDER_STAFF], [Permission.ORDER_READ, Permission.ORDER_EDIT]),
        false,
      );
      assert.equal(hasAdminPermission([Role.ORDER_STAFF], Permission.CHATBOT_SESSION_READ), true);
      assert.equal(canAccessAdminTab([Role.ORDER_STAFF], 'orders'), false);
      assert.equal(canAccessAdminTab([Role.ORDER_STAFF], 'chatbot-sessions'), true);

      // SUPER_ADMIN always retains full permission regardless of array
      assert.equal(hasAdminPermission([Role.SUPER_ADMIN], Permission.ADMIN_RBAC_MANAGE, []), true);
    } finally {
      clearAdminSession('logout');
    }
  });

  it('R2-L06b/c & R2-M09: enforces safe http(s) + noopener,noreferrer on googleMapsUrl & OAuth popup, form-action self in CSP, and 24-suite test glob', () => {
    assert.equal(isSafeExternalHttpUrl('https://maps.google.com/?q=10.77,106.69'), true);
    assert.equal(isSafeExternalHttpUrl('javascript:alert(1)'), false);
    assert.equal(isSafeExternalHttpUrl('https://user:secret@evil.example/oauth'), false);

    const specDir = path.dirname(fileURLToPath(import.meta.url));
    const adminRoot = path.resolve(specDir, '../..');
    const showroomSrc = fs.readFileSync(
      path.join(adminRoot, 'src/components/tabs/inventory/ShowroomGeoManagerPanel.tsx'),
      'utf8',
    );
    assert.ok(showroomSrc.includes('isSafeExternalHttpUrl(row.googleMapsUrl)'));
    assert.ok(showroomSrc.includes('rel="noopener noreferrer"'));

    const modalSrc = fs.readFileSync(
      path.join(adminRoot, 'src/components/tabs/chatbot/OmnichannelLiveConnectModal.tsx'),
      'utf8',
    );
    assert.ok(modalSrc.includes('isSafeExternalHttpUrl(authUrl)'));
    assert.ok(modalSrc.includes('noopener,noreferrer'));
    assert.ok(modalSrc.includes('!event.origin || !allowedOrigins.has'));

    const nextConfigSrc = fs.readFileSync(path.join(adminRoot, 'next.config.ts'), 'utf8');
    assert.ok(nextConfigSrc.includes("form-action 'self'"));

    const pkgJson = JSON.parse(fs.readFileSync(path.join(adminRoot, 'package.json'), 'utf8')) as {
      scripts?: { test?: string };
    };
    assert.equal(pkgJson.scripts?.test, "tsx --test 'src/**/*.spec.ts'");
  });
});
