import { ImageResponse } from 'next/og';
import { fetchPdpCompositeBySlug } from '@/lib/bootstrap';
import { FORMAT_VND } from '@/lib/catalog-data';
import { loadSafeOgImageDataUri } from '@/lib/og-image-loader';

export const runtime = 'nodejs';
export const alt = 'TryVibe · Fashion Store';
export const size = {
  width: 1200,
  height: 630,
};
export const contentType = 'image/png';

interface OpenGraphImageProps {
  params: Promise<{ slug: string }>;
}

export default async function OpenGraphImage({ params }: OpenGraphImageProps) {
  const { slug } = await params;

  let productName = 'Thiết Kế Thời Trang TryVibe';
  let fabricLine = 'Thiết kế tối giản · Mặc bền · Mặc mềm · Chuẩn phom';
  let priceText = 'TryVibe Fashion Store';
  let categoryText = 'BỘ SƯU TẬP TRYVIBE';
  let ratingSummary = '';
  let remoteImageUrl: string | null = null;

  try {
    const composite = await fetchPdpCompositeBySlug(slug);
    if (composite?.product) {
      productName = composite.product.name;
      fabricLine =
        composite.product.subtitle || composite.product.fabricComposition;
      priceText = FORMAT_VND(composite.product.minPriceVnd);
      categoryText = composite.product.categoryName.toUpperCase();
      remoteImageUrl =
        composite.product.variants?.[0]?.lookbookMainUrl ||
        composite.product.variants?.[0]?.studioLayerUrl ||
        null;
    }
    if (composite?.fitStats && composite.fitStats.totalReviews > 0) {
      ratingSummary = `★ ${composite.fitStats.averageRating.toFixed(1)} · ${composite.fitStats.totalReviews} ĐÁNH GIÁ KHÁCH HÀNG`;
    }
  } catch {
    // Keep clean editorial fallback text if BFF is unreachable
  }

  const productPhoto = await loadSafeOgImageDataUri(remoteImageUrl);

  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'stretch',
          backgroundColor: '#FCFCFC',
          color: '#202020',
          padding: '42px 48px',
          border: '10px solid #1C2024',
          fontFamily: 'sans-serif',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            width: '60%',
            paddingRight: '34px',
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              borderBottom: '1px solid #E5E5E3',
              paddingBottom: '16px',
            }}
          >
            <span
              style={{
                fontSize: '14px',
                letterSpacing: '3px',
                color: '#666666',
                fontFamily: 'sans-serif',
                fontWeight: 700,
              }}
            >
              {categoryText}
            </span>
            <span
              style={{
                fontSize: '18px',
                color: '#111111',
                letterSpacing: '1.5px',
                fontWeight: 700,
              }}
            >
              TryVibe.vn
            </span>
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
              marginTop: '12px',
              marginBottom: '12px',
            }}
          >
            <div
              style={{
                fontSize: '50px',
                lineHeight: 1.12,
                color: '#000000',
                fontWeight: 600,
                display: 'flex',
              }}
            >
              {productName}
            </div>
            <div
              style={{
                fontSize: '20px',
                color: '#666666',
                fontFamily: 'sans-serif',
                lineHeight: 1.4,
                display: 'flex',
              }}
            >
              {fabricLine}
            </div>
            {ratingSummary ? (
              <div
                style={{
                  display: 'flex',
                  alignSelf: 'flex-start',
                  backgroundColor: '#FFFFFF',
                  border: '1px solid #202020',
                  color: '#202020',
                  padding: '8px 16px',
                  borderRadius: '0px',
                  fontSize: '13px',
                  fontWeight: 600,
                  letterSpacing: '1.5px',
                  fontFamily: 'sans-serif',
                }}
              >
                {ratingSummary}
              </div>
            ) : null}
          </div>

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-end',
              borderTop: '1px solid #E5E5E3',
              paddingTop: '18px',
            }}
          >
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
              }}
            >
              <span
                style={{
                  fontSize: '12px',
                  letterSpacing: '2.5px',
                  color: '#666666',
                  fontFamily: 'sans-serif',
                  fontWeight: 600,
                }}
              >
                GIÁ BÁN
              </span>
              <span
                style={{
                  fontSize: '42px',
                  color: '#111111',
                  fontWeight: 700,
                }}
              >
                {priceText}
              </span>
            </div>

            <div
              style={{
                display: 'flex',
                backgroundColor: '#1C2024',
                color: '#FFFFFF',
                padding: '13px 24px',
                borderRadius: '0px',
                fontSize: '14px',
                fontWeight: 600,
                letterSpacing: '1.5px',
                fontFamily: 'sans-serif',
              }}
            >
              MIỄN PHÍ SHIP* · THỬ ĐỒ 3D
            </div>
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            width: '40%',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <div
            style={{
              display: 'flex',
              width: '390px',
              height: '520px',
              borderRadius: '0px',
              overflow: 'hidden',
              border: '1px solid #E5E5E3',
              backgroundColor: '#F4F4F4',
            }}
          >
            {productPhoto ? (
              <img
                src={productPhoto}
                alt={productName}
                width={390}
                height={520}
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
                  backgroundColor: '#1C2024',
                  color: '#FFFFFF',
                  fontSize: '26px',
                  fontWeight: 700,
                }}
              >
                TryVibe Fashion Store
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
