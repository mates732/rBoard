/**
 * Inicializace prázdné databáze: vytvoří jednoho superadmina z env.
 * Nikdy neběží, pokud admin už existuje. Heslo se nikdy neloguje.
 */
import { env } from "./config";
import { authPool } from "./db";
import { hashPassword } from "./password";

export async function bootstrapAdmin() {
  const { email, password, name } = env.bootstrapAdmin;
  const { rows } = await authPool.query<{ count: string }>(`SELECT count(*) FROM users WHERE role = 'admin'`);
  if (Number(rows[0]?.count ?? 0) > 0) return { created: false };

  if (!email || !password) {
    console.warn(
      "[bootstrap] databáze neobsahuje administrátora a RBOARD_ADMIN_EMAIL / RBOARD_ADMIN_PASSWORD nejsou nastavené – přihlášení nebude možné.",
    );
    return { created: false };
  }
  // Slovník výchozích/demo hesel, která se nesmí dostat do produkce.
  const forbidden = new Set([
    "Admin123!", "Klient123!", "zmente-me-alespon-10-znaku", "changeme", "admin", "heslo", "password",
  ]);
  if (forbidden.has(password) || /^zmente-me/i.test(password)) {
    throw new Error(
      "RBOARD_ADMIN_PASSWORD je výchozí/demo hodnota. Nastavte silné náhodné heslo (openssl rand -base64 24).",
    );
  }
  if (password.length < 12) {
    throw new Error("RBOARD_ADMIN_PASSWORD musí mít alespoň 12 znaků.");
  }
  if (env.isProduction && !/[@]/.test(email)) {
    throw new Error("RBOARD_ADMIN_EMAIL musí být platný e-mail.");
  }

  await authPool.query(
    `INSERT INTO users (email, password_hash, name, role, status) VALUES ($1,$2,$3,'admin','active')`,
    [email.toLowerCase(), await hashPassword(password), name],
  );
  // E-mail se loguje, heslo nikdy.
  console.log(`[bootstrap] vytvořen administrátorský účet ${email}`);
  if (env.isProduction) {
    console.log("[bootstrap] po prvním přihlášení odstraňte RBOARD_ADMIN_PASSWORD z .env");
  }
  return { created: true };
}
