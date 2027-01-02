import {
  Role,
  formatDateTimeVi,
  formatRoleLabelVi,
  formatVnd,
} from '@atelier/contracts';

export type AuditModuleCategory =
  | 'WAREHOUSE_SUPPLIER'
  | 'ORDERS_FINANCE'
  | 'CSKH_CUSTOMERS'
  | 'CATALOG_SHOWCASE'
  | 'AUTH_STAFF';

export type AuditModuleFilterKey = 'ALL' | AuditModuleCategory;

export const AUDIT_MODULE_FILTER_PILLS: ReadonlyArray<{
  id: AuditModuleFilterKey;
  labelVi: string;
}> = [
  { id: 'ALL', labelVi: 'Tất cả phân hệ' },
  { id: 'WAREHOUSE_SUPPLIER', labelVi: 'Kho & Nhà cung cấp' },
  { id: 'ORDERS_FINANCE', labelVi: 'Đơn hàng & Thu chi' },
  { id: 'CSKH_CUSTOMERS', labelVi: 'CSKH & Khách hàng' },
  { id: 'CATALOG_SHOWCASE', labelVi: 'Sản phẩm & Kệ bán' },
  { id: 'AUTH_STAFF', labelVi: 'Đăng nhập & Nhân sự' },
];

export const AUDIT_MODULE_LABELS_VI: Readonly<
  Record<AuditModuleCategory, string>
> = {
  WAREHOUSE_SUPPLIER: 'Kho & Nhà cung cấp',
  ORDERS_FINANCE: 'Đơn hàng & Thu chi',
  CSKH_CUSTOMERS: 'CSKH & Khách hàng',
  CATALOG_SHOWCASE: 'Sản phẩm & Kệ bán',
  AUTH_STAFF: 'Đăng nhập & Nhân sự',
};

export interface TranslatedAuditLogEntry {
  titleVi: string;
  moduleCategory: AuditModuleCategory;
  moduleLabelVi: string;
  resourceLabelVi: string;
}

interface ActionEntryMeta {
  titleVi: string;
  cat: AuditModuleCategory;
}

