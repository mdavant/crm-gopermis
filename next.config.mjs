/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  async headers() {
    return [{
      source: "/mcp/authorize",
      headers: [
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'; form-action 'self'" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "no-referrer" },
      ],
    }];
  },
  // Les migrations SQL sont lues à l'exécution : les inclure dans la sortie
  // standalone publiée (Hostinger lance directement .next/standalone).
  outputFileTracingIncludes: {
    "/**": ["./db/**/*", "./assets/documents/**/*"],
  },
  serverExternalPackages: [
    "@electric-sql/pglite",
    "@electric-sql/pglite-socket",
    "pg",
    "mysql2",
    "bcryptjs",
  ],
};

export default nextConfig;
