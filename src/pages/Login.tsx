import { useEffect, useState, type FormEvent } from "react";
import { ShieldCheck, Sparkles } from "lucide-react";
import { api, type Me } from "../api";

type DemoAccount = { email: string; role: string; company_name: string | null };

export default function Login({ onLogin }: { onLogin: (user: Me) => void }) {
  // V produkci formulář nikdy nepředvyplňujeme demo údaji.
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [accounts, setAccounts] = useState<DemoAccount[]>([]);

  useEffect(() => {
    api<{ accounts: DemoAccount[] }>("/demo-accounts")
      .then((data) => setAccounts(data.accounts))
      .catch(() => setAccounts([]));
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ user: Me }>("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      });
      onLogin(result.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Přihlášení se nezdařilo.");
    } finally {
      setBusy(false);
    }
  }

  function fillAccount(account: DemoAccount) {
    setEmail(account.email);
    // Heslo se needituje z API. Demo účty existují jen ve vývoji, kde tato
    // zkratka šetří čas; v produkci je seznam prázdný a heslo se nevyplňuje.
    setPassword(account.role === "admin" ? "Admin123!" : "Klient123!");
    setError(null);
  }

  return (
    <div className="login-wrap">
      <div className="login-panel">
        <div className="login-card">
          <div className="brand" style={{ padding: 0, marginBottom: 26, color: "var(--ink)" }}>
            <div className="brand-mark">r</div>
            <div>
              <div className="brand-name" style={{ color: "var(--ink)" }}>rBoard</div>
              <div className="brand-sub" style={{ color: "var(--muted)" }}>recepce.tech</div>
            </div>
          </div>
          <h1>Přihlaste se</h1>
          <p className="lead">Provozní centrum pro správu virtuálních asistentů, spotřeby a fakturace.</p>

          {error && <div className="error-box">{error}</div>}

          <form onSubmit={submit} className="stack" style={{ gap: 14 }}>
            <div className="field">
              <label htmlFor="email">E-mail</label>
              <input
                id="email"
                className="input"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="password">Heslo</label>
              <input
                id="password"
                className="input"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
              />
            </div>
            <button className="btn primary" type="submit" disabled={busy} style={{ height: 38 }}>
              {busy ? "Přihlašuji…" : "Přihlásit se"}
            </button>
          </form>

          {accounts.length > 0 && (
          <div className="demo-list">
            <div className="row" style={{ fontSize: 12, color: "var(--muted)", gap: 6 }}>
              <Sparkles style={{ width: 13, height: 13 }} /> Demo účty (Fáze 1)
            </div>
            {accounts.map((account) => (
              <div key={account.email} className="demo-row">
                <span>
                  {account.role === "admin" ? "Superadmin" : account.company_name}
                  <span style={{ color: "var(--muted)" }}> · {account.email}</span>
                </span>
                <button type="button" onClick={() => fillAccount(account)}>
                  Vyplnit
                </button>
              </div>
            ))}
          </div>
          )}
        </div>
      </div>

      <aside className="login-aside">
        <div className="row" style={{ gap: 8, color: "rgba(245,245,247,0.5)", fontSize: 12.5 }}>
          <ShieldCheck style={{ width: 15, height: 15 }} /> Zabezpečený provoz · oddělení tenantů
        </div>
        <div style={{ position: "relative", zIndex: 1 }}>
          <h2>Jeden přehled pro celý provoz recepce.tech.</h2>
          <p>
            Klienti, virtuální asistenti, spotřeba, limity a fakturace. Bez přepínání mezi nástroji.
          </p>
          <div className="aside-stats">
            <div>
              <strong>6</strong>
              <span>klientských účtů</span>
            </div>
            <div>
              <strong>11</strong>
              <span>virtuálních asistentů</span>
            </div>
            <div>
              <strong>100 %</strong>
              <span>auditovaných změn</span>
            </div>
            <div>
              <strong>RLS</strong>
              <span>izolace dat na úrovni DB</span>
            </div>
          </div>
        </div>
        <p style={{ fontSize: 11.5, color: "rgba(245,245,247,0.45)", margin: 0, zIndex: 1 }}>
          Fáze 1 – Core Skeleton. Data jsou ukázková a v rozhraní označená jako demo.
        </p>
      </aside>
    </div>
  );
}
