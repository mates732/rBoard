import { useEffect, useState, type ReactNode } from "react";
import { api, czk2, num, useApi, type Assistant, type ClientRow } from "../api";
import { Card, Empty, ErrorState, Kpi, PageHead, Toast } from "../components/ui";

type ComponentRow = {
  id: string; code: string; name: string; provider: string; currency: string;
  pricingUnit: string; unitCost: number; fixedCost: number; fixedInterval: string;
  minCharge: number; minMonthlyCommitment: number; status: string; version: number;
};
type FxRow = {
  id: string; base_currency: string; quote_currency: string; rate: number;
  source: string; effective_from: string; note: string;
};
type ProviderProfileRow = {
  id: string; provider: string; name: string; currency: string; status: string;
  version: number; component_count: number;
};
type AssistantProfileRow = {
  id: string; assistant_id: string; assistant_name: string; client_name: string;
  allocation_method: string; status: string; version: number; line_count: number;
};
type AssistantProfileDetail = {
  profile: { id: string; assistant_id: string; status: string; version: number; allocation_method: string };
  lines: { component_id: string; enabled: boolean; quantity_assumption: string | null }[];
};
type TariffRow = {
  id: string; code: string; name: string; commercial_model: string; currency: string;
  status: string; monthlyFee: number; setupFee: number; included_assistants: number;
  extraAssistantFee: number; version: number; activeAgreements: number;
};
type AgreementRow = {
  id: string; client_id: string; company_name: string; tariff_id: string; tariff_name: string;
  tariff_version: number; status: string; effective_from: string; discount_percent: string;
};
type FinancialRow = {
  client_id?: string; company_name?: string; tariff_id?: string | null; tariff_name?: string;
  revenue: string; cost: string; revenueCzk: number; costCzk: number; grossCzk: number;
  marginPercent: number | null; events: number;
};
type FinancialSummary = {
  summary: {
    revenueCzk: number; estimatedCostCzk: number; actualCostCzk: number; costUsedCzk: number;
    grossContributionCzk: number; grossMarginPercent: number | null; events: number;
    eventsWithActualCost: number; eventsWithoutCost: number; activeClients: number;
    activeAssistants: number; avgRevenuePerClientCzk: number | null; avgCostPerAssistantCzk: number | null;
  };
  byClient: FinancialRow[];
  byTariff: FinancialRow[];
  unprofitableClients: FinancialRow[];
};
type ScenarioRow = { id: string; name: string; inputs: Record<string, unknown>; updated_at: string };
type ProviderCostRow = {
  id: string; usage_event_id: string; external_id: string; company_name: string; provider: string;
  estimated_czk: string | null; actual_amount: string | null; actual_currency: string | null;
  actual_czk: string | null; fx_rate: string | null; status: string; updated_at: string;
};
type AdjustmentRow = {
  id: string; client_id: string; kind: string; amount_czk: string; reason: string; created_at: string;
};
type CalcResult = {
  profile: {
    lines: { code: string; included: boolean; quantity: string; variableCzkCents: number; fixedMonthlyCzkCents: number; monthlyCzkCents: number }[];
    variableCzkCents: number; fixedMonthlyCzkCents: number; allocatedCzkCents: number;
    totalMonthlyCzkCents: number; oneTimeCzkCents: number; errors: string[];
  };
  tariff: { totalCzkCents: number } | null;
  revenueCents: number | null;
  grossCents: number | null;
  grossMarginPercent: number | null;
  strategy: {
    costPlusPriceCents: number | null; targetMarginPriceCents: number | null;
    chosenPriceCents: number | null; chosenMarginPercent: number | null;
    breakEvenPriceCents: number | null; breakEvenUnits?: number | null;
  };
  breakEvenUnits: number | null;
};

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
    </div>
  );
}

function SectionError({ message, onRetry }: { message: string | null; onRetry: () => void }) {
  if (!message) return null;
  return (
    <div className="alert warn" role="status">
      <div className="alert-body">
        {message}{" "}
        <button className="btn ghost sm" onClick={onRetry}>Zkusit znovu</button>
      </div>
    </div>
  );
}

const money = (cents: number | null | undefined) => (cents === null || cents === undefined ? "—" : czk2(cents / 100));
const pct = (value: number | null | undefined) => (value === null || value === undefined ? "—" : `${num(value, 1)} %`);

