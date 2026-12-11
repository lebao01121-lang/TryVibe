function detectRasterImageMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' | null {
  if (bytes.length < 4) return null;
  // PNG: 89 50 4E 47
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

async function fetchRemoteRasterDataUri(url: string): Promise<string | null> {
  if (!/^https?:\/\//i.test(url)) {
    return null;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const arrayBuffer = await res.arrayBuffer();
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > 4 * 1024 * 1024) {
      return null;
    }
    const bytes = new Uint8Array(arrayBuffer);
    const mime = detectRasterImageMime(bytes);
    if (!mime) return null;
    return `data:${mime};base64,${Buffer.from(arrayBuffer).toString('base64')}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Loads a Satori-safe (PNG/JPEG) data URI for Next.js `ImageResponse` from a
 * live product/lookbook/campaign image URL. Returns `null` when unavailable so
 * OG routes render a clean Quiet Luxury typographic panel instead of demo imagery.
 */
export async function loadSafeOgImageDataUri(
  remoteUrl: string | null | undefined,
): Promise<string | null> {
  if (!remoteUrl) {
    return null;
  }
  return fetchRemoteRasterDataUri(remoteUrl);
}
