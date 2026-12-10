import type { NextConfig } from "next";
const config: NextConfig = { devIndicators: false, output: "standalone", outputFileTracingRoot: process.cwd() };
export default config;
