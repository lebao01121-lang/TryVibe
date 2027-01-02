'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import {
  ADMIN_PORTAL_ROLES,
  ALL_PERMISSIONS,
  ASSIGNABLE_ROLES,
  BRAND_IDENTITY,
  Permission,
  Role,
  UserStatus,
  formatRoleLabelVi,
  getRoleDescriptionVi,
  type AdminResetStaffPasswordResponse,
  type UserSummaryDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStackedHealthBar,
} from '@atelier/motion-kit';
import { AdminModalShell } from '@/components/AdminModalShell';
import {
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  ShieldIcon,
  SlidersIcon,
} from '@/components/AdminIcons';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import {
  adminFetch,
  extractList,
  getAdminSession,
  hasAdminPermission,
} from '@/lib/api-client';
import { emitPortalToast } from '../PortalToastBanner';

export interface IamAuditTabProps {
  roles?: readonly Role[];
  mfaVerified?: boolean;
  currentUserId?: string;
  darkMode?: boolean;
  onRefreshOverview?: () => void;
}

type UserAccountScope = 'INTERNAL_STAFF' | 'CUSTOMERS_PARTNERS';

interface RoleDetailRow {
  id: string;
  code: Role;
  role: Role;
  name: string;
  description?: string;
  permissions: Permission[];
}

const BASE_PERMISSION_GROUPS: ReadonlyArray<{
  label: string;
  items: readonly Permission[];
}> = [
  {
    label: 'Sản phẩm & Kho ảnh',
    items: [
      Permission.CATALOG_PRODUCT_READ,
      Permission.CATALOG_PRODUCT_WRITE,
      Permission.CATALOG_AI_APPROVE,
      Permission.CATALOG_MEDIA_PROCESS,
      Permission.MEDIA_ASSET_FORCE_DELETE,
    ],
  },
  {
    label: 'Kho vận, Mua hàng & Đối tác Cung ứng',
    items: [
      Permission.INVENTORY_STOCK_READ,
      Permission.INVENTORY_STOCK_WRITE,
      Permission.INVENTORY_PO_READ,
      Permission.INVENTORY_PO_CREATE,
      Permission.INVENTORY_PO_APPROVE,
      Permission.INVENTORY_GRN_APPROVE,
      Permission.PROCUREMENT_INBOUND_MANAGE,
      Permission.PROCUREMENT_RFQ_MANAGE,
      Permission.PROCUREMENT_3WAY_MATCH,
      Permission.PROCUREMENT_RTV_MANAGE,
      Permission.SUPPLIER_PORTAL_ACCESS,
      Permission.SUPPLIER_PO_CONFIRM,
      Permission.SUPPLIER_RFQ_QUOTE,
      Permission.SUPPLIER_ASN_MANAGE,
      Permission.SUPPLIER_INVOICE_SUBMIT,
    ],
  },
  {
    label: 'Đơn hàng, POS, COD & Đổi trả',
    items: [
      Permission.ORDER_READ,
      Permission.ORDER_MANAGE,
      Permission.ORDER_CREATE_POS,
      Permission.ORDER_EDIT,
      Permission.ORDER_COD_RECONCILE,
      Permission.ORDER_REFUND_APPROVE,
      Permission.ORDER_RMA_MANAGE,
    ],
  },
  {
    label: 'Hóa đơn điện tử, Giá vốn & Tài chính',
    items: [
      Permission.EINVOICE_READ,
      Permission.EINVOICE_MANAGE,
      Permission.FINANCE_COST_PRICE_READ,
      Permission.PROCUREMENT_COST_PRICE_READ,
    ],
  },
  {
    label: 'Tiếp thị, Chiến dịch & Phê duyệt HITL',
    items: [
      Permission.MARKETING_CAMPAIGN_MANAGE,
      Permission.MARKETING_HITL_APPROVE,
    ],
  },
  {
    label: 'Hội thoại CSKH, Trợ lý AI & Thử đồ',
    items: [
      Permission.CHATBOT_SESSION_READ,
      Permission.CHATBOT_SESSION_HANDOVER,
      Permission.CHATBOT_SESSION_ANNOTATE,
      Permission.CHATBOT_SESSION_MODERATE,
      Permission.TRYON_SIGNALS_READ,
      Permission.COPILOT_ACCESS,
      Permission.CUSTOMER_COPILOT_ACCESS,
    ],
  },
  {
    label: 'Nhân sự, Phân quyền & Kiểm toán',
    items: [Permission.ADMIN_RBAC_MANAGE, Permission.ADMIN_AUDIT_READ],
  },
];

const STATIC_GROUPED_PERMISSIONS = new Set<Permission>(
  BASE_PERMISSION_GROUPS.flatMap((group) => group.items),
);
const UNGROUPED_PERMISSIONS = Object.values(Permission).filter(
  (perm) => !STATIC_GROUPED_PERMISSIONS.has(perm),
);

export const PERMISSION_GROUPS: ReadonlyArray<{
  label: string;
  items: readonly Permission[];
}> =
  UNGROUPED_PERMISSIONS.length > 0
    ? [
        ...BASE_PERMISSION_GROUPS,
        { label: 'Quyền mở rộng hệ thống', items: UNGROUPED_PERMISSIONS },
      ]
    : BASE_PERMISSION_GROUPS;

