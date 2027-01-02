import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'TryVibe Fashion Store',
    short_name: 'TryVibe',
    description:
      'Thời trang may sẵn cao cấp, Sảnh Phối Đồ TryVibe Fashion Store & Phòng Thử Đồ trực tuyến riêng tư.',
    start_url: '/?source=pwa',
    scope: '/',
    display: 'standalone',
    display_override: ['window-controls-overlay', 'standalone'],
    orientation: 'portrait-primary',
    background_color: '#FFFFFF',
    theme_color: '#111111',
    lang: 'vi',
    icons: [
      {
        src: '/icons/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icons/icon-maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
    shortcuts: [
      {
        name: 'Phòng Phối Đồ Studio',
        short_name: 'Phối Đồ',
        description: 'Mở Phòng Phối Đồ TryVibe Fashion Store Mix & Match Studio',
        url: '/phoi-do',
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
        ],
      },
      {
        name: 'Thử Đồ AI Riêng Tư',
        short_name: 'Thử Đồ AI',
        description: 'Thử trang phục bằng AI 0₫ riêng tư, tự xóa ảnh sau 15 phút',
        url: '/thu-do-ai',
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
        ],
      },
      {
        name: 'Đơn Hàng Của Tôi',
        short_name: 'Đơn Hàng',
        description: 'Theo dõi trạng thái đơn hàng & giao nhận TryVibe',
        url: '/tai-khoan?tab=orders',
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
        ],
      },
    ],
  };
}
