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
  // Les pages ne doivent jamais être gardées en cache par le navigateur ou un proxy :
  // chaque mise en ligne doit être visible immédiatement (les fichiers /_next/static
  // ont des noms uniques par version et restent, eux, en cache longue durée).
  async headers() {
    return [
      {
        source: "/((?!_next/static|_next/image|favicon).*)",
        headers: [{ key: "Cache-Control", value: "no-store, must-revalidate" }],
      },
    ];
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