export const PERMISSION_LABEL_VI: Partial<Record<Permission, string>> = {
  [Permission.CATALOG_PRODUCT_READ]: 'Xem danh mục sản phẩm',
  [Permission.CATALOG_PRODUCT_WRITE]: 'Tạo & chỉnh sửa sản phẩm',
  [Permission.CATALOG_AI_APPROVE]: 'Duyệt nội dung & bộ phối AI',
  [Permission.CATALOG_MEDIA_PROCESS]: 'Tải & xử lý ảnh sản phẩm',
  [Permission.MEDIA_ASSET_FORCE_DELETE]: 'Xóa cưỡng bức tệp phương tiện',
  [Permission.INVENTORY_STOCK_READ]: 'Xem tồn kho các chi nhánh',
  [Permission.INVENTORY_STOCK_WRITE]: 'Điều chỉnh & chuyển kho',
  [Permission.INVENTORY_PO_READ]: 'Xem đơn nhập hàng & nhà cung cấp',
  [Permission.INVENTORY_PO_CREATE]: 'Lập phiếu đặt hàng nhà cung cấp',
  [Permission.INVENTORY_PO_APPROVE]: 'Phê duyệt đơn nhập hàng',
  [Permission.INVENTORY_GRN_APPROVE]: 'Nghiệm thu phiếu nhập kho',
  [Permission.PROCUREMENT_INBOUND_MANAGE]: 'Quản lý quy trình nhập hàng',
  [Permission.PROCUREMENT_RFQ_MANAGE]: 'Quản lý báo giá & chào mẫu nhà cung cấp',
  [Permission.PROCUREMENT_3WAY_MATCH]: 'Đối soát 3 chiều (PO - GRN - Hóa đơn)',
  [Permission.PROCUREMENT_RTV_MANAGE]: 'Quản lý xuất trả nhà cung cấp (RTV)',
  [Permission.SUPPLIER_PORTAL_ACCESS]: 'Truy cập cổng đối tác cung ứng',
  [Permission.SUPPLIER_PO_CONFIRM]: 'Xác nhận đơn đặt hàng (Đối tác)',
  [Permission.SUPPLIER_RFQ_QUOTE]: 'Gửi báo giá chào mẫu (Đối tác)',
  [Permission.SUPPLIER_ASN_MANAGE]: 'Quản lý thông báo giao hàng trước (ASN)',
  [Permission.SUPPLIER_INVOICE_SUBMIT]: 'Nộp chứng từ thanh toán (Đối tác)',
  [Permission.ORDER_READ]: 'Xem đơn hàng & giao dịch',
  [Permission.ORDER_MANAGE]: 'Xử lý & cập nhật đơn hàng',
  [Permission.ORDER_CREATE_POS]: 'Lên đơn trực tiếp tại quầy POS & CSKH',
  [Permission.ORDER_EDIT]: 'Chỉnh sửa thông tin đơn hàng',
  [Permission.ORDER_COD_RECONCILE]: 'Đối soát công nợ thu hộ COD',
  [Permission.ORDER_REFUND_APPROVE]: 'Phê duyệt hoàn tiền đơn hàng',
  [Permission.ORDER_RMA_MANAGE]: 'Xử lý phiếu đổi trả khách hàng',
  [Permission.EINVOICE_READ]: 'Tra cứu hóa đơn điện tử & chứng từ thuế',
  [Permission.EINVOICE_MANAGE]: 'Phát hành & điều chỉnh hóa đơn điện tử',
  [Permission.FINANCE_COST_PRICE_READ]: 'Xem giá vốn & biên lợi nhuận tài chính',
  [Permission.PROCUREMENT_COST_PRICE_READ]: 'Xem giá nhập nhà cung cấp',
  [Permission.MARKETING_CAMPAIGN_MANAGE]: 'Quản lý chiến dịch, khuyến mãi & KOL',
  [Permission.MARKETING_HITL_APPROVE]: 'Phê duyệt đề xuất tiếp thị AI (HITL)',
  [Permission.CHATBOT_SESSION_READ]: 'Xem hội thoại tư vấn khách hàng (CSKH)',
  [Permission.CHATBOT_SESSION_HANDOVER]: 'Tiếp nhận & phản hồi trực tiếp hội thoại CSKH',
  [Permission.CHATBOT_SESSION_ANNOTATE]: 'Gắn nhãn & ghi chú nội bộ hội thoại CSKH',
  [Permission.CHATBOT_SESSION_MODERATE]: 'Kiểm duyệt & khóa phiên hội thoại CSKH',
  [Permission.TRYON_SIGNALS_READ]: 'Xem tín hiệu cầu thử đồ AI',
  [Permission.COPILOT_ACCESS]: 'Sử dụng Trợ lý AI Quản trị',
  [Permission.CUSTOMER_COPILOT_ACCESS]: 'Quản lý hộp thư tư vấn khách hàng',
  [Permission.ADMIN_RBAC_MANAGE]: 'Quản trị tài khoản & phân quyền nhân sự',
  [Permission.ADMIN_AUDIT_READ]: 'Tra cứu & kiểm chứng nhật ký hoạt động',
};

function formatUserStatusVi(status: string): string {
  switch (status.trim().toUpperCase()) {
    case UserStatus.ACTIVE:
      return 'Hoạt động';
    case UserStatus.LOCKED:
      return 'Tạm khóa';
    case UserStatus.PENDING:
      return 'Chờ kích hoạt';
    case 'DISABLED':
      return 'Vô hiệu hóa';
    default:
      return status;
  }
}

function formatRoleTooltip(role: Role): string {
  return getRoleDescriptionVi(role);
}

export function formatStaffHandoverCredentialsVi(options: {
  fullName: string;
  email: string;
  temporaryPassword: string;
  portalUrl?: string;
  mustChangePassword?: boolean;
}): string {
  const portal =
    options.portalUrl ||
    (typeof window !== 'undefined'
      ? window.location.origin
      : 'http://localhost:3001');
  const forceNote =
    options.mustChangePassword !== false
      ? '- Ngay khi đăng nhập lần đầu, hệ thống sẽ mời bạn tự đặt mật khẩu riêng.'
      : '- Khuyến nghị vào mục "Tài khoản của tôi" để tự đổi sang mật khẩu riêng.';
  return [
    `[${BRAND_IDENTITY.fullName} — Thông tin bàn giao tài khoản nhân sự]`,
    `- Họ và tên: ${options.fullName}`,
    `- Cổng quản trị: ${portal}`,
    `- Email đăng nhập: ${options.email}`,
    `- Mật khẩu tạm thời (1 lần): ${options.temporaryPassword}`,
    forceNote,
  ].join('\n');
}

function isInternalStaffUser(u: UserSummaryDto): boolean {
  return u.roles.some((r) => ADMIN_PORTAL_ROLES.includes(r));
}