export function AdminPricingEngine() {
  const [toast, setToast] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const financial = useApi<FinancialSummary>("/admin/pricing/financial-summary");
  const components = useApi<{ components: ComponentRow[] }>("/admin/pricing/components");
  const fxRates = useApi<{ rates: FxRow[] }>("/admin/pricing/fx-rates");
  const providerProfiles = useApi<{ profiles: ProviderProfileRow[] }>("/admin/pricing/provider-profiles");
  const assistantProfiles = useApi<{ profiles: AssistantProfileRow[] }>("/admin/pricing/assistant-profiles");
  const tariffs = useApi<{ tariffs: TariffRow[] }>("/admin/pricing/tariffs");
  const agreements = useApi<{ agreements: AgreementRow[] }>("/admin/pricing/agreements");
  const scenarios = useApi<{ scenarios: ScenarioRow[] }>("/admin/pricing/scenarios");
  const providerCosts = useApi<{ records: ProviderCostRow[] }>("/admin/pricing/provider-costs");
  const adjustments = useApi<{ adjustments: AdjustmentRow[] }>("/admin/pricing/adjustments");
  const clients = useApi<{ clients: ClientRow[] }>("/admin/clients");
  const assistants = useApi<{ assistants: Assistant[] }>("/admin/assistants");

  async function run(action: () => Promise<void>, success: string) {
    setBusy(true);
    setFormError(null);
    try {
      await action();
      setToast(success);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Požadavek se nepodařilo dokončit.");
    } finally {
      setBusy(false);
    }
  }

  const reloadAll = () => {
    void financial.reload(); void components.reload(); void fxRates.reload();
    void providerProfiles.reload(); void assistantProfiles.reload(); void tariffs.reload();
    void agreements.reload(); void scenarios.reload(); void providerCosts.reload(); void adjustments.reload();
  };

  if (financial.loading && !financial.data) {
    return (
      <div className="stack">
        <div className="skeleton" style={{ height: 90 }} />
        <div className="skeleton" style={{ height: 220 }} />
      </div>
    );
  }
  if (financial.error && !financial.data) {
    return <ErrorState title="Cenový engine" message={financial.error} onRetry={financial.reload} />;
  }

  const s = financial.data?.summary;
  const componentList = components.data?.components ?? [];
  const tariffList = tariffs.data?.tariffs ?? [];
  const clientList = clients.data?.clients ?? [];
  const assistantList = assistants.data?.assistants ?? [];

  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead
        title="Cenový engine"
        lead="Interní náklady, tarify a dohody. Klienti vidí v portálu jen svůj tarif, nikdy náklady ani marži."
      />
      <Toast message={toast} onDone={() => setToast(null)} />
      <SectionError message={formError} onRetry={reloadAll} />

      {s && (
        <div className="grid grid-4">
          <Kpi label="Tržby (usage)" value={czk2(s.revenueCzk)} foot={`${num(s.events)} událostí`} />
          <Kpi label="Náklady celkem" value={czk2(s.costUsedCzk)} foot={`skutečné ${czk2(s.actualCostCzk)} · odhad ${czk2(s.estimatedCostCzk)}`} />
          <Kpi label="Hrubý příspěvek" value={czk2(s.grossContributionCzk)} foot={`marže ${pct(s.grossMarginPercent)}`} />
          <Kpi label="Bez nákladového podkladu" value={String(s.eventsWithoutCost)} foot={`${s.eventsWithActualCost} událostí se skutečnou cenou`} />
        </div>
      )}

      <FinancialTables data={financial.data} />
      <ComponentsCard
        rows={componentList}
        error={components.error}
        busy={busy}
        run={run}
        reloadAll={reloadAll}
      />
      <FxCard
        rows={fxRates.data?.rates ?? []}
        busy={busy}
        run={run}
        reloadAll={reloadAll}
      />
      <ProviderProfilesCard
        rows={providerProfiles.data?.profiles ?? []}
        componentList={componentList}
        busy={busy}
        run={run}
        reloadAll={reloadAll}
      />
      <AssistantProfilesCard
        rows={assistantProfiles.data?.profiles ?? []}
        assistantList={assistantList}
        componentList={componentList}
        busy={busy}
        run={run}
        reloadAll={reloadAll}
      />
      <TariffsCard rows={tariffList} busy={busy} run={run} reloadAll={reloadAll} />
      <AgreementsCard
        rows={agreements.data?.agreements ?? []}
        clientList={clientList}
        tariffList={tariffList}
        busy={busy}
        run={run}
        reloadAll={reloadAll}
      />
      <CalculatorCard
        componentList={componentList}
        scenarioRows={scenarios.data?.scenarios ?? []}
        busy={busy}
        run={run}
        reloadAll={reloadAll}
      />
      <ProviderCostsCard
        rows={providerCosts.data?.records ?? []}
        busy={busy}
        run={run}
        reloadAll={reloadAll}
      />
      <AdjustmentsCard
        rows={adjustments.data?.adjustments ?? []}
        clientList={clientList}
        busy={busy}
        run={run}
        reloadAll={reloadAll}
      />
      <ReconciliationCard clientList={clientList} />
      <ReadinessCard />
    </div>
  );
}

type CardProps = {
  busy: boolean;
  run: (action: () => Promise<void>, success: string) => Promise<void>;
  reloadAll: () => void;
};

