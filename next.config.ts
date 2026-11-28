import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Phone videos are routinely 30-200 MB. Next's internal proxy caps request
  // bodies at 10MB by default (proxyClientMaxBodySize), which is why the media
  // upload returned "No upload received" for anything larger.
  experimental: {
    serverActions: { bodySizeLimit: "500mb" },
    // Next's internal proxy caps request bodies at 10MB by default, which is
    // why the media upload returned "No upload received" for anything larger.
    proxyClientMaxBodySize: "500mb",
  },
};

export default nextConfig;
