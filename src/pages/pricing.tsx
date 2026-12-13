import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, Info, Lock } from "lucide-react";
import { api, czk2, num, useApi } from "../api";
import { Card, Empty, PageHead, Toast } from "../components/ui";
import { Switch } from "../components/budget";

/**
 * Globální sazebník a výchozí rozpočet pro nové klienty.
 *
 * Dvě věci, které se v UI snadno pletou – proto jsou i vizuálně oddělené:
 *   * výchozí hodnoty = co dostane nový klient při založení,
 *   * existující klienti = mají svoje ceny zkopírované při vzniku.
 *
 * Změna tady proto nikdy nepřepíše cenu dohodnutou s existujícím klientem.
 * Uživatel to musí vidět dřív, než klikne na Uložit.
 */
const RATE_SERVICES = ["vapi", "sms", "whatsapp", "email", "other"] as const;
const RATE_LABELS: Record<string, { label: string; unit: string }> = {
  vapi: { label: "Vapi hovor", unit: "min" },
  sms: { label: "SMS", unit: "zpráva" },
  whatsapp: { label: "WhatsApp", unit: "zpráva" },
  email: { label: "E-mail", unit: "e-mail" },
  other: { label: "Ostatní", unit: "jednotka" },
};

type DefaultsResponse = {
  defaults: { monthlyBudgetCzk: number; postBudgetEnabled: boolean; source: string };
  rates: { service: string; unit: string; rateCzk: number; isDefault: boolean }[];
};