function FinancialTables({ data }: { data: FinancialSummary | null }) {
  if (!data) return null;
  const rows = (list: FinancialRow[], key: (r: FinancialRow) => string) => (
    <div className="table-wrap">
      <table>
        <thead>
          <tr><th>Subjekt</th><th className="num">Událostí</th><th className="num">Tržby</th><th className="num">Náklady</th><th className="num">Příspěvek</th><th className="num">Marže</th></tr>
        </thead>
        <tbody>
          {list.map((row) => (
            <tr key={key(row)}>
              <td>{row.company_name ?? row.tariff_name ?? "—"}</td>
              <td className="num">{num(row.events)}</td>
              <td className="num">{czk2(row.revenueCzk)}</td>
              <td className="num">{czk2(row.costCzk)}</td>
              <td className={`num ${row.grossCzk < 0 ? "strong" : ""}`}>{czk2(row.grossCzk)}</td>
              <td className="num">{pct(row.marginPercent)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <div className="grid grid-main">
      <Card title="Podle klienta" subtitle="Tržby a náklady z usage událostí">
        {data.byClient.length ? rows(data.byClient, (r) => r.client_id ?? r.company_name ?? "") : <Empty>Zatím žádné události.</Empty>}
        {data.unprofitableClients.length > 0 && (
          <p className="cell-sub" style={{ marginTop: 8 }}>
            Ztrátových klientů: {data.unprofitableClients.map((r) => r.company_name).join(", ")}
          </p>
        )}
      </Card>
      <Card title="Podle tarifu" subtitle="Včetně legacy událostí bez tarifu">
        {data.byTariff.length ? rows(data.byTariff, (r) => r.tariff_id ?? r.tariff_name ?? "") : <Empty>Zatím žádné události.</Empty>}
      </Card>
    </div>
  );
}

function ComponentsCard({ rows, error, busy, run, reloadAll }: CardProps & { rows: ComponentRow[]; error: string | null }) {
  const [form, setForm] = useState({ code: "", name: "", provider: "vapi", currency: "USD", pricingUnit: "minute", unitCost: "0.08", fixedCost: "0", fixedInterval: "month", minCharge: "0", minMonthlyCommitment: "0" });
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  return (
    <Card title="Nákladové komponenty" subtitle="Katalog interních nákladů poskytovatelů">
      <SectionError message={error} onRetry={reloadAll} />
      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Kód</th><th>Název</th><th>Poskytovatel</th><th className="num">Jednotková cena</th><th className="num">Fixní náklad</th><th>Stav</th><th /></tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td className="mono">{row.code}</td>
                <td>{row.name}<div className="cell-sub">v{row.version}</div></td>
                <td>{row.provider}</td>
                <td className="num">{row.unitCost} {row.currency} / {row.pricingUnit}</td>
                <td className="num">{row.fixedCost > 0 ? `${row.fixedCost} ${row.currency} / ${row.fixedInterval}` : "—"}</td>
                <td>{row.status}</td>
                <td className="num">
                  <button className="btn ghost sm" disabled={busy} onClick={() => void run(async () => { await api(`/admin/pricing/components/${row.id}/duplicate`, { method: "POST", body: "{}" }); reloadAll(); }, "Komponenta zkopírována.")}>Kopírovat</button>{" "}
                  <button className="btn ghost sm" disabled={busy} onClick={() => void run(async () => { await api(`/admin/pricing/components/${row.id}/archive`, { method: "POST", body: "{}" }); reloadAll(); }, "Komponenta archivována.")}>Archivovat</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <Empty>Zatím žádné komponenty.</Empty>}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await api("/admin/pricing/components", {
              method: "POST",
              body: JSON.stringify({
                ...form,
                unitCost: Number(form.unitCost), fixedCost: Number(form.fixedCost),
                minCharge: Number(form.minCharge), minMonthlyCommitment: Number(form.minMonthlyCommitment),
              }),
            });
            reloadAll();
          }, "Komponenta vytvořena.");
        }}
      >
        <div className="grid grid-3" style={{ marginTop: 14 }}>
          <Field id="pe-comp-code" label="Kód"><input id="pe-comp-code" className="input" required value={form.code} onChange={set("code")} /></Field>
          <Field id="pe-comp-name" label="Název"><input id="pe-comp-name" className="input" required value={form.name} onChange={set("name")} /></Field>
          <Field id="pe-comp-provider" label="Poskytovatel"><input id="pe-comp-provider" className="input" value={form.provider} onChange={set("provider")} /></Field>
          <Field id="pe-comp-currency" label="Měna">
            <select id="pe-comp-currency" className="select" value={form.currency} onChange={set("currency")}>
              {["CZK", "USD", "EUR"].map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </Field>
          <Field id="pe-comp-unit" label="Jednotka (minute, message…)"><input id="pe-comp-unit" className="input" required value={form.pricingUnit} onChange={set("pricingUnit")} /></Field>
          <Field id="pe-comp-unitcost" label="Jednotková cena"><input id="pe-comp-unitcost" className="input" inputMode="decimal" value={form.unitCost} onChange={set("unitCost")} /></Field>
          <Field id="pe-comp-fixed" label="Fixní náklad"><input id="pe-comp-fixed" className="input" inputMode="decimal" value={form.fixedCost} onChange={set("fixedCost")} /></Field>
          <Field id="pe-comp-interval" label="Interval fixu">
            <select id="pe-comp-interval" className="select" value={form.fixedInterval} onChange={set("fixedInterval")}>
              {["month", "year", "day", "one_time", "none"].map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </Field>
          <Field id="pe-comp-mincharge" label="Minimální účtovaná částka"><input id="pe-comp-mincharge" className="input" inputMode="decimal" value={form.minCharge} onChange={set("minCharge")} /></Field>
          <Field id="pe-comp-commit" label="Minimální měsíční závazek"><input id="pe-comp-commit" className="input" inputMode="decimal" value={form.minMonthlyCommitment} onChange={set("minMonthlyCommitment")} /></Field>
        </div>
        <div style={{ marginTop: 12 }}><button className="btn" disabled={busy} type="submit">Přidat komponentu</button></div>
      </form>
    </Card>
  );
}

function FxCard({ rows, busy, run, reloadAll }: CardProps & { rows: FxRow[] }) {
  const today = new Date().toISOString().slice(0, 10);
  const [form, setForm] = useState({ baseCurrency: "USD", quoteCurrency: "CZK", rate: "25", effectiveFrom: today, source: "manual", note: "" });
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  return (
    <Card title="Kurzovní lístky" subtitle="Pouze ruční kurzy s účinností a zdrojem – nikdy se tiše nepřepisují">
      <div className="table-wrap">
        <table>
          <thead><tr><th>Pár</th><th className="num">Kurz</th><th>Zdroj</th><th>Účinnost od</th><th>Poznámka</th></tr></thead>
          <tbody>
            {rows.slice(0, 12).map((row) => (
              <tr key={row.id}>
                <td className="mono">{row.base_currency}/{row.quote_currency}</td>
                <td className="num">{row.rate}</td><td>{row.source}</td><td>{row.effective_from}</td><td>{row.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <Empty>Zatím žádné kurzy.</Empty>}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await api("/admin/pricing/fx-rates", { method: "POST", body: JSON.stringify({ ...form, rate: Number(form.rate) }) });
            reloadAll();
          }, "Kurz uložen.");
        }}
      >
        <div className="grid grid-3" style={{ marginTop: 14 }}>
          <Field id="pe-fx-base" label="Základní měna">
            <select id="pe-fx-base" className="select" value={form.baseCurrency} onChange={set("baseCurrency")}>
              {["USD", "EUR", "CZK"].map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </Field>
          <Field id="pe-fx-quote" label="Cílová měna">
            <select id="pe-fx-quote" className="select" value={form.quoteCurrency} onChange={set("quoteCurrency")}>
              {["CZK", "USD", "EUR"].map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </Field>
          <Field id="pe-fx-rate" label="Kurz"><input id="pe-fx-rate" className="input" inputMode="decimal" required value={form.rate} onChange={set("rate")} /></Field>
          <Field id="pe-fx-from" label="Účinnost od"><input id="pe-fx-from" className="input" type="date" required value={form.effectiveFrom} onChange={set("effectiveFrom")} /></Field>
          <Field id="pe-fx-source" label="Zdroj"><input id="pe-fx-source" className="input" value={form.source} onChange={set("source")} /></Field>
          <Field id="pe-fx-note" label="Poznámka"><input id="pe-fx-note" className="input" value={form.note} onChange={set("note")} /></Field>
        </div>
        <div style={{ marginTop: 12 }}><button className="btn" disabled={busy} type="submit">Přidat kurz</button></div>
      </form>
    </Card>
  );
}

function ProviderProfilesCard({ rows, componentList, busy, run, reloadAll }: CardProps & { rows: ProviderProfileRow[]; componentList: ComponentRow[] }) {
  const [form, setForm] = useState({ provider: "vapi", name: "", currency: "USD" });
  const [selected, setSelected] = useState<string[]>([]);
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  return (
    <Card title="Profily poskytovatelů" subtitle="Sady komponent jednoho poskytovatele">
      <div className="table-wrap">
        <table>
          <thead><tr><th>Poskytovatel</th><th>Název</th><th>Měna</th><th className="num">Komponent</th><th>Stav</th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}><td>{row.provider}</td><td>{row.name}</td><td>{row.currency}</td><td className="num">{row.component_count}</td><td>{row.status}</td></tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <Empty>Zatím žádné profily poskytovatelů.</Empty>}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await api("/admin/pricing/provider-profiles", { method: "POST", body: JSON.stringify({ ...form, componentIds: selected }) });
            reloadAll();
          }, "Profil poskytovatele vytvořen.");
        }}
      >
        <div className="grid grid-3" style={{ marginTop: 14 }}>
          <Field id="pe-pp-provider" label="Poskytovatel"><input id="pe-pp-provider" className="input" required value={form.provider} onChange={set("provider")} /></Field>
          <Field id="pe-pp-name" label="Název"><input id="pe-pp-name" className="input" required value={form.name} onChange={set("name")} /></Field>
          <Field id="pe-pp-currency" label="Měna">
            <select id="pe-pp-currency" className="select" value={form.currency} onChange={set("currency")}>
              {["CZK", "USD", "EUR"].map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </Field>
          <Field id="pe-pp-components" label="Komponenty (Ctrl+klik pro výběr více)">
            <select id="pe-pp-components" className="select" multiple size={4} value={selected} onChange={(e) => setSelected(Array.from(e.target.selectedOptions).map((o) => o.value))}>
              {componentList.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
            </select>
          </Field>
        </div>
        <div style={{ marginTop: 12 }}><button className="btn" disabled={busy} type="submit">Přidat profil</button></div>
      </form>
    </Card>
  );
}

