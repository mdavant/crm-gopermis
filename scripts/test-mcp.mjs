// Base MariaDB jetable, dialecte des migrations MySQL existantes du CRM.
// Ne lit et ne modifie jamais la base configurée du CRM.
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import mysql from "mysql2/promise";

const exec = promisify(execFile);
const name = `gopermis-mcp-test-${randomUUID().slice(0, 8)}`;
const password = randomBytes(32).toString("hex");
const dockerEnv = { ...process.env, MYSQL_ROOT_PASSWORD: randomBytes(32).toString("hex"), MYSQL_PASSWORD: password };
for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"]) delete dockerEnv[key];
const docker = (...args) => exec("docker", ["--host=unix:///var/run/docker.sock", ...args], { env: dockerEnv, maxBuffer: 8 * 1024 * 1024 });
let started = false;
try {
  console.log("Création de la base MariaDB 11.4 jetable pour les tests MCP…");
  await docker("run", "--detach", "--name", name, "--publish", "127.0.0.1::3306", "--tmpfs", "/var/lib/mysql",
    "-e", "MYSQL_ROOT_PASSWORD", "-e", "MYSQL_PASSWORD", "-e", "MYSQL_USER=mcp_test", "-e", "MYSQL_DATABASE=mcp_test", "mariadb:11.4");
  started = true;
  const { stdout } = await docker("port", name, "3306/tcp");
  const port = stdout.trim().split(":").at(-1);
  let ready = false;
  for (let i = 0; i < 120; i++) {
    try {
      const conn = await mysql.createConnection({ host: "127.0.0.1", port: Number(port), database: "mcp_test", user: "mcp_test", password });
      await conn.end();
      ready = true;
      break;
    } catch { await delay(500); }
  }
  if (!ready) throw new Error("La base MySQL jetable n'est pas prête.");
  const child = spawn(process.execPath, ["--import", "tsx", "--test", "tests/mcp.http.mjs"], {
    stdio: "inherit",
    env: { ...process.env, DB_HOST: "127.0.0.1", DB_PORT: port, DB_NAME: "mcp_test", DB_USER: "mcp_test", DB_PASSWORD: password,
      DATABASE_MODE: "mysql", MYSQL_AUTO_MIGRATE: "1", BOOTSTRAP_EMAIL: "", BOOTSTRAP_IDENTIFIER: "", BOOTSTRAP_PASSWORD: "", BOOTSTRAP_RESET: "",
      MCP_TEST_DISPOSABLE: "1", NEXT_TELEMETRY_DISABLED: "1" },
  });
  process.exitCode = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
} finally {
  if (started) await docker("rm", "--force", name);
}
