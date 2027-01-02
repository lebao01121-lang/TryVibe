import { ImageResponse } from 'next/og';
import {
  fetchActiveCampaigns,
  fetchStorefrontBootstrap,
} from '@/lib/bootstrap';
import { loadSafeOgImageDataUri } from '@/lib/og-image-loader';

export const runtime = 'nodejs';
export const alt =
  'TryVibe · Thời Trang & Phụ Kiện Nam Phom F1–F5 · VIP 5–15% · Freeship Từ 50K';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default async function OpenGraphImage() {
  let headline = 'Thời Trang & Phụ Kiện Nam Tối Giản';
  let subtitle =
    'Phom chuẩn F1–F5 · Quần 29–36 · Giày 39–45 · Nước hoa EDP · VIP 5–15% · Freeship từ 50.000₫';
  let badgeText = 'TRYVIBE FASHION STORE · THỜI TRANG NAM VIỆT NAM';
  let remoteHeroUrl: string | null = null;
  let secondaryRemoteUrl: string | null = null;

  try {
    const [bootSettled, campaignsSettled] = await Promise.allSettled([
      fetchStorefrontBootstrap(),
      fetchActiveCampaigns(),
    ]);

    if (bootSettled.status === 'fulfilled') {
      const boot = bootSettled.value;
      if (boot.hero?.title) headline = boot.hero.title;
      if (boot.tagline) subtitle = boot.tagline;
      const firstFeatured = boot.featuredProducts?.[0];
      const secondFeatured = boot.featuredProducts?.[1];
      remoteHeroUrl =
        firstFeatured?.variants?.[0]?.lookbookMainUrl ??
        firstFeatured?.variants?.[0]?.studioLayerUrl ??
        null;
      secondaryRemoteUrl =
        secondFeatured?.variants?.[0]?.lookbookMainUrl ??
        secondFeatured?.variants?.[0]?.studioLayerUrl ??
        null;
    }

    if (
      campaignsSettled.status === 'fulfilled' &&
      campaignsSettled.value.length > 0
    ) {
      const leadCampaign = campaignsSettled.value[0]!;
      badgeText = `CHIẾN DỊCH ĐANG MỞ · ${leadCampaign.name.toUpperCase()}`;
      if (leadCampaign.ogImageUrl || leadCampaign.heroBannerUrl) {
        remoteHeroUrl =
          leadCampaign.ogImageUrl || leadCampaign.heroBannerUrl || remoteHeroUrl;
      }
    }
  } catch {
    // Graceful offline fallback
  }

  const [primaryPhoto, secondaryPhoto] = await Promise.all([
    loadSafeOgImageDataUri(remoteHeroUrl),
    loadSafeOgImageDataUri(secondaryRemoteUrl),
  ]);

  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          backgroundColor: '#FCFCFC',
          color: '#202020',
          border: '12px solid #000000',
          padding: '40px 48px',
          justifyContent: 'space-between',
          alignItems: 'stretch',
          fontFamily: 'sans-serif',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            width: '56%',
            paddingRight: '32px',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <span
              style={{
                fontSize: '18px',
                letterSpacing: '5px',
                color: '#000000',
                fontWeight: 700,
              }}
            >
              TRYVIBE · MEN&apos;S FASHION STORE
            </span>
            <div
              style={{
                display: 'flex',
                alignSelf: 'flex-start',
                backgroundColor: '#1C2024',
                color: '#FFFFFF',
                borderRadius: '0px',
                padding: '8px 16px',
                fontSize: '13px',
                letterSpacing: '2px',
                fontWeight: 600,
              }}
            >
              {badgeText.slice(0, 56)}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
            <div
              style={{
                display: 'flex',
                fontSize: '54px',
                lineHeight: 1.08,
                fontWeight: 700,
                color: '#000000',
              }}
            >
              {headline}
            </div>
            <div
              style={{
                display: 'flex',
                fontSize: '20px',
                lineHeight: 1.45,
                color: '#666666',
              }}
            >
              {subtitle}
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              borderTop: '2px solid #EEEEEE',
              paddingTop: '18px',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <span
                style={{
                  fontSize: '13px',
                  letterSpacing: '2px',
                  color: '#666666',
                  fontWeight: 600,
                }}
              >
                MỞ BÁN MỚI -20% · BẢO HÀNH 365 NGÀY · ĐỔI HÀNG 14 NGÀY
              </span>
              <span style={{ fontSize: '17px', color: '#111111', fontWeight: 500 }}>
                Áo Quần Nam · Giày Dép · Nước Hoa EDP · Phụ Kiện · Xưởng Phối Đồ 3D
              </span>
            </div>
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            width: '44%',
            position: 'relative',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: '14px',
          }}
        >
          {secondaryPhoto ? (
            <div
              style={{
                display: 'flex',
                width: '170px',
                height: '420px',
                borderRadius: '0px',
                overflow: 'hidden',
                border: '1px solid #EEEEEE',
                backgroundColor: '#F5F5F5',
                marginTop: '60px',
              }}
            >
              <img
                src={secondaryPhoto}
                alt="TryVibe Men Lookbook"
                width={170}
                height={420}
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              />
            </div>
          ) : null}

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              width: '290px',
              height: '510px',
              borderRadius: '0px',
              overflow: 'hidden',
              border: '2px solid #000000',
              backgroundColor: '#1C2024',
              position: 'relative',
            }}
          >
            {primaryPhoto ? (
              <img
                src={primaryPhoto}
                alt="TryVibe Men Lookbook"
                width={290}
                height={510}
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              />
            ) : (
              <div
                style={{
                  display: 'flex',
                  width: '100%',
                  height: '100%',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#FFFFFF',
                  fontSize: '26px',
                  fontWeight: 700,
                  letterSpacing: '2px',
                }}
              >
                TryVibe.vn
              </div>
            )}
          </div>
        </div>
      </div>
    ),
    { ...size },
  );
}
