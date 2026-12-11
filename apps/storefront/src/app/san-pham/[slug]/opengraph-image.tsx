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
  let fabricLine = 'Lụa tơ tằm Bảo Lộc · Linen hữu cơ cao cấp';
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
      ratingSummary = `★ ${composite.fitStats.averageRating.toFixed(1)} · ${composite.fitStats.totalReviews} ĐÁNH GIÁ ĐỘ VỪA`;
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
          backgroundColor: '#FBF7EF',
          color: '#1C1410',
          padding: '42px 48px',
          border: '12px solid #B08A4A',
          fontFamily: 'serif',
        }}
      >
        {/* Left: Product Editorial Details */}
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
              borderBottom: '2px solid rgba(176, 138, 74, 0.35)',
              paddingBottom: '16px',
            }}
          >
            <span
              style={{
                fontSize: '16px',
                letterSpacing: '5px',
                color: '#8A672C',
                fontFamily: 'sans-serif',
                fontWeight: 600,
              }}
            >
              {categoryText}
            </span>
            <span
              style={{
                fontSize: '18px',
                color: '#1C1410',
                letterSpacing: '2px',
              }}
            >
              TryVibe · Fashion Store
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
                fontSize: '54px',
                lineHeight: 1.08,
                color: '#1C1410',
                fontWeight: 500,
                display: 'flex',
              }}
            >
              {productName}
            </div>
            <div
              style={{
                fontSize: '22px',
                color: '#5C4B41',
                fontFamily: 'sans-serif',
                lineHeight: 1.38,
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
                  backgroundColor: '#F4EBDA',
                  border: '1px solid #B08A4A',
                  color: '#8A672C',
                  padding: '8px 18px',
                  borderRadius: '999px',
                  fontSize: '15px',
                  letterSpacing: '2px',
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
              borderTop: '2px solid rgba(176, 138, 74, 0.35)',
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
                  fontSize: '14px',
                  letterSpacing: '4px',
                  color: '#8A672C',
                  fontFamily: 'sans-serif',
                }}
              >
                GIÁ NIÊM YẾT
              </span>
              <span
                style={{
                  fontSize: '42px',
                  color: '#8A672C',
                  fontWeight: 600,
                }}
              >
                {priceText}
              </span>
            </div>

            <div
              style={{
                display: 'flex',
                backgroundColor: '#1C1410',
                color: '#EBCF8F',
                padding: '12px 22px',
                borderRadius: '999px',
                fontSize: '14px',
                letterSpacing: '2.5px',
                fontFamily: 'sans-serif',
              }}
            >
              SẴN SIZE · THỬ ĐỒ AI
            </div>
          </div>
        </div>

        {/* Right: Framed Product / Lookbook Photograph */}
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
              borderRadius: '24px',
              overflow: 'hidden',
              border: '3px solid #B08A4A',
              backgroundColor: '#1C1410',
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
                  color: '#EBCF8F',
                  fontSize: '26px',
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
