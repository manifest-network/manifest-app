const isProduction = process.env.NODE_ENV === 'production';

const cspDirectives = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-eval' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "font-src 'self' data: https://fonts.googleapis.com https://fonts.gstatic.com",
  "frame-src 'self' https://*.web3auth.io https://api.openlogin.com https://*.toruswallet.io",
  "manifest-src 'self'",
  "media-src 'self'",
  "worker-src 'self' blob:",
  "img-src 'self' data: blob: https://*.liftedinit.tech https://*.liftedinit.app https://*.manifest.network https://*.walletconnect.com https://raw.githubusercontent.com https://*.web3auth.io https://s3.amazonaws.com/keybase_processed_uploads/",
  "connect-src 'self' wss: https://*.liftedinit.tech https://*.liftedinit.app https://*.manifest.network https://*.osmosis.zone https://*.walletconnect.org https://*.walletconnect.com https://*.web3auth.io https://api.openlogin.com https://*.toruswallet.io https://api.web3modal.org https://api.github.com https://keybase.io https://*.skip.build https://fonts.googleapis.com https://fonts.gstatic.com https://*.segment.io https://cdn.segment.com",
  ...(isProduction ? ['upgrade-insecure-requests'] : []),
];

const securityHeaders = [
  { key: 'Content-Security-Policy', value: `${cspDirectives.join('; ')};` },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  ...(isProduction
    ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
    : []),
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  poweredByHeader: false,
  transpilePackages: [
    '@cosmos-kit/web3auth',
    // Bundle this ESM dependency so Web3Auth and MetaMask's CommonJS utilities do not
    // race to load it through Node's import()/require() paths during prerendering.
    '@scure/base',
    'react-syntax-highlighter',
    'troika-three-text',
  ],
  reactStrictMode: true,
  eslint: {
    // Lint every directory that holds class names or colors, not just Next's default
    // (pages, components, lib), so the theme rules in .eslintrc.json apply everywhere.
    dirs: [
      'pages',
      'components',
      'lib',
      'hooks',
      'utils',
      'contexts',
      'config',
      'helpers',
      'schemas',
    ],
  },
  images: {
    // Use a custom loader to validate and block malicious patterns
    loader: 'custom',
    loaderFile: './lib/image-loader.ts',
    // No specific domain allowlist handled in the loader
    domains: [],
    remotePatterns: [],
    // Additional security settings
    dangerouslyAllowSVG: false,
    contentDispositionType: 'attachment',
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
  },
  async rewrites() {
    return [{ source: '/healthz', destination: '/api/healthz' }];
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: securityHeaders,
      },
      {
        // Runtime config written at container start (docker-entrypoint.mjs). Unlike the hashed
        // build assets its URL never changes, so browsers must revalidate it on every load.
        // `private` also keeps Cloudflare's Browser Cache TTL from replacing this with a long
        // max-age (it rewrote the default `public, max-age=0` to `max-age=14400`).
        source: '/env-config.js',
        headers: [{ key: 'Cache-Control', value: 'private, no-cache' }],
      },
      {
        // Runtime release marker written at container start (docker-entrypoint.mjs).
        source: '/release.json',
        headers: [{ key: 'Cache-Control', value: 'private, no-cache' }],
      },
    ];
  },
};

export default nextConfig;