export function AdminPricing() {
  const { data, loading, error, reload } = useApi<DefaultsResponse>("/admin/budget-defaults");
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [budget, setBudget] = useState(0);
  const [postEnabled, setPostEnabled] = useState(false);
  const [rates, setRates] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState(false);

  // Načtení nesmí přepsat rozepsanou změnu.
  useEffect(() => {
    if (!data || touched) return;
    setBudget(data.defaults.monthlyBudgetCzk);
    setPostEnabled(data.defaults.postBudgetEnabled);
    setRates(Object.fromEntries(data.rates.map((rate) => [rate.service, String(rate.rateCzk)])));
  }, [data, touched]);

  const parsedRates = useMemo(() => {
    const result: Record<string, number> = {};
    for (const service of RATE_SERVICES) {
      const raw = rates[service];
      const value = raw === undefined || raw === "" ? 0 : Number(raw);
      result[service] = value;
    }
    return result;
  }, [rates]);

  const invalidRate = RATE_SERVICES.find((service) => {
    const value = parsedRates[service];
    return !Number.isFinite(value) || value < 0 || value > 10_000;
  });
  const valid =
    !invalidRate &&
    Number.isFinite(budget) &&
    budget >= 0 &&
    budget <= 10_000_000 &&
    /^\d+(\.\d{1,2})?$/.test(String(budget));

  async function save() {
    setTouched(true);
    if (!valid) {
      setFormError(
        invalidRate
          ? `Sazba pro ${RATE_LABELS[invalidRate].label} musí být 0–10 000 Kč.`
          : "Výchozí rozpočet musí být 0–10 000 000 Kč s nejvýše dvěma desetinnými místy.",
      );
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      // Dvě volání: rozpočet a sazby jsou oddělená nastavení. Kdyby jedno
      // selhalo, druhé zůstane uložené – proto výsledek hlásíme poctivě.
      await api("/admin/budget-defaults", {
        method: "PATCH",
        body: JSON.stringify({ monthly_budget_czk: budget, post_budget_enabled: postEnabled }),
      });
      await api("/admin/budget-rates", {
        method: "PATCH",
        body: JSON.stringify({
          rates: RATE_SERVICES.map((service) => ({ service, rate_czk: parsedRates[service] })),
        }),
      });
      setToast("Výchozí sazebník uložen. Existujícím klientům se ceny nezměnily.");
      setTouched(false);
      void reload();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Uložení se nezdařilo.");
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <div className="skeleton" style={{ height: 260 }} />;
  if (error || !data) return <Card title="Sazebník"><Empty>{error ?? "Nastavení se nepodařilo načíst."}</Empty></Card>;

  const isFallback = data.defaults.source !== "database";

  return (
    <div className="stack">
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="Globální sazebník"
        lead="Výchozí ceny a rozpočet pro nové klienty. Rozhodnutí o ceně jednoho klienta patří do jeho detailu."
        actions={
          <div className="row" style={{ gap: 8 }}>
            {touched && <button className="btn" onClick={() => { setTouched(false); void reload(); }} disabled={busy}>Zahodit</button>}
            <button className="btn primary" onClick={save} disabled={busy}>
              {busy ? "Ukládám…" : "Uložit výchozí nastavení"}
            </button>
          </div>
        }
      />

      {formError && <div className="error-box">{formError}</div>}

      {isFallback && (
        <div className="notice" style={{ display: "flex", gap: 8, alignItems: "flex-start", margin: 0 }}>
          <Info size={15} style={{ flex: "none", marginTop: 2 }} />
          <span>
            V databázi není uložené žádné výchozí nastavení, proto se používají neutrální hodnoty
            (bez limitu, pokračování vypnuté). Po uložení se začnou používat pro nové klienty.
          </span>
        </div>
      )}

      <div className="grid grid-main">
        <Card title="Výchozí měsíční rozpočet" subtitle="Co dostane nový klient, pokud administrátor nezadá jinak">
          <div className="stack">
            <div className="field">
              <label htmlFor="default-budget">Výchozí rozpočet (Kč / měsíc)</label>
              <input
                id="default-budget"
                className="input"
                type="number"
                min={0}
                max={10_000_000}
                step="0.01"
                value={budget}
                onChange={(e) => { setTouched(true); setBudget(Number(e.target.value)); }}
                style={{ width: 190 }}
              />
              <span className="hint">
                {budget > 0 ? `Nový klient začne s ${czk2(budget)} měsíčně.` : "0 = bez limitu."}
              </span>
            </div>
            <Switch
              checked={postEnabled}
              onChange={(next) => { setTouched(true); setPostEnabled(next); }}
              label="Nový klient pokračuje po vyčerpání rozpočtu"
              hint={
                postEnabled
                  ? "Spotřeba nad rozpočet se účtuje podle sazebníku a vede se odděleně."
                  : "Po dosažení rozpočtu se asistent pozastaví a další spotřeba se odmítne."
              }
            />
            <p className="notice" style={{ margin: 0 }}>
              Tohle je jen startovní hodnota. Už založeným klientům se rozpočet touto změnou nemění.
            </p>
          </div>
        </Card>

        <Card title="Výchozí sazby nad rozpočet" subtitle="Cena za jednotku, pokud klient nemá vlastní">
          <div className="stack">
            <div className="form-grid">
              {RATE_SERVICES.map((service) => (
                <div className="field" key={service}>
                  <label>
                    {RATE_LABELS[service].label}
                    <span className="hint"> (Kč / {RATE_LABELS[service].unit})</span>
                  </label>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    max={10_000}
                    step="0.01"
                    value={rates[service] ?? ""}
                    onChange={(e) => { setTouched(true); setRates((prev) => ({ ...prev, [service]: e.target.value })); }}
                  />
                  <span className="hint">
                    Nový klient převezme {num(parsedRates[service], 2)} Kč.
                  </span>
                </div>
              ))}
            </div>
          </div>
        </Card>
      </div>

      <Card title="Co se změnou sazebníku stane" subtitle="Aby bylo jasné, koho se změna týká">
        <div className="stack" style={{ gap: 12 }}>
          <div className="row" style={{ gap: 10, alignItems: "flex-start" }}>
            <CheckCircle2 size={16} style={{ color: "var(--accent)", flex: "none", marginTop: 2 }} />
            <div>
              <div style={{ fontWeight: 560 }}>Noví klienti převezmou tyto sazby</div>
              <div className="cell-sub">Při založení se zkopírují do klienta, takže má cenu zamčenou od začátku.</div>
            </div>
          </div>
          <div className="row" style={{ gap: 10, alignItems: "flex-start" }}>
            <Lock size={16} style={{ color: "var(--warn)", flex: "none", marginTop: 2 }} />
            <div>
              <div style={{ fontWeight: 560 }}>Existující klienti si nechají svoje ceny</div>
              <div className="cell-sub">
                Jejich sazby zůstávají beze změny, i když tady hodnoty upravíte. Vlastní přepis zrušíte jen
                v detailu klienta.
              </div>
            </div>
          </div>
          <div className="cell-sub">
            Potřebujete zkontrolovat, kdo má vlastní cenu? Otevřete{" "}
            <Link className="table-link" to="/admin/klienti">Klienty</Link> a v detailu záložku Rozpočet.
          </div>
        </div>
      </Card>
    </div>
  );
}
