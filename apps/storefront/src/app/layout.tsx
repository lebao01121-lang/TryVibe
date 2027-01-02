import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { LiveMotionProvider } from '@atelier/motion-kit';
import { AtelierToastProvider } from '@/components/AtelierToastProvider';
import { AttributionTracker } from '@/components/AttributionTracker';
import { StorefrontAuthGateProvider } from '@/components/auth/StorefrontAuthGateProvider';
import { NavigationProgressBar } from '@/components/layout/NavigationProgressBar';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { StorefrontShellOverlays } from '@/components/layout/StorefrontShellOverlays';
import { SmoothScrollProvider } from '@/components/motion/SmoothScrollProvider';
import { PwaRuntimeProvider } from '@/components/pwa/PwaRuntimeProvider';
import { AdaptivePerformanceProvider } from '@/lib/performance/AdaptivePerformanceProvider';
import { getSiteBaseUrl } from '@/lib/bootstrap';
import '@atelier/ui-tokens/fonts.css';
import './globals.css';

const PRE_PAINT_ADAPTIVE_SCRIPT = `(function(){try{var d=document.documentElement;var q=new URLSearchParams(location.search);var ov=(q.get('perfTier')||q.get('perftier')||'').trim().toUpperCase();if(!ov){try{ov=(localStorage.getItem('atelier_perf_tier_override')||'').trim().toUpperCase();}catch(e){}}var c=navigator.connection||navigator.mozConnection||navigator.webkitConnection;var et=c&&typeof c.effectiveType==='string'?c.effectiveType.toLowerCase():'';var dl=c&&typeof c.downlink==='number'?c.downlink:0;var netSave=Boolean(c&&(c.saveData||et==='slow-2g'||et==='2g'||et==='3g'||(dl>0&&dl<2.5)));if(netSave){d.dataset.networkSave='true';}if(ov==='LOW'||ov==='MEDIUM'||ov==='HIGH'){d.dataset.perfTier=ov;return;}var rm=Boolean(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches);var mem=typeof navigator.deviceMemory==='number'&&navigator.deviceMemory>0?navigator.deviceMemory:8;var cores=typeof navigator.hardwareConcurrency==='number'&&navigator.hardwareConcurrency>0?navigator.hardwareConcurrency:8;var coarse=Boolean(window.matchMedia&&window.matchMedia('(pointer: coarse)').matches);if(rm||(mem<=4&&cores<=4)||cores<=2||mem<=2||(coarse&&(mem<=4||cores<=4||netSave))){d.dataset.perfTier='LOW';}}catch(e){}})();`;

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#FFFFFF',
};

export const metadata: Metadata = {
  metadataBase: new URL(getSiteBaseUrl()),
  title: 'TryVibe Fashion Store — Thời Trang Thiết Yếu, Công Nghệ & Thử Đồ 3D',
  description:
    'Thời trang tối giản mặc bền – mặc mềm – không lỗi mốt: kiểm kho chuỗi cửa hàng, giữ đồ 0₫ tại shop và phòng thử đồ 3D 60 FPS riêng tư.',
  appleWebApp: {
    capable: true,
    title: 'TryVibe Fashion Store',
    statusBarStyle: 'black-translucent',
  },
  icons: {
    icon: [
      { url: '/icon.svg', type: 'image/svg+xml' },
      { url: '/favicon.ico', sizes: '32x32' },
    ],
    shortcut: '/favicon.ico',
    apple: '/icons/apple-touch-icon.png',
  },
  openGraph: {
    siteName: 'TryVibe Fashion Store',
  },
};

interface RootLayoutProps {
  children: ReactNode;
}

export default function RootLayout({ children }: RootLayoutProps) {
  return (
    <html lang="vi" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{ __html: PRE_PAINT_ADAPTIVE_SCRIPT }}
        />
      </head>
      <body className="flex min-h-[100svh] flex-col bg-[#FCFCFC] text-[#202020]">
        <LiveMotionProvider>
          <AdaptivePerformanceProvider>
            <SmoothScrollProvider>
              <PwaRuntimeProvider>
                <StorefrontAuthGateProvider>
                  <AttributionTracker />
                  <NavigationProgressBar />
                  <SiteHeader />
                  <main className="flex-1">{children}</main>
                  <SiteFooter />
                  <StorefrontShellOverlays />
                  <AtelierToastProvider />
                </StorefrontAuthGateProvider>
              </PwaRuntimeProvider>
            </SmoothScrollProvider>
          </AdaptivePerformanceProvider>
        </LiveMotionProvider>
      </body>
    </html>
  );
}
