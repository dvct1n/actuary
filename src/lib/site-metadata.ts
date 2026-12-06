// Per-page <title>, description and Open Graph / Twitter tags. Server-only helpers (used by layout/page metadata).
import type { Metadata } from "next";

export const SITE_NAME = "Actuary";

/** Absolute base for metadata URLs: NEXT_PUBLIC_SITE_URL, else the Vercel production host, else localhost. */
export function metadataBase(): URL {
  const env = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (env) return new URL(env);
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (vercel) return new URL(`https://${vercel}`);
  return new URL(`http://localhost:${process.env.PORT ?? 3000}`);
}

/** Metadata for one page. The share image is /api/og/site, rendered with the page title. */
export function pageMetadata(title: string, description: string, path: string): Metadata {
  const image = { url: `/api/og/site?title=${encodeURIComponent(title)}`, width: 1200, height: 630, alt: `${SITE_NAME}: ${title}` };
  return {
    title,
    description,
    alternates: { canonical: path },
    openGraph: { type: "website", siteName: SITE_NAME, title: `${title} | ${SITE_NAME}`, description, url: path, images: [image] },
    twitter: { card: "summary_large_image", title: `${title} | ${SITE_NAME}`, description, images: [image.url] },
  };
}
