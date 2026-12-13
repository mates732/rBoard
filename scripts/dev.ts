/**
 * Vývojový launcher.
 * Produkční build (s API) servíruje jeden proces. Ve vývoji ale chceme HMR,
 * takže Vite a API běží zvlášť a Vite proxuje /api na API port.
 * PORT (od preview) patří Vitu; API dostane PORT+1.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";

const root = new URL("..", import.meta.url).pathname;
const webPort = Number(process.env.PORT ?? 3000);
const apiPort = Number(process.env.RBOARD_API_PORT ?? webPort + 1);

function run(cmd: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<number>((resolve) => {
    const child = spawn(cmd, args, { cwd: root, stdio: "inherit", env: { ...process.env, ...env } });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function free(port: number) {
  return new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "0.0.0.0");
  });
}

const pgOk = await run("bash", ["-c", "/usr/lib/postgresql/15/bin/pg_isready -h /tmp/rboard-pg -p 5433 -q"], {});
if (pgOk !== 0 || !existsSync(`${process.env.HOME}/.cache/rboard-pg/PG_VERSION`)) {
  const code = await run("bash", ["scripts/db.sh"]);
  if (code !== 0) process.exit(code);
}

if (!(await free(apiPort))) {
  console.error(`API port ${apiPort} je obsazený. Ukončete starý proces nebo nastavte RBOARD_API_PORT.`);
  process.exit(1);
}

const children: ReturnType<typeof spawn>[] = [];
let stopping = false;
function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => process.exit(code), 500);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

const api = spawn("bun", ["--watch", "server/start.ts"], {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    PORT: String(apiPort),
    NODE_ENV: process.env.NODE_ENV ?? "development",
    RBOARD_RUN_MIGRATIONS: "true",
    RBOARD_SEED_DEMO: process.env.RBOARD_SEED_DEMO ?? "true",
    RBOARD_COOKIE_SECURE: "false",
    RBOARD_PUBLIC_URL: process.env.RBOARD_PUBLIC_URL ?? `http://localhost:${webPort}`,
  },
});
children.push(api);

const web = spawn("vp", ["dev", "--port", String(webPort), "--host", "0.0.0.0", "--strictPort"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, RBOARD_API_PORT: String(apiPort) },
});
children.push(web);

web.on("close", (code) => shutdown(code ?? 0));
api.on("close", (code) => {
  if (code && code !== 0 && !stopping) {
    console.error(`API proces skončil s kódem ${code}`);
    shutdown(code);
  }
});
