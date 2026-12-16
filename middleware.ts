import { NextRequest, NextResponse } from 'next/server';

const CHAIN_TIER_ENV_KEY = 'NEXT_PUBLIC_CHAIN_TIER';
export const NOINDEX_HEADER_VALUE = 'noindex, nofollow, nosnippet, noarchive';

export function shouldNoIndex(chainTier: string | undefined, host: string | null): boolean {
  if (chainTier?.trim() !== 'mainnet') {
    return true;
  }
  if (!host) {
    return false;
  }
  const hostname = host.split(',')[0].trim().split(':')[0].toLowerCase();
  return hostname === 'manifest0.net' || hostname.endsWith('.manifest0.net');
}

export function middleware(request: NextRequest) {
  const response = NextResponse.next();
  // Read dynamically so Next.js does not inline an empty build-time value into the generic image.
  const chainTier = process.env[CHAIN_TIER_ENV_KEY];
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');

  if (shouldNoIndex(chainTier, host)) {
    response.headers.set('X-Robots-Tag', NOINDEX_HEADER_VALUE);
  }

  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
