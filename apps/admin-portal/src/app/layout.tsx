import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { LiveMotionProvider } from '@atelier/motion-kit';
import { AdminPwaRegister } from '@/components/pwa/AdminPwaRegister';
import '@atelier/ui-tokens/fonts.css';
import './globals.css';

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#FFFFFF',
};

export const metadata: Metadata = {
  title: 'TryVibe Fashion Store · Quản trị Hệ thống',
  description:
    'Cổng quản trị nội bộ TryVibe Fashion Store với phân quyền chặt chẽ, xác thực 2FA TOTP và Trợ lý TryVibe Fashion Store AI.',
  applicationName: 'TryVibe Fashion Store Ops',
  appleWebApp: {
    capable: true,
    title: 'TryVibe Fashion Store',
    statusBarStyle: 'black-translucent',
  },
  icons: {
    icon: [
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
    apple: [
      { url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  },
};

interface RootLayoutProps {
  children: ReactNode;
}

export default function RootLayout({ children }: RootLayoutProps) {
  return (
    <html lang="vi">
      <body className="min-h-dvh bg-[var(--adm-canvas)] text-[var(--adm-text)] antialiased">
        <AdminPwaRegister />
        <LiveMotionProvider>{children}</LiveMotionProvider>
      </body>
    </html>
  );
}
