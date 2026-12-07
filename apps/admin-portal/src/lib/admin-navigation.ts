import {
  ADMIN_PORTAL_ROLES,
  Permission,
  Role,
  hasPermission,
} from '@atelier/contracts';

export type AdminTabKey =
  | 'dashboard'
  | 'orders'
  | 'payments'
  | 'inventory'
  | 'procurement'
  | 'catalog'
  | 'categories'
  | 'media'
  | 'hero-stage'
  | 'campaign'
  | 'customers'
  | 'iam'
  | 'campaigns-flash-sale'
  | 'promotions'
  | 'marketing-automation'
  | 'affiliates'
  | 'lookbook'
  | 'tryon-hub'
  | 'rag-kb'
  | 'ops'
  | 'chatbot-sessions'
  | 'reports';

export type AdminNavGroupId =
  | 'operations'
  | 'catalog_people'
  | 'marketing_growth'
  | 'ai_hub'
  | 'analytics';

export type AdminNavBadgeTone = 'gold' | 'emerald' | 'amber' | 'rose';

export interface AdminNavItem {
  key: AdminTabKey;
  label: string;
  shortLabel: string;
  group: AdminNavGroupId;
  pathSlug: string;
  subtitle: string;
  badgeText?: string;
  badgeTone?: AdminNavBadgeTone;
}

export interface AdminNavGroup {
  id: AdminNavGroupId;
  label: string;
  items: readonly AdminNavItem[];
}