function AssistantProfilesCard({ rows, assistantList, componentList, busy, run, reloadAll }: CardProps & { rows: AssistantProfileRow[]; assistantList: Assistant[]; componentList: ComponentRow[] }) {
  const [assistantId, setAssistantId] = useState("");
  const [status, setStatus] = useState("active");
  const [lines, setLines] = useState<{ componentId: string; quantityAssumption: string }[]>([{ componentId: "", quantityAssumption: "60" }]);

  useEffect(() => {
    const def = componentList.find((c) => c.code === "vapi-voice-default");
    if (def) {
      setLines((ls) => (ls[0]?.componentId ? ls : [{ componentId: def.id, quantityAssumption: ls[0]?.quantityAssumption ?? "60" }, ...ls.slice(1)]));
    }
  }, [componentList]);

  useEffect(() => {
    if (!assistantId) return;
    let cancelled = false;
    api<{ profile: AssistantProfileDetail["profile"]; lines: AssistantProfileDetail["lines"] }>(`/admin/pricing/assistant-profiles/${assistantId}`)
      .then((data) => {
        if (cancelled || !data.lines?.length) return;
        setStatus(data.profile.status);
        setLines(data.lines.map((l) => ({ componentId: l.component_id, quantityAssumption: l.quantity_assumption ?? "0" })));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [assistantId]);

  return (
    <Card title="Nákladové profily asistentů" subtitle="Sestava komponent pro konkrétního asistenta; uložení vytváří novou verzí profilu">
      <div className="table-wrap">
        <table>
          <thead><tr><th>Asistent</th><th>Klient</th><th>Řádků</th><th>Verze</th><th>Stav</th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}><td>{row.assistant_name}</td><td>{row.client_name}</td><td>{row.line_count}</td><td>v{row.version}</td><td>{row.status}</td></tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <Empty>Zatím žádné profily asistentů.</Empty>}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!assistantId) return;
          void run(async () => {
            await api(`/admin/pricing/assistant-profiles/${assistantId}`, {
              method: "PUT",
              body: JSON.stringify({
                status,
                lines: lines.filter((l) => l.componentId).map((l) => ({ componentId: l.componentId, quantityAssumption: Number(l.quantityAssumption) })),
              }),
            });
            reloadAll();
          }, "Profil asistenta uložen.");
        }}
      >
        <div className="grid grid-3" style={{ marginTop: 14 }}>
          <Field id="pe-ap-assistant" label="Asistent">
            <select id="pe-ap-assistant" className="select" required value={assistantId} onChange={(e) => setAssistantId(e.target.value)}>
              <option value="">Vyberte asistenta…</option>
              {assistantList.map((a) => <option key={a.id} value={a.id}>{a.company_name} — {a.name}</option>)}
            </select>
          </Field>
          <Field id="pe-ap-status" label="Stav profilu">
            <select id="pe-ap-status" className="select" value={status} onChange={(e) => setStatus(e.target.value)}>
              {["active", "draft", "archived"].map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </Field>
        </div>
        {lines.map((line, index) => (
          <div className="grid grid-3" key={index} style={{ marginTop: 8 }}>
            <Field id={`pe-ap-comp-${index}`} label={`Komponenta ${index + 1}`}>
              <select id={`pe-ap-comp-${index}`} className="select" required={index === 0} value={line.componentId}
                onChange={(e) => setLines((ls) => ls.map((l, i) => (i === index ? { ...l, componentId: e.target.value } : l)))}>
                <option value="">Vyberte komponentu…</option>
                {componentList.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name} ({c.currency}/{c.pricingUnit})</option>)}
              </select>
            </Field>
            <Field id={`pe-ap-qty-${index}`} label="Množství (předpoklad)">
              <input id={`pe-ap-qty-${index}`} className="input" inputMode="decimal" value={line.quantityAssumption}
                onChange={(e) => setLines((ls) => ls.map((l, i) => (i === index ? { ...l, quantityAssumption: e.target.value } : l)))} />
            </Field>
          </div>
        ))}
        <div style={{ marginTop: 12, display: "flex", gap: 8 }}>
          <button type="button" className="btn ghost" onClick={() => setLines((ls) => [...ls, { componentId: "", quantityAssumption: "0" }])}>Přidat řádek</button>
          <button className="btn" disabled={busy} type="submit">Uložit profil</button>
        </div>
      </form>
    </Card>
  );
}

