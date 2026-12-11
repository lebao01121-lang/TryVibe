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
    : 'Lookbook & Cảm hứng | TryVibe Fashion Store';
  const description =
    article?.seoDescription ||
    article?.summary ||
    'Khám phá Lookbook mua sắm tại chỗ và cẩm nang phong cách Quiet Luxury tại TryVibe Fashion Store.';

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
        <div className="mx-auto max-w-xl px-6 py-20 text-center">
          <div className="rounded-3xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-10">
            <p className="atelier-eyebrow text-[#8A672C]">
              TryVibe Editorial
            </p>
            <h1 className="font-editorial mt-2 text-4xl font-light text-[#1C1410]">
              Bài viết hiện không còn khả dụng
            </h1>
            <p className="mt-3 text-sm text-[#7A6A5B]">
              Ấn phẩm &ldquo;{slug}&rdquo; đã khép lại hoặc chưa được xuất bản.
              Mời bạn khám phá các bài Lookbook mới nhất tại TryVibe!
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Link
                href="/cam-hung"
                className="rounded-full bg-[#1C1410] px-6 py-3 text-xs uppercase tracking-[0.18em] text-[#EBCF8F]"
              >
                Xem Lookbook &amp; Cảm hứng
              </Link>
              <Link
                href="/bo-suu-tap"
                className="rounded-full border border-[#8A672C] px-6 py-3 text-xs uppercase tracking-[0.18em] text-[#8A672C]"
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
    { name: 'Lookbook & Cảm hứng', path: '/cam-hung' },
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