export function IamAuditTab({
  roles: callerRolesProp,
  mfaVerified: callerMfaProp,
  currentUserId: callerUserIdProp,
  darkMode,
  onRefreshOverview,
}: IamAuditTabProps) {
  const session = getAdminSession();
  const callerRoles = useMemo<readonly Role[]>(
    () =>
      callerRolesProp && callerRolesProp.length > 0
        ? callerRolesProp
        : (session?.user.roles ?? []),
    [callerRolesProp, session?.user.roles],
  );
  const callerMfaVerified =
    callerMfaProp !== undefined
      ? callerMfaProp
      : Boolean(session?.mfaVerified);
  const currentUserId = callerUserIdProp ?? session?.user.id ?? '';
  const canReset2Fa =
    callerRoles.includes(Role.SUPER_ADMIN) && callerMfaVerified;
  const canManageRbac =
    callerRoles.includes(Role.SUPER_ADMIN) ||
    hasAdminPermission(callerRoles, Permission.ADMIN_RBAC_MANAGE);

  // Users & Roles Matrix state
  const [users, setUsers] = useState<UserSummaryDto[]>([]);
  const [accountScope, setAccountScope] =
    useState<UserAccountScope>('INTERNAL_STAFF');
  const [searchQuery, setSearchQuery] = useState('');
  const [roleMatrix, setRoleMatrix] = useState<RoleDetailRow[]>([]);
  const [draftRolePerms, setDraftRolePerms] = useState<
    Record<string, Permission[]>
  >({});
  const [selectedRoleCode, setSelectedRoleCode] = useState<Role>(
    Role.CATALOG_AI_OPERATOR,
  );
  const [showRolePermissionsDrawer, setShowRolePermissionsDrawer] =
    useState(false);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);
  const [showRoleGuide, setShowRoleGuide] = useState(false);

  // Create User Modal state
  const [showCreateUserModal, setShowCreateUserModal] = useState(false);
  const [newFullName, setNewFullName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newRoles, setNewRoles] = useState<Role[]>([Role.ORDER_STAFF]);

  // Confirm Soft-Delete / Reset 2FA Modal state
  const [confirmDeactivateUser, setConfirmDeactivateUser] =
    useState<UserSummaryDto | null>(null);
  const [confirmReset2FaUser, setConfirmReset2FaUser] =
    useState<UserSummaryDto | null>(null);

  // Staff Reset Password & Contact Edit Modal state
  const [resetPasswordTarget, setResetPasswordTarget] =
    useState<UserSummaryDto | null>(null);
  const [customTempPassword, setCustomTempPassword] = useState('');
  const [forceChangeNextLogin, setForceChangeNextLogin] = useState(true);
  const [resetPasswordResult, setResetPasswordResult] =
    useState<AdminResetStaffPasswordResponse | null>(null);
  const [copiedHandover, setCopiedHandover] = useState(false);

  const [editContactTarget, setEditContactTarget] =
    useState<UserSummaryDto | null>(null);
  const [editFullName, setEditFullName] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editPhone, setEditPhone] = useState('');

  const loadUsersAndRoles = useCallback(async () => {
    setLoading(true);
    const [usersRes, rolesRes] = await Promise.all([
      canManageRbac
        ? adminFetch<unknown>('/api/v1/admin/users')
        : Promise.resolve(null),
      canManageRbac
        ? adminFetch<unknown>('/api/v1/admin/roles')
        : Promise.resolve(null),
    ]);

    if (usersRes?.ok) {
      setUsers(
        extractList<UserSummaryDto>(usersRes.data, ['items', 'users', 'list']),
      );
    } else if (usersRes && !usersRes.ok) {
      setFeedback({
        kind: 'error',
        message:
          usersRes.error?.message || 'Không tải được danh sách người dùng.',
      });
    }

    if (rolesRes?.ok) {
      const rawRoles = extractList<RoleDetailRow>(rolesRes.data, [
        'items',
        'roles',
        'list',
      ]);
      const normalized: RoleDetailRow[] = rawRoles
        .map((r) => ({
          ...r,
          id: r.id || r.code || r.role,
          code: (r.code || r.role) as Role,
          role: (r.role || r.code) as Role,
          name: r.name || r.code || r.role,
          permissions: Array.isArray(r.permissions) ? r.permissions : [],
        }))
        .filter((r) => r.code !== Role.SUPPLIER && r.role !== Role.SUPPLIER);
      setRoleMatrix(normalized);
      const draft: Record<string, Permission[]> = {};
      for (const r of normalized) {
        draft[r.id] = [...r.permissions];
      }
      setDraftRolePerms(draft);
    }

    setLoading(false);
  }, [canManageRbac]);

  useEffect(() => {
    void loadUsersAndRoles();
  }, [loadUsersAndRoles]);

  const internalStaffUsers = useMemo(
    () => users.filter(isInternalStaffUser),
    [users],
  );
  const externalAccountUsers = useMemo(
    () => users.filter((u) => !isInternalStaffUser(u)),
    [users],
  );

  const filteredUsers = useMemo(() => {
    const base =
      accountScope === 'INTERNAL_STAFF'
        ? internalStaffUsers
        : externalAccountUsers;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter((u) => {
      const roleLabels = u.roles.map(formatRoleLabelVi).join(' ');
      const haystack = `${u.fullName} ${u.email} ${u.phone ?? ''} ${roleLabels}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [accountScope, externalAccountUsers, internalStaffUsers, searchQuery]);

  const usersPag = usePagination(filteredUsers, {
    defaultPageSize: 15,
    pageSizeOptions: [10, 15, 20, 50, 100],
    resetDeps: [accountScope, searchQuery, users.length],
  });

  const activeRoleRow = useMemo(
    () =>
      roleMatrix.find(
        (r) => r.code === selectedRoleCode || r.role === selectedRoleCode,
      ) ?? roleMatrix[0],
    [roleMatrix, selectedRoleCode],
  );

  const activeRoleDirty = useMemo(() => {
    if (!activeRoleRow) return false;
    const orig = [...activeRoleRow.permissions].sort().join(',');
    const draft = [...(draftRolePerms[activeRoleRow.id] ?? [])]
      .sort()
      .join(',');
    return orig !== draft;
  }, [activeRoleRow, draftRolePerms]);

  const handleToggleMatrixPerm = (roleId: string, perm: Permission) => {
    setDraftRolePerms((prev) => {
      const current = prev[roleId] ?? [];
      const exists = current.includes(perm);
      return {
        ...prev,
        [roleId]: exists
          ? current.filter((p) => p !== perm)
          : [...current, perm],
      };
    });
  };

  const handleSaveRolePermissions = async (roleRow: RoleDetailRow) => {
    const nextPerms = draftRolePerms[roleRow.id] ?? [];
    setBusyAction(`role-perms-${roleRow.id}`);
    setFeedback(null);

    const res = await adminFetch<RoleDetailRow>(
      `/api/v1/admin/roles/${encodeURIComponent(roleRow.id)}/permissions`,
      {
        method: 'PUT',
        body: JSON.stringify({ permissions: nextPerms }),
      },
    );

    if (res.ok) {
      const msg = `Đã lưu thiết lập quyền hạn cho vai trò ${formatRoleLabelVi(roleRow.code)} (${nextPerms.length} quyền) và đồng bộ phiên hiệu lực ngay lập tức.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'PHÂN QUYỀN VAI TRÒ',
        message: msg,
      });
      await loadUsersAndRoles();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Cập nhật phân quyền cho ${formatRoleLabelVi(roleRow.code)} thất bại.`,
      });
    }
    setBusyAction(null);
  };

  const handleToggleRole = async (user: UserSummaryDto, role: Role) => {
    const hasRole = user.roles.includes(role);
    if (role === Role.SUPPLIER && !hasRole) {
      setFeedback({
        kind: 'error',
        message:
          'Vai trò Đối tác Cung ứng đã ngừng sử dụng theo Kiến trúc 2 Cổng và không thể cấp mới.',
      });
      return;
    }
    const nextRoles = (
      hasRole ? user.roles.filter((r) => r !== role) : [...user.roles, role]
    ).filter((r) => r !== Role.SUPPLIER || (role !== Role.SUPPLIER && user.roles.includes(Role.SUPPLIER)));
    // When modifying roles on any account, strip deprecated SUPPLIER if removing it
    const sanitizedNextRoles =
      role === Role.SUPPLIER
        ? nextRoles.filter((r) => r !== Role.SUPPLIER)
        : nextRoles.filter((r) => r !== Role.SUPPLIER);
    if (sanitizedNextRoles.length === 0) {
      setFeedback({
        kind: 'error',
        message: 'Mỗi tài khoản phải có ít nhất 1 vai trò đang hoạt động.',
      });
      return;
    }

    setBusyAction(`user-role-${user.id}`);
    setFeedback(null);
    const res = await adminFetch<UserSummaryDto>(
      `/api/v1/admin/users/${encodeURIComponent(user.id)}/roles`,
      {
        method: 'PATCH',
        body: JSON.stringify({ roles: sanitizedNextRoles }),
      },
    );

    if (res.ok) {
      const msg = `Đã cập nhật vai trò cho ${user.email} thành [${sanitizedNextRoles.map(formatRoleLabelVi).join(', ')}] và đồng bộ phiên làm việc tức thì.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'CẬP NHẬT PHÂN QUYỀN', message: msg });
      await loadUsersAndRoles();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Cập nhật vai trò thất bại.',
      });
    }
    setBusyAction(null);
  };

  const handleToggleStatus = async (user: UserSummaryDto) => {
    const nextStatus =
      user.status === UserStatus.LOCKED ? UserStatus.ACTIVE : UserStatus.LOCKED;
    setBusyAction(`user-status-${user.id}`);
    setFeedback(null);

    const res = await adminFetch<UserSummaryDto>(
      `/api/v1/admin/users/${encodeURIComponent(user.id)}/status`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          status: nextStatus,
          reason: `Updated from Admin IAM tab to ${nextStatus}`,
        }),
      },
    );

    if (res.ok) {
      const msg = `Đã chuyển trạng thái ${user.email} sang ${formatUserStatusVi(nextStatus)} và thu hồi các phiên thiết bị cũ.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'info', title: 'TRẠNG THÁI TÀI KHOẢN', message: msg });
      await loadUsersAndRoles();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Không thể thay đổi trạng thái tài khoản.',
      });
    }
    setBusyAction(null);
  };

  const handleCreateUser = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!newFullName.trim() || !newEmail.trim() || newPassword.length < 8) {
      setFeedback({
        kind: 'error',
        message: 'Họ tên, email hợp lệ và mật khẩu tối thiểu 8 ký tự là bắt buộc.',
      });
      return;
    }
    const cleanNewRoles = newRoles.filter((r) => r !== Role.SUPPLIER);
    if (cleanNewRoles.length === 0) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng chọn ít nhất 1 vai trò đang hoạt động cho tài khoản.',
      });
      return;
    }

    setBusyAction('create-user');
    setFeedback(null);

    const res = await adminFetch<UserSummaryDto>('/api/v1/admin/users', {
      method: 'POST',
      body: JSON.stringify({
        fullName: newFullName.trim(),
        email: newEmail.trim().toLowerCase(),
        password: newPassword,
        phone: newPhone.trim() || undefined,
        roles: cleanNewRoles,
        supplierId: null,
      }),
    });

    if (res.ok) {
      const msg = `Đã tạo tài khoản ${newEmail.trim().toLowerCase()} với vai trò [${cleanNewRoles.map(formatRoleLabelVi).join(', ')}].`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'TẠO TÀI KHOẢN', message: msg });
      setShowCreateUserModal(false);
      setNewFullName('');
      setNewEmail('');
      setNewPassword('');
      setNewPhone('');
      setNewRoles([Role.ORDER_STAFF]);
      await loadUsersAndRoles();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Không thể tạo tài khoản người dùng mới.',
      });
    }
    setBusyAction(null);
  };

  const handleConfirmSoftDeleteUser = async () => {
    if (!confirmDeactivateUser) return;
    setBusyAction(`delete-user-${confirmDeactivateUser.id}`);
    setFeedback(null);

    const res = await adminFetch<unknown>(
      `/api/v1/admin/users/${encodeURIComponent(confirmDeactivateUser.id)}`,
      { method: 'DELETE' },
    );

    if (res.ok) {
      const msg = `Đã vô hiệu hóa tài khoản ${confirmDeactivateUser.email} và đăng xuất toàn bộ phiên thiết bị đang mở.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'info', title: 'VÔ HIỆU HÓA TÀI KHOẢN', message: msg });
      setConfirmDeactivateUser(null);
      await loadUsersAndRoles();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể vô hiệu hóa tài khoản ${confirmDeactivateUser.email}.`,
      });
    }
    setBusyAction(null);
  };

  const handleConfirmReset2Fa = async () => {
    if (!confirmReset2FaUser || !canReset2Fa) return;
    setBusyAction(`reset-2fa-${confirmReset2FaUser.id}`);
    setFeedback(null);

    const res = await adminFetch<unknown>(
      `/api/v1/admin/users/${encodeURIComponent(confirmReset2FaUser.id)}/reset-2fa`,
      { method: 'POST', body: JSON.stringify({}) },
    );

    if (res.ok) {
      const msg = `Đã đặt lại bảo mật 2 lớp cho ${confirmReset2FaUser.email} — nhân sự sẽ thiết lập lại mã bảo mật mới ở lần đăng nhập kế tiếp.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'ĐẶT LẠI BẢO MẬT 2 LỚP', message: msg });
      setConfirmReset2FaUser(null);
      await loadUsersAndRoles();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể đặt lại bảo mật 2 lớp cho ${confirmReset2FaUser.email}.`,
      });
    }
    setBusyAction(null);
  };

  const handleOpenResetStaffPassword = (user: UserSummaryDto) => {
    setResetPasswordTarget(user);
    setCustomTempPassword('');
    setForceChangeNextLogin(true);
    setResetPasswordResult(null);
    setCopiedHandover(false);
    setFeedback(null);
  };

  const handleSubmitResetStaffPassword = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!resetPasswordTarget) return;
    const trimmedCustom = customTempPassword.trim();
    if (trimmedCustom.length > 0 && trimmedCustom.length < 8) {
      setFeedback({
        kind: 'error',
        message:
          'Mật khẩu tạm thời tự nhập phải có ít nhất 8 ký tự (hoặc để trống để hệ thống tự sinh).',
      });
      return;
    }

    setBusyAction(`reset-password-${resetPasswordTarget.id}`);
    setFeedback(null);

    const res = await adminFetch<AdminResetStaffPasswordResponse>(
      `/api/v1/admin/users/${encodeURIComponent(resetPasswordTarget.id)}/reset-password`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...(trimmedCustom.length > 0
            ? { temporaryPassword: trimmedCustom }
            : {}),
          forceChangeOnNextLogin: forceChangeNextLogin,
        }),
      },
    );

    if (res.ok && res.data) {
      setResetPasswordResult(res.data);
      const msg = `Đã cấp mật khẩu tạm thời cho ${resetPasswordTarget.email} và đăng xuất ${res.data.revokedSessionsCount} phiên thiết bị cũ.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'CẤP MẬT KHẨU TẠM THỜI',
        message: msg,
      });
      await loadUsersAndRoles();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể cấp lại mật khẩu cho ${resetPasswordTarget.email}.`,
      });
    }
    setBusyAction(null);
  };

  const handleCopyStaffHandover = async () => {
    if (!resetPasswordTarget || !resetPasswordResult) return;
    const text = formatStaffHandoverCredentialsVi({
      fullName:
        resetPasswordResult.user?.fullName || resetPasswordTarget.fullName,
      email: resetPasswordResult.user?.email || resetPasswordTarget.email,
      temporaryPassword: resetPasswordResult.temporaryPassword,
      mustChangePassword: resetPasswordResult.mustChangePassword,
    });
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(text);
      }
      setCopiedHandover(true);
      window.setTimeout(() => setCopiedHandover(false), 2400);
    } catch {
      setCopiedHandover(false);
    }
  };

  const handleOpenEditStaffContact = (user: UserSummaryDto) => {
    setEditContactTarget(user);
    setEditFullName(user.fullName);
    setEditEmail(user.email);
    setEditPhone(user.phone ?? '');
    setFeedback(null);
  };

  const handleSubmitEditStaffContact = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!editContactTarget) return;
    if (!editFullName.trim() || !editEmail.trim()) {
      setFeedback({
        kind: 'error',
        message: 'Họ tên và Email nhân sự không được để trống.',
      });
      return;
    }
    if (editPhone.trim().length > 0 && editPhone.trim().length < 8) {
      setFeedback({
        kind: 'error',
        message: 'Số điện thoại liên hệ phải có tối thiểu 8 chữ số.',
      });
      return;
    }

    setBusyAction(`edit-contact-${editContactTarget.id}`);
    setFeedback(null);

    const res = await adminFetch<UserSummaryDto>(
      `/api/v1/admin/users/${encodeURIComponent(editContactTarget.id)}/profile`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          fullName: editFullName.trim(),
          email: editEmail.trim().toLowerCase(),
          phone: editPhone.trim().length > 0 ? editPhone.trim() : null,
        }),
      },
    );

    if (res.ok) {
      const msg = `Đã cập nhật thông tin liên hệ nhân sự ${editEmail.trim().toLowerCase()}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'CẬP NHẬT LIÊN HỆ NHÂN SỰ',
        message: msg,
      });
      setEditContactTarget(null);
      await loadUsersAndRoles();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể cập nhật thông tin liên hệ cho ${editContactTarget.email}.`,
      });
    }
    setBusyAction(null);
  };

  return (
    <div data-testid="iam-audit-tab" className="space-y-4">
      {/* Compact ~56px Top Page Header */}
      <header className="flex min-h-[56px] flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <ShieldIcon size={18} className="text-[var(--adm-text)]" />
          <h2 className="text-base font-semibold tracking-tight text-[var(--adm-text)]">
            Nhân sự &amp; Phân quyền Cửa hàng
          </h2>
          <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
            <AnimatedTelemetryNumber value={internalStaffUsers.length} /> nhân sự nội bộ
          </span>
          <div className="w-32">
            <LiveStackedHealthBar
              heightClass="h-1.5"
              segments={[
                {
                  id: 'active',
                  label: 'Hoạt động',
                  value: internalStaffUsers.filter(
                    (u) => u.status === UserStatus.ACTIVE,
                  ).length,
                  tone: 'emerald',
                },
                {
                  id: 'inactive',
                  label: 'Tạm khóa / Khác',
                  value: internalStaffUsers.filter(
                    (u) => u.status !== UserStatus.ACTIVE,
                  ).length,
                  tone: 'amber',
                },
              ]}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="btn-open-role-permissions-drawer"
            onClick={() => setShowRolePermissionsDrawer(true)}
            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:border-[var(--adm-text)]"
          >
            <SlidersIcon size={14} />
            <span>Thiết lập quyền theo vai trò</span>
          </button>

          <button
            type="button"
            onClick={() => void loadUsersAndRoles()}
            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs text-[var(--adm-text-muted)] hover:bg-[var(--adm-surface-subtle)]"
          >
            <RefreshIcon size={13} />
            <span>Làm mới</span>
          </button>

          {canManageRbac ? (
            <button
              type="button"
              data-testid="btn-open-create-user"
              onClick={() => setShowCreateUserModal(true)}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90"
            >
              <PlusIcon size={14} />
              <span>Thêm nhân sự mới</span>
            </button>
          ) : null}
        </div>
      </header>

      {feedback ? (
        <div
          role="status"
          className={`rounded-2xl border px-5 py-3 text-xs ${
            feedback.kind === 'success'
              ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
              : 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300'
          }`}
        >
          {feedback.message}
        </div>
      ) : null}

      {/* Main Single-Table Section: Internal Staff vs Customers/Partners */}
      <section className="overflow-hidden rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)]">
        <div className="space-y-3 border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-5 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div
              role="tablist"
              aria-label="Nhóm danh sách tài khoản"
              className="inline-flex flex-wrap items-center gap-1 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-0.5"
            >
              <button
                type="button"
                role="tab"
                data-testid="staff-scope-internal"
                aria-selected={accountScope === 'INTERNAL_STAFF'}
                onClick={() => setAccountScope('INTERNAL_STAFF')}
                className={`whitespace-nowrap rounded-full px-3.5 py-1 text-xs font-semibold transition-colors ${
                  accountScope === 'INTERNAL_STAFF'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                Nhân sự nội bộ cửa hàng ({internalStaffUsers.length})
              </button>
              <button
                type="button"
                role="tab"
                data-testid="staff-scope-external"
                aria-selected={accountScope === 'CUSTOMERS_PARTNERS'}
                onClick={() => setAccountScope('CUSTOMERS_PARTNERS')}
                className={`whitespace-nowrap rounded-full px-3.5 py-1 text-xs font-semibold transition-colors ${
                  accountScope === 'CUSTOMERS_PARTNERS'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                Tài khoản khách hàng ({externalAccountUsers.length})
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[230px]">
                <SearchIcon
                  size={14}
                  className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[var(--adm-text-muted)]"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Tìm họ tên, email, số điện thoại..."
                  aria-label="Tìm tài khoản"
                  className="w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] py-1.5 pr-3 pl-8 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
                />
              </div>

              <button
                type="button"
                aria-expanded={showRoleGuide}
                onClick={() => setShowRoleGuide((prev) => !prev)}
                className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 text-[11px] font-medium text-[var(--adm-text-muted)] transition-colors hover:border-[var(--adm-text)] hover:text-[var(--adm-text)]"
              >
                {showRoleGuide
                  ? 'Ẩn giải thích vai trò'
                  : 'Giải thích các vai trò'}
              </button>
            </div>
          </div>

          {showRoleGuide ? (
            <div className="grid gap-2 pt-1 sm:grid-cols-2 lg:grid-cols-3">
              {ASSIGNABLE_ROLES.map((r) => (
                <div
                  key={r}
                  className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-3 py-2 text-[11px]"
                >
                  <p className="font-semibold text-[var(--adm-text)]">
                    {formatRoleLabelVi(r)}
                  </p>
                  <p className="mt-1 leading-relaxed text-[var(--adm-text-muted)]">
                    {getRoleDescriptionVi(r)}
                  </p>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        {loading ? (
          <p className="p-6 text-xs text-[var(--adm-text-muted)]">
            Đang tải danh sách tài khoản...
          </p>
        ) : (
          <div>
            <div className="overflow-x-auto w-full">
              <table className="w-full min-w-[820px] text-left text-xs">
                <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10.5px] font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  <tr>
                    <th className="px-5 py-3">Tài khoản</th>
                    <th className="px-5 py-3">Trạng thái &amp; Bảo mật</th>
                    <th className="px-5 py-3">Phân quyền vai trò</th>
                    <th className="px-5 py-3 text-right">Thao tác bảo mật</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {usersPag.paginatedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={4}
                        className="px-5 py-10 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        {accountScope === 'INTERNAL_STAFF'
                          ? 'Chưa có nhân sự nội bộ nào khớp bộ lọc.'
                          : 'Chưa có tài khoản khách mua hoặc đối tác nào khớp bộ lọc.'}
                      </td>
                    </tr>
                  ) : (
                    usersPag.paginatedItems.map((u) => {
                      const isSelf = u.id === currentUserId;
                      const statusLabel = formatUserStatusVi(u.status);
                      const statusClass =
                        u.status === UserStatus.ACTIVE
                          ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                          : u.status === UserStatus.PENDING
                            ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            : 'bg-rose-500/15 text-rose-700 dark:text-rose-300';
                      return (
                        <tr
                          key={u.id}
                          className="hover:bg-[var(--adm-surface-subtle)]"
                        >
                          <td className="px-5 py-3.5">
                            <p className="flex items-center gap-1.5 font-medium text-[var(--adm-text)]">
                              <span
                                title={u.fullName}
                                className="max-w-[200px] truncate"
                              >
                                {u.fullName}
                              </span>
                              {isSelf ? (
                                <span
                                  title="Tài khoản đang đăng nhập của bạn"
                                  className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 text-[10px] font-semibold leading-none text-[var(--adm-text-muted)]"
                                >
                                  BẠN
                                </span>
                              ) : null}
                            </p>
                            <p
                              title={u.email}
                              className="max-w-[220px] truncate font-mono text-[11px] text-[var(--adm-text-muted)]"
                            >
                              {u.email}
                            </p>
                            {u.phone ? (
                              <p className="whitespace-nowrap font-mono text-[10.5px] text-[var(--adm-text-muted)] tabular-nums">
                                SĐT: {u.phone}
                              </p>
                            ) : null}
                            {u.supplierId ? (
                              <p className="whitespace-nowrap font-mono text-[10px] text-[var(--adm-text-muted)]">
                                Liên kết đối tác xưởng
                              </p>
                            ) : null}
                          </td>
                          <td className="whitespace-nowrap px-5 py-3.5 tabular-nums">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                title={`Trạng thái tài khoản: ${statusLabel}`}
                                className={`inline-block whitespace-nowrap rounded-full px-2.5 py-0.5 text-[10.5px] font-medium ${statusClass}`}
                              >
                                {statusLabel}
                              </span>
                              <span
                                title={
                                  u.mfaEnabled
                                    ? 'Đã bật xác thực bảo mật 2 lớp'
                                    : 'Chưa bật xác thực bảo mật 2 lớp'
                                }
                                className={`inline-block whitespace-nowrap rounded-full px-2.5 py-0.5 text-[10.5px] font-medium ${
                                  u.mfaEnabled
                                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                                    : 'bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                                }`}
                              >
                                {u.mfaEnabled
                                  ? 'Bảo mật 2 lớp: Bật'
                                  : 'Bảo mật 2 lớp: Tắt'}
                              </span>
                              {u.mustChangePassword ? (
                                <span
                                  title="Nhân sự đang dùng mật khẩu tạm thời — bắt buộc tự đặt mật khẩu riêng khi đăng nhập"
                                  className="whitespace-nowrap rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
                                >
                                  Chờ đổi mật khẩu tạm
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="px-5 py-3.5">
                            <div className="flex flex-wrap gap-1.5">
                              {ASSIGNABLE_ROLES.map((r) => {
                                const assigned = u.roles.includes(r);
                                return (
                                  <button
                                    key={r}
                                    type="button"
                                    data-testid={`user-role-pill-${u.id}-${r}`}
                                    title={formatRoleTooltip(r)}
                                    disabled={
                                      !canManageRbac ||
                                      busyAction === `user-role-${u.id}`
                                    }
                                    onClick={() => void handleToggleRole(u, r)}
                                    className={`whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                                      assigned
                                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                                        : 'border border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)] hover:border-[var(--adm-text)] hover:text-[var(--adm-text)]'
                                    }`}
                                  >
                                    {assigned ? 'Đã cấp: ' : '+ '}
                                    {formatRoleLabelVi(r)}
                                  </button>
                                );
                              })}
                              {u.roles.includes(Role.SUPPLIER) ? (
                                <button
                                  type="button"
                                  data-testid={`legacy-supplier-role-pill-${u.id}`}
                                  title="Vai trò cũ đã ngừng sử dụng — bấm để gỡ khỏi tài khoản này"
                                  disabled={
                                    !canManageRbac ||
                                    busyAction === `user-role-${u.id}`
                                  }
                                  onClick={() =>
                                    void handleToggleRole(u, Role.SUPPLIER)
                                  }
                                  className="whitespace-nowrap rounded-full border border-amber-500/45 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-300"
                                >
                                  Đối tác Cung ứng (Ngừng dùng — bấm để gỡ)
                                </button>
                              ) : null}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-5 py-3.5 text-right">
                            {canManageRbac ? (
                              <div className="inline-flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  data-testid="reset-staff-password-btn"
                                  disabled={isSelf}
                                  title={
                                    isSelf
                                      ? 'Vui lòng dùng nút Tài khoản của tôi ở thanh trên cùng để đổi mật khẩu của bạn'
                                      : `Cấp mật khẩu tạm thời 1 lần cho ${u.fullName}`
                                  }
                                  onClick={() => handleOpenResetStaffPassword(u)}
                                  className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-[10.5px] font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)] disabled:opacity-35"
                                >
                                  Cấp lại mật khẩu
                                </button>

                                <button
                                  type="button"
                                  data-testid="edit-staff-profile-btn"
                                  title={`Sửa họ tên, email hoặc SĐT của ${u.fullName}`}
                                  onClick={() => handleOpenEditStaffContact(u)}
                                  className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 text-[10.5px] font-medium text-[var(--adm-text-muted)] hover:border-[var(--adm-text)] hover:text-[var(--adm-text)]"
                                >
                                  Sửa liên hệ
                                </button>

                                <button
                                  type="button"
                                  disabled={
                                    isSelf ||
                                    busyAction === `user-status-${u.id}`
                                  }
                                  onClick={() => void handleToggleStatus(u)}
                                  className={`shrink-0 whitespace-nowrap rounded-full px-3 py-1.5 text-[10.5px] font-medium disabled:opacity-40 ${
                                    u.status === UserStatus.LOCKED
                                      ? 'bg-[#15803D] text-white'
                                      : 'border border-[#B45309]/35 text-[#B45309] hover:bg-[#B45309]/10'
                                  }`}
                                >
                                  {u.status === UserStatus.LOCKED
                                    ? 'Mở khóa'
                                    : 'Khóa'}
                                </button>

                                {canReset2Fa ? (
                                  <button
                                    type="button"
                                    data-testid={`btn-reset-2fa-${u.id}`}
                                    onClick={() => setConfirmReset2FaUser(u)}
                                    className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-[10.5px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                                  >
                                    Đặt lại 2 lớp
                                  </button>
                                ) : null}

                                <button
                                  type="button"
                                  disabled={isSelf}
                                  data-testid={`btn-deactivate-user-${u.id}`}
                                  onClick={() => setConfirmDeactivateUser(u)}
                                  className="shrink-0 whitespace-nowrap rounded-full border border-rose-500/35 px-3 py-1.5 text-[10.5px] font-medium text-rose-700 hover:bg-rose-600 hover:text-white disabled:opacity-35 dark:text-rose-300"
                                >
                                  Vô hiệu hóa
                                </button>
                              </div>
                            ) : (
                              <span className="text-[11px] text-[var(--adm-text-muted)]">
                                Chế độ chỉ xem
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={usersPag.page}
              pageSize={usersPag.pageSize}
              totalItems={usersPag.totalItems}
              onPageChange={usersPag.setPage}
              onPageSizeChange={usersPag.setPageSize}
              pageSizeOptions={usersPag.pageSizeOptions}
              itemLabel="tài khoản"
            />
          </div>
        )}
      </section>

      {/* DRAWER: Thiết lập Ma trận Phân quyền theo Vai trò */}
      <AdminModalShell
        open={showRolePermissionsDrawer}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Thiết lập quyền theo vai trò"
        testId="role-permissions-matrix"
        maxWidthClassName="max-w-4xl"
        eyebrow=""
        title={`Thiết lập quyền theo vai trò (${roleMatrix.length} vai trò · ${ALL_PERMISSIONS.length} quyền)`}
        onClose={() => setShowRolePermissionsDrawer(false)}
        onConfirm={
          activeRoleRow && canManageRbac
            ? () => void handleSaveRolePermissions(activeRoleRow)
            : undefined
        }
        submitLabel={
          activeRoleRow && canManageRbac
            ? `Lưu phân quyền ${formatRoleLabelVi(activeRoleRow.code)}`
            : undefined
        }
        submittingLabel="Đang lưu..."
        submitting={
          Boolean(activeRoleRow) &&
          busyAction === `role-perms-${activeRoleRow?.id}`
        }
        submitDisabled={!activeRoleDirty}
        submitTestId="btn-save-role-permissions"
        footerExtra={
          activeRoleRow && canManageRbac && activeRoleDirty ? (
            <button
              type="button"
              onClick={() =>
                setDraftRolePerms((prev) => ({
                  ...prev,
                  [activeRoleRow.id]: [...activeRoleRow.permissions],
                }))
              }
              className="rounded-xl border border-[var(--adm-border-strong)] px-4 py-2 text-xs text-[var(--adm-text-muted)]"
            >
              Hoàn tác
            </button>
          ) : null
        }
      >
        <div className="space-y-4 text-xs">
          <p className="text-xs text-[var(--adm-text-muted)]">
            Chọn vai trò để bật hoặc tắt chi tiết từng quyền thao tác. Khi lưu, hệ thống tự động đồng bộ quyền mới cho toàn bộ nhân sự thuộc vai trò đó.
          </p>

          <div className="flex flex-wrap gap-2">
            {roleMatrix.map((roleRow) => {
              const active = activeRoleRow?.id === roleRow.id;
              const permCount = (draftRolePerms[roleRow.id] ?? []).length;
              return (
                <button
                  key={roleRow.id}
                  type="button"
                  title={formatRoleTooltip(roleRow.code)}
                  onClick={() => setSelectedRoleCode(roleRow.code)}
                  className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:border-[var(--adm-text)]'
                  }`}
                >
                  {formatRoleLabelVi(roleRow.code)} · {permCount} quyền
                </button>
              );
            })}
          </div>

          {activeRoleRow ? (
            <p className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 text-xs text-[var(--adm-text-muted)]">
              <strong className="text-[var(--adm-text)]">
                {formatRoleLabelVi(activeRoleRow.code)}:
              </strong>{' '}
              {getRoleDescriptionVi(activeRoleRow.code)}
            </p>
          ) : null}

          {activeRoleRow ? (
            <div className="grid gap-4 md:grid-cols-2">
              {PERMISSION_GROUPS.map((group) => {
                const assignedSet = new Set(
                  draftRolePerms[activeRoleRow.id] ?? [],
                );
                return (
                  <div
                    key={group.label}
                    className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4"
                  >
                    <p className="text-[11px] font-semibold text-[var(--adm-text)]">
                      {group.label}
                    </p>
                    <div className="mt-3 space-y-2">
                      {group.items.map((perm) => {
                        const checked = assignedSet.has(perm);
                        const isLockedSuperAdminSelf =
                          activeRoleRow.code === Role.SUPER_ADMIN &&
                          perm === Permission.ADMIN_RBAC_MANAGE;
                        return (
                          <label
                            key={perm}
                            className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs transition-colors ${
                              checked
                                ? 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)]'
                                : 'border-transparent bg-[var(--adm-surface)]/60 text-[var(--adm-text-muted)]'
                            }`}
                          >
                            <span className="text-xs font-medium">
                              {PERMISSION_LABEL_VI[perm] ?? perm}
                            </span>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!canManageRbac || isLockedSuperAdminSelf}
                              onChange={() =>
                                handleToggleMatrixPerm(activeRoleRow.id, perm)
                              }
                              className="h-4 w-4 accent-[var(--adm-text)]"
                            />
                          </label>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-6 text-center text-xs text-[var(--adm-text-muted)]">
              Chưa tải được cấu hình vai trò từ hệ thống phân quyền.
            </p>
          )}
        </div>
      </AdminModalShell>

      {/* DRAWER: Tạo tài khoản Nhân sự mới */}
      <AdminModalShell
        open={showCreateUserModal}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Tạo tài khoản nhân sự mới"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title="Tạo tài khoản nhân sự mới"
        onClose={() => setShowCreateUserModal(false)}
        onSubmit={handleCreateUser}
        submitLabel="Tạo tài khoản"
        submittingLabel="Đang tạo tài khoản..."
        submitting={busyAction === 'create-user'}
      >
        <div className="space-y-3.5 text-xs">
          <label className="block">
            <span className="font-medium text-[var(--adm-text-muted)]">
              Họ và tên *
            </span>
            <input
              type="text"
              required
              value={newFullName}
              onChange={(e) => setNewFullName(e.target.value)}
              placeholder="VD: Trần Minh Anh"
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
            />
          </label>

          <label className="block">
            <span className="font-medium text-[var(--adm-text-muted)]">
              Email đăng nhập *
            </span>
            <input
              type="email"
              required
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              placeholder="ten@gmail.com"
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs"
            />
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="font-medium text-[var(--adm-text-muted)]">
                Mật khẩu (tối thiểu 8 ký tự) *
              </span>
              <input
                type="password"
                required
                minLength={8}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Nhập mật khẩu mạnh"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs"
              />
            </label>

            <label className="block">
              <span className="font-medium text-[var(--adm-text-muted)]">
                Số điện thoại
              </span>
              <input
                type="text"
                value={newPhone}
                onChange={(e) => setNewPhone(e.target.value)}
                placeholder="0901234567"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs"
              />
            </label>
          </div>

          <div>
            <span className="font-medium text-[var(--adm-text-muted)]">
              Chọn vai trò phân quyền *
            </span>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {ASSIGNABLE_ROLES.map((r) => {
                const selected = newRoles.includes(r);
                return (
                  <button
                    key={r}
                    type="button"
                    data-testid={`create-user-role-pill-${r}`}
                    title={formatRoleTooltip(r)}
                    onClick={() =>
                      setNewRoles((prev) =>
                        prev.includes(r)
                          ? prev.filter((item) => item !== r)
                          : [...prev, r],
                      )
                    }
                    className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                      selected
                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)] hover:border-[var(--adm-text)]'
                    }`}
                  >
                    {selected ? 'Đã chọn: ' : '+ '}
                    {formatRoleLabelVi(r)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </AdminModalShell>

      {/* DRAWER: Confirm Deactivate User */}
      <AdminModalShell
        open={Boolean(confirmDeactivateUser)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Xác nhận vô hiệu hóa tài khoản"
        maxWidthClassName="max-w-md"
        eyebrow=""
        title="Vô hiệu hóa tài khoản nhân sự?"
        onClose={() => setConfirmDeactivateUser(null)}
        onConfirm={() => void handleConfirmSoftDeleteUser()}
        submitLabel="Xác nhận vô hiệu hóa"
        submittingLabel="Đang xử lý..."
        submitting={
          Boolean(confirmDeactivateUser) &&
          busyAction === `delete-user-${confirmDeactivateUser?.id}`
        }
        submitClassName="bg-rose-600 text-white hover:bg-rose-700"
      >
        <p className="text-xs leading-relaxed text-[var(--adm-text-muted)]">
          Tài khoản <strong>{confirmDeactivateUser?.email}</strong> sẽ bị vô hiệu hóa và toàn bộ phiên đăng nhập trên các thiết bị của nhân sự này sẽ được thu hồi ngay lập tức.
        </p>
      </AdminModalShell>

      {/* DRAWER: Confirm Reset 2FA */}
      <AdminModalShell
        open={Boolean(confirmReset2FaUser && canReset2Fa)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Xác nhận đặt lại bảo mật 2 lớp"
        maxWidthClassName="max-w-md"
        eyebrow=""
        title="Đặt lại xác thực bảo mật 2 lớp?"
        onClose={() => setConfirmReset2FaUser(null)}
        onConfirm={() => void handleConfirmReset2Fa()}
        submitLabel="Xác nhận đặt lại"
        submittingLabel="Đang đặt lại..."
        submitting={
          Boolean(confirmReset2FaUser) &&
          busyAction === `reset-2fa-${confirmReset2FaUser?.id}`
        }
      >
        <p className="text-xs leading-relaxed text-[var(--adm-text-muted)]">
          Thao tác sẽ xóa khóa xác thực 2 lớp cũ của{' '}
          <strong>{confirmReset2FaUser?.email}</strong>, đăng xuất các phiên hiện có và yêu cầu người dùng thiết lập lại mã bảo mật 2 lớp mới ở lần đăng nhập kế tiếp.
        </p>
      </AdminModalShell>

      {/* DRAWER: Cấp lại mật khẩu tạm thời 1 lần cho Nhân viên */}
      <AdminModalShell
        open={Boolean(resetPasswordTarget)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Cấp lại mật khẩu tạm thời cho nhân viên"
        testId="reset-staff-password-modal"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title="Cấp lại mật khẩu nhân viên"
        headerExtra={
          resetPasswordTarget ? (
            <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
              <strong>{resetPasswordTarget.fullName}</strong> ·{' '}
              <span className="font-mono">{resetPasswordTarget.email}</span>
            </p>
          ) : null
        }
        onClose={() => {
          setResetPasswordTarget(null);
          setResetPasswordResult(null);
        }}
      >
        {!resetPasswordResult && resetPasswordTarget ? (
          <form
            onSubmit={(e) => void handleSubmitResetStaffPassword(e)}
            className="space-y-4 text-xs"
          >
            <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3.5 leading-relaxed text-[var(--adm-text-muted)]">
              Hệ thống sẽ tự động đăng xuất toàn bộ thiết bị cũ của nhân viên này ngay lập tức. Bạn có thể <strong>để trống</strong> ô bên dưới để hệ thống tự sinh mật khẩu mạnh 1 chạm.
            </div>

            <label className="block">
              <span className="font-medium text-[var(--adm-text-muted)]">
                Mật khẩu tạm thời · Để trống để tự sinh tự động
              </span>
              <input
                type="text"
                autoComplete="off"
                data-testid="reset-staff-custom-password-input"
                value={customTempPassword}
                onChange={(e) => setCustomTempPassword(e.target.value)}
                placeholder="Để trống để tự sinh mật khẩu mạnh, hoặc tự nhập từ 8 ký tự"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 font-mono text-xs"
              />
            </label>

            <label className="flex cursor-pointer items-center gap-2.5 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-3.5 py-2.5">
              <input
                type="checkbox"
                checked={forceChangeNextLogin}
                onChange={(e) => setForceChangeNextLogin(e.target.checked)}
                className="h-4 w-4 accent-[var(--adm-text)]"
              />
              <span className="text-xs text-[var(--adm-text)]">
                Bắt buộc nhân viên tự đặt mật khẩu riêng ngay lần đăng nhập kế tiếp
              </span>
            </label>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setResetPasswordTarget(null)}
                className="rounded-xl border border-[var(--adm-border-strong)] px-4 py-2 text-xs text-[var(--adm-text-muted)]"
              >
                Hủy
              </button>
              <button
                type="submit"
                data-testid="confirm-reset-staff-password-btn"
                disabled={
                  busyAction === `reset-password-${resetPasswordTarget.id}`
                }
                className="rounded-xl bg-[var(--adm-text)] px-5 py-2 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-50"
              >
                {busyAction === `reset-password-${resetPasswordTarget.id}`
                  ? 'Đang cấp mật khẩu...'
                  : 'Cấp mật khẩu tạm thời'}
              </button>
            </div>
          </form>
        ) : resetPasswordResult ? (
          <div
            data-testid="staff-temp-password-result-box"
            className="space-y-4 text-xs"
          >
            <div className="rounded-2xl border border-emerald-500/35 bg-emerald-500/12 p-3.5 text-emerald-800 dark:text-emerald-200">
              <p className="font-semibold">
                Đã sinh mật khẩu bàn giao 1 lần · Hiển thị duy nhất tại đây
              </p>
              <p className="mt-1 text-[11px]">
                Đã đăng xuất{' '}
                <strong>{resetPasswordResult.revokedSessionsCount}</strong>{' '}
                phiên thiết bị cũ của nhân viên.
              </p>
            </div>

            <div className="rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-4">
              <p className="text-[11px] font-semibold text-[var(--adm-text-muted)]">
                Mật khẩu tạm thời 1 lần
              </p>
              <p
                data-testid="generated-staff-temp-password"
                className="mt-1.5 select-all rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 font-mono text-base font-bold tracking-wider text-[var(--adm-text)]"
              >
                {resetPasswordResult.temporaryPassword}
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                data-testid="copy-staff-handover-btn"
                onClick={() => void handleCopyStaffHandover()}
                className="rounded-xl bg-[var(--adm-text)] px-5 py-2.5 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90"
              >
                {copiedHandover
                  ? 'Đã sao chép thông tin bàn giao'
                  : 'Sao chép thông tin bàn giao nhân viên'}
              </button>

              <button
                type="button"
                onClick={() => {
                  setResetPasswordTarget(null);
                  setResetPasswordResult(null);
                }}
                className="rounded-xl border border-[var(--adm-border-strong)] px-4 py-2 text-xs font-medium text-[var(--adm-text-muted)]"
              >
                Hoàn tất
              </button>
            </div>
          </div>
        ) : null}
      </AdminModalShell>

      {/* DRAWER: Sửa thông tin liên hệ Nhân viên */}
      <AdminModalShell
        open={Boolean(editContactTarget)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Sửa thông tin liên hệ nhân sự"
        testId="edit-staff-profile-modal"
        maxWidthClassName="max-w-md"
        eyebrow=""
        title="Sửa thông tin liên hệ"
        onClose={() => setEditContactTarget(null)}
        onSubmit={(e) => void handleSubmitEditStaffContact(e)}
        submitLabel="Lưu thông tin liên hệ"
        submittingLabel="Đang lưu..."
        submitting={
          Boolean(editContactTarget) &&
          busyAction === `edit-contact-${editContactTarget?.id}`
        }
        submitTestId="confirm-edit-staff-profile-btn"
      >
        <div className="space-y-3.5 text-xs">
          <label className="block">
            <span className="font-medium text-[var(--adm-text-muted)]">
              Họ và tên nhân sự *
            </span>
            <input
              type="text"
              required
              data-testid="edit-staff-fullname-input"
              value={editFullName}
              onChange={(e) => setEditFullName(e.target.value)}
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 text-xs"
            />
          </label>

          <label className="block">
            <span className="font-medium text-[var(--adm-text-muted)]">
              Email đăng nhập *
            </span>
            <input
              type="email"
              required
              data-testid="edit-staff-email-input"
              value={editEmail}
              onChange={(e) => setEditEmail(e.target.value)}
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 font-mono text-xs"
            />
          </label>

          <label className="block">
            <span className="font-medium text-[var(--adm-text-muted)]">
              Số điện thoại liên hệ
            </span>
            <input
              type="tel"
              data-testid="edit-staff-phone-input"
              value={editPhone}
              onChange={(e) => setEditPhone(e.target.value)}
              placeholder="0901234567"
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 font-mono text-xs"
            />
          </label>
        </div>
      </AdminModalShell>
    </div>
  );
}
