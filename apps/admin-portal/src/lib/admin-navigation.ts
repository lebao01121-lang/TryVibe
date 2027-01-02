import {
  ADMIN_PORTAL_ROLES,
  Permission,
  Role,
  isMfaRequiredForRoles,
} from '@atelier/contracts';
import { hasAdminPermission } from './api-client';

export type CanonicalAdminTabKey =
  | 'dashboard'
  | 'analytics-bi'
  | 'inbound-analytics'
  | 'cashflow-ledger'
  | 'payments'
  | 'einvoices'
  | 'orders'
  | 'shipments-cod'
  | 'pos-checkout'
  | 'o2o-reservations'
  | 'rma-warranty'
  | 'chatbot-sessions'
  | 'customers'
  | 'product-reviews'
  | 'rag-kb'
  | 'inventory'
  | 'stock-count-ledger'
  | 'stock-transfers'
  | 'procurement'
  | 'suppliers-payables'
  | 'catalog'
  | 'catalog-taxonomy'
  | 'hero-stage'
  | 'model-styling'
  | 'editorial-seo'
  | 'channel-listings'
  | 'campaigns-flash-sale'
  | 'promotions'
  | 'affiliates'
  | 'audit-logs'
  | 'staff-rbac'
  | 'agency-settings'
  | 'system-health';

export type LegacyAdminTabKey =
  | 'categories'
  | 'campaign'
  | 'editorial-cms'
  | 'model-styling-studio'
  | 'lookbook'
  | 'reports'
  | 'iam'
  | 'ops'
  | 'audit'
  | 'inbound-chart'
  | 'cashflow';

export type AdminTabKey = CanonicalAdminTabKey | LegacyAdminTabKey;

export type CanonicalAdminNavGroupId =
  | 'overview'
  | 'finance-analytics'
  | 'sales-orders'
  | 'customers-cskh'
  | 'warehouse-inbound'
  | 'catalog-showcase'
  | 'growth-marketing'
  | 'system-audit-settings';

/**
 * Backward-compatible alias retains `'growth-settings'` for any external type references,
 * while `ADMIN_NAV_GROUPS` contains strictly the 8 canonical groups.
 */
export type AdminNavGroupId = CanonicalAdminNavGroupId | 'growth-settings';

export interface AdminNavItem {
  key: CanonicalAdminTabKey;
  label: string;
  shortLabel: string;
  group: CanonicalAdminNavGroupId;
  pathSlug: string;
  subtitle: string;
}

export interface AdminNavGroup {
  id: CanonicalAdminNavGroupId;
  label: string;
  direct?: boolean;
  items: readonly AdminNavItem[];
}

export interface ResolvedAdminWorkspaceTarget {
  tab: CanonicalAdminTabKey;
  subView?: string;
}

