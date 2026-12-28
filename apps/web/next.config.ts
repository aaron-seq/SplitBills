import type { NextConfig } from "next";

const config: NextConfig = {
  reactStrictMode: true,
  typedRoutes: true,
  // @splitbills/core ships raw TypeScript, so Next has to transpile it.
  transpilePackages: ["@splitbills/core"],
};

export default config;
