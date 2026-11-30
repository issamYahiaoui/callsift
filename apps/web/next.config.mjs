/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "export",              // emits static assets the Worker serves from public/
  distDir: ".next",
  images: { unoptimized: true }, // no Image Optimization server in an export
  reactStrictMode: true,
  transpilePackages: ["@callsift/core"],
};

export default nextConfig;
