/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  webpack: (config) => {
    // Optional peer deps of wallet SDKs that are not needed in the browser bundle.
    config.externals.push("pino-pretty", "lokijs", "encoding");
    config.resolve.fallback = { ...config.resolve.fallback, "@react-native-async-storage/async-storage": false };
    // Optional x402 payment modules of the Coinbase SDK (pulled in by @wagmi/connectors) are never used here.
    for (const mod of ["@x402/core/client", "@x402/evm", "@x402/evm/exact/client", "@x402/evm/upto/client", "@x402/svm/exact/client"]) {
      config.resolve.alias[mod] = false;
    }
    return config;
  },
};

export default nextConfig;
