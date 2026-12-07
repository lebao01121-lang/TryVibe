import { ImageResponse } from 'next/og';
import {
  fetchActiveCampaigns,
  fetchStorefrontBootstrap,
} from '@/lib/bootstrap';
import { loadSafeOgImageDataUri } from '@/lib/og-image-loader';

export const runtime = 'nodejs';
export const alt = 'TryVibe · Fashion Store — Thời Trang May Sẵn Cao Cấp & Thử Đồ AI';
export const size = {
  width: 1200,
  height: 630,
};
export const contentType = 'image/png';

export default async function OpenGraphImage() {
  let headline = 'Thời Trang May Sẵn Cao Cấp';
  let subtitle =
    'Lụa tơ tằm Bảo Lộc · Linen hữu cơ sẵn kho XS–XL · Phòng thử đồ AI riêng tư';
  let badgeText = 'TRYVIBE FASHION STORE · HÀ NỘI & TP.HCM';
  let remoteHeroUrl: string | null = null;
  let secondaryRemoteUrl: string | null = null;

  try {
    const [bootSettled, campaignsSettled] = await Promise.allSettled([
      fetchStorefrontBootstrap(),
      fetchActiveCampaigns(),
    ]);

    if (bootSettled.status === 'fulfilled') {
      const boot = bootSettled.value;
      if (boot.hero?.title) {
        headline = boot.hero.title;
      }
      if (boot.intro?.tagline) {
        subtitle = boot.intro.tagline;
      }
      const firstFeatured = boot.featuredProducts?.[0];
      const secondFeatured = boot.featuredProducts?.[1];
      const featuredImg =
        firstFeatured?.variants?.[0]?.lookbookMainUrl ??
        firstFeatured?.variants?.[0]?.studioLayerUrl ??
        null;
      const secondaryImg =
        secondFeatured?.variants?.[0]?.lookbookMainUrl ??
        secondFeatured?.variants?.[0]?.studioLayerUrl ??
        null;
      if (featuredImg) {
        remoteHeroUrl = featuredImg;
      }
      if (secondaryImg) {
        secondaryRemoteUrl = secondaryImg;
      }
    }

    if (
      campaignsSettled.status === 'fulfilled' &&
      campaignsSettled.value.length > 0
    ) {
      const leadCampaign = campaignsSettled.value[0]!;
      badgeText = `CHIẾN DỊCH ĐANG MỞ · ${leadCampaign.name.toUpperCase()}`;
      if (leadCampaign.ogImageUrl || leadCampaign.heroBannerUrl) {
        remoteHeroUrl = leadCampaign.ogImageUrl || leadCampaign.heroBannerUrl || remoteHeroUrl;
      }
    }
  } catch {
    // Graceful offline fallback during static/isolated renders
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
          backgroundColor: '#FBF7EF',
          color: '#1C1410',
          border: '12px solid #B08A4A',
          padding: '40px 48px',
          justifyContent: 'space-between',
          alignItems: 'stretch',
          fontFamily: 'serif',
        }}
      >
        {/* Left Editorial Column */}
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
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '12px',
              }}
            >
              <span
                style={{
                  fontSize: '18px',
                  letterSpacing: '5px',
                  color: '#8A672C',
                  fontFamily: 'sans-serif',
                  fontWeight: 600,
                }}
              >
                TRYVIBE · FASHION STORE
              </span>
            </div>

            <div
              style={{
                display: 'flex',
                alignSelf: 'flex-start',
                backgroundColor: '#1C1410',
                color: '#EBCF8F',
                borderRadius: '999px',
                padding: '8px 18px',
                fontSize: '13px',
                letterSpacing: '2.5px',
                fontFamily: 'sans-serif',
              }}
            >
              {badgeText.slice(0, 56)}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
            <div
              style={{
                display: 'flex',
                fontSize: '58px',
                lineHeight: 1.06,
                fontWeight: 500,
                color: '#1C1410',
              }}
            >
              {headline}
            </div>
            <div
              style={{
                display: 'flex',
                fontSize: '22px',
                lineHeight: 1.4,
                color: '#5C4B41',
                fontFamily: 'sans-serif',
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
              borderTop: '2px solid rgba(176, 138, 74, 0.35)',
              paddingTop: '18px',
            }}
          >
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                fontFamily: 'sans-serif',
              }}
            >
              <span
                style={{
                  fontSize: '13px',
                  letterSpacing: '3px',
                  color: '#8A672C',
                }}
              >
                28 TRÀNG TIỀN, HOÀN KIẾM (HN) &amp; 14 XUÂN THỦY, THẢO ĐIỀN (TP.HCM)
              </span>
              <span style={{ fontSize: '17px', color: '#1C1410' }}>
                Giá treo 3D · Outfit Studio · Thử đồ AI riêng tư
              </span>
            </div>
          </div>
        </div>

        {/* Right Editorial Lookbook Photo Composition */}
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
                borderRadius: '20px',
                overflow: 'hidden',
                border: '2px solid rgba(176, 138, 74, 0.55)',
                backgroundColor: '#F4EBDA',
                marginTop: '60px',
              }}
            >
              <img
                src={secondaryPhoto}
                alt="TryVibe Editorial Lookbook"
                width={170}
                height={420}
                style={{
                  width: '100%',
                  height: '100%',
                  objectFit: 'cover',
                }}
              />
            </div>
          ) : null}

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              width: '290px',
              height: '510px',
              borderRadius: '24px',
              overflow: 'hidden',
              border: '3px solid #B08A4A',
              backgroundColor: '#1C1410',
              position: 'relative',
            }}
          >
            {primaryPhoto ? (
              <img
                src={primaryPhoto}
                alt="TryVibe Editorial Lookbook"
                width={290}
                height={510}
                style={{
                  width: '100%',
                  height: '100%',
                  objectFit: 'cover',
                }}
              />
            ) : (
              <div
                style={{
                  display: 'flex',
                  width: '100%',
                  height: '100%',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#EBCF8F',
                  fontSize: '28px',
                }}
              >
                TryVibe Store
              </div>
            )}
          </div>
        </div>
      </div>
    ),
    {
      ...size,
    },
  );
}