const ACTION_DICTIONARY_VI: Readonly<Record<string, ActionEntryMeta>> = {
  // Authentication, 2FA, OAuth & Staff RBAC (AUTH_STAFF)
  AUTH_OAUTH_ADMIN_EXCEPTION_LOGIN: {
    titleVi: 'Đăng nhập nhanh Quản trị viên qua tài khoản đã cấp phép',
    cat: 'AUTH_STAFF',
  },
  AUTH_OAUTH_LOGIN: {
    titleVi: 'Đăng nhập tài khoản nhanh qua liên kết xác thực',
    cat: 'AUTH_STAFF',
  },
  AUTH_OAUTH_REGISTER: {
    titleVi: 'Tạo tài khoản mới qua đăng nhập nhanh',
    cat: 'AUTH_STAFF',
  },
  AUTH_LOGIN_SUCCESS: {
    titleVi: 'Đăng nhập hệ thống thành công',
    cat: 'AUTH_STAFF',
  },
  AUTH_LOGOUT: {
    titleVi: 'Đăng xuất khỏi phiên làm việc',
    cat: 'AUTH_STAFF',
  },
  MFA_EMAIL_OTP_VERIFIED: {
    titleVi: 'Xác thực bảo mật 2 lớp qua mã Email thành công',
    cat: 'AUTH_STAFF',
  },
  MFA_TOTP_VERIFIED: {
    titleVi: 'Xác thực bảo mật 2 lớp qua ứng dụng điện thoại thành công',
    cat: 'AUTH_STAFF',
  },
  TOKEN_REUSE_DETECTED: {
    titleVi: 'Phát hiện phiên đăng nhập cũ dùng lại và tự động khóa bảo vệ',
    cat: 'AUTH_STAFF',
  },
  PASSWORD_RESET_REQUESTED: {
    titleVi: 'Gửi yêu cầu đặt lại mật khẩu tài khoản',
    cat: 'AUTH_STAFF',
  },
  PASSWORD_RESET_COMPLETED: {
    titleVi: 'Hoàn tất đổi mật khẩu mới cho tài khoản',
    cat: 'AUTH_STAFF',
  },
  USER_REGISTERED: {
    titleVi: 'Khách hàng đăng ký tài khoản thành viên mới',
    cat: 'CSKH_CUSTOMERS',
  },
  USER_CREATED: {
    titleVi: 'Khởi tạo tài khoản người dùng mới',
    cat: 'AUTH_STAFF',
  },
  ADMIN_USER_CREATED: {
    titleVi: 'Tạo tài khoản nhân sự hoặc đối tác mới',
    cat: 'AUTH_STAFF',
  },
  ADMIN_USER_UPDATED: {
    titleVi: 'Cập nhật hồ sơ liên hệ nhân sự',
    cat: 'AUTH_STAFF',
  },
  ADMIN_USER_DEACTIVATED: {
    titleVi: 'Vô hiệu hóa tài khoản nhân sự và thu hồi phiên đăng nhập',
    cat: 'AUTH_STAFF',
  },
  ADMIN_USER_PASSWORD_RESET: {
    titleVi: 'Cấp mật khẩu tạm thời bàn giao ca cho nhân sự',
    cat: 'AUTH_STAFF',
  },
  USER_ROLES_UPDATED: {
    titleVi: 'Cập nhật phân quyền vai trò nhân sự',
    cat: 'AUTH_STAFF',
  },
  ROLE_PERMISSIONS_UPDATED: {
    titleVi: 'Cập nhật thiết lập quyền hạn theo vai trò',
    cat: 'AUTH_STAFF',
  },
  ADMIN_USER_2FA_RESET: {
    titleVi: 'Đặt lại bảo mật 2 lớp cho tài khoản nhân sự',
    cat: 'AUTH_STAFF',
  },
  USER_2FA_RESET: {
    titleVi: 'Đặt lại thiết lập xác thực bảo mật 2 lớp',
    cat: 'AUTH_STAFF',
  },
  AGENCY_SETTINGS_UPDATED: {
    titleVi: 'Cập nhật cấu hình cài đặt cửa hàng & kết nối đối tác',
    cat: 'AUTH_STAFF',
  },

  // CSKH, Omnichannel, Loyalty & AI Copilot (CSKH_CUSTOMERS)
  CHATBOT_HUMAN_REPLY_SENT: {
    titleVi: 'Tư vấn viên gửi tin nhắn phản hồi khách hàng',
    cat: 'CSKH_CUSTOMERS',
  },
  CHATBOT_SESSION_RESOLVED: {
    titleVi: 'Hoàn tất xử lý phiên tư vấn khách hàng',
    cat: 'CSKH_CUSTOMERS',
  },
  CHATBOT_SESSION_TAKEOVER: {
    titleVi: 'Tư vấn viên tiếp nhận hội thoại từ Trợ lý AI',
    cat: 'CSKH_CUSTOMERS',
  },
  CHATBOT_INTERNAL_WHISPER_AI: {
    titleVi: 'Ghi chú nội bộ và tham khảo gợi ý Trợ lý AI trong ca tư vấn',
    cat: 'CSKH_CUSTOMERS',
  },
  CHATBOT_SESSION_CLOSED: {
    titleVi: 'Đóng phiên trò chuyện hỗ trợ khách hàng',
    cat: 'CSKH_CUSTOMERS',
  },
  CHATBOT_COMPENSATION_EXECUTED: {
    titleVi: 'Cấp ưu đãi thiện chí hỗ trợ khách hàng trong phiên chat',
    cat: 'CSKH_CUSTOMERS',
  },
  CHATBOT_SESSION_FLAGGED_ABUSE: {
    titleVi: 'Đánh dấu cảnh báo hội thoại bất thường cần kiểm tra',
    cat: 'CSKH_CUSTOMERS',
  },
  CHAT_ABUSE_LEGITIMACY_COOLDOWN: {
    titleVi: 'Tạm giới hạn tốc độ gửi tin do tần suất cao bất thường',
    cat: 'CSKH_CUSTOMERS',
  },
  CHAT_ABUSE_FRAUD_COOLDOWN: {
    titleVi: 'Kích hoạt chế độ bảo vệ chống lợi dụng ưu đãi qua tin nhắn',
    cat: 'CSKH_CUSTOMERS',
  },
  CHAT_DISPUTE_DOSSIER_EXPORTED: {
    titleVi: 'Xuất hồ sơ biên bản đối chứng cuộc trò chuyện CSKH',
    cat: 'CSKH_CUSTOMERS',
  },
  ADMIN_OMNICHANNEL_SANDBOX_SIMULATE: {
    titleVi: 'Kiểm tra thử nghiệm luồng nhận tin nhắn đa kênh',
    cat: 'CSKH_CUSTOMERS',
  },
  OMNICHANNEL_CONNECTOR_UPDATED: {
    titleVi: 'Cập nhật khóa kết nối đa kênh vào Két sắt bảo mật',
    cat: 'CSKH_CUSTOMERS',
  },
  OMNICHANNEL_CONNECTORS_CONFIG_UPDATED: {
    titleVi: 'Cập nhật khóa kết nối Mạng xã hội & Sàn TMĐT vào Két sắt bảo mật',
    cat: 'CSKH_CUSTOMERS',
  },
  OMNICHANNEL_OAUTH_CONNECTED: {
    titleVi: 'Liên kết tự động tài khoản Mạng xã hội / Sàn TMĐT qua OAuth',
    cat: 'CSKH_CUSTOMERS',
  },
  OMNICHANNEL_TOKEN_AUTO_REFRESHED: {
    titleVi: 'Hệ thống tự động gia hạn khóa kết nối Mạng xã hội / Sàn TMĐT',
    cat: 'CSKH_CUSTOMERS',
  },
  OMNICHANNEL_CONNECTOR_LIVE_PROBE: {
    titleVi: 'Kiểm tra kết nối trực tuyến tài khoản Mạng xã hội / Sàn TMĐT',
    cat: 'CSKH_CUSTOMERS',
  },
  ADMIN_OMNICHANNEL_EVALUATE_DAMAGE_PROOF: {
    titleVi: 'Kiểm định ảnh minh chứng sản phẩm trong hội thoại CSKH',
    cat: 'CSKH_CUSTOMERS',
  },
  O2O_ORDER_CARD_SANDBOX_PREVIEWED: {
    titleVi: 'Xem trước thẻ hẹn giữ đồ cửa hàng trong hộp thư tư vấn',
    cat: 'CSKH_CUSTOMERS',
  },
  POS_VIP_CUSTOMER_LOOKUP: {
    titleVi: 'Tra cứu hạng thành viên VIP của khách tại quầy bán hàng',
    cat: 'CSKH_CUSTOMERS',
  },
  TRYON_QUOTA_BONUS_GRANTED: {
    titleVi: 'Tặng thêm lượt thử đồ AI miễn phí cho khách hàng',
    cat: 'CSKH_CUSTOMERS',
  },
  LOYALTY_POINTS_ADJUSTED: {
    titleVi: 'Điều chỉnh điểm thưởng thành viên VIP cho khách hàng',
    cat: 'CSKH_CUSTOMERS',
  },
  REVIEW_MODERATION_UPDATED: {
    titleVi: 'Duyệt trạng thái hiển thị đánh giá sao sản phẩm',
    cat: 'CSKH_CUSTOMERS',
  },
  COPILOT_HITL_REJECTED: {
    titleVi: 'Quản trị viên từ chối đề xuất thao tác tự động từ Trợ lý AI',
    cat: 'CSKH_CUSTOMERS',
  },
  COPILOT_HITL_APPROVED: {
    titleVi: 'Quản trị viên phê duyệt đề xuất thao tác từ Trợ lý AI',
    cat: 'CSKH_CUSTOMERS',
  },
  ADMIN_AI_PROPOSAL_REJECTED: {
    titleVi: 'Từ chối bản nháp đề xuất tự động từ Trợ lý AI',
    cat: 'CSKH_CUSTOMERS',
  },
  ADMIN_AI_PROPOSAL_APPROVED: {
    titleVi: 'Phê duyệt bản nháp đề xuất từ Trợ lý AI',
    cat: 'CSKH_CUSTOMERS',
  },

  // Orders, Shipments, RMA, Payments, Cashflow & Receipts (ORDERS_FINANCE)
  ADMIN_VIEW_UNREDACTED_ORDER_PROOF: {
    titleVi: 'Mở xem đầy đủ thông tin giao nhận đơn hàng phục vụ đối soát',
    cat: 'ORDERS_FINANCE',
  },
  ADMIN_MIRROR_EXTERNAL_ORDER: {
    titleVi: 'Đồng bộ đơn đặt hàng từ kênh bán bên ngoài về sổ đơn',
    cat: 'ORDERS_FINANCE',
  },
  MARKETPLACE_ORDERS_SYNCED: {
    titleVi: 'Đồng bộ đơn đặt hàng thực tế từ Sàn TMĐT về hệ thống',
    cat: 'ORDERS_FINANCE',
  },
  OMNICHANNEL_MARKETPLACE_ORDERS_SYNCED: {
    titleVi: 'Đồng bộ đơn đặt hàng thực tế từ Shopee / TikTok Shop về sổ đơn',
    cat: 'ORDERS_FINANCE',
  },
  ADMIN_KOL_SETTLEMENT_CREATED: {
    titleVi: 'Lập phiếu quyết toán hoa hồng, thưởng KPI và lượt xem cho KOL',
    cat: 'ORDERS_FINANCE',
  },
  KOL_SETTLEMENT_CREATED: {
    titleVi: 'Khởi tạo phiếu quyết toán đãi ngộ đối tác KOL',
    cat: 'ORDERS_FINANCE',
  },
  KOL_SETTLEMENT_APPROVED: {
    titleVi: 'Phê duyệt phiếu quyết toán chi trả đãi ngộ đối tác KOL',
    cat: 'ORDERS_FINANCE',
  },
  KOL_SETTLEMENT_PAID: {
    titleVi: 'Xác nhận đã chuyển khoản quyết toán KOL kèm chứng từ ngân hàng',
    cat: 'ORDERS_FINANCE',
  },
  ADMIN_KOL_SETTLEMENT_PAID: {
    titleVi: 'Xác nhận đã chuyển khoản quyết toán KOL kèm chứng từ ngân hàng',
    cat: 'ORDERS_FINANCE',
  },
  ORDER_CREATED: {
    titleVi: 'Khởi tạo đơn đặt hàng mới',
    cat: 'ORDERS_FINANCE',
  },
  ORDER_CONFIRMED: {
    titleVi: 'Xác nhận đơn đặt hàng của khách',
    cat: 'ORDERS_FINANCE',
  },
  ORDER_PACKED: {
    titleVi: 'Hoàn tất đóng gói đơn hàng chuẩn bị bàn giao vận chuyển',
    cat: 'ORDERS_FINANCE',
  },
  ORDER_SHIPPED: {
    titleVi: 'Bàn giao kiện hàng cho đơn vị vận chuyển đi giao',
    cat: 'ORDERS_FINANCE',
  },
  ORDER_DELIVERED: {
    titleVi: 'Xác nhận đơn hàng đã giao thành công tới tay khách',
    cat: 'ORDERS_FINANCE',
  },
  ORDER_CANCELLED: {
    titleVi: 'Hủy đơn đặt hàng theo yêu cầu xử lý vận hành',
    cat: 'ORDERS_FINANCE',
  },
  ADMIN_ORDER_SHIPMENTS_SPLIT: {
    titleVi: 'Tách kiện vận đơn giao từ nhiều kho cho cùng đơn hàng',
    cat: 'ORDERS_FINANCE',
  },
  ADMIN_RECEIPT_EMAIL_RESENT: {
    titleVi: 'Gửi lại biên lai mua hàng điện tử qua Email cho khách',
    cat: 'ORDERS_FINANCE',
  },
  EINVOICE_ISSUED: {
    titleVi: 'Phát hành hóa đơn giá trị gia tăng (VAT) điện tử',
    cat: 'ORDERS_FINANCE',
  },
  PAYMENT_REFUND_EXECUTED: {
    titleVi: 'Thực hiện hoàn tiền giao dịch cho khách hàng',
    cat: 'ORDERS_FINANCE',
  },
  RMA_CREATED: {
    titleVi: 'Tiếp nhận phiếu yêu cầu đổi trả / bảo hành sản phẩm',
    cat: 'ORDERS_FINANCE',
  },
  RMA_APPROVED: {
    titleVi: 'Phê duyệt phiếu đổi trả / bảo hành cho khách hàng',
    cat: 'ORDERS_FINANCE',
  },
  COD_SETTLEMENT_IMPORTED: {
    titleVi: 'Nhập bảng đối soát tiền thu hộ COD từ hãng vận chuyển',
    cat: 'ORDERS_FINANCE',
  },
  ADMIN_CASHFLOW_VOUCHER_CREATED: {
    titleVi: 'Lập phiếu Thu / Chi mới vào sổ quỹ dòng tiền cửa hàng',
    cat: 'ORDERS_FINANCE',
  },
  ADMIN_CASHFLOW_VOUCHER_DELETED: {
    titleVi: 'Xóa phiếu Thu / Chi thủ công khỏi sổ quỹ dòng tiền',
    cat: 'ORDERS_FINANCE',
  },

  // Warehouse, Stock Transfers, Suppliers & Inbound Procurement (WAREHOUSE_SUPPLIER)
  PROCUREMENT_QUICK_DIRECT_GRN_CREATED: {
    titleVi: 'Nhập kho nhanh lô hàng có sẵn từ xưởng cung cấp',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  PROCUREMENT_PO_CREATED: {
    titleVi: 'Tạo đơn đặt xưởng sản xuất và nhập hàng mới',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  PO_DRAFT_CREATED: {
    titleVi: 'Lưu bản nháp đơn đặt hàng nhà cung cấp',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  PO_SUBMITTED: {
    titleVi: 'Gửi đơn đặt hàng chính thức tới xưởng gia công',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  PROCUREMENT_INTERNAL_STATEMENT_GENERATED: {
    titleVi: 'Lập bảng kê đối chiếu công nợ nhập hàng với nhà cung cấp',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  SUPPLIER_PORTAL_TOKEN_ISSUED: {
    titleVi: 'Cấp liên kết bảo mật gửi xưởng đối tác chào mẫu mới',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  SUPPLIER_PORTAL_TOKEN_REVOKED: {
    titleVi: 'Thu hồi liên kết chào mẫu của xưởng đối tác',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  SUPPLIER_PROPOSAL_APPROVED: {
    titleVi: 'Duyệt mẫu xưởng chào mới và tạo sản phẩm nháp kèm bảng giá sỉ',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  SUPPLIER_PROPOSAL_REJECTED: {
    titleVi: 'Từ chối đề xuất mẫu chào hàng từ xưởng đối tác',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  SUPPLIER_PROPOSAL_DELETED: {
    titleVi: 'Xóa hồ sơ đề xuất mẫu chào hàng của nhà cung cấp',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  SUPPLIER_PROPOSAL_CREATED_ADMIN: {
    titleVi: 'Ghi nhận mẫu chào hàng mới từ nhà cung cấp vào hộp thư duyệt',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  INVENTORY_TRANSFER_ORDER_CREATED: {
    titleVi: 'Tạo phiếu điều chuyển hàng hóa giữa các kho và cửa hàng',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  INVENTORY_TRANSFER_ORDER_APPROVED: {
    titleVi: 'Phê duyệt phiếu điều chuyển hàng hóa liên kho',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  INVENTORY_TRANSFER_ORDER_DISPATCHED: {
    titleVi: 'Xác nhận xuất kho vận chuyển hàng sang chi nhánh nhận',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  INVENTORY_TRANSFER_ORDER_RECEIVED: {
    titleVi: 'Xác nhận cửa hàng đã kiểm nhận đủ hàng điều chuyển về kho',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  INVENTORY_STOCK_ADJUSTED: {
    titleVi: 'Điều chỉnh cân bằng số lượng tồn kho thực tế',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  CYCLE_COUNT_COMPLETED: {
    titleVi: 'Hoàn tất phiên kiểm đếm kệ hàng cuối ca',
    cat: 'WAREHOUSE_SUPPLIER',
  },

  // Catalog, Media, Campaigns, Vouchers & Showcase (CATALOG_SHOWCASE)
  ADMIN_MEDIA_ASSET_DELETED: {
    titleVi: 'Xóa tệp hình ảnh hoặc tư liệu khỏi thư viện sản phẩm',
    cat: 'CATALOG_SHOWCASE',
  },
  FORCE_DELETE_ACTIVE_ASSET: {
    titleVi: 'Gỡ bỏ cưỡng bức tệp hình ảnh đang gắn trên kệ trưng bày',
    cat: 'CATALOG_SHOWCASE',
  },
  PRODUCT_CREATED: {
    titleVi: 'Thêm mẫu sản phẩm mới vào danh mục cửa hàng',
    cat: 'CATALOG_SHOWCASE',
  },
  PRODUCT_UPDATED: {
    titleVi: 'Cập nhật thông tin, giá bán hoặc hình ảnh sản phẩm',
    cat: 'CATALOG_SHOWCASE',
  },
  PRODUCT_PUBLISHED: {
    titleVi: 'Mở bán chính thức mẫu sản phẩm lên trang cửa hàng',
    cat: 'CATALOG_SHOWCASE',
  },
  PRODUCT_ARCHIVED: {
    titleVi: 'Chuyển mẫu sản phẩm vào kho lưu trữ ngừng bán',
    cat: 'CATALOG_SHOWCASE',
  },
  PROMOTION_CREATED: {
    titleVi: 'Tạo chương trình ưu đãi hoặc mã giảm giá Voucher mới',
    cat: 'CATALOG_SHOWCASE',
  },
  PROMOTION_UPDATED: {
    titleVi: 'Cập nhật điều kiện áp dụng mã giảm giá Voucher',
    cat: 'CATALOG_SHOWCASE',
  },
  CAMPAIGN_UPDATED: {
    titleVi: 'Cập nhật chiến dịch trưng bày hoặc khung giờ Flash Sale',
    cat: 'CATALOG_SHOWCASE',
  },
  AFFILIATE_APPROVED: {
    titleVi: 'Phê duyệt hồ sơ đối tác KOL / Cộng tác viên giới thiệu',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_AFFILIATE_CREATED: {
    titleVi: 'Đăng ký hồ sơ đối tác KOL / Cộng tác viên tiếp thị mới',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_AFFILIATE_UPDATED: {
    titleVi: 'Cập nhật hồ sơ và thông tin nhận thanh toán đối tác KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_CAMPAIGN_ASSIGNED: {
    titleVi: 'Gán chiến dịch tiếp thị và cấp mã ưu đãi riêng cho KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_VIP_PERK_GRANTED: {
    titleVi: 'Cấp đặc quyền thành viên Hạng Kim Cương cho đối tác KOL',
    cat: 'CSKH_CUSTOMERS',
  },
  ADMIN_KOL_SEEDING_CREATED: {
    titleVi: 'Tạo đơn xuất kho tặng mẫu 0₫ cho đối tác KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_SEEDING_UPDATED: {
    titleVi: 'Cập nhật trạng thái video trả bài cho đơn tặng mẫu KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  KOL_KPI_CONTRACT_CREATED: {
    titleVi: 'Tạo hợp đồng khoán KPI sản lượng bán cho đối tác KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_KPI_CONTRACT_CREATED: {
    titleVi: 'Tạo hợp đồng khoán KPI sản lượng bán cho đối tác KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  KOL_KPI_CONTRACT_UPDATED: {
    titleVi: 'Cập nhật hợp đồng khoán KPI sản lượng hoặc mở khóa kiểm duyệt KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_KPI_CONTRACT_UPDATED: {
    titleVi: 'Cập nhật hợp đồng khoán KPI sản lượng hoặc mở khóa kiểm duyệt KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  KOL_KPI_CONTRACTS_RECONCILED: {
    titleVi: 'Đối soát tự động sản lượng đơn hoàn tất và mở thưởng mốc KPI KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_KPI_CONTRACTS_RECONCILED: {
    titleVi: 'Đối soát tự động sản lượng đơn hoàn tất và mở thưởng mốc KPI KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  KOL_PORTAL_TOKEN_ISSUED: {
    titleVi: 'Cấp liên kết bảo mật truy cập Cổng Đối Tác KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_PORTAL_TOKEN_ISSUED: {
    titleVi: 'Cấp liên kết bảo mật truy cập Cổng Đối Tác KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  KOL_PORTAL_TOKEN_REVOKED: {
    titleVi: 'Thu hồi liên kết truy cập Cổng Đối Tác KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_PORTAL_TOKEN_REVOKED: {
    titleVi: 'Thu hồi liên kết truy cập Cổng Đối Tác KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  KOL_CREATOR_OAUTH_CONNECTED: {
    titleVi: 'Đối tác KOL liên kết tài khoản mạng xã hội đồng bộ lượt xem thật',
    cat: 'CATALOG_SHOWCASE',
  },
  KOL_VIEW_RULE_CREATED: {
    titleVi: 'Tạo bảng quy tắc tính thưởng lượt xem video và hashtag thương hiệu',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_VIEW_RULE_CREATED: {
    titleVi: 'Tạo bảng quy tắc tính thưởng lượt xem video và hashtag thương hiệu',
    cat: 'CATALOG_SHOWCASE',
  },
  KOL_VIEW_RULE_UPDATED: {
    titleVi: 'Cập nhật quy tắc tính thưởng lượt xem video và chống tăng view ảo',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_VIEW_RULE_UPDATED: {
    titleVi: 'Cập nhật quy tắc tính thưởng lượt xem video và chống tăng view ảo',
    cat: 'CATALOG_SHOWCASE',
  },
  KOL_VIDEO_SUBMITTED: {
    titleVi: 'Ghi nhận video gắn hashtag thương hiệu từ đối tác KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_VIDEO_RECORDED: {
    titleVi: 'Ghi nhận video gắn hashtag thương hiệu từ đối tác KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  KOL_VIDEO_REVIEWED: {
    titleVi: 'Kiểm duyệt video KOL và phê duyệt mức thưởng lượt xem thực tế',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_VIDEO_REVIEWED: {
    titleVi: 'Kiểm duyệt video KOL và phê duyệt mức thưởng lượt xem thực tế',
    cat: 'CATALOG_SHOWCASE',
  },
  KOL_VIDEO_METRICS_SYNCED: {
    titleVi: 'Đồng bộ chỉ số lượt xem và tương tác thực tế của video KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_KOL_VIDEO_METRICS_SYNCED: {
    titleVi: 'Đồng bộ chỉ số lượt xem và tương tác thực tế của video KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  CHANNEL_LISTING_UPDATED: {
    titleVi: 'Cập nhật mã liên kết sản phẩm với Shopee và TikTok Shop',
    cat: 'CATALOG_SHOWCASE',
  },
  ADMIN_CHANNEL_LISTING_UPDATED: {
    titleVi: 'Cập nhật mã liên kết sản phẩm với Shopee và TikTok Shop',
    cat: 'CATALOG_SHOWCASE',
  },
};

const RESOURCE_DICTIONARY_VI: Readonly<
  Record<string, { labelVi: string; cat: AuditModuleCategory }>
> = {
  auth_session: { labelVi: 'Phiên đăng nhập', cat: 'AUTH_STAFF' },
  two_factor_auth: { labelVi: 'Bảo mật 2 lớp', cat: 'AUTH_STAFF' },
  user: { labelVi: 'Tài khoản người dùng', cat: 'AUTH_STAFF' },
  role: { labelVi: 'Vai trò phân quyền', cat: 'AUTH_STAFF' },
  agency_settings: { labelVi: 'Cài đặt cửa hàng', cat: 'AUTH_STAFF' },

  chat_session: { labelVi: 'Hội thoại CSKH', cat: 'CSKH_CUSTOMERS' },
  chat_tool_trace: { labelVi: 'Tra cứu Trợ lý AI', cat: 'CSKH_CUSTOMERS' },
  chat_dispute_dossier: {
    labelVi: 'Hồ sơ đối chứng hội thoại',
    cat: 'CSKH_CUSTOMERS',
  },
  omnichannel_webhook_sandbox: {
    labelVi: 'Kết nối tin nhắn đa kênh',
    cat: 'CSKH_CUSTOMERS',
  },
  omnichannel_live_connectors: {
    labelVi: 'Kết nối đa kênh & sàn TMĐT',
    cat: 'CSKH_CUSTOMERS',
  },
  damage_proof_forensics: {
    labelVi: 'Kiểm định ảnh minh chứng CSKH',
    cat: 'CSKH_CUSTOMERS',
  },
  omnichannel_order_card: {
    labelVi: 'Thẻ đơn hàng trong hộp thư chat',
    cat: 'CSKH_CUSTOMERS',
  },
  loyalty_wallet: { labelVi: 'Ví điểm thưởng VIP', cat: 'CSKH_CUSTOMERS' },
  tryon_quota: { labelVi: 'Hạn mức thử đồ AI', cat: 'CSKH_CUSTOMERS' },
  admin_ai_proposal: { labelVi: 'Đề xuất từ Trợ lý AI', cat: 'CSKH_CUSTOMERS' },
  review: { labelVi: 'Đánh giá sao sản phẩm', cat: 'CSKH_CUSTOMERS' },

  order: { labelVi: 'Đơn đặt hàng', cat: 'ORDERS_FINANCE' },
  shipment: { labelVi: 'Vận đơn giao hàng', cat: 'ORDERS_FINANCE' },
  rma: { labelVi: 'Phiếu đổi trả & bảo hành', cat: 'ORDERS_FINANCE' },
  payment_receipt: { labelVi: 'Biên lai thanh toán', cat: 'ORDERS_FINANCE' },
  payment_transaction: {
    labelVi: 'Giao dịch thanh toán',
    cat: 'ORDERS_FINANCE',
  },
  einvoice: { labelVi: 'Hóa đơn điện tử VAT', cat: 'ORDERS_FINANCE' },
  cashflow_voucher: { labelVi: 'Phiếu Thu / Chi sổ quỹ', cat: 'ORDERS_FINANCE' },

  goods_receipt: { labelVi: 'Phiếu nhập kho', cat: 'WAREHOUSE_SUPPLIER' },
  purchase_order: { labelVi: 'Đơn đặt hàng xưởng', cat: 'WAREHOUSE_SUPPLIER' },
  supplier: { labelVi: 'Nhà cung cấp / Xưởng', cat: 'WAREHOUSE_SUPPLIER' },
  supplier_invoice: {
    labelVi: 'Bảng kê công nợ nhà cung cấp',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  supplier_portal_tokens: {
    labelVi: 'Liên kết chào mẫu đối tác',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  supplier_product_proposals: {
    labelVi: 'Đề xuất mẫu mới từ xưởng',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  warehouse_transfer_order: {
    labelVi: 'Phiếu điều chuyển kho',
    cat: 'WAREHOUSE_SUPPLIER',
  },
  stock_level: { labelVi: 'Tồn kho sản phẩm', cat: 'WAREHOUSE_SUPPLIER' },
  cycle_count: { labelVi: 'Phiếu kiểm kệ cuối ca', cat: 'WAREHOUSE_SUPPLIER' },

  media_asset: { labelVi: 'Hình ảnh & tư liệu sản phẩm', cat: 'CATALOG_SHOWCASE' },
  product: { labelVi: 'Mẫu sản phẩm', cat: 'CATALOG_SHOWCASE' },
  category: { labelVi: 'Danh mục sản phẩm', cat: 'CATALOG_SHOWCASE' },
  promotion: { labelVi: 'Mã giảm giá Voucher', cat: 'CATALOG_SHOWCASE' },
  campaign: { labelVi: 'Chiến dịch & Flash Sale', cat: 'CATALOG_SHOWCASE' },
  marketing_campaign: {
    labelVi: 'Chiến dịch tiếp thị',
    cat: 'CATALOG_SHOWCASE',
  },
  affiliate: { labelVi: 'Đối tác KOL', cat: 'CATALOG_SHOWCASE' },
  kol_affiliate: { labelVi: 'Hồ sơ đối tác KOL', cat: 'CATALOG_SHOWCASE' },
  kol_product_kpi_contract: {
    labelVi: 'Hợp đồng KPI sản lượng KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  kol_portal_token: {
    labelVi: 'Liên kết Cổng Đối Tác KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  kol_view_reward_rule: {
    labelVi: 'Quy tắc thưởng lượt xem KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  kol_video_submission: {
    labelVi: 'Video trả bài & lượt xem KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  kol_payout_settlement: {
    labelVi: 'Phiếu quyết toán đãi ngộ KOL',
    cat: 'ORDERS_FINANCE',
  },
  kol_seeding_shipment: {
    labelVi: 'Đơn tặng mẫu 0₫ KOL',
    cat: 'CATALOG_SHOWCASE',
  },
  catalog_channel_listing: {
    labelVi: 'Liên kết mã sản phẩm đa sàn',
    cat: 'CATALOG_SHOWCASE',
  },
};

const NOTIFICATION_TEMPLATE_LABELS_VI: Readonly<Record<string, string>> = {
  ORDER_CONFIRMED: 'Thông báo xác nhận đơn đặt hàng thành công',
  ORDER_CONFIRMED_VI: 'Thông báo xác nhận đơn đặt hàng thành công',
  ORDER_PACKED_PHOTO: 'Thông báo đơn hàng đã đóng gói kèm ảnh kiểm tra',
  ORDER_PACKED_PHOTO_VI: 'Thông báo đơn hàng đã đóng gói kèm ảnh kiểm tra',
  ORDER_SHIPPED: 'Thông báo kiện hàng đã bàn giao đơn vị vận chuyển',
  ORDER_SHIPPED_VI: 'Thông báo kiện hàng đã bàn giao đơn vị vận chuyển',
  ORDER_DELIVERED: 'Thông báo giao hàng thành công tới khách mua',
  ORDER_DELIVERED_VI: 'Thông báo giao hàng thành công tới khách mua',
  RECEIPT_ISSUED: 'Gửi biên lai mua hàng điện tử cho khách',
  RECEIPT_ISSUED_VI: 'Gửi biên lai mua hàng điện tử cho khách',
  RMA_APPROVED: 'Thông báo chấp thuận yêu cầu đổi trả / bảo hành',
  RMA_APPROVED_VI: 'Thông báo chấp thuận yêu cầu đổi trả / bảo hành',
  RMA_REFUNDED: 'Thông báo hoàn tiền đơn đổi trả thành công',
  RMA_REFUNDED_VI: 'Thông báo hoàn tiền đơn đổi trả thành công',
  B2B_PO_SUBMITTED: 'Gửi phiếu đặt sản xuất lô hàng tới xưởng đối tác',
  B2B_PO_SUBMITTED_VI: 'Gửi phiếu đặt sản xuất lô hàng tới xưởng đối tác',
  MKT_POST_DELIVERY_REVIEW: 'Thư cảm ơn & mời đánh giá sao sau khi nhận đồ',
  MKT_POST_DELIVERY_REVIEW_VI: 'Thư cảm ơn & mời đánh giá sao sau khi nhận đồ',
  MKT_VIP_WINBACK: 'Thư gửi tặng ưu đãi tri ân khách hàng thân thiết',
  MKT_VIP_WINBACK_VI: 'Thư gửi tặng ưu đãi tri ân khách hàng thân thiết',
  AUTH_OTP_CODE: 'Gửi mã xác thực bảo mật 6 chữ số qua Email',
  PASSWORD_RESET_OTP: 'Gửi mã khôi phục mật khẩu tài khoản',
};

const TOKEN_WORD_VI: Readonly<Record<string, string>> = {
  ADMIN: 'quản trị',
  AUTH: 'đăng nhập',
  OAUTH: 'liên kết nhanh',
  USER: 'tài khoản',
  USERS: 'tài khoản',
  ROLE: 'vai trò',
  ROLES: 'vai trò',
  PERMISSION: 'quyền hạn',
  PERMISSIONS: 'quyền hạn',
  MFA: 'bảo mật 2 lớp',
  '2FA': 'bảo mật 2 lớp',
  TOTP: 'ứng dụng xác thực',
  OTP: 'mã xác thực',
  PASSWORD: 'mật khẩu',
  TOKEN: 'mã phiên',
  SESSION: 'phiên làm việc',
  ORDER: 'đơn hàng',
  ORDERS: 'đơn hàng',
  SHIPMENT: 'vận đơn',
  SHIPMENTS: 'vận đơn',
  RMA: 'phiếu đổi trả',
  RECEIPT: 'biên lai',
  EINVOICE: 'hóa đơn VAT',
  PAYMENT: 'thanh toán',
  CASHFLOW: 'sổ quỹ thu chi',
  VOUCHER: 'chứng từ',
  INVENTORY: 'tồn kho',
  STOCK: 'tồn kho',
  WAREHOUSE: 'kho hàng',
  TRANSFER: 'điều chuyển kho',
  PROCUREMENT: 'nhập hàng xưởng',
  SUPPLIER: 'nhà cung cấp',
  SUPPLIERS: 'nhà cung cấp',
  PORTAL: 'cổng đối tác',
  PROPOSAL: 'đề xuất mẫu',
  PROPOSALS: 'đề xuất mẫu',
  PO: 'đơn đặt xưởng',
  GRN: 'phiếu nhập kho',
  RTV: 'phiếu trả hàng xưởng',
  PRODUCT: 'sản phẩm',
  PRODUCTS: 'sản phẩm',
  CATALOG: 'danh mục',
  CATEGORY: 'nhóm hàng',
  MEDIA: 'hình ảnh',
  ASSET: 'tư liệu ảnh',
  CAMPAIGN: 'chiến dịch',
  PROMOTION: 'khuyến mãi',
  AFFILIATE: 'đối tác KOL',
  CHAT: 'tin nhắn CSKH',
  CHATBOT: 'hộp thư tư vấn',
  LOYALTY: 'điểm thưởng VIP',
  WALLET: 'ví thành viên',
  TRYON: 'thử đồ AI',
  QUOTA: 'lượt sử dụng',
  REVIEW: 'đánh giá sao',
  SETTINGS: 'cài đặt',
  DLQ: 'hàng đợi xử lý lại',
};

const VERB_SUFFIX_VI: Readonly<Record<string, string>> = {
  CREATED: 'Tạo mới',
  UPDATED: 'Cập nhật',
  DELETED: 'Xóa',
  APPROVED: 'Phê duyệt',
  REJECTED: 'Từ chối',
  ISSUED: 'Cấp mới',
  REVOKED: 'Thu hồi',
  VERIFIED: 'Xác thực',
  SUBMITTED: 'Gửi duyệt',
  DISPATCHED: 'Xuất chuyển',
  RECEIVED: 'Tiếp nhận',
  SHIPPED: 'Giao vận chuyển',
  PACKED: 'Đóng gói',
  DELIVERED: 'Giao hoàn tất',
  CANCELLED: 'Hủy bỏ',
  RESOLVED: 'Hoàn tất xử lý',
  CLOSED: 'Đóng',
  SENT: 'Gửi đi',
  RESENT: 'Gửi lại',
  RESET: 'Đặt lại',
  EXECUTED: 'Thực thi',
  EXPORTED: 'Xuất hồ sơ',
  GENERATED: 'Khởi tạo',
  GRANTED: 'Cấp thêm',
  LOGIN: 'Đăng nhập',
  LOGOUT: 'Đăng xuất',
  REGISTER: 'Đăng ký',
  REGISTERED: 'Đăng ký mới',
  PREVIEWED: 'Xem trước',
  SIMULATE: 'Kiểm tra thử',
  SPLIT: 'Tách kiện',
};

function inferCategoryFromRaw(raw: string): AuditModuleCategory {
  const upper = raw.toUpperCase();
  if (
    upper.includes('SUPPLIER') ||
    upper.includes('PROCUREMENT') ||
    upper.includes('INVENTORY') ||
    upper.includes('WAREHOUSE') ||
    upper.includes('TRANSFER') ||
    upper.includes('GOODS_RECEIPT') ||
    upper.includes('PURCHASE_ORDER') ||
    upper.includes('PO_') ||
    upper.includes('GRN') ||
    upper.includes('STOCK')
  ) {
    return 'WAREHOUSE_SUPPLIER';
  }
  if (
    upper.includes('ORDER') ||
    upper.includes('PAYMENT') ||
    upper.includes('RECEIPT') ||
    upper.includes('CASHFLOW') ||
    upper.includes('EINVOICE') ||
    upper.includes('RMA') ||
    upper.includes('SHIPMENT') ||
    upper.includes('COD')
  ) {
    return 'ORDERS_FINANCE';
  }
  if (
    upper.includes('CHAT') ||
    upper.includes('OMNICHANNEL') ||
    upper.includes('LOYALTY') ||
    upper.includes('TRYON') ||
    upper.includes('COPILOT') ||
    upper.includes('AI_PROPOSAL') ||
    upper.includes('VIP') ||
    upper.includes('REVIEW')
  ) {
    return 'CSKH_CUSTOMERS';
  }
  if (
    upper.includes('PRODUCT') ||
    upper.includes('CATALOG') ||
    upper.includes('CATEGORY') ||
    upper.includes('MEDIA') ||
    upper.includes('ASSET') ||
    upper.includes('PROMOTION') ||
    upper.includes('CAMPAIGN') ||
    upper.includes('AFFILIATE')
  ) {
    return 'CATALOG_SHOWCASE';
  }
  return 'AUTH_STAFF';
}

function humanizeUnknownCodeVi(rawCode: string, fallbackPrefix: string): string {
  const tokens = rawCode
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((t) => t.length > 0 && t !== 'VI');

  if (tokens.length === 0) return fallbackPrefix;

  const last = tokens[tokens.length - 1]!;
  const leadingVerb = VERB_SUFFIX_VI[last] ?? VERB_SUFFIX_VI[tokens[0]!];
  const bodyTokens = VERB_SUFFIX_VI[last]
    ? tokens.slice(0, -1)
    : VERB_SUFFIX_VI[tokens[0]!]
      ? tokens.slice(1)
      : tokens;

  const translatedWords: string[] = [];
  for (const tok of bodyTokens) {
    if (tok === 'ADMIN') continue;
    const vi = TOKEN_WORD_VI[tok];
    if (vi && !translatedWords.includes(vi)) {
      translatedWords.push(vi);
    }
  }

  if (leadingVerb && translatedWords.length > 0) {
    return `${leadingVerb} ${translatedWords.join(' ')}`;
  }
  if (translatedWords.length > 0) {
    const joined = translatedWords.join(' ');
    return joined.charAt(0).toUpperCase() + joined.slice(1);
  }
  if (leadingVerb) {
    return `${leadingVerb} ${fallbackPrefix.toLowerCase()}`;
  }
  return fallbackPrefix;
}

export function formatAuditResourceLabelVi(
  rawResourceType: string | null | undefined,
): string {
  const cleaned = String(rawResourceType ?? '').trim();
  if (!cleaned) return 'Bản ghi hệ thống';
  const lookup = RESOURCE_DICTIONARY_VI[cleaned.toLowerCase()];
  if (lookup) return lookup.labelVi;
  return humanizeUnknownCodeVi(cleaned, 'Bản ghi vận hành');
}

export function translateAuditLogEntryVi(params: {
  action: string | null | undefined;
  resourceType?: string | null | undefined;
}): TranslatedAuditLogEntry {
  const rawAction = String(params.action ?? '').trim().toUpperCase();
  const rawResource = String(params.resourceType ?? '').trim().toLowerCase();

  const knownAction = ACTION_DICTIONARY_VI[rawAction];
  const knownResource = RESOURCE_DICTIONARY_VI[rawResource];

  const moduleCategory: AuditModuleCategory =
    knownAction?.cat ??
    knownResource?.cat ??
    inferCategoryFromRaw(`${rawAction}_${rawResource}`);

  const resourceLabelVi = formatAuditResourceLabelVi(params.resourceType);
  const titleVi = knownAction
    ? knownAction.titleVi
    : humanizeUnknownCodeVi(rawAction, `Thao tác trên ${resourceLabelVi.toLowerCase()}`);

  return {
    titleVi,
    moduleCategory,
    moduleLabelVi: AUDIT_MODULE_LABELS_VI[moduleCategory],
    resourceLabelVi,
  };
}

export function formatAuditActorLabelVi(params: {
  actorType?: string | null;
  actorEmail?: string | null;
}): { primaryVi: string; roleBadgeVi: string } {
  const typeUpper = String(params.actorType ?? 'USER').trim().toUpperCase();
  const email = String(params.actorEmail ?? '').trim();

  if (typeUpper === 'AI_COPILOT') {
    return {
      primaryVi: email || 'Trợ lý AI Điều hành',
      roleBadgeVi: 'Trợ lý AI',
    };
  }
  if (typeUpper === 'SYSTEM') {
    return {
      primaryVi: email || 'Hệ thống tự động',
      roleBadgeVi: 'Tự động',
    };
  }
  return {
    primaryVi: email || 'Quản trị viên cửa hàng',
    roleBadgeVi: 'Nhân sự',
  };
}

export function formatNotificationTemplateVi(
  templateCode: string | null | undefined,
): string {
  const cleaned = String(templateCode ?? '').trim().toUpperCase();
  if (!cleaned) return 'Tin nhắn chăm sóc khách hàng';
  const exact = NOTIFICATION_TEMPLATE_LABELS_VI[cleaned];
  if (exact) return exact;
  return humanizeUnknownCodeVi(cleaned, 'Thông báo gửi khách hàng');
}

export function formatNotificationChannelVi(
  channel: string | null | undefined,
): string {
  const upper = String(channel ?? '').trim().toUpperCase();
  if (upper === 'EMAIL') return 'Thư điện tử Email';
  if (upper === 'ZALO_ZNS' || upper === 'ZALO') return 'Tin nhắn Zalo ZNS';
  if (upper === 'SMS') return 'Tin nhắn SMS';
  return 'Kênh thông báo';
}

export function formatNotificationStatusVi(
  status: string | null | undefined,
): { labelVi: string; tone: 'emerald' | 'rose' | 'amber' } {
  const upper = String(status ?? '').trim().toUpperCase();
  if (upper === 'SENT' || upper === 'DELIVERED' || upper === 'SUCCEEDED') {
    return { labelVi: 'Đã gửi thành công', tone: 'emerald' };
  }
  if (upper === 'FAILED' || upper === 'ERROR' || upper === 'BOUNCED') {
    return { labelVi: 'Gửi chưa thành công', tone: 'rose' };
  }
  return { labelVi: 'Đang chờ gửi', tone: 'amber' };
}

export function formatBankWebhookProviderVi(
  provider: string | null | undefined,
): string {
  const upper = String(provider ?? '').trim().toUpperCase();
  if (upper === 'SEPAY') return 'Ngân hàng tự động SePay';
  if (upper === 'VIETQR') return 'Chuyển khoản VietQR';
  if (upper === 'PAYOS') return 'Cổng VietQR PayOS';
  if (upper === 'VNPAY') return 'Cổng thanh toán VNPay';
  if (upper === 'MOMO') return 'Ví điện tử MoMo';
  return 'Cổng thanh toán ngân hàng';
}

export function formatBankWebhookStatusVi(
  status: string | null | undefined,
): { labelVi: string; tone: 'emerald' | 'amber' | 'rose' } {
  const upper = String(status ?? '').trim().toUpperCase();
  if (upper === 'PROCESSED' || upper === 'SUCCEEDED' || upper === 'MATCHED') {
    return { labelVi: 'Đã khớp đơn thành công', tone: 'emerald' };
  }
  if (upper === 'DUPLICATE' || upper === 'IGNORED') {
    return { labelVi: 'Bản tin trùng (đã bỏ qua an toàn)', tone: 'amber' };
  }
  if (upper === 'FAILED' || upper === 'INVALID_SIGNATURE') {
    return { labelVi: 'Cần kiểm tra đối soát', tone: 'rose' };
  }
  return { labelVi: 'Đang xử lý', tone: 'amber' };
}

const AUDIT_FIELD_LABELS_VI: Readonly<Record<string, string>> = {
  id: 'Mã định danh bản ghi',
  status: 'Trạng thái',
  canonicalStatus: 'Trạng thái chuẩn hóa',
  sessionStatus: 'Trạng thái hội thoại',
  einvoiceStatus: 'Trạng thái hóa đơn VAT',
  role: 'Vai trò',
  roles: 'Vai trò được cấp',
  actorRoles: 'Vai trò người thao tác',
  permissions: 'Danh sách quyền hạn',
  permissionVersion: 'Phiên bản hiệu lực quyền',
  email: 'Địa chỉ Email',
  customerEmail: 'Email khách hàng',
  recipientEmail: 'Email người nhận',
  supplierEmail: 'Email nhà cung cấp',
  maskedEmail: 'Email đã ẩn bảo mật',
  fullName: 'Họ và tên',
  phone: 'Số điện thoại',
  customerPhone: 'Số điện thoại khách hàng',
  maskedPhone: 'Số điện thoại đã ẩn bảo mật',
  dateOfBirth: 'Ngày sinh',
  avatarUrl: 'Ảnh đại diện',
  mustChangePassword: 'Yêu cầu đổi mật khẩu lần đầu',
  revoked: 'Đã thu hồi phiên',
  revokedSessions: 'Danh sách phiên đã đăng xuất',
  revokedSessionCount: 'Số phiên thiết bị cũ đã đăng xuất',
  revokedSessionsCount: 'Số phiên thiết bị cũ đã đăng xuất',
  familyRevoked: 'Thu hồi toàn bộ chuỗi phiên đăng nhập',
  tokenFamilyId: 'Mã nhóm phiên đăng nhập',
  tokenId: 'Mã định danh liên kết',
  tokenPrefix: 'Mã đầu liên kết',
  hasActiveToken: 'Đang có liên kết hoạt động',
  hardDelete: 'Xóa vĩnh viễn bản ghi',
  hardDeleted: 'Đã xóa vĩnh viễn',
  deleted: 'Đã xóa',
  deletedAt: 'Thời điểm xóa',
  reset: 'Đã đặt lại',
  resetAt: 'Thời điểm đặt lại',
  resent: 'Đã gửi lại',
  sent: 'Đã gửi',
  forced: 'Thực thi cưỡng bức',
  forceClose: 'Đóng phiên ngay',
  escalated: 'Chuyển cấp quản lý',
  unreadStaffCount: 'Số tin nhắn chờ nhân viên đọc',
  awaitingStaffReply: 'Đang chờ nhân viên phản hồi',
  aiMuted: 'Tạm tắt Trợ lý AI trả lời tự động',
  aiMutedPreserved: 'Giữ nguyên trạng thái tắt AI',
  assignedAgentId: 'Mã nhân viên phụ trách',
  sessionId: 'Mã phiên hội thoại',
  guestSessionId: 'Mã phiên khách vãng lai',
  replayedSessionId: 'Mã phiên phát lại',
  messageId: 'Mã tin nhắn',
  contentLength: 'Độ dài nội dung (ký tự)',
  strikeCount: 'Số lần cảnh báo vi phạm',
  restrictionLevel: 'Mức giới hạn bảo vệ',
  cooldownUntil: 'Tạm khóa gửi tin đến thời điểm',
  compensationVnd: 'Mức hỗ trợ đền bù',
  compensationResult: 'Kết quả cấp hỗ trợ khách hàng',
  resolvedAt: 'Thời điểm hoàn tất',
  resolvedByRole: 'Vai trò người xử lý',
  resolvedByUserId: 'Mã tài khoản xử lý',
  approvedAt: 'Thời điểm phê duyệt',
  approvedBy: 'Người phê duyệt',
  approvedByRole: 'Vai trò người phê duyệt',
  approvedByUserId: 'Mã tài khoản phê duyệt',
  approvedProductId: 'Mã sản phẩm vừa duyệt tạo',
  rejectedAt: 'Thời điểm từ chối',
  rejectedBy: 'Người từ chối',
  rejectedByUserId: 'Mã tài khoản từ chối',
  rejectionReason: 'Lý do từ chối',
  supplierRejectionReason: 'Phản hồi từ chối của nhà cung cấp',
  cancelledAt: 'Thời điểm hủy',
  cancelledBy: 'Người thực hiện hủy',
  cancelReason: 'Lý do hủy',
  completedAt: 'Thời điểm hoàn tất',
  completedBy: 'Người hoàn tất',
  confirmedAt: 'Thời điểm xác nhận',
  confirmedBySupplierUserId: 'Mã tài khoản đối tác xác nhận',
  createdAt: 'Thời điểm khởi tạo',
  createdBy: 'Người khởi tạo',
  createdByStaffId: 'Mã nhân viên khởi tạo',
  createdByUserId: 'Mã tài khoản khởi tạo',
  createdSource: 'Nguồn khởi tạo',
  updatedAt: 'Thời điểm cập nhật',
  occurredAt: 'Thời điểm phát sinh',
  paidAt: 'Thời điểm thanh toán',
  deliveredAt: 'Thời điểm giao thành công',
  dispatchedAt: 'Thời điểm xuất kho',
  dispatchedBy: 'Người xác nhận xuất kho',
  receivedAt: 'Thời điểm tiếp nhận kho',
  receivedBy: 'Người kiểm nhận kho',
  expiresAt: 'Thời điểm hết hạn',
  lastUsedAt: 'Lần sử dụng gần nhất',
  codConfirmedAt: 'Thời điểm xác nhận thu hộ COD',
  codConfirmedBy: 'Người xác nhận thu hộ COD',
  vatRequestDeadlineAt: 'Hạn cuối yêu cầu xuất hóa đơn VAT',
  deliveryDate: 'Ngày giao hàng',
  deliverySlot: 'Khung giờ giao hàng',
  expectedDeliveryDate: 'Ngày giao dự kiến',
  expectedArrivalDate: 'Ngày hàng về kho dự kiến',
  confirmedDeliveryDate: 'Ngày giao đã chốt',
  proposedDeliveryDate: 'Ngày giao đề xuất',
  orderId: 'Mã định danh đơn hàng',
  orderCode: 'Mã đơn hàng',
  matchedOrderCode: 'Mã đơn hàng khớp đối soát',
  mentionedOrderCodes: 'Các mã đơn hàng liên quan',
  parentOrderId: 'Mã định danh đơn gốc',
  parentOrderCode: 'Mã đơn hàng gốc',
  replacementOrderId: 'Mã định danh đơn đổi mới',
  replacementOrderCode: 'Mã đơn hàng đổi mới',
  externalOrderSn: 'Mã đơn trên sàn ngoài',
  orderChannel: 'Kênh đặt hàng',
  orderActionSummary: 'Tóm tắt thao tác đơn hàng',
  shippingAddress: 'Địa chỉ giao hàng',
  shippingMethod: 'Phương thức vận chuyển',
  shippingProviderMode: 'Chế độ kết nối vận chuyển',
  shippingPromoCode: 'Mã ưu đãi phí giao hàng',
  carrierTrackingNote: 'Ghi chú hành trình vận đơn',
  shippingTrackingEvents: 'Lịch sử hành trình giao hàng',
  poNumber: 'Mã đơn đặt xưởng',
  purchaseOrder: 'Thông tin đơn đặt xưởng',
  grnNumber: 'Mã phiếu nhập kho',
  goodsReceipt: 'Thông tin phiếu nhập kho',
  transferCode: 'Mã phiếu điều chuyển',
  proposalId: 'Mã định danh đề xuất',
  proposalCode: 'Mã đề xuất mẫu',
  proposalType: 'Loại đề xuất',
  proposedByTool: 'Công cụ tạo đề xuất',
  rfqId: 'Mã phiếu yêu cầu báo giá',
  receiptId: 'Mã định danh biên lai',
  receiptNumber: 'Số biên lai thanh toán',
  receipt: 'Thông tin biên lai',
  einvoiceNumber: 'Số hóa đơn điện tử VAT',
  invoice: 'Thông tin hóa đơn',
  payable: 'Khoản công nợ phải trả',
  referenceCode: 'Mã chứng từ tham chiếu',
  affiliateCode: 'Mã đối tác KOL',
  referralCode: 'Mã giới thiệu',
  voucherCode: 'Mã giảm giá Voucher',
  productName: 'Tên sản phẩm',
  itemCount: 'Số dòng sản phẩm',
  items: 'Danh sách mặt hàng',
  createdSkusCount: 'Số phân loại SKU đã tạo',
  retailPriceVnd: 'Giá bán lẻ',
  basePriceVnd: 'Giá bán niêm yết',
  costPriceVnd: 'Giá vốn',
  proposedUnitCostVnd: 'Đơn giá sỉ đề xuất',
  amountVnd: 'Số tiền',
  subtotalVnd: 'Tổng tiền hàng',
  grandTotalVnd: 'Tổng thanh toán đơn hàng',
  totalAmountVnd: 'Tổng giá trị',
  totalValueVnd: 'Tổng giá trị lô hàng',
  totalCostVnd: 'Tổng giá vốn',
  totalVnd: 'Tổng số tiền',
  minOrderVnd: 'Giá trị đơn tối thiểu',
  shippingFeeVnd: 'Phí giao hàng',
  shippingActualFeeVnd: 'Phí vận chuyển thực tế',
  shippingDiscountVnd: 'Giảm giá phí giao hàng',
  packagingFeeVnd: 'Phí hộp quà đóng gói',
  packagingPriceVnd: 'Đơn giá đóng gói',
  voucherAmountVnd: 'Mức giảm Voucher',
  voucherDiscountVnd: 'Tiền giảm từ Voucher',
  comboDiscountVnd: 'Tiền giảm theo bộ phối',
  vipDiscountVnd: 'Tiền chiết khấu hạng VIP',
  vipDiscountPct: 'Tỷ lệ chiết khấu VIP (%)',
  loyaltyDiscountVnd: 'Tiền giảm từ điểm thưởng',
  loyaltyPointsUsed: 'Số điểm thưởng đã dùng',
  depositRequiredVnd: 'Số tiền cọc yêu cầu',
  codDepositRequiredVnd: 'Tiền cọc xác nhận đơn COD',
  depositPaidVnd: 'Số tiền cọc đã thanh toán',
  seedingCogsVnd: 'Giá vốn hàng tặng KOL',
  totalOrderedQty: 'Tổng số lượng đặt',
  totalRequestedQty: 'Tổng số lượng yêu cầu',
  totalDispatchedQty: 'Tổng số lượng đã xuất',
  totalReceivedQty: 'Tổng số lượng đã nhận',
  totalReceivedAcceptedQty: 'Số lượng nhận đạt chuẩn',
  totalReceivedDamagedQty: 'Số lượng hàng lỗi khi nhận',
  totalDamagedQty: 'Tổng số lượng hư hỏng',
  bonusCredits: 'Số lượt thử đồ tặng thêm',
  dailyLimit: 'Hạn mức mỗi ngày',
  ttlSeconds: 'Thời hạn hiệu lực (giây)',
  codTrustScore: 'Điểm tin cậy nhận hàng COD',
  customerOrderTotalCount: 'Tổng số đơn đã mua của khách',
  vipTier: 'Hạng thành viên VIP',
  loyaltyTier: 'Hạng khách hàng thân thiết',
  currentTier: 'Hạng thành viên hiện tại',
  direction: 'Loại phiếu thu / chi',
  category: 'Hạng mục',
  channel: 'Kênh tương tác',
  portal: 'Cổng truy cập',
  provider: 'Đơn vị cung cấp kết nối',
  authProvider: 'Phương thức xác thực',
  authProviderPreserved: 'Giữ nguyên liên kết đăng nhập',
  method: 'Phương thức thực hiện',
  paymentMethod: 'Phương thức thanh toán',
  paymentTermCode: 'Điều khoản thanh toán xưởng',
  paymentIntent: 'Yêu cầu thanh toán',
  inboundMode: 'Chế độ nhập kho',
  intentMode: 'Chế độ xử lý',
  lookupMode: 'Chế độ tra cứu',
  formatType: 'Định dạng tệp xuất',
  title: 'Nội dung diễn giải',
  summary: 'Tóm tắt kết quả',
  rationale: 'Lý do đề xuất',
  decision: 'Quyết định xử lý',
  verdict: 'Kết luận kiểm tra',
  matchResult: 'Kết quả đối khớp',
  note: 'Ghi chú',
  notes: 'Ghi chú bổ sung',
  internalNote: 'Ghi chú nội bộ',
  giftNote: 'Lời nhắn thiệp quà tặng',
  supplierNote: 'Ghi chú từ nhà cung cấp',
  reviewNote: 'Ghi chú duyệt',
  reason: 'Lý do',
  reasonCode: 'Mã nguyên nhân',
  warehouseCode: 'Mã kho hàng',
  fromWarehouseId: 'Mã định danh kho xuất',
  fromWarehouseCode: 'Kho xuất đi',
  fromWarehouseName: 'Tên kho xuất đi',
  toWarehouseId: 'Mã định danh kho nhận',
  toWarehouseCode: 'Kho tiếp nhận',
  toWarehouseName: 'Tên kho tiếp nhận',
  supplierId: 'Nhà cung cấp',
  supplierCode: 'Mã nhà cung cấp',
  supplierName: 'Tên nhà cung cấp',
  supplierTaxType: 'Loại hình thuế nhà cung cấp',
  userId: 'Mã tài khoản người dùng',
  actorId: 'Mã người thực hiện',
  entityId: 'Mã đối tượng dữ liệu',
  executedEntityId: 'Mã bản ghi đã thực thi',
  executedEntityCode: 'Mã chứng từ đã thực thi',
  executedEntityType: 'Loại chứng từ thực thi',
  assetId: 'Mã tệp hình ảnh',
  campaignId: 'Mã chiến dịch',
  affectedCampaignId: 'Mã chiến dịch bị ảnh hưởng',
  affectedCampaignName: 'Tên chiến dịch bị ảnh hưởng',
  affectedCount: 'Số lượng mục cập nhật',
  sourceRmaId: 'Mã phiếu đổi trả gốc',
  reservationId: 'Mã lịch hẹn giữ đồ',
  reservationExpiresAt: 'Thời hạn giữ đồ tại cửa hàng',
  cardId: 'Mã thẻ thông tin',
  packagingOptionId: 'Mã tùy chọn hộp đóng gói',
  seedingAffiliateId: 'Mã KOL nhận sản phẩm',
  auditAction: 'Loại thao tác ghi nhận',
  auditLogId: 'Mã bản ghi nhật ký',
  actionType: 'Nhóm hành động',
  toolName: 'Công cụ nghiệp vụ',
  source: 'Nguồn dữ liệu',
  sourcePlatform: 'Nền tảng nguồn',
  landingPath: 'Đường dẫn trang đích',
  utmSource: 'Nguồn chiến dịch quảng cáo',
  utmMedium: 'Kênh tiếp thị',
  utmCampaign: 'Tên chiến dịch tiếp thị',
  utmContent: 'Nội dung quảng cáo',
  viewLevel: 'Cấp độ quyền xem',
  visibilityLevel: 'Phạm vi hiển thị',
  editVersion: 'Phiên bản chỉnh sửa',
  revisionNo: 'Số lần hiệu đính',
  isActive: 'Đang kích hoạt',
  wasCreated: 'Tạo mới bản ghi',
  mfaEnabled: 'Đã bật bảo mật 2 lớp',
  mfaRequired: 'Yêu cầu bảo mật 2 lớp',
  mfaVerified: 'Đã xác thực bảo mật 2 lớp',
  twoFactorVerified: 'Đã xác thực 2 lớp',
  requires2fa: 'Bắt buộc xác thực 2 lớp',
  requiresHumanApproval: 'Yêu cầu quản trị viên phê duyệt',
  vatInvoiceRequested: 'Khách yêu cầu xuất hóa đơn VAT',
  buyerVatInfo: 'Thông tin xuất hóa đơn VAT của khách',
  hasSoftReceipt: 'Đã có biên lai điện tử',
  hasPngPreview: 'Có ảnh xem trước',
  hasUnredactedOriginal: 'Có bản gốc đầy đủ thông tin',
  latePaymentRefunded: 'Đã hoàn tiền khoản chuyển khoản trễ',
  marketingEmailOptIn: 'Đăng ký nhận bản tin Email',
  marketingZnsOptIn: 'Đăng ký nhận thông báo Zalo',
  isSandboxDryRun: 'Chạy kiểm thử an toàn',
  isSandboxSimulation: 'Mô phỏng kiểm tra luồng',
  cacheInvalidationRequired: 'Cần làm mới bộ nhớ đệm trưng bày',
  invalidateHomeStageCache: 'Làm mới trang chủ tức thì',
  externalUrlsStripped: 'Đã lọc bỏ liên kết ngoài không an toàn',
  secondaryZbsDispatched: 'Đã gửi kênh thông báo dự phòng',
  zaloConfirmProofUrl: 'Ảnh xác nhận trao đổi Zalo',
  persistedInVault: 'Đã mã hóa lưu vào Két sắt bảo mật',
  persistedToEnv: 'Ghi tệp cấu hình máy chủ',
  publicWebhookBaseUrl: 'Tên miền HTTPS nhận sự kiện',
  updatedPlatforms: 'Danh sách nền tảng vừa cập nhật',
  platformModes: 'Trạng thái kết nối các nền tảng',
  syncedCount: 'Tổng số đơn đã đối chiếu',
  createdCount: 'Số đơn mới đồng bộ',
  updatedCount: 'Số đơn cập nhật trạng thái',
  skippedCount: 'Số đơn bỏ qua',
  accountId: 'Mã định danh trang / cửa hàng',
  accountName: 'Tên trang / gian hàng kết nối',
  connectedAccountId: 'Mã tài khoản liên kết',
  connectedAccountName: 'Tên tài khoản liên kết',
  oauthConnectedAt: 'Thời điểm liên kết OAuth',
  tokenExpiresAt: 'Thời điểm tự gia hạn khóa',
  latencyMs: 'Độ trễ phản hồi (ms)',
  platformFeeVnd: 'Phí sàn khấu trừ',
  externalCreatorHandle: 'Tài khoản nhà sáng tạo trên sàn',
  kpiBonusVnd: 'Tiền thưởng đạt mốc KPI sản lượng',
  viewBonusVnd: 'Tiền thưởng lượt xem video hashtag',
  commissionApprovedVnd: 'Hoa hồng đơn hàng đủ điều kiện',
  castingFeeVnd: 'Chi phí cát-xê cố định',
  grossPayoutVnd: 'Tổng thu nhập trước thuế',
  pitTaxWithheldVnd: 'Thuế TNCN 10% khấu trừ',
  netPayoutVnd: 'Thực nhận chuyển khoản',
  targetSoldQty: 'Mốc sản lượng mục tiêu',
  qualifiedNetQty: 'Sản lượng bán thực đã qua hạn đổi trả',
  pendingEscrowQty: 'Sản lượng đang chờ qua hạn đổi trả',
  cancelledOrRmaQty: 'Sản lượng hủy hoặc hoàn trả',
  unlockedBonusVnd: 'Thưởng KPI đã mở khóa',
  settledBonusVnd: 'Thưởng KPI đã quyết toán',
  returnEscrowDays: 'Số ngày chờ qua hạn đổi trả',
  fraudHold: 'Tạm khóa cảnh báo đơn lặp bất thường',
  fraudHoldReasonVi: 'Lý do cảnh báo kiểm duyệt đơn hàng',
  viewsCount: 'Số lượt xem thực tế',
  likesCount: 'Số lượt thích',
  commentsCount: 'Số bình luận',
  sharesCount: 'Số lượt chia sẻ',
  engagementRateBps: 'Tỷ lệ tương tác (điểm cơ bản)',
  hashtagMatched: 'Khớp đầy đủ hashtag thương hiệu',
  publicDaysCount: 'Số ngày đăng công khai',
  anomalyFlag: 'Cảnh báo nghi vấn tăng lượt xem ảo',
  anomalyReasonVi: 'Chi tiết cảnh báo kiểm duyệt lượt xem',
  calculatedViewRewardVnd: 'Mức thưởng lượt xem theo bậc',
  cappedViewRewardVnd: 'Mức thưởng lượt xem sau trần tối đa',
  payoutStatus: 'Trạng thái duyệt chi thưởng video',
  videoUrl: 'Đường dẫn video đăng tải',
};

const FIELD_WORD_FALLBACK_VI: Readonly<Record<string, string>> = {
  ...TOKEN_WORD_VI,
  ID: 'mã',
  CODE: 'mã số',
  NAME: 'tên',
  TITLE: 'tiêu đề',
  STATUS: 'trạng thái',
  TYPE: 'phân loại',
  MODE: 'chế độ',
  COUNT: 'số lượng',
  QTY: 'số lượng',
  TOTAL: 'tổng',
  AMOUNT: 'số tiền',
  PRICE: 'đơn giá',
  COST: 'giá vốn',
  FEE: 'chi phí',
  DISCOUNT: 'chiết khấu',
  VND: '(VND)',
  PCT: '(%)',
  AT: 'thời điểm',
  DATE: 'ngày',
  BY: 'bởi',
  FROM: 'từ',
  TO: 'đến',
  NOTE: 'ghi chú',
  NOTES: 'ghi chú',
  REASON: 'lý do',
  EMAIL: 'email',
  PHONE: 'số điện thoại',
  URL: 'đường dẫn',
  ADDRESS: 'địa chỉ',
  RESOLVED: 'hoàn tất',
  APPROVED: 'phê duyệt',
  REJECTED: 'từ chối',
  CREATED: 'tạo',
  UPDATED: 'cập nhật',
  DELETED: 'xóa',
  CANCELLED: 'hủy',
  DELIVERED: 'giao hàng',
  DISPATCHED: 'xuất kho',
  RECEIVED: 'nhận kho',
  PAID: 'thanh toán',
  CONFIRMED: 'xác nhận',
  EXPIRES: 'hết hạn',
  DEADLINE: 'hạn chót',
  VERIFIED: 'xác thực',
  REQUIRED: 'bắt buộc',
  ENABLED: 'kích hoạt',
  ACTIVE: 'hoạt động',
  COMPENSATION: 'hỗ trợ đền bù',
  ESCALATED: 'chuyển cấp quản lý',
  TIER: 'hạng',
  VIP: 'VIP',
  COD: 'thu hộ COD',
  VAT: 'thuế VAT',
  SKU: 'phân loại SKU',
  SKUS: 'phân loại SKU',
};

export function formatAuditFieldKeyVi(rawKey: string): string {
  const cleaned = rawKey.trim();
  if (!cleaned) return 'Trường dữ liệu';
  const exact = AUDIT_FIELD_LABELS_VI[cleaned];
  if (exact) return exact;

  const lowerMatch = Object.entries(AUDIT_FIELD_LABELS_VI).find(
    ([k]) => k.toLowerCase() === cleaned.toLowerCase(),
  );
  if (lowerMatch) return lowerMatch[1];

  const parts = cleaned
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);

  if (parts.length === 0) return 'Trường dữ liệu';

  const words: string[] = [];
  for (const part of parts) {
    const vi = FIELD_WORD_FALLBACK_VI[part] ?? part.toLowerCase();
    if (words[words.length - 1] !== vi) {
      words.push(vi);
    }
  }
  const sentence = words.join(' ').trim();
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

const KNOWN_ROLE_VALUES = new Set<string>(Object.values(Role));

const AUDIT_VALUE_ENUM_LABELS_VI: Readonly<Record<string, string>> = {
  IN: 'Phiếu Thu (+)',
  OUT: 'Phiếu Chi (−)',
  ACTIVE: 'Đang hoạt động',
  INACTIVE: 'Ngừng hoạt động',
  LOCKED: 'Tạm khóa',
  DISABLED: 'Đã vô hiệu hóa',
  PENDING: 'Đang chờ xử lý',
  PENDING_REVIEW: 'Chờ duyệt',
  DRAFT: 'Bản nháp',
  NHAP_AI: 'Bản nháp AI chờ duyệt',
  PUBLISHED: 'Đang mở bán',
  ARCHIVED: 'Đã lưu trữ',
  APPROVED: 'Đã duyệt',
  REJECTED: 'Từ chối',
  RESOLVED: 'Đã hoàn tất',
  CLOSED: 'Đã đóng',
  OPEN: 'Đang mở',
  CONFIRMED: 'Đã xác nhận',
  PACKED: 'Đã đóng gói',
  SHIPPED: 'Đang giao vận chuyển',
  IN_TRANSIT: 'Đang vận chuyển',
  DELIVERED: 'Đã giao thành công',
  COMPLETED: 'Hoàn tất',
  CANCELLED: 'Đã hủy',
  SUCCEEDED: 'Thành công',
  LATE_SUCCEEDED: 'Thanh toán trễ',
  FAILED: 'Thất bại',
  REFUNDED: 'Đã hoàn tiền',
  PROCESSED: 'Đã đối soát',
  SENT: 'Đã gửi',
  VIETQR: 'Chuyển khoản VietQR',
  SEPAY: 'Ngân hàng tự động SePay',
  BANK_TRANSFER: 'Chuyển khoản ngân hàng',
  CASH: 'Tiền mặt tại quầy',
  CARD: 'Thẻ ngân hàng',
  COD: 'Thu hộ khi giao hàng (COD)',
  VNPAY: 'Cổng thanh toán VNPay',
  MOMO: 'Ví điện tử MoMo',
  EMAIL: 'Thư điện tử Email',
  ZALO_ZNS: 'Tin nhắn Zalo ZNS',
  EMAIL_OTP: 'Mã xác thực qua Email',
  TOTP: 'Ứng dụng xác thực 2 lớp',
  STOREFRONT: 'Website cửa hàng',
  POS: 'Bán trực tiếp tại quầy',
  SHOWROOM_POS: 'Bán trực tiếp tại quầy POS',
  O2O: 'Đặt giữ đồ tại cửa hàng',
  FACEBOOK_MESSENGER: 'Facebook Messenger',
  ZALO_OA: 'Zalo Official Account',
  SHOPEE_SHOP: 'Sàn Shopee',
  TIKTOK_SHOP: 'Sàn TikTok Shop',
  LIVE_API: 'Đã kết nối trực tuyến',
  UNCONFIGURED: 'Chưa kết nối',
  MARKETPLACE_CREATOR: 'Nhà sáng tạo trên Sàn TMĐT',
  VOUCHER_CODE: 'Mã giảm giá riêng KOL',
  SHORTLINK_UTM: 'Đường dẫn giới thiệu KOL',
  ESCROW_HOLD: 'Đang chờ qua hạn đổi trả',
  QUALIFIED: 'Đã đủ điều kiện mở thưởng',
  VOIDED_CANCEL_RMA: 'Đã loại trừ do hủy / đổi trả',
  ANOMALY_REVIEW: 'Cảnh báo lượt xem bất thường chờ duyệt tay',
  APPROVED_FOR_PAYOUT: 'Đã duyệt chi thưởng lượt xem',
  PENDING_HOLD: 'Đang chờ đủ ngày công khai & tương tác',
  SETTLED: 'Đã gộp vào phiếu quyết toán',
  CENTRAL_WH: 'Kho Trung Tâm Miền Bắc',
  HN_ATELIER: 'Cửa hàng Flagship Hà Nội',
  HCM_SHOWROOM: 'Cửa hàng Thảo Điền TP.HCM',
};

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const UUID_VALUE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isVndFieldKey(fieldKey?: string): boolean {
  if (!fieldKey) return false;
  return /(?:Vnd|_vnd|Price|Cost|Amount|Subtotal|TotalVnd)$/i.test(fieldKey.trim());
}

export function formatAuditFieldValueVi(
  val: unknown,
  fieldKey?: string,
): string {
  if (val === null || val === undefined || val === '') return 'Trống';
  if (typeof val === 'boolean') return val ? 'Có' : 'Không';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '—';
    if (isVndFieldKey(fieldKey)) {
      return formatVnd(Math.round(val));
    }
    if (fieldKey && /Pct$/i.test(fieldKey)) {
      return `${val}%`;
    }
    return val.toLocaleString('vi-VN');
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return 'Trống';
    if (KNOWN_ROLE_VALUES.has(trimmed)) {
      return formatRoleLabelVi(trimmed as Role);
    }
    const enumVi = AUDIT_VALUE_ENUM_LABELS_VI[trimmed.toUpperCase()];
    if (enumVi && trimmed === trimmed.toUpperCase()) {
      return enumVi;
    }
    if (ISO_TIMESTAMP_RE.test(trimmed)) {
      return formatDateTimeVi(trimmed);
    }
    if (isVndFieldKey(fieldKey) && /^\d+$/.test(trimmed)) {
      return formatVnd(Number(trimmed));
    }
    if (UUID_VALUE_RE.test(trimmed)) {
      return `#${trimmed.slice(0, 8).toUpperCase()}`;
    }
    return trimmed;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return 'Không có';
    if (
      val.every(
        (item) => typeof item === 'string' || typeof item === 'number',
      )
    ) {
      return val
        .map((item) => formatAuditFieldValueVi(item, fieldKey))
        .join(', ');
    }
    return `${val.length} mục dữ liệu`;
  }
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}
