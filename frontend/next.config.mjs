/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Consolidate the Next.js router root under frontend/src so that
  // top-level app/ and pages/ directories are not silently preferred.
  // See issue #406.
  experimental: {
    // Ensure only src/app is treated as the App Router root.
    appDir: true,
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '**',
      },
    ],
  },
};

export default nextConfig;
