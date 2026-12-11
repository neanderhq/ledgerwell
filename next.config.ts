import type { NextConfig } from "next";
const config: NextConfig = {
  devIndicators: false,
  output: "standalone",
  outputFileTracingRoot: process.cwd(),
  async headers() {
    return [{ source: "/", headers: [{ key: "Referrer-Policy", value: "no-referrer" }] }];
  },
};
export default config;