export const ADMIN_NAV_GROUPS: readonly AdminNavGroup[] = [
  {
    id: 'operations',
    label: 'VẬN HÀNH TRUNG TÂM',
    items: [
      {
        key: 'dashboard',
        label: 'Tổng quan hệ thống',
        shortLabel: 'Tổng quan',
        group: 'operations',
        pathSlug: '/admin/dashboard',
        subtitle:
          'Trung tâm điều hành & sổ cái vận hành thời gian thực TryVibe Fashion Atelier',
      },
      {
        key: 'orders',
        label: 'Đơn hàng & Đổi trả',
        shortLabel: 'Đơn & Đổi trả',
        group: 'operations',
        pathSlug: '/admin/orders',
        subtitle:
          'Xử lý đơn bán, đóng gói hộp quà, giao vận đa kho, đổi/trả hàng, kiểm định chất lượng & đối soát tiền thu hộ',
      },
      {
        key: 'payments',
        label: 'Giao dịch & Hoàn tiền',
        shortLabel: 'Thanh toán',
        group: 'operations',
        pathSlug: '/admin/payments',
        subtitle:
          'Sổ cái giao dịch VietQR (SePay / PayOS) / VNPay / MoMo / COD, hoàn tiền một phần & đối soát Webhook',
      },
      {
        key: 'inventory',
        label: 'Tồn kho & Giữ chỗ',
        shortLabel: 'Tồn kho',
        group: 'operations',
        pathSlug: '/admin/inventory',
        subtitle:
          'Sổ cái tồn kho đa kho, kiểm kê điều chỉnh, chuyển kho nội bộ & giữ chỗ 15 phút',
      },
      {
        key: 'procurement',
        label: 'Thu mua B2B · PO & GRN',
        shortLabel: 'Thu mua B2B',
        group: 'operations',
        pathSlug: '/admin/procurement',
        subtitle:
          'Đơn đặt hàng nhập PO đa SKU, nhà cung cấp, nghiệm thu GRN & tất toán công nợ',
      },
    ],
  },
  {
    id: 'catalog_people',
    label: 'QUẢN LÝ DANH MỤC & CMS',
    items: [
      {
        key: 'catalog',
        label: 'Sản phẩm SPU/SKU',
        shortLabel: 'Sản phẩm',
        group: 'catalog_people',
        pathSlug: '/admin/catalog',
        subtitle:
          'Quản trị bộ sưu tập SPU/SKU, thêm biến thể, bảng giá & duyệt mẫu đối tác gửi lên',
      },
      {
        key: 'categories',
        label: 'Danh mục & Bảng Size',
        shortLabel: 'Danh mục',
        group: 'catalog_people',
        pathSlug: '/admin/categories',
        subtitle:
          'Cây danh mục phân cấp & quản trị thông số rập, bảng size theo độ co giãn chất liệu',
      },
      {
        key: 'media',
        label: 'Thư viện Media & Video',
        shortLabel: 'Media & Video',
        group: 'catalog_people',
        pathSlug: '/admin/media',
        subtitle:
          'Kho tải lên Video Hero (MP4/WebM), Ảnh Poster, Ảnh Editorial, tách nền Try-On & điểm neo Sào đồ 3D',
      },
      {
        key: 'hero-stage',
        label: 'Video & Hero Trang chủ',
        shortLabel: 'Video Hero',
        group: 'catalog_people',
        pathSlug: '/admin/hero-stage',
        subtitle:
          'Trung tâm quản trị duy nhất cho Video/Poster nền Trang chủ (:3000), lịch phát sóng theo chiến dịch, Live Preview & Màn mở màn',
        badgeText: 'HERO',
        badgeTone: 'gold',
      },
      {
        key: 'campaign',
        label: 'Nội dung & Lookbook',
        shortLabel: 'Lookbook CMS',
        group: 'catalog_people',
        pathSlug: '/admin/campaign',
        subtitle:
          'Tạp chí Lookbook mua sắm, Trạm đăng bài MXH, Dịp mặc, 6 Mùa Lookbook, Ghim Hotspot, SEO 2.0 & Social Feeds',
      },
      {
        key: 'customers',
        label: 'Khách hàng & Kiểm duyệt',
        shortLabel: 'CRM & Review',
        group: 'catalog_people',
        pathSlug: '/admin/customers',
        subtitle:
          'Ma trận RFM, Ví điểm Loyalty, VIP & tín nhiệm COD, kiểm duyệt đánh giá ảnh NLP & nhật ký Email / ZNS',
      },
      {
        key: 'iam',
        label: 'Nhân sự & IAM',
        shortLabel: 'Nhân sự IAM',
        group: 'catalog_people',
        pathSlug: '/admin/iam',
        subtitle:
          'Ma trận phân quyền Zero-Trust RBAC, tạo/reset 2FA tài khoản & Audit Logs phân trang',
      },
    ],
  },
  {
    id: 'marketing_growth',
    label: 'MARKETING & TĂNG TRƯỞNG',
    items: [
      {
        key: 'campaigns-flash-sale',
        label: 'Chiến dịch & Flash Sale',
        shortLabel: 'Flash Sale',
        group: 'marketing_growth',
        pathSlug: '/admin/campaigns-flash-sale',
        subtitle:
          'Lịch chiến dịch mở bán, khung giờ Flash Sale giới hạn suất SKU & biểu ngữ ưu đãi Storefront',
        badgeText: 'LIVE',
        badgeTone: 'rose',
      },
      {
        key: 'promotions',
        label: 'Khuyến mãi & Voucher',
        shortLabel: 'Khuyến mãi',
        group: 'marketing_growth',
        pathSlug: '/admin/promotions',
        subtitle:
          'Voucher Rule Builder v2 (BXGY, mốc chi tiêu, ghép tầng), bảo vệ biên lợi nhuận & duyệt nháp NHAP_AI',
        badgeText: 'HITL',
        badgeTone: 'gold',
      },
      {
        key: 'marketing-automation',
        label: 'Remarketing & Broadcast',
        shortLabel: 'Remarketing',
        group: 'marketing_growth',
        pathSlug: '/admin/marketing-automation',
        subtitle:
          '6 luồng tự động hóa nhắc giỏ hàng, thử đồ AI khan hiếm, báo có hàng lại & gửi tin phân khúc RFM',
        badgeText: '6 FLOW',
        badgeTone: 'emerald',
      },
      {
        key: 'affiliates',
        label: 'Affiliate KOL & ROAS',
        shortLabel: 'Affiliate KOL',
        group: 'marketing_growth',
        pathSlug: '/admin/affiliates',
        subtitle:
          'Danh bạ KOL/Affiliate, trình tạo link UTM, sổ cái hoa hồng 14 ngày (Clawback RMA) & phân tích ROAS/CAC',
        badgeText: 'ROAS',
        badgeTone: 'gold',
      },
    ],
  },
  {
    id: 'ai_hub',
    label: 'TRÍ TUỆ NHÂN TẠO (AI HUB)',
    items: [
      {
        key: 'lookbook',
        label: 'AI Lookbook Studio',
        shortLabel: 'Lookbook AI',
        group: 'ai_hub',
        pathSlug: '/admin/lookbook',
        subtitle:
          'Dựng ảnh người mẫu ảo 3:4 kèm khóa Human-in-the-Loop & pre-warm cache Redis',
        badgeText: 'AI',
        badgeTone: 'gold',
      },
      {
        key: 'tryon-hub',
        label: 'Phòng Thử Đồ & Tín hiệu',
        shortLabel: 'Thử Đồ AI',
        group: 'ai_hub',
        pathSlug: '/admin/tryon-hub',
        subtitle:
          'Phễu chuyển đổi VTON, tín hiệu nhu cầu theo size & kiểm soát tự hủy ảnh 15 phút',
        badgeText: 'MỚI',
        badgeTone: 'emerald',
      },
      {
        key: 'rag-kb',
        label: 'Tri thức AI (RAG)',
        shortLabel: 'Tri thức RAG',
        group: 'ai_hub',
        pathSlug: '/admin/rag-kb',
        subtitle:
          'Quản trị kho tri thức Vector HNSW (768d), phân đoạn & thử nghiệm truy xuất Hybrid RRF k=60',
        badgeText: 'RAG',
        badgeTone: 'emerald',
      },
      {
        key: 'ops',
        label: 'AI Ops, Health & DLQ',
        shortLabel: 'AI Ops',
        group: 'ai_hub',
        pathSlug: '/admin/ops',
        subtitle:
          'Giám sát cụm 11 Microservices, động cơ Ollama Qwen 2.5 & hàng đợi lỗi DLQ',
        badgeText: 'LLM',
        badgeTone: 'gold',
      },
      {
        key: 'chatbot-sessions',
        label: 'Phiên Chatbot AI',
        shortLabel: 'Phiên Chat AI',
        group: 'ai_hub',
        pathSlug: '/admin/chatbot-sessions',
        subtitle:
          'Giám sát hội thoại đa kênh, bàn giao nhân viên thời gian thực, kiểm định QA & vòng lặp Tri thức RAG 1 chạm',
        badgeText: 'LIVE',
        badgeTone: 'emerald',
      },
    ],
  },
  {
    id: 'analytics',
    label: 'PHÂN TÍCH & ĐỐI SOÁT',
    items: [
      {
        key: 'reports',
        label: 'Phân tích BI & Đối soát',
        shortLabel: 'Phân tích BI',
        group: 'analytics',
        pathSlug: '/admin/reports',
        subtitle:
          'Doanh thu ròng, giá vốn COGS, biên lợi nhuận gộp (Layer 5 RBAC) & xuất CSV UTF-8 BOM',
      },
    ],
  },
] as const;