function TariffsCard({ rows, busy, run, reloadAll }: CardProps & { rows: TariffRow[] }) {
  const [form, setForm] = useState({ code: "", name: "", commercialModel: "subscription", currency: "CZK", status: "draft", monthlyFee: "990", setupFee: "0", includedAssistants: "1", extraAssistantFee: "0", includedQuantity: "60", overageUnitPrice: "6" });
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  return (
    <Card title="Tarify" subtitle="Co prodáváme; klient vidí jen svůj přiřazený tarif a jeho cenu nad limit">
      <div className="table-wrap">
        <table>
          <thead><tr><th>Kód</th><th>Název</th><th>Model</th><th className="num">Měsíční poplatek</th><th>Stav</th><th className="num">Aktivních dohod</th><th /></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td className="mono">{row.code}</td><td>{row.name}<div className="cell-sub">v{row.version}</div></td>
                <td>{row.commercial_model}</td><td className="num">{czk2(row.monthlyFee)} {row.currency}</td>
                <td>{row.status}</td><td className="num">{row.activeAgreements}</td>
                <td className="num"><button className="btn ghost sm" disabled={busy} onClick={() => void run(async () => { await api(`/admin/pricing/tariffs/${row.id}/duplicate`, { method: "POST", body: "{}" }); reloadAll(); }, "Tarif zkopírován jako koncept.")}>Kopírovat</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <Empty>Zatím žádné tarify.</Empty>}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await api("/admin/pricing/tariffs", {
              method: "POST",
              body: JSON.stringify({
                code: form.code, name: form.name, commercialModel: form.commercialModel, currency: form.currency,
                status: form.status, monthlyFee: Number(form.monthlyFee), setupFee: Number(form.setupFee),
                includedAssistants: Number(form.includedAssistants), extraAssistantFee: Number(form.extraAssistantFee),
                lines: [{ dimension: "voice_minutes", unit: "minute", includedQuantity: Number(form.includedQuantity), overageUnitPrice: Number(form.overageUnitPrice), currency: form.currency }],
              }),
            });
            reloadAll();
          }, "Tarif vytvořen.");
        }}
      >
        <div className="grid grid-3" style={{ marginTop: 14 }}>
          <Field id="pe-tf-code" label="Kód"><input id="pe-tf-code" className="input" required value={form.code} onChange={set("code")} /></Field>
          <Field id="pe-tf-name" label="Název"><input id="pe-tf-name" className="input" required value={form.name} onChange={set("name")} /></Field>
          <Field id="pe-tf-model" label="Komerční model">
            <select id="pe-tf-model" className="select" value={form.commercialModel} onChange={set("commercialModel")}>
              {["subscription", "prepaid", "payg", "enterprise", "custom"].map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </Field>
          <Field id="pe-tf-status" label="Stav">
            <select id="pe-tf-status" className="select" value={form.status} onChange={set("status")}>
              {["draft", "active", "archived"].map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </Field>
          <Field id="pe-tf-fee" label="Měsíční poplatek (CZK)"><input id="pe-tf-fee" className="input" inputMode="decimal" value={form.monthlyFee} onChange={set("monthlyFee")} /></Field>
          <Field id="pe-tf-setup" label="Zřizovací poplatek (CZK)"><input id="pe-tf-setup" className="input" inputMode="decimal" value={form.setupFee} onChange={set("setupFee")} /></Field>
          <Field id="pe-tf-incassist" label="Asistentů v ceně"><input id="pe-tf-incassist" className="input" inputMode="numeric" value={form.includedAssistants} onChange={set("includedAssistants")} /></Field>
          <Field id="pe-tf-extrafee" label="Poplatek za dalšího asistenta (CZK)"><input id="pe-tf-extrafee" className="input" inputMode="decimal" value={form.extraAssistantFee} onChange={set("extraAssistantFee")} /></Field>
          <Field id="pe-tf-incqty" label="Minut v ceně měsíčně"><input id="pe-tf-incqty" className="input" inputMode="decimal" value={form.includedQuantity} onChange={set("includedQuantity")} /></Field>
          <Field id="pe-tf-overage" label="Cena nad limit (CZK/min)"><input id="pe-tf-overage" className="input" inputMode="decimal" value={form.overageUnitPrice} onChange={set("overageUnitPrice")} /></Field>
        </div>
        <div style={{ marginTop: 12 }}><button className="btn" disabled={busy} type="submit">Přidat tarif</button></div>
      </form>
    </Card>
  );
}

function AgreementsCard({ rows, clientList, tariffList, busy, run, reloadAll }: CardProps & { rows: AgreementRow[]; clientList: ClientRow[]; tariffList: TariffRow[] }) {
  const today = new Date().toISOString().slice(0, 10);
  const [form, setForm] = useState({ clientId: "", tariffId: "", effectiveFrom: today, discountPercent: "0", customMonthlyFee: "" });
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  return (
    <Card title="Dohody zákazníků" subtitle="Jeden aktivní tarif na klienta; nová dohoda předchozí aktivní ukončí (expired), historie zůstává">
      <div className="table-wrap">
        <table>
          <thead><tr><th>Klient</th><th>Tarif</th><th>Verze</th><th>Sleva</th><th>Účinnost od</th><th>Stav</th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}><td>{row.company_name}</td><td>{row.tariff_name}</td><td>v{row.tariff_version}</td>
                <td>{row.discount_percent} %</td><td>{row.effective_from}</td><td>{row.status}</td></tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <Empty>Zatím žádné dohody.</Empty>}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await api("/admin/pricing/agreements", {
              method: "POST",
              body: JSON.stringify({
                clientId: form.clientId, tariffId: form.tariffId, effectiveFrom: form.effectiveFrom,
                discountPercent: Number(form.discountPercent),
                customMonthlyFee: form.customMonthlyFee === "" ? null : Number(form.customMonthlyFee),
              }),
            });
            reloadAll();
          }, "Dohoda založena.");
        }}
      >
        <div className="grid grid-3" style={{ marginTop: 14 }}>
          <Field id="pe-ag-client" label="Klient">
            <select id="pe-ag-client" className="select" required value={form.clientId} onChange={set("clientId")}>
              <option value="">Vyberte klienta…</option>
              {clientList.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}
            </select>
          </Field>
          <Field id="pe-ag-tariff" label="Tarif">
            <select id="pe-ag-tariff" className="select" required value={form.tariffId} onChange={set("tariffId")}>
              <option value="">Vyberte tarif…</option>
              {tariffList.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.code})</option>)}
            </select>
          </Field>
          <Field id="pe-ag-from" label="Účinnost od"><input id="pe-ag-from" className="input" type="date" required value={form.effectiveFrom} onChange={set("effectiveFrom")} /></Field>
          <Field id="pe-ag-discount" label="Sleva (%)"><input id="pe-ag-discount" className="input" inputMode="decimal" value={form.discountPercent} onChange={set("discountPercent")} /></Field>
          <Field id="pe-ag-fee" label="Vlastní měsíční poplatek (CZK, volitelné)"><input id="pe-ag-fee" className="input" inputMode="decimal" value={form.customMonthlyFee} onChange={set("customMonthlyFee")} /></Field>
        </div>
        <div style={{ marginTop: 12 }}><button className="btn" disabled={busy} type="submit">Založit dohodu</button></div>
      </form>
    </Card>
  );
}