export const ADMIN_NAV_GROUPS: readonly AdminNavGroup[] = [
  {
    id: 'overview',
    label: 'Bàn Trực Hôm Nay',
    direct: true,
    items: [
      {
        key: 'dashboard',
        label: 'Bàn Trực Hôm Nay',
        shortLabel: 'Bàn Trực',
        group: 'overview',
        pathSlug: '/admin/dashboard',
        subtitle:
          'Việc cần xử lý ngay trong ca trực: đơn chờ soạn, hoàn tiền trễ, đổi trả, tồn thấp & mạch tài chính thực',
      },
    ],
  },
  {
    id: 'finance-analytics',
    label: 'Doanh Thu & Thu Chi',
    items: [
      {
        key: 'analytics-bi',
        label: 'Doanh thu Ngày · Tháng · Năm',
        shortLabel: 'Doanh thu',
        group: 'finance-analytics',
        pathSlug: '/admin/analytics-bi',
        subtitle:
          'Biểu đồ doanh thu hàng thuần, thực thu thanh toán, lãi gộp & sổ cái đơn hàng theo Ngày, Tháng (T01–T12) và Năm',
      },
      {
        key: 'inbound-analytics',
        label: 'Biểu đồ Nhập hàng & Vốn kho',
        shortLabel: 'Biểu đồ Nhập hàng',
        group: 'finance-analytics',
        pathSlug: '/admin/inbound-analytics',
        subtitle:
          'Giá trị hàng đã nhập kho, đơn đặt xưởng chờ duyệt, công nợ phải trả & tổng vốn tồn kho theo Ngày, Tháng, Năm',
      },
      {
        key: 'cashflow-ledger',
        label: 'Báo cáo Thu Chi & Dòng tiền',
        shortLabel: 'Báo cáo Thu Chi',
        group: 'finance-analytics',
        pathSlug: '/admin/cashflow-ledger',
        subtitle:
          'Sổ quỹ thực thu, thực chi đã tất toán, dòng tiền ròng, công nợ xưởng chờ chi & lập phiếu Thu / Chi vận hành',
      },
      {
        key: 'payments',
        label: 'Giao dịch & Hoàn tiền',
        shortLabel: 'Giao dịch',
        group: 'finance-analytics',
        pathSlug: '/admin/payments',
        subtitle:
          'Sổ đối soát chuyển khoản VietQR/SePay, thẻ & COD theo từng đơn hàng và xử lý hoàn tiền cho khách',
      },
      {
        key: 'einvoices',
        label: 'Biên lai & Hóa đơn VAT',
        shortLabel: 'Biên lai & VAT',
        group: 'finance-analytics',
        pathSlug: '/admin/einvoices',
        subtitle:
          'Tra cứu biên lai bán hàng điện tử, phát hành hóa đơn giá trị gia tăng (VAT) & tải tệp PDF chứng từ',
      },
    ],
  },
  {
    id: 'sales-orders',
    label: 'Bán Hàng & Đơn Hàng',
    items: [
      {
        key: 'orders',
        label: 'Đơn giao Online',
        shortLabel: 'Đơn Online',
        group: 'sales-orders',
        pathSlug: '/admin/orders',
        subtitle:
          'Xác nhận đơn đặt mua trên Website, kiểm tra thanh toán, soạn hàng đóng gói & bàn giao vận chuyển',
      },
      {
        key: 'shipments-cod',
        label: 'Vận đơn & Đối soát COD',
        shortLabel: 'Vận đơn & COD',
        group: 'sales-orders',
        pathSlug: '/admin/shipments-cod',
        subtitle:
          'Theo dõi mã vận đơn giao hàng các hãng vận chuyển, in phiếu soạn hàng & đối soát tiền thu hộ COD',
      },
      {
        key: 'pos-checkout',
        label: 'Bán tại quầy (POS)',
        shortLabel: 'Bán tại quầy',
        group: 'sales-orders',
        pathSlug: '/admin/pos-checkout',
        subtitle:
          'Lên đơn bán lẻ trực tiếp tại cửa hàng, tra cứu ưu đãi thành viên VIP & xuất biên lai nhanh',
      },
      {
        key: 'o2o-reservations',
        label: 'Lịch giữ đồ Cửa hàng (O2O)',
        shortLabel: 'Giữ đồ Cửa hàng',
        group: 'sales-orders',
        pathSlug: '/admin/o2o-reservations',
        subtitle:
          'Danh sách khách đặt hẹn giữ đồ trên web để ghé cửa hàng mặc thử & thanh toán tại quầy',
      },
      {
        key: 'rma-warranty',
        label: 'Đổi trả & Bảo hành',
        shortLabel: 'Đổi trả & BH',
        group: 'sales-orders',
        pathSlug: '/admin/rma-warranty',
        subtitle:
          'Tiếp nhận yêu cầu đổi cỡ 14 ngày, bảo hành 365 ngày, kiểm định hàng gửi về & hoàn tiền',
      },
    ],
  },
  {
    id: 'customers-cskh',
    label: 'Khách Hàng & CSKH',
    items: [
      {
        key: 'chatbot-sessions',
        label: 'Hộp thư Tin nhắn CSKH',
        shortLabel: 'Tin nhắn CSKH',
        group: 'customers-cskh',
        pathSlug: '/admin/chatbot-sessions',
        subtitle:
          'Trò chuyện hỗ trợ khách hàng đa kênh Website, Zalo, Facebook, Shopee, TikTok Shop & Trợ lý AI',
      },
      {
        key: 'customers',
        label: 'Hồ sơ Khách hàng & Hạng VIP',
        shortLabel: 'Khách hàng VIP',
        group: 'customers-cskh',
        pathSlug: '/admin/customers',
        subtitle:
          'Danh bạ khách mua sắm, hạng thành viên VIP, ví điểm thưởng & lịch sử mua hàng chi tiết',
      },
      {
        key: 'product-reviews',
        label: 'Duyệt Đánh giá Sao',
        shortLabel: 'Đánh giá Sao',
        group: 'customers-cskh',
        pathSlug: '/admin/product-reviews',
        subtitle:
          'Kiểm duyệt nhận xét, hình ảnh thực tế & phản hồi độ vừa vặn kích cỡ của khách đã mua hàng',
      },
      {
        key: 'rag-kb',
        label: 'Câu hỏi thường gặp & Dạy AI',
        shortLabel: 'Câu hỏi & AI',
        group: 'customers-cskh',
        pathSlug: '/admin/rag-kb',
        subtitle:
          'Biên soạn câu hỏi thường gặp, chính sách đổi trả & hướng dẫn chọn cỡ cho Trợ lý AI tư vấn',
      },
    ],
  },
  {
    id: 'warehouse-inbound',
    label: 'Kho Hàng & Nhập Xưởng',
    items: [
      {
        key: 'inventory',
        label: 'Tồn kho các Kho & Cửa hàng',
        shortLabel: 'Tồn kho',
        group: 'warehouse-inbound',
        pathSlug: '/admin/inventory',
        subtitle:
          'Số lượng tồn sẵn bán thực tế theo từng màu/cỡ tại Kho Tổng & các Cửa hàng, kèm cảnh báo sắp hết',
      },
      {
        key: 'stock-count-ledger',
        label: 'Kiểm kệ & Lịch sử Xuất Nhập',
        shortLabel: 'Kiểm kệ & Thẻ kho',
        group: 'warehouse-inbound',
        pathSlug: '/admin/stock-count-ledger',
        subtitle:
          'Kiểm đếm kệ hàng cuối ca, tra cứu sổ nhật ký ra vào kho & đối chiếu giá vốn theo lô nhập',
      },
      {
        key: 'stock-transfers',
        label: 'Điều chuyển giữa các kho',
        shortLabel: 'Điều chuyển',
        group: 'warehouse-inbound',
        pathSlug: '/admin/stock-transfers',
        subtitle:
          'Luân chuyển hàng hóa 2 bước giữa Kho Tổng & Cửa hàng, xác nhận xuất kho & nhận hàng về cửa hàng',
      },
      {
        key: 'procurement',
        label: 'Nhập hàng & Đặt xưởng',
        shortLabel: 'Nhập hàng',
        group: 'warehouse-inbound',
        pathSlug: '/admin/procurement',
        subtitle:
          'Nhập nhanh hàng có sẵn, lập đơn đặt xưởng may, duyệt mẫu xưởng chào & xuất trả hàng lỗi',
      },
      {
        key: 'suppliers-payables',
        label: 'Danh bạ Xưởng & Công nợ VietQR',
        shortLabel: 'Xưởng & VietQR',
        group: 'warehouse-inbound',
        pathSlug: '/admin/suppliers-payables',
        subtitle:
          'Hồ sơ xưởng gia công, cấp liên kết chào mẫu Zalo, bảng giá sỉ theo bậc số lượng & thanh toán VietQR',
      },
    ],
  },
  {
    id: 'catalog-showcase',
    label: 'Sản Phẩm & Trưng Bày',
    items: [
      {
        key: 'catalog',
        label: 'Danh sách Sản phẩm & Giá bán',
        shortLabel: 'Sản phẩm',
        group: 'catalog-showcase',
        pathSlug: '/admin/catalog',
        subtitle:
          'Quản lý mẫu quần áo trưng bày trên trang bán hàng, tải bộ ảnh thật, màu sắc, kích cỡ & giá bán',
      },
      {
        key: 'catalog-taxonomy',
        label: 'Danh mục, Thương hiệu & Bảng Size',
        shortLabel: 'Danh mục & Size',
        group: 'catalog-showcase',
        pathSlug: '/admin/catalog-taxonomy',
        subtitle:
          'Cây danh mục sản phẩm, thương hiệu, dòng thiết kế & bảng thông số kích cỡ chuẩn',
      },
      {
        key: 'hero-stage',
        label: 'Banner & Video Trang chủ',
        shortLabel: 'Banner Trang chủ',
        group: 'catalog-showcase',
        pathSlug: '/admin/hero-stage',
        subtitle:
          'Thiết kế banner mở đầu, video bộ sưu tập & bố cục trưng bày nổi bật trên trang chủ cửa hàng',
      },
      {
        key: 'model-styling',
        label: 'Phối đồ Người mẫu AI',
        shortLabel: 'Phối đồ AI',
        group: 'catalog-showcase',
        pathSlug: '/admin/model-styling',
        subtitle:
          'Quản lý hồ sơ người mẫu chuẩn, tạo bộ phối trang phục hoàn chỉnh & kết xuất sẵn ảnh thử đồ AI',
      },
      {
        key: 'editorial-seo',
        label: 'Bài viết Gu Mặc & Tối ưu SEO',
        shortLabel: 'Bài viết & SEO',
        group: 'catalog-showcase',
        pathSlug: '/admin/editorial-seo',
        subtitle:
          'Biên tập bài viết cẩm nang phối đồ, tối ưu tiêu đề tìm kiếm Google & nguồn cấp sản phẩm quảng cáo',
      },
      {
        key: 'channel-listings',
        label: 'Liên kết Đa kênh & Link rút gọn',
        shortLabel: 'Liên kết Đa kênh',
        group: 'catalog-showcase',
        pathSlug: '/admin/channel-listings',
        subtitle:
          'Đồng bộ đường dẫn sản phẩm lên sàn thương mại điện tử, mạng xã hội & tạo link rút gọn đo lượt bấm',
      },
    ],
  },
  {
    id: 'growth-marketing',
    label: 'Khuyến Mãi & Đối Tác KOL',
    items: [
      {
        key: 'campaigns-flash-sale',
        label: 'Chiến dịch & Flash Sale Giờ vàng',
        shortLabel: 'Flash Sale',
        group: 'growth-marketing',
        pathSlug: '/admin/campaigns-flash-sale',
        subtitle:
          'Điều phối chiến dịch bán hàng theo mùa và mở khung giờ vàng giảm giá chớp nhoáng Flash Sale',
      },
      {
        key: 'promotions',
        label: 'Mã Giảm giá & Voucher',
        shortLabel: 'Mã Voucher',
        group: 'growth-marketing',
        pathSlug: '/admin/promotions',
        subtitle:
          'Phát hành mã ưu đãi giảm giá theo phần trăm hoặc số tiền cố định kèm chốt chặn bảo vệ lợi nhuận',
      },
      {
        key: 'affiliates',
        label: 'Đối tác KOL & Hoa hồng',
        shortLabel: 'Đối tác KOL',
        group: 'growth-marketing',
        pathSlug: '/admin/affiliates',
        subtitle:
          'Danh bạ người nổi tiếng & cộng tác viên giới thiệu, đối soát hoa hồng 14 ngày & quyết toán VietQR',
      },
    ],
  },
  {
    id: 'system-audit-settings',
    label: 'Nhật Ký, Nhân Sự & Cài Đặt',
    items: [
      {
        key: 'audit-logs',
        label: 'Nhật ký Hoạt động Hệ thống',
        shortLabel: 'Nhật ký Hệ thống',
        group: 'system-audit-settings',
        pathSlug: '/admin/audit-logs',
        subtitle:
          'Tra cứu lịch sử thao tác quản trị bằng tiếng Việt dễ hiểu, nhật ký gửi tin khách hàng & tín hiệu ngân hàng',
      },
      {
        key: 'staff-rbac',
        label: 'Nhân sự & Phân quyền',
        shortLabel: 'Nhân sự & Quyền',
        group: 'system-audit-settings',
        pathSlug: '/admin/staff-rbac',
        subtitle:
          'Danh sách nhân viên cửa hàng, cấp mật khẩu bàn giao ca 1 chạm & thiết lập quyền hạn theo vai trò',
      },
      {
        key: 'agency-settings',
        label: 'Cài đặt Cửa hàng & Kết nối',
        shortLabel: 'Cài đặt Cửa hàng',
        group: 'system-audit-settings',
        pathSlug: '/admin/agency-settings',
        subtitle:
          'Thông tin pháp lý biên lai, địa chỉ & giờ mở cửa cửa hàng, ngân hàng VietQR, hãng vận chuyển & đa kênh',
      },
      {
        key: 'system-health',
        label: 'Trạng thái Máy chủ & Kỹ thuật',
        shortLabel: 'Trạng thái Máy chủ',
        group: 'system-audit-settings',
        pathSlug: '/admin/system-health',
        subtitle:
          'Giám sát sức khỏe cụm dịch vụ, cơ sở dữ liệu, hàng đợi xử lý lại và hiệu năng động cơ AI nội bộ',
      },
    ],
  },
] as const;

