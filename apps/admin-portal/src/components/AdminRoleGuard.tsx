'use client';

import type { ReactNode } from 'react';
import {
  ADMIN_PORTAL_ROLES,
  Portal,
  Role,
  canAccessPortal,
  formatRoleLabelVi,
  getRoleDescriptionVi,
} from '@atelier/contracts';

export interface AdminRoleGuardProps {
  roles: readonly Role[];
  onSignOut?: () => void;
  children: ReactNode;
}

const STRICT_ADMIN_SET = new Set<Role>(ADMIN_PORTAL_ROLES);

export function hasStrictAdminRole(roles: readonly Role[]): boolean {
  if (roles.length === 0) return false;
  if (roles.includes(Role.CUSTOMER) || roles.includes(Role.SUPPLIER)) {
    // Only allow if user genuinely holds an internal admin portal role
    const hasInternal = roles.some((r) => STRICT_ADMIN_SET.has(r));
    if (!hasInternal) return false;
  }
  return (
    roles.some((r) => STRICT_ADMIN_SET.has(r)) &&
    canAccessPortal(roles, Portal.ADMIN_PORTAL)
  );
}

export function AdminRoleGuard({
  roles,
  onSignOut,
  children,
}: AdminRoleGuardProps) {
  if (!hasStrictAdminRole(roles)) {
    return (
      <section
        role="alert"
        aria-live="assertive"
        className="mx-auto my-12 max-w-2xl rounded-2xl border border-[#C81E1E]/35 bg-[var(--adm-surface)] p-8 text-[var(--adm-text)] shadow-sm"
      >
        <div className="flex items-center gap-3">
          <span className="rounded-md bg-[#C81E1E] px-2.5 py-1 font-mono text-xs font-semibold text-white">
            HTTP 403
          </span>
          <span className="ledger-eyebrow text-[#C81E1E]">
            Truy cập bị từ chối · AdminRoleGuard
          </span>
        </div>

        <h2 className="mt-4 text-2xl font-semibold tracking-tight text-[var(--adm-text)] sm:text-3xl">
          Vai trò{' '}
          <span
            title={
              roles.length > 0
                ? roles
                    .map((r) => `${getRoleDescriptionVi(r)} (${r})`)
                    .join(' · ')
                : undefined
            }
            className="font-semibold text-[#C81E1E]"
          >
            {roles.length > 0
              ? roles.map(formatRoleLabelVi).join(', ')
              : 'Chưa có vai trò'}
          </span>{' '}
          không được phép vào Cổng Điều Hành Nội Bộ
        </h2>

        <p className="mt-3 text-sm leading-relaxed text-[var(--adm-text-muted)]">
          Theo chính sách cách ly vật lý cổng (<code>ADMIN_PORTAL · :3001</code>
          ), tài khoản{' '}
          <strong title={`${getRoleDescriptionVi(Role.CUSTOMER)} (${Role.CUSTOMER})`}>
            {formatRoleLabelVi(Role.CUSTOMER)}
          </strong>{' '}
          và{' '}
          <strong title={`${getRoleDescriptionVi(Role.SUPPLIER)} (${Role.SUPPLIER})`}>
            {formatRoleLabelVi(Role.SUPPLIER)}
          </strong>{' '}
          bị chặn cứng ở cả trình duyệt lẫn Zero-Trust API Gateway. Chỉ 4 vai trò
          nhân sự nội bộ được phép truy cập:
        </p>

        <div className="mt-5 flex flex-wrap gap-2">
          {ADMIN_PORTAL_ROLES.map((allowedRole) => (
            <span
              key={allowedRole}
              title={`${getRoleDescriptionVi(allowedRole)} (${allowedRole})`}
              className="rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3 py-1 text-xs font-medium text-[var(--adm-text)]"
            >
              {formatRoleLabelVi(allowedRole)}
            </span>
          ))}
        </div>

        {onSignOut ? (
          <div className="mt-6 border-t border-[var(--adm-border)] pt-5">
            <button
              type="button"
              onClick={onSignOut}
              className="rounded-xl border border-[var(--adm-text)] bg-[var(--adm-text)] px-5 py-2.5 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90"
            >
              Đăng xuất &amp; Đăng nhập tài khoản nội bộ
            </button>
          </div>
        ) : null}
      </section>
    );
  }

  return <>{children}</>;
}