function CalculatorCard({ componentList, scenarioRows, busy, run, reloadAll }: CardProps & { componentList: ComponentRow[]; scenarioRows: ScenarioRow[] }) {
  const [componentId, setComponentId] = useState("");
  const [quantity, setQuantity] = useState("60");
  const [monthlyFee, setMonthlyFee] = useState("990");
  const [included, setIncluded] = useState("60");
  const [unitPrice, setUnitPrice] = useState("6");
  const [used, setUsed] = useState("100");
  const [markup, setMarkup] = useState("50");
  const [margin, setMargin] = useState("");
  const [scenarioName, setScenarioName] = useState("");
  const [result, setResult] = useState<CalcResult | null>(null);
  const [calcError, setCalcError] = useState<string | null>(null);

  const inputs = () => ({
    lines: [{ componentId, quantity: Number(quantity) }],
    tariff: {
      monthlyFeeCzk: Number(monthlyFee),
      lines: [{ dimension: "voice_minutes", includedQuantity: Number(included), unitPriceCzk: Number(unitPrice), usedQuantity: Number(used) }],
      assistantsCount: 1, includedAssistants: 1,
    },
    strategy: {
      ...(markup !== "" ? { markupPercent: Number(markup) } : {}),
      ...(margin !== "" ? { targetMarginPercent: Number(margin) } : {}),
    },
  });

  async function calculate() {
    setCalcError(null);
    try {
      const data = await api<{ result: CalcResult }>("/admin/pricing/calculator", { method: "POST", body: JSON.stringify(inputs()) });
      setResult(data.result);
    } catch (error) {
      setCalcError(error instanceof Error ? error.message : "Kalkulačka selhala.");
    }
  }

  return (
    <Card title="Finanční kalkulačka" subtitle="Odhad ekonomiky z komponent a tarifu; scénáře se nikdy automaticky nepublikují">
      <div className="grid grid-3">
        <Field id="pe-calc-comp" label="Komponenta">
          <select id="pe-calc-comp" className="select" value={componentId} onChange={(e) => setComponentId(e.target.value)}>
            <option value="">Vyberte komponentu…</option>
            {componentList.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
          </select>
        </Field>
        <Field id="pe-calc-qty" label="Množství za měsíc"><input id="pe-calc-qty" className="input" inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} /></Field>
        <Field id="pe-calc-fee" label="Měsíční poplatek tarifu (CZK)"><input id="pe-calc-fee" className="input" inputMode="decimal" value={monthlyFee} onChange={(e) => setMonthlyFee(e.target.value)} /></Field>
        <Field id="pe-calc-inc" label="V ceně (jednotek)"><input id="pe-calc-inc" className="input" inputMode="decimal" value={included} onChange={(e) => setIncluded(e.target.value)} /></Field>
        <Field id="pe-calc-used" label="Skutečné použití"><input id="pe-calc-used" className="input" inputMode="decimal" value={used} onChange={(e) => setUsed(e.target.value)} /></Field>
        <Field id="pe-calc-price" label="Cena nad limit (CZK/jedn.)"><input id="pe-calc-price" className="input" inputMode="decimal" value={unitPrice} onChange={(e) => setUnitPrice(e.target.value)} /></Field>
        <Field id="pe-calc-markup" label="Přirážka markup (%)"><input id="pe-calc-markup" className="input" inputMode="decimal" value={markup} onChange={(e) => setMarkup(e.target.value)} /></Field>
        <Field id="pe-calc-margin" label="Cílová marže (%)"><input id="pe-calc-margin" className="input" inputMode="decimal" value={margin} onChange={(e) => setMargin(e.target.value)} /></Field>
      </div>
      <SectionError message={calcError} onRetry={() => void calculate()} />
      <div style={{ marginTop: 12 }}><button className="btn" disabled={busy || !componentId} onClick={() => void calculate()}>Spočítat</button></div>

      {result && (
        <div style={{ marginTop: 16 }}>
          <div className="grid grid-4">
            <Kpi label="Variabilní náklad" value={money(result.profile.variableCzkCents)} />
            <Kpi label="Fixní náklad / měsíc" value={money(result.profile.fixedMonthlyCzkCents)} />
            <Kpi label="Náklad celkem / měsíc" value={money(result.profile.totalMonthlyCzkCents)} foot={`jednorázově ${money(result.profile.oneTimeCzkCents)}`} />
            <Kpi label="Tržba tarifu" value={money(result.revenueCents)} foot={result.grossCents !== null ? `příspěvek ${money(result.grossCents)} · marže ${pct(result.grossMarginPercent)}` : undefined} />
          </div>
          <p className="cell-sub" style={{ marginTop: 8 }}>
            Cena náklad-plus: {money(result.strategy.costPlusPriceCents)} · cena pro cílovou marži: {money(result.strategy.targetMarginPriceCents)}
            {result.breakEvenUnits !== null && <> · bod zvratu: {num(result.breakEvenUnits)} jednotek</>}
          </p>
          {result.profile.errors.length > 0 && (
            <p className="cell-sub">Chybějící podklady: {result.profile.errors.join(", ")}</p>
          )}
          <div className="table-wrap" style={{ marginTop: 8 }}>
            <table>
              <thead><tr><th>Komponenta</th><th className="num">Množství</th><th className="num">Variabilní</th><th className="num">Fixní</th><th className="num">Celkem</th></tr></thead>
              <tbody>
                {result.profile.lines.map((line, i) => (
                  <tr key={i}><td>{line.code}{line.included ? "" : " (mimo výpočet)"}</td><td className="num">{line.quantity}</td>
                    <td className="num">{money(line.variableCzkCents)}</td><td className="num">{money(line.fixedMonthlyCzkCents)}</td><td className="num">{money(line.monthlyCzkCents)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="grid grid-3" style={{ marginTop: 16 }}>
        <Field id="pe-scen-name" label="Název scénáře"><input id="pe-scen-name" className="input" value={scenarioName} onChange={(e) => setScenarioName(e.target.value)} /></Field>
      </div>
      <div style={{ marginTop: 12 }}>
        <button className="btn ghost" disabled={busy || !scenarioName.trim()} onClick={() => void run(async () => {
          await api("/admin/pricing/scenarios", { method: "POST", body: JSON.stringify({ name: scenarioName, inputs: inputs() }) });
          setScenarioName(""); reloadAll();
        }, "Scénář uložen.")}>Uložit scénář</button>
      </div>
      {scenarioRows.length > 0 && (
        <div className="table-wrap" style={{ marginTop: 12 }}>
          <table>
            <thead><tr><th>Název</th><th>Aktualizováno</th><th /></tr></thead>
            <tbody>
              {scenarioRows.map((row) => (
                <tr key={row.id}><td>{row.name}</td><td>{row.updated_at}</td>
                  <td className="num"><button className="btn ghost sm" disabled={busy} onClick={() => void run(async () => { await api(`/admin/pricing/scenarios/${row.id}`, { method: "DELETE" }); reloadAll(); }, "Scénář smazán.")}>Smazat</button></td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function ProviderCostsCard({ rows, busy, run, reloadAll }: CardProps & { rows: ProviderCostRow[] }) {
  const [usageEventId, setUsageEventId] = useState("");
  const [actualAmount, setActualAmount] = useState("");
  const [actualCurrency, setActualCurrency] = useState("USD");
  const [fxRate, setFxRate] = useState("");
  const [reason, setReason] = useState("");

  return (
    <Card title="Skutečné náklady poskytovatele" subtitle="Odhad vs. skutečnost; rekonsiliace nikdy nepřepočítává účtovanou tržbu">
      <div className="table-wrap">
        <table>
          <thead><tr><th>Událost</th><th>Klient</th><th className="num">Odhad</th><th className="num">Skutečnost</th><th>Stav</th><th /></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td className="mono">{row.external_id}</td><td>{row.company_name}</td>
                <td className="num">{row.estimated_czk ? czk2(Number(row.estimated_czk)) : "—"}</td>
                <td className="num">{row.actual_czk ? `${czk2(Number(row.actual_czk))} (${row.actual_amount} ${row.actual_currency})` : "—"}</td>
                <td>{row.status}</td>
                <td className="num"><button className="btn ghost sm" disabled={busy} onClick={() => setUsageEventId(row.usage_event_id)}>Rekonciliovat</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <Empty>Zatím žádné záznamy nákladů.</Empty>}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await api(`/admin/pricing/provider-costs/${usageEventId}/reconcile`, {
              method: "POST",
              body: JSON.stringify({
                actualAmount: Number(actualAmount), actualCurrency,
                ...(fxRate !== "" ? { fxRate: Number(fxRate) } : {}), reason,
              }),
            });
            reloadAll();
          }, "Skutečný náklad uložen; tržba zůstává beze změny.");
        }}
      >
        <div className="grid grid-3" style={{ marginTop: 14 }}>
          <Field id="pe-pc-usage" label="ID usage události"><input id="pe-pc-usage" className="input mono" required value={usageEventId} onChange={(e) => setUsageEventId(e.target.value)} /></Field>
          <Field id="pe-pc-amount" label="Skutečná částka"><input id="pe-pc-amount" className="input" inputMode="decimal" required value={actualAmount} onChange={(e) => setActualAmount(e.target.value)} /></Field>
          <Field id="pe-pc-currency" label="Měna">
            <select id="pe-pc-currency" className="select" value={actualCurrency} onChange={(e) => setActualCurrency(e.target.value)}>
              {["CZK", "USD", "EUR"].map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </Field>
          <Field id="pe-pc-fx" label="Ruční kurz (volitelné)"><input id="pe-pc-fx" className="input" inputMode="decimal" value={fxRate} onChange={(e) => setFxRate(e.target.value)} /></Field>
          <Field id="pe-pc-reason" label="Důvod"><input id="pe-pc-reason" className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        </div>
        <div style={{ marginTop: 12 }}><button className="btn" disabled={busy} type="submit">Uložit rekonsiliaci</button></div>
      </form>
    </Card>
  );
}

function AdjustmentsCard({ rows, clientList, busy, run, reloadAll }: CardProps & { rows: AdjustmentRow[]; clientList: ClientRow[] }) {
  const [form, setForm] = useState({ clientId: "", kind: "credit", amountCzk: "", reason: "" });
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  return (
    <Card title="Finanční úpravy" subtitle="Auditovatelné korekce mimo přepis historie">
      <div className="table-wrap">
        <table>
          <thead><tr><th>Typ</th><th className="num">Částka</th><th>Důvod</th><th>Vytvořeno</th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}><td>{row.kind}</td><td className="num">{czk2(Number(row.amount_czk))}</td><td>{row.reason}</td><td>{row.created_at}</td></tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <Empty>Zatím žádné úpravy.</Empty>}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await api("/admin/pricing/adjustments", {
              method: "POST",
              body: JSON.stringify({ clientId: form.clientId, kind: form.kind, amountCzk: Number(form.amountCzk), reason: form.reason }),
            });
            reloadAll();
          }, "Úprava uložena.");
        }}
      >
        <div className="grid grid-3" style={{ marginTop: 14 }}>
          <Field id="pe-adj-client" label="Klient">
            <select id="pe-adj-client" className="select" required value={form.clientId} onChange={set("clientId")}>
              <option value="">Vyberte klienta…</option>
              {clientList.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}
            </select>
          </Field>
          <Field id="pe-adj-kind" label="Typ">
            <select id="pe-adj-kind" className="select" value={form.kind} onChange={set("kind")}>
              {["credit", "debit", "waiver", "correction"].map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </Field>
          <Field id="pe-adj-amount" label="Částka (CZK)"><input id="pe-adj-amount" className="input" inputMode="decimal" required value={form.amountCzk} onChange={set("amountCzk")} /></Field>
          <Field id="pe-adj-reason" label="Důvod"><input id="pe-adj-reason" className="input" required value={form.reason} onChange={set("reason")} /></Field>
        </div>
        <div style={{ marginTop: 12 }}><button className="btn" disabled={busy} type="submit">Přidat úpravu</button></div>
      </form>
    </Card>
  );
}


/** Rekonsiliace odhadovaných a skutečných nákladů poskytovatele (fáze 2). */
function ReconciliationCard({ clientList }: { clientList: ClientRow[] }) {
  const [clientId, setClientId] = useState("");
  const [provider, setProvider] = useState("");
  const [status, setStatus] = useState("");
  const params = new URLSearchParams();
  if (clientId) params.set("client_id", clientId);
  if (provider) params.set("provider", provider);
  if (status) params.set("status", status);
  const query = params.toString();
  const { data, loading, error, reload } = useApi<any>(`/admin/pricing/reconciliation${query ? `?${query}` : ""}`);
  const totals = data?.totals;
  return (
    <Card title="Rekonsiliace nákladů poskytovatele" subtitle="Odhad vs. skutečně hlášená cena; chybějící skutečnost se nikdy nedosazuje">
      <div className="form-grid" style={{ marginBottom: 10 }}>
        <div className="field">
          <label>Klient</label>
          <select className="select" value={clientId} onChange={(e) => setClientId(e.target.value)}>
            <option value="">Všichni klienti</option>
            {clientList.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}
          </select>
        </div>
        <div className="field">
          <label>Poskytovatel</label>
          <input className="input" value={provider} onChange={(e) => setProvider(e.target.value)} placeholder="např. vapi" />
        </div>
        <div className="field">
          <label>Stav</label>
          <select className="select" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Vše</option>
            <option value="estimated">Jen odhad</option>
            <option value="actual">Se skutečností</option>
            <option value="unconverted">Nepřevedeno (chybí kurz)</option>
            <option value="manual">Ručně srovnáno</option>
          </select>
        </div>
      </div>
      {loading && <div className="skeleton" style={{ height: 90 }} />}
      {error && <Empty>{error} <button className="btn ghost sm" onClick={() => void reload()}>Zkusit znovu</button></Empty>}
      {!loading && !error && totals && (
        <>
          <div className="grid grid-4">
            <Kpi label="Odhadované náklady" value={czk2(Number(totals.estimated_czk))} foot={`${num(Number(totals.events))} událostí`} />
            <Kpi label="Skutečné náklady" value={czk2(Number(totals.actual_czk))} foot={`${num(Number(totals.actual_events))} událostí se skutečnou cenou`} />
            <Kpi label="Rozdíl (skutečnost − odhad)" value={czk2(Number(totals.variance_czk))} foot="jen události s oběma hodnotami" />
            <Kpi label="Nesrovnané události" value={num(Number(totals.unreconciled))} foot={`${num(Number(totals.unconverted_events))} bez FX kurzu`} />
          </div>
          <div className="table-wrap" style={{ marginTop: 10 }}>
            <table>
              <thead><tr><th>Čas</th><th>Klient</th><th>Asistent</th><th>Poskytovatel</th><th>Stav</th><th className="num">Odhad</th><th className="num">Skutečnost</th><th className="num">Rozdíl</th><th>Reference</th></tr></thead>
              <tbody>
                {(data.records ?? []).map((r: any) => (
                  <tr key={r.id}>
                    <td>{String(r.occurred_at).slice(0, 16).replace("T", " ")}</td>
                    <td>{r.company_name ?? "—"}</td>
                    <td>{r.assistant_name ?? "—"}</td>
                    <td>{r.provider}</td>
                    <td>{r.status}</td>
                    <td className="num">{r.estimated_czk == null ? "—" : czk2(Number(r.estimated_czk))}</td>
                    <td className="num">{r.actual_czk == null ? "—" : czk2(Number(r.actual_czk))}</td>
                    <td className="num">{r.variance_czk == null ? "—" : czk2(Number(r.variance_czk))}</td>
                    <td>{r.provider_reference || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {(data.records ?? []).length === 0 && <Empty>Žádné záznamy nákladů pro zvolené filtry.</Empty>}
          </div>
        </>
      )}
    </Card>
  );
}

/** Interní checklist produkční připravenosti (bez tajných hodnot). */
function ReadinessCard() {
  const { data, loading, error, reload } = useApi<any>("/admin/pricing/readiness");
  const rows: Array<[string, boolean | null, string]> = data
    ? [
        ["Migrace cenového enginu (031)", data.migrations?.pricingReady ?? null, (data.migrations?.tablesPresent ?? []).join(", ") || "tabulky chybí"],
        ["Komerční vynucení a ledger (032)", data.migrations?.commercialReady ?? null, "financial_ledger + limity"],
        ["Opakované účtování (034)", data.migrations?.billingReady ?? null, "billing_subscriptions + subscription_charges"],
        ["Scheduler předplatného", Array.isArray(data.billing?.byStatus), Array.isArray(data.billing?.byStatus) ? data.billing.byStatus.map((s: any) => `${s.status}: ${s.count}`).join(", ") || "žádné plány" : "nedostupné"],
        ["Idempotence účtování", Array.isArray(data.billing?.charges), Array.isArray(data.billing?.charges) ? data.billing.charges.map((s: any) => `${s.status}: ${s.count}`).join(", ") || "zatím žádné účty" : "nedostupné"],
        ["Platební brána", Boolean(data.paymentGateway?.configured), `kanál: ${data.paymentGateway?.kind ?? "none"} (bez brány se účty hlásí jen jako předepsané)`],
        ["Vapi integrace", Boolean(data.vapi?.configured), data.vapi?.configured ? "API klíč nastaven" : "API klíč nenastaven – vzdálené akce se neprovedou"],
        ["Výchozí odhad hlasu", Boolean(data.reconciliation?.voiceDefaultComponent), "komponenta vapi-voice-default (0,10 USD/min)"],
        ["Rekonsiliace nákladů", Array.isArray(data.reconciliation?.byStatus), Array.isArray(data.reconciliation?.byStatus) ? data.reconciliation.byStatus.map((s: any) => `${s.status}: ${s.count}`).join(", ") || "žádné záznamy" : "nedostupné"],
      ]
    : [];
  return (
    <Card title="Produkční připravenost" subtitle="Interní přehled stavu nasazení a finančních subsystémů">
      {loading && <div className="skeleton" style={{ height: 90 }} />}
      {error && <Empty>{error} <button className="btn ghost sm" onClick={() => void reload()}>Zkusit znovu</button></Empty>}
      {!loading && !error && data && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Oblast</th><th>Stav</th><th>Detail</th></tr></thead>
            <tbody>
              {rows.map(([label, ok, detail]) => (
                <tr key={label}>
                  <td>{label}</td>
                  <td>{ok === null ? "neznámé" : ok ? "připraveno" : "chybí"}</td>
                  <td>{detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="cell-sub" style={{ marginTop: 8 }}>
            Přesné verze migrací ověřuje deploy preflight proti produkční databázi. {data.generatedAt ? `Aktualizováno: ${String(data.generatedAt).slice(0, 19).replace("T", " ")}.` : ""}
          </p>
        </div>
      )}
    </Card>
  );
}