export const ALL_ADMIN_NAV_ITEMS: readonly AdminNavItem[] =
  ADMIN_NAV_GROUPS.flatMap((group) => [...group.items]);

const NAV_ITEM_BY_KEY: Readonly<Record<CanonicalAdminTabKey, AdminNavItem>> =
  ALL_ADMIN_NAV_ITEMS.reduce(
    (acc, item) => {
      acc[item.key] = item;
      return acc;
    },
    {} as Record<CanonicalAdminTabKey, AdminNavItem>,
  );

export function resolveAdminWorkspaceTarget(
  rawKey: string | null | undefined,
  rawSub?: string | null,
): ResolvedAdminWorkspaceTarget | null {
  const rawStr = String(rawKey ?? '').trim();
  if (!rawStr) return null;

  let pathPart = rawStr;
  let inlineSub = rawSub ? String(rawSub).trim() : '';
  if (rawStr.includes('?')) {
    const [base, qs] = rawStr.split('?', 2);
    pathPart = base ?? '';
    const parsedQs = new URLSearchParams(qs ?? '');
    pathPart = parsedQs.get('tab') || pathPart;
    inlineSub = inlineSub || parsedQs.get('sub') || '';
  }

  const cleaned = pathPart.trim().replace(/^\/admin\//, '').toLowerCase();
  const subUpper = inlineSub.toUpperCase();
  const subLower = inlineSub.toLowerCase();
  if (!cleaned) return null;

  if (cleaned === 'orders') {
    if (subUpper === 'RMA' || subUpper === 'RMA_WARRANTY') {
      return { tab: 'rma-warranty' };
    }
    if (subUpper === 'O2O' || subUpper === 'O2O_RESERVATIONS') {
      return { tab: 'o2o-reservations' };
    }
    if (subUpper === 'POS' || subUpper === 'POS_CHECKOUT') {
      return { tab: 'pos-checkout' };
    }
    if (
      subLower === 'shipments' ||
      subLower === 'cod' ||
      subUpper === 'SHIPMENTS_AWB' ||
      subUpper === 'COD_SETTLEMENT' ||
      subUpper === 'SHIPMENTS_COD'
    ) {
      return { tab: 'shipments-cod' };
    }
    return { tab: 'orders' };
  }

  if (cleaned === 'catalog' || cleaned === 'media') {
    if (
      subUpper === 'CATEGORIES' ||
      subUpper === 'TAXONOMY' ||
      subUpper === 'BRAND_LINES' ||
      subUpper === 'SIZE_CHARTS'
    ) {
      return { tab: 'catalog-taxonomy' };
    }
    if (subUpper === 'CHANNEL_LISTINGS') {
      return { tab: 'channel-listings' };
    }
    return { tab: 'catalog' };
  }

  if (cleaned === 'procurement') {
    if (
      subUpper === 'AP_VIETQR' ||
      subUpper === 'SUPPLIERS_MOQ_SLA' ||
      subUpper === 'SUPPLIERS_PAYABLES'
    ) {
      return { tab: 'suppliers-payables' };
    }
    return { tab: 'procurement' };
  }

  if (cleaned === 'inventory') {
    if (subUpper === 'TRANSFERS_2STEP') {
      return { tab: 'stock-transfers' };
    }
    if (
      subLower === 'cycle_count_batch' ||
      subLower === 'stock_card_valuations' ||
      subLower === 'ledger' ||
      subLower === 'count_and_ledger'
    ) {
      return { tab: 'stock-count-ledger' };
    }
    if (subLower === 'showrooms_o2o') {
      return { tab: 'agency-settings' };
    }
    return { tab: 'inventory' };
  }

  if (cleaned === 'customers') {
    if (subLower === 'rag-kb') {
      return { tab: 'rag-kb' };
    }
    if (subLower === 'reviews' || subLower === 'product-reviews') {
      return { tab: 'product-reviews' };
    }
    if (subLower === 'notifications') {
      return { tab: 'audit-logs', subView: 'notifications' };
    }
    return { tab: 'customers' };
  }

  if (cleaned === 'payments') {
    if (subLower === 'reports' || subLower === 'analytics-bi') {
      return { tab: 'analytics-bi' };
    }
    if (subLower === 'cashflow' || subLower === 'cashflow-ledger') {
      return { tab: 'cashflow-ledger' };
    }
    if (
      subLower === 'einvoices' ||
      subLower === 'einvoice_receipts' ||
      subLower === 'receipts'
    ) {
      return { tab: 'einvoices' };
    }
    if (subLower === 'webhooks') {
      return { tab: 'audit-logs', subView: 'webhooks' };
    }
    return { tab: 'payments' };
  }

  switch (cleaned) {
    case 'dashboard':
    case 'analytics-bi':
    case 'inbound-analytics':
    case 'cashflow-ledger':
    case 'einvoices':
    case 'shipments-cod':
    case 'pos-checkout':
    case 'o2o-reservations':
    case 'rma-warranty':
    case 'chatbot-sessions':
    case 'product-reviews':
    case 'rag-kb':
    case 'stock-count-ledger':
    case 'stock-transfers':
    case 'suppliers-payables':
    case 'catalog-taxonomy':
    case 'model-styling':
    case 'editorial-seo':
    case 'channel-listings':
    case 'promotions':
    case 'affiliates':
    case 'audit-logs':
    case 'staff-rbac':
    case 'system-health':
      return { tab: cleaned };
    case 'inbound-chart':
      return { tab: 'inbound-analytics' };
    case 'cashflow':
      return { tab: 'cashflow-ledger' };
    case 'einvoice':
    case 'einvoice-receipts':
    case 'receipts':
      return { tab: 'einvoices' };
    case 'shipments':
    case 'cod-settlement':
      return { tab: 'shipments-cod' };
    case 'pos':
      return { tab: 'pos-checkout' };
    case 'o2o':
      return { tab: 'o2o-reservations' };
    case 'rma':
      return { tab: 'rma-warranty' };
    case 'reviews':
      return { tab: 'product-reviews' };
    case 'stock-ledger':
    case 'cycle-count':
      return { tab: 'stock-count-ledger' };
    case 'transfers':
    case 'warehouse-transfers':
      return { tab: 'stock-transfers' };
    case 'suppliers':
    case 'ap-vietqr':
    case 'ap_vietqr':
      return { tab: 'suppliers-payables' };
    case 'categories':
    case 'taxonomy':
    case 'brand-lines':
      return { tab: 'catalog-taxonomy' };
    case 'hero-stage':
      if (
        subLower === 'model-styling-studio' ||
        subLower === 'model-styling' ||
        subLower === 'lookbook'
      ) {
        return { tab: 'model-styling' };
      }
      if (
        subLower === 'campaign' ||
        subLower === 'editorial-cms' ||
        subLower === 'editorial-seo'
      ) {
        return { tab: 'editorial-seo' };
      }
      return { tab: 'hero-stage' };
    case 'model-styling-studio':
    case 'lookbook':
      return { tab: 'model-styling' };
    case 'campaign':
    case 'editorial-cms':
      return { tab: 'editorial-seo' };
    case 'campaigns-flash-sale':
    case 'marketing-automation':
      if (subLower === 'promotions') {
        return { tab: 'promotions' };
      }
      return { tab: 'campaigns-flash-sale' };
    case 'reports':
    case 'tryon-hub':
      return { tab: 'analytics-bi' };
    case 'audit':
      return { tab: 'audit-logs' };
    case 'agency-settings':
      if (subLower === 'iam' || subLower === 'staff-rbac') {
        return { tab: 'staff-rbac' };
      }
      if (subLower === 'ops' || subLower === 'system-health') {
        return { tab: 'system-health' };
      }
      if (subLower === 'audit' || subLower === 'audit-logs') {
        return { tab: 'audit-logs' };
      }
      return { tab: 'agency-settings' };
    case 'iam':
      return { tab: 'staff-rbac' };
    case 'ops':
      return { tab: 'system-health' };
    default:
      return null;
  }
}

export function getAdminNavItem(key: AdminTabKey): AdminNavItem {
  const resolved = resolveAdminWorkspaceTarget(key);
  return NAV_ITEM_BY_KEY[resolved?.tab ?? 'dashboard'];
}

export function canAccessPaymentTransactions(
  roles: readonly Role[],
  grantedPermissions?: readonly Permission[] | null,
): boolean {
  if (!roles || roles.length === 0) return false;
  const isSuperAdmin = roles.includes(Role.SUPER_ADMIN);
  const isOrderStaff = roles.includes(Role.ORDER_STAFF);
  const isWarehouse = roles.includes(Role.WAREHOUSE_MANAGER);
  return (
    (isSuperAdmin || isOrderStaff || isWarehouse) &&
    (hasAdminPermission(roles, Permission.ORDER_READ, grantedPermissions) ||
      hasAdminPermission(roles, Permission.ORDER_REFUND_APPROVE, grantedPermissions) ||
      hasAdminPermission(roles, Permission.EINVOICE_READ, grantedPermissions))
  );
}

export function canAccessAdminTab(
  roles: readonly Role[],
  key: AdminTabKey,
  grantedPermissions?: readonly Permission[] | null,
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
  const checkPerm = (perm: Permission) =>
    hasAdminPermission(roles, perm, grantedPermissions);

  switch (key) {
    case 'dashboard':
      return true;
    case 'orders':
    case 'shipments-cod':
    case 'pos-checkout':
    case 'o2o-reservations':
    case 'rma-warranty':
      return (
        (isSuperAdmin || isOrderStaff) &&
        checkPerm(Permission.ORDER_READ)
      );
    case 'payments':
    case 'einvoices':
    case 'cashflow-ledger':
    case 'cashflow':
      return canAccessPaymentTransactions(roles, grantedPermissions);
    case 'inbound-analytics':
    case 'inbound-chart':
      return (
        (isSuperAdmin || isWarehouse) &&
        checkPerm(Permission.INVENTORY_PO_READ)
      );
    case 'analytics-bi':
    case 'reports':
      return isSuperAdmin || isWarehouse || isOrderStaff || isCatalogAi;
    case 'inventory':
    case 'stock-count-ledger':
    case 'stock-transfers':
      return (
        (isSuperAdmin || isWarehouse || isOrderStaff) &&
        checkPerm(Permission.INVENTORY_STOCK_READ)
      );
    case 'procurement':
    case 'suppliers-payables':
      return (
        (isSuperAdmin || isWarehouse) &&
        checkPerm(Permission.INVENTORY_PO_READ)
      );
    case 'agency-settings':
      return isSuperAdmin;
    case 'audit-logs':
    case 'audit':
      return (
        isSuperAdmin || checkPerm(Permission.ADMIN_AUDIT_READ)
      );
    case 'staff-rbac':
      return (
        isSuperAdmin || checkPerm(Permission.ADMIN_RBAC_MANAGE)
      );
    case 'iam':
      return (
        isSuperAdmin ||
        checkPerm(Permission.ADMIN_RBAC_MANAGE) ||
        checkPerm(Permission.ADMIN_AUDIT_READ)
      );
    case 'system-health':
    case 'ops':
      return isSuperAdmin || isWarehouse;
    case 'catalog':
    case 'channel-listings':
      return (
        checkPerm(Permission.CATALOG_PRODUCT_READ) ||
        checkPerm(Permission.CATALOG_PRODUCT_WRITE)
      );
    case 'catalog-taxonomy':
    case 'categories':
      return isSuperAdmin || isCatalogAi;
    case 'campaigns-flash-sale':
    case 'promotions':
    case 'affiliates':
      return (
        isSuperAdmin ||
        checkPerm(Permission.MARKETING_CAMPAIGN_MANAGE)
      );
    case 'hero-stage':
      return (
        isSuperAdmin ||
        isCatalogAi ||
        checkPerm(Permission.MARKETING_CAMPAIGN_MANAGE)
      );
    case 'editorial-seo':
    case 'campaign':
    case 'editorial-cms':
    case 'model-styling':
    case 'model-styling-studio':
    case 'lookbook':
      return isSuperAdmin || isCatalogAi;
    case 'customers':
    case 'product-reviews':
      return (
        isSuperAdmin ||
        isOrderStaff ||
        isCatalogAi ||
        checkPerm(Permission.CHATBOT_SESSION_READ)
      );
    case 'chatbot-sessions':
      return checkPerm(Permission.CHATBOT_SESSION_READ);
    case 'rag-kb':
      return (
        (isSuperAdmin || isCatalogAi) &&
        (isSuperAdmin ||
          (checkPerm(Permission.CATALOG_PRODUCT_WRITE) &&
            checkPerm(Permission.CATALOG_AI_APPROVE)))
      );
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

export function getDefaultAdminTab(
  roles: readonly Role[],
): CanonicalAdminTabKey {
  const visible = getVisibleAdminTabs(roles);
  if (visible.some((item) => item.key === 'dashboard')) {
    return 'dashboard';
  }
  return visible[0]?.key ?? 'dashboard';
}

export interface AdminRoleChangeResolution {
  hasAdminPortalAccess: boolean;
  rolesChanged: boolean;
  mustCompleteMfa: boolean;
  tabRedirected: boolean;
  nextTab: CanonicalAdminTabKey;
}

export function resolveAdminWorkspaceRoleTransition(params: {
  previousRoles: readonly Role[];
  nextRoles: readonly Role[];
  currentTab: CanonicalAdminTabKey;
  mfaRequired?: boolean;
  mfaVerified?: boolean;
}): AdminRoleChangeResolution {
  const hasAdminPortalAccess = params.nextRoles.some((r) =>
    ADMIN_PORTAL_ROLES.includes(r),
  );
  const prevSorted = [...params.previousRoles].sort().join(',');
  const nextSorted = [...params.nextRoles].sort().join(',');
  const rolesChanged = prevSorted !== nextSorted;
  const mustCompleteMfa =
    hasAdminPortalAccess &&
    Boolean(params.mfaRequired || isMfaRequiredForRoles(params.nextRoles)) &&
    !params.mfaVerified;

  if (!hasAdminPortalAccess) {
    return {
      hasAdminPortalAccess: false,
      rolesChanged,
      mustCompleteMfa: false,
      tabRedirected: false,
      nextTab: 'dashboard',
    };
  }

  const stillAllowedOnCurrentTab = canAccessAdminTab(
    params.nextRoles,
    params.currentTab,
  );
  const nextTab = stillAllowedOnCurrentTab
    ? params.currentTab
    : getDefaultAdminTab(params.nextRoles);

  return {
    hasAdminPortalAccess: true,
    rolesChanged,
    mustCompleteMfa,
    tabRedirected: !stillAllowedOnCurrentTab && nextTab !== params.currentTab,
    nextTab,
  };
}