export const ALL_ADMIN_NAV_ITEMS: readonly AdminNavItem[] =
  ADMIN_NAV_GROUPS.flatMap((group) => [...group.items]);

const NAV_ITEM_BY_KEY: Readonly<Record<AdminTabKey, AdminNavItem>> =
  ALL_ADMIN_NAV_ITEMS.reduce(
    (acc, item) => {
      acc[item.key] = item;
      return acc;
    },
    {} as Record<AdminTabKey, AdminNavItem>,
  );

export function getAdminNavItem(key: AdminTabKey): AdminNavItem {
  return NAV_ITEM_BY_KEY[key];
}

export function canAccessAdminTab(
  roles: readonly Role[],
  key: AdminTabKey,
): boolean {
  if (!roles || roles.length === 0) {
    return false;
  }

  const isAuthenticatedAdmin = roles.some((role) =>
    ADMIN_PORTAL_ROLES.includes(role),
  );
  if (!isAuthenticatedAdmin) {
    return false;
  }

  const isSuperAdmin = roles.includes(Role.SUPER_ADMIN);
  const isWarehouse = roles.includes(Role.WAREHOUSE_MANAGER);
  const isOrderStaff = roles.includes(Role.ORDER_STAFF);
  const isCatalogAi = roles.includes(Role.CATALOG_AI_OPERATOR);

  switch (key) {
    case 'dashboard':
      return true;
    case 'orders':
      return (
        (isSuperAdmin || isOrderStaff) &&
        hasPermission(roles, Permission.ORDER_READ)
      );
    case 'payments':
      return (
        (isSuperAdmin || isOrderStaff) &&
        (hasPermission(roles, Permission.ORDER_READ) ||
          hasPermission(roles, Permission.ORDER_REFUND_APPROVE) ||
          hasPermission(roles, Permission.EINVOICE_READ))
      );
    case 'inventory':
      return (
        (isSuperAdmin || isWarehouse || isOrderStaff) &&
        hasPermission(roles, Permission.INVENTORY_STOCK_READ)
      );
    case 'procurement':
      return (
        (isSuperAdmin || isWarehouse) &&
        hasPermission(roles, Permission.INVENTORY_PO_READ)
      );
    case 'catalog':
      return (
        hasPermission(roles, Permission.CATALOG_PRODUCT_READ) ||
        hasPermission(roles, Permission.CATALOG_PRODUCT_WRITE)
      );
    case 'categories':
      return isSuperAdmin || isCatalogAi;
    case 'campaigns-flash-sale':
    case 'promotions':
    case 'marketing-automation':
    case 'affiliates':
      return (
        isSuperAdmin ||
        hasPermission(roles, Permission.MARKETING_CAMPAIGN_MANAGE)
      );
    case 'media':
      return (
        isSuperAdmin ||
        hasPermission(roles, Permission.CATALOG_MEDIA_PROCESS) ||
        hasPermission(roles, Permission.CATALOG_PRODUCT_WRITE)
      );
    case 'hero-stage':
      return (
        isSuperAdmin ||
        isCatalogAi ||
        hasPermission(roles, Permission.MARKETING_CAMPAIGN_MANAGE)
      );
    case 'campaign':
      return isSuperAdmin || isCatalogAi;
    case 'customers':
      return isSuperAdmin || isOrderStaff || isCatalogAi;
    case 'iam':
      return (
        isSuperAdmin ||
        hasPermission(roles, Permission.ADMIN_RBAC_MANAGE) ||
        hasPermission(roles, Permission.ADMIN_AUDIT_READ)
      );
    case 'lookbook':
      return (
        (isSuperAdmin || isCatalogAi) &&
        hasPermission(roles, Permission.CATALOG_PRODUCT_WRITE)
      );
    case 'tryon-hub':
      return isSuperAdmin || isCatalogAi || isWarehouse;
    case 'rag-kb':
      return (
        (isSuperAdmin || isCatalogAi) &&
        (isSuperAdmin ||
          (hasPermission(roles, Permission.CATALOG_PRODUCT_WRITE) &&
            hasPermission(roles, Permission.CATALOG_AI_APPROVE)))
      );
    case 'ops':
      return isSuperAdmin || isWarehouse;
    case 'chatbot-sessions':
      return hasPermission(roles, Permission.CHATBOT_SESSION_READ);
    case 'reports':
      return isSuperAdmin || isWarehouse || isOrderStaff || isCatalogAi;
    default:
      return false;
  }
}

export function getVisibleAdminTabs(roles: readonly Role[]): AdminNavItem[] {
  return ALL_ADMIN_NAV_ITEMS.filter((item) =>
    canAccessAdminTab(roles, item.key),
  );
}

export function getVisibleAdminNavGroups(
  roles: readonly Role[],
): AdminNavGroup[] {
  return ADMIN_NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => canAccessAdminTab(roles, item.key)),
  })).filter((group) => group.items.length > 0);
}

export function getDefaultAdminTab(roles: readonly Role[]): AdminTabKey {
  const visible = getVisibleAdminTabs(roles);
  if (visible.some((item) => item.key === 'dashboard')) {
    return 'dashboard';
  }
  return visible[0]?.key ?? 'dashboard';
}
