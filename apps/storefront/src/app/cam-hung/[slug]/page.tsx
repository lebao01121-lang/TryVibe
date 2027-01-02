import type { Metadata } from 'next';
import Link from 'next/link';
import { EditorialDetailClient } from '@/components/EditorialDetailClient';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  fetchStorefrontEditorialBySlug,
  fetchStorefrontProducts,
  getSiteBaseUrl,
} from '@/lib/bootstrap';
import {
  buildBreadcrumbListJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';

export const dynamic = 'force-dynamic';

interface EditorialSlugPageProps {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({
  params,
}: EditorialSlugPageProps): Promise<Metadata> {
  const { slug } = await params;
  const article = await fetchStorefrontEditorialBySlug(slug);
  const siteUrl = getSiteBaseUrl();
  const canonical = `${siteUrl}/cam-hung/${encodeURIComponent(slug)}`;

  const title = article
    ? `${article.seoTitle || article.title} | TryVibe Fashion Store`
    : 'Mặc Sao Cho Đúng Gu · Cẩm Nang Phối Đồ | TryVibe Fashion Store';
  const description =
    article?.seoDescription ||
    article?.summary ||
    'Khám phá cẩm nang phối đồ, phân tích chất liệu và lookbook mua sắm tại chỗ tại TryVibe Fashion Store.';

  return {
    title,
    description,
    alternates: { canonical },
    openGraph: {
      title,
      description,
      url: canonical,
      type: 'article',
      locale: 'vi_VN',
      siteName: 'TryVibe Fashion Store',
      ...(article?.coverImageUrl ? { images: [article.coverImageUrl] } : {}),
    },
  };
}

export default async function EditorialDetailPage({
  params,
}: EditorialSlugPageProps) {
  const { slug } = await params;

  const [articleRes, productsRes] = await Promise.allSettled([
    fetchStorefrontEditorialBySlug(slug),
    fetchStorefrontProducts({ limit: 48 }),
  ]);

  const article =
    articleRes.status === 'fulfilled' ? articleRes.value : null;
  const catalogProducts =
    productsRes.status === 'fulfilled' ? productsRes.value.products : [];

  if (!article) {
    return (
      <InnerPageFrame>
        <div className="mx-auto max-w-xl bg-[#FFFFFF] px-6 py-20 text-center">
          <div className="rounded-2xl border border-[#E5E5E3] bg-[#F6F6F5] p-10">
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
              Mặc Sao Cho Đúng Gu · TryVibe
            </p>
            <h1 className="mt-2 text-3xl font-semibold tracking-tight text-[#111111]">
              Bài viết hiện không còn khả dụng
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-[#666660]">
              Cẩm nang &ldquo;{slug}&rdquo; đã khép lại hoặc chưa được xuất bản.
              Mời bạn khám phá các bài phối đồ &amp; chất liệu mới nhất tại TryVibe.
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Link
                href="/cam-hung"
                className="rounded-full bg-[#111111] px-6 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-[#FFFFFF] transition-colors hover:bg-[#2A2A28]"
              >
                Xem Mặc Sao Cho Đúng Gu
              </Link>
              <Link
                href="/bo-suu-tap"
                className="rounded-full border border-[#111111] bg-[#FFFFFF] px-6 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-[#111111] transition-colors hover:bg-[#111111] hover:text-[#FFFFFF]"
              >
                Về Bộ sưu tập
              </Link>
            </div>
          </div>
        </div>
      </InnerPageFrame>
    );
  }

  const siteUrl = getSiteBaseUrl();
  const breadcrumbLd = buildBreadcrumbListJsonLd(siteUrl, [
    { name: 'Trang chủ', path: '/' },
    { name: 'Mặc Sao Cho Đúng Gu', path: '/cam-hung' },
    {
      name: article.title,
      path: `/cam-hung/${encodeURIComponent(article.slug)}`,
    },
  ]);

  const articleLd = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: article.title,
    description: article.summary || undefined,
    image: article.coverImageUrl || undefined,
    datePublished: article.publishedAt || article.createdAt,
    dateModified: article.updatedAt,
    publisher: {
      '@type': 'Organization',
      name: 'TryVibe Fashion Store',
      url: siteUrl,
    },
    mainEntityOfPage: `${siteUrl}/cam-hung/${encodeURIComponent(article.slug)}`,
  };

  return (
    <InnerPageFrame>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeSafeJsonLd([breadcrumbLd, articleLd]),
        }}
      />
      <EditorialDetailClient
        article={article}
        catalogProducts={catalogProducts}
      />
    </InnerPageFrame>
  );
}
