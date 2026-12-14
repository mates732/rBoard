import { useEffect, useState } from "react";
import { api, czk2, idempotencyKey, num, useApi } from "../api";
import { Card, Empty, Kpi, Toast } from "../components/ui";
import { Switch } from "../components/budget";

export type CommercialForm = {
  enabled: boolean;
  model: string;
  overageEnabled: boolean;
  hardLimitEnabled: boolean;
  hardLimitQuantity: string;
  spendingLimitCzk: string;
  suspensionThresholdCzk: string;
  minBalanceCzk: string;
  allowanceMode: string;
};

export const defaultCommercial: CommercialForm = {
  enabled: true,
  model: "subscription_overage",
  overageEnabled: true,
  hardLimitEnabled: false,
  hardLimitQuantity: "",
  spendingLimitCzk: "",
  suspensionThresholdCzk: "0",
  minBalanceCzk: "0",
  allowanceMode: "shared",
};

export const MODEL_OPTIONS: { value: string; label: string }[] = [
  { value: "subscription", label: "Předplatné s included využitím" },
  { value: "subscription_overage", label: "Předplatné s included využitím a overage" },
  { value: "prepaid", label: "Předplacený kredit" },
  { value: "payg", label: "Pay-as-you-go (placeno za použití)" },
  { value: "hard_limit", label: "Tvrdý limit s automatickým pozastavením" },
  { value: "custom", label: "Individuální dohoda" },
];

export function tariffModelFor(model: string): string {
  if (model === "prepaid") return "prepaid";
  if (model === "payg") return "payg";
  if (model === "custom") return "custom";
  return "subscription";
}

export function isPrepaidModel(model: string): boolean {
  return model === "prepaid";
}

export function CommercialFields({
  value,
  onChange,
}: {
  value: CommercialForm;
  onChange: (patch: Partial<CommercialForm>) => void;
}) {
  return (
    <div className="stack" style={{ gap: 10 }}>
      <Switch
        checked={value.enabled}
        onChange={(v) => onChange({ enabled: v })}
        label="Komerční nastavení & limity"
        hint={
          value.enabled
            ? "Vytvoří tarif a dohodu zákazníka. Spotřeba nad zahrnuté minuty se účtuje podle níže nastaveného režimu."
            : "Klient bude účtován pouze rozpočtovým sazebníkem, bez tarifu a dohody."
        }
      />
      {value.enabled && (
        <>
          <div className="form-grid">
            <div className="field">
              <label>Komerční model</label>
              <select
                className="select"
                value={value.model}
                onChange={(e) => {
                  const model = e.target.value;
                  onChange({
                    model,
                    overageEnabled: model !== "subscription" && model !== "hard_limit",
                    hardLimitEnabled: model === "hard_limit",
                  });
                }}
              >
                {MODEL_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Režim allowance</label>
              <select className="select" value={value.allowanceMode} onChange={(e) => onChange({ allowanceMode: e.target.value })}>
                <option value="shared">Sdílená pro klienta</option>
                <option value="per_assistant">Samostatná per asistent</option>
                <option value="hybrid">Hybridní (sdílená + limity asistentů)</option>
              </select>
              <span className="hint">Limity jednotlivých asistentů nastavíte v detailu klienta.</span>
            </div>
            <div className="field">
              <label>Tvrdý limit – hlas (min/měsíc, volitelné)</label>
              <input className="input" inputMode="decimal" value={value.hardLimitQuantity} onChange={(e) => onChange({ hardLimitQuantity: e.target.value })} placeholder="např. 500" />
            </div>
            <div className="field">
              <label>Měsíční výdajový strop (Kč, volitelné)</label>
              <input className="input" inputMode="decimal" value={value.spendingLimitCzk} onChange={(e) => onChange({ spendingLimitCzk: e.target.value })} placeholder="bez stropu" />
            </div>
            <div className="field">
              <label>Práh pozastavení kreditu (Kč)</label>
              <input className="input" inputMode="decimal" value={value.suspensionThresholdCzk} onChange={(e) => onChange({ suspensionThresholdCzk: e.target.value })} />
              <span className="hint">U předplaceného kreditu. 0 = pozastavit při vyčerpání.</span>
            </div>
            <div className="field">
              <label>Minimální zůstatek (Kč)</label>
              <input className="input" inputMode="decimal" value={value.minBalanceCzk} onChange={(e) => onChange({ minBalanceCzk: e.target.value })} />
            </div>
          </div>
          <Switch
            checked={value.overageEnabled}
            onChange={(v) => onChange({ overageEnabled: v })}
            label="Overage povolen"
            hint={
              value.overageEnabled
                ? "Spotřeba nad zahrnuté množství se účtuje nadlimitní sazbou z formuláře výše."
                : "Po vyčerpání zahrnutého množství se asistent pozastaví. Cena nad limit se neúčtuje."
            }
          />
        </>
      )}
    </div>
  );
}

function uniqueCode(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}

export async function createCommercialTariffAgreement(
  clientId: string,
  commercial: CommercialForm,
  base: { name: string; monthlyFee: number; includedMinutes: number; overagePrice: number },
): Promise<void> {
  const tariff = await api<{ tariff: { id: string } }>("/admin/pricing/tariffs", {
    method: "POST",
    body: JSON.stringify({
      code: uniqueCode("tarif"),
      name: `Tarif ${base.name}`.slice(0, 200),
      commercialModel: tariffModelFor(commercial.model),
      currency: "CZK",
      status: "active",
      monthlyFee: base.monthlyFee,
      overageEnabled: commercial.overageEnabled,
      hardLimitEnabled: commercial.hardLimitEnabled || commercial.hardLimitQuantity !== "",
      spendingLimitCzk: commercial.spendingLimitCzk.trim() === "" ? null : Number(commercial.spendingLimitCzk),
      lines: [
        {
          dimension: "voice_minutes",
          unit: "minute",
          includedQuantity: base.includedMinutes,
          overageUnitPrice: base.overagePrice,
          currency: "CZK",
          overageEnabled: commercial.overageEnabled,
          hardLimitQuantity: commercial.hardLimitQuantity.trim() === "" ? null : Number(commercial.hardLimitQuantity),
        },
      ],
    }),
  });
  await api("/admin/pricing/agreements", {
    method: "POST",
    body: JSON.stringify({
      clientId,
      tariffId: tariff.tariff.id,
      allowanceMode: commercial.allowanceMode,
      minBalanceCzk: Number(commercial.minBalanceCzk || 0),
      suspensionThresholdCzk: Number(commercial.suspensionThresholdCzk || 0),
    }),
  });
}

type Overview = {
  client: { id: string; company_name: string; billing_model: string; credit_balance_czk: number };
  period: string;
  agreement: {
    id: string; tariff_id: string; tariff_version: number; allowance_mode?: string;
    min_balance_czk?: string; suspension_threshold_czk?: string; spending_limit_czk?: string | null;
    hybrid_assistant_caps?: Record<string, Record<string, number>>;
  } | null;
  tariff: {
    id: string; name: string; commercial_model: string; monthly_fee: string;
    overage_enabled?: boolean; hard_limit_enabled?: boolean; spending_limit_czk?: string | null;
  } | null;
  tariffLines: {
    dimension: string; unit: string; included_quantity: string; overage_unit_price: string;
    currency: string | null; overage_enabled?: boolean | null; hard_limit_quantity?: string | null;
  }[];
  usageByDimension: { dimension: string; label: string; quantity: number; amountCzk: number; events: number }[];
  assistants: { id: string; name: string; status: string; budget_paused: boolean; voice_quantity: number; amount_czk: number }[];
  providerCosts: { estimatedCzk: number; actualCzk: number };
  states: { assistant_id: string; dimension: string; state: string; percent: string; reason: string }[];
  assistantLimits: { id: string; assistant_id: string; dimension: string; monthly_limit: string; spending_limit_czk: string | null }[];
  ledger: { id: string; type: string; amount_czk: string; currency: string; occurred_at: string; source: string }[];
  prepaidBalanceCzk: number;
};

const STATE_LABELS: Record<string, string> = {
  ACTIVE: "Aktivní",
  WARNING: "Upozornění",
  LIMIT_REACHED: "Limit dosažen",
  SUSPENSION_PENDING: "Pozastavení běží",
  SUSPENDED: "Pozastaveno",
  MANUAL_OVERRIDE: "Ručně pozastaveno",
};

type BillingSubscription = {
  id: string; status: string; period_months: number; billing_day: number;
  next_billing_date: string; last_billing_period: string | null;
  last_charge_amount_czk: string | null; last_status: string | null;
  payment_method: string; proration_enabled: boolean;
  last_charge_amount?: string | null; last_charge_status?: string | null;
};

const BILLING_STATE_LABELS: Record<string, string> = {
  active: "Aktivní", paused: "Pozastavený", cancelled: "Zrušený", expired: "Uplynulý",
  due: "Předepsáno (neinkasováno)", paid: "Inkasováno", failed: "Selhalo", skipped: "Přeskočeno",
};

export function ClientFinancialPanel({ clientId }: { clientId: string }) {
  const { data, loading, error, reload } = useApi<Overview>(`/admin/pricing/clients/${clientId}/financial-overview`);
  const billing = useApi<{ subscriptions: BillingSubscription[] }>(`/admin/pricing/subscriptions?client_id=${clientId}`);
  const [charges, setCharges] = useState<Record<string, unknown>[]>([]);
  const [hybridCaps, setHybridCaps] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [creditAmount, setCreditAmount] = useState("1000");
  const [limitForm, setLimitForm] = useState({ assistantId: "", dimension: "voice_minutes", monthlyLimit: "" });
  const [tariffForm, setTariffForm] = useState({
    monthlyFee: "", includedMinutes: "", overagePrice: "", model: "subscription_overage",
    overageEnabled: true, hardLimitQuantity: "", spendingLimitCzk: "",
    allowanceMode: "shared", suspensionThresholdCzk: "0", minBalanceCzk: "0",
  });
  const [tariffInit, setTariffInit] = useState(false);

  useEffect(() => {
    if (!data || tariffInit) return;
    const voice = data.tariffLines.find((l) => l.dimension === "voice_minutes");
    setTariffForm({
      monthlyFee: data.tariff ? String(Number(data.tariff.monthly_fee)) : "",
      includedMinutes: voice ? String(Number(voice.included_quantity)) : "",
      overagePrice: voice ? String(Number(voice.overage_unit_price)) : "",
      model: data.tariff?.commercial_model === "prepaid" ? "prepaid" : data.tariff?.commercial_model === "payg" ? "payg" : data.tariff?.commercial_model === "custom" ? "custom" : "subscription_overage",
      overageEnabled: voice?.overage_enabled ?? data.tariff?.overage_enabled ?? true,
      hardLimitQuantity: voice?.hard_limit_quantity ? String(Number(voice.hard_limit_quantity)) : "",
      spendingLimitCzk: data.tariff?.spending_limit_czk ? String(Number(data.tariff.spending_limit_czk)) : "",
      allowanceMode: data.agreement?.allowance_mode ?? "shared",
      suspensionThresholdCzk: data.agreement?.suspension_threshold_czk ? String(Number(data.agreement.suspension_threshold_czk)) : "0",
      minBalanceCzk: data.agreement?.min_balance_czk ? String(Number(data.agreement.min_balance_czk)) : "0",
    });
    setTariffInit(true);
  }, [data, tariffInit]);

  async function run(action: () => Promise<void>, success: string) {
    setBusy(true);
    setPanelError(null);
    try {
      await action();
      setToast(success);
      void reload();
      void billing.reload();
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : "Požadavek se nezdařil.");
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <div className="skeleton" style={{ height: 160 }} />;
  if (error || !data) {
    return (
      <Card title="Komerční přehled">
        <Empty>{error ?? "Komerční přehled se nepodařilo načíst."} <button className="btn ghost sm" onClick={() => void reload()}>Zkusit znovu</button></Empty>
      </Card>
    );
  }

  const revenue = data.usageByDimension.reduce((sum, d) => sum + d.amountCzk, 0);
  const lineFor = (dimension: string) => data.tariffLines.find((l) => l.dimension === dimension);
  const setTariff = (key: keyof typeof tariffForm) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setTariffForm((f) => ({ ...f, [key]: e.target.value }));

  return (
    <div className="stack" style={{ gap: 14 }}>
      <Toast message={toast} onDone={() => setToast(null)} />
      {panelError && <div className="error-box">{panelError}</div>}

      <div className="grid grid-4">
        <Kpi label="Aktuální tarif" value={data.tariff ? data.tariff.name : "—"} foot={data.tariff ? `${data.tariff.commercial_model} · v${data.agreement?.tariff_version ?? "—"}` : "bez dohody"} />
        <Kpi label="Měsíční poplatek" value={data.tariff ? czk2(Number(data.tariff.monthly_fee)) : "—"} />
        <Kpi label="Předplacený kredit" value={czk2(data.prepaidBalanceCzk)} foot={`zůstatek účtu`} />
        <Kpi label="Výdaje období" value={czk2(revenue)} foot={`tržby ze spotřeby, období ${data.period}`} />
      </div>
      <div className="grid grid-4">
        <Kpi label="Odhadované náklady poskytovatele" value={czk2(data.providerCosts.estimatedCzk)} foot={`období ${data.period}`} />
        <Kpi label="Skutečné náklady poskytovatele" value={czk2(data.providerCosts.actualCzk)} foot={`z dokladů poskytovatele`} />
        <Kpi label="Stav limitů" value={data.states[0] ? (STATE_LABELS[data.states[0].state] ?? data.states[0].state) : "Aktivní"} foot={data.states[0] ? `${num(Number(data.states[0].percent), 0)} % · ${data.states[0].dimension}` : "bez zaznamenaného stavu"} />
        <Kpi label="Režim allowance" value={data.agreement?.allowance_mode ?? "—"} />
      </div>

      <Card title="Využití podle položek" subtitle={`Období ${data.period}`}>
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Položka</th><th className="num">V ceně</th><th className="num">Použito</th><th className="num">Zbývá v ceně</th><th className="num">Nad limit</th><th className="num">Cena nad limit</th><th className="num">Tržba</th></tr>
            </thead>
            <tbody>
              {data.usageByDimension.map((d) => {
                const line = lineFor(d.dimension);
                const included = line ? Number(line.included_quantity) : 0;
                return (
                  <tr key={d.dimension}>
                    <td>{d.label}</td>
                    <td className="num">{line ? num(included) : "—"}</td>
                    <td className="num">{num(d.quantity)}</td>
                    <td className="num">{line ? num(Math.max(0, included - d.quantity)) : "—"}</td>
                    <td className="num">{line ? num(Math.max(0, d.quantity - included)) : "—"}</td>
                    <td className="num">{line ? `${czk2(Number(line.overage_unit_price))} ${line.currency ?? "CZK"}` : "—"}</td>
                    <td className="num">{czk2(d.amountCzk)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Asistenti a limity" subtitle="Stav asistenta a spotřeba v tomto období">
        <div className="table-wrap">
          <table>
            <thead><tr><th>Asistent</th><th>Stav</th><th className="num">Hlas (min)</th><th className="num">Tržba</th>{data.agreement?.allowance_mode === "hybrid" && <th className="num">Hybridní strop (min)</th>}<th /></tr></thead>
            <tbody>
              {data.assistants.map((a) => (
                <tr key={a.id}>
                  <td>{a.name}</td>
                  <td>{a.budget_paused ? "pozastaven limitem" : a.status}{data.assistantLimits.filter((l) => l.assistant_id === a.id).map((l) => <div className="cell-sub" key={l.id}>limit {l.dimension}: {num(Number(l.monthly_limit))}/měs.</div>)}</td>
                  <td className="num">{num(a.voice_quantity)}</td>
                  <td className="num">{czk2(a.amount_czk)}</td>
                  {data.agreement?.allowance_mode === "hybrid" && (
                    <td className="num">
                      <span className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
                        <input
                          className="input num"
                          style={{ width: 90 }}
                          inputMode="decimal"
                          placeholder={data.agreement.hybrid_assistant_caps?.voice_minutes?.[a.id] ? String(data.agreement.hybrid_assistant_caps.voice_minutes[a.id]) : "bez stropu"}
                          value={hybridCaps[a.id] ?? ""}
                          onChange={(e) => setHybridCaps((f) => ({ ...f, [a.id]: e.target.value }))}
                        />
                        <button className="btn ghost sm" disabled={busy} onClick={() => void run(async () => {
                          await api(`/admin/pricing/agreements/${data.agreement!.id}/hybrid-caps`, {
                            method: "PATCH",
                            body: JSON.stringify({
                              dimension: "voice_minutes",
                              assistantId: a.id,
                              quantity: (hybridCaps[a.id] ?? "").trim() === "" ? null : Number(hybridCaps[a.id]),
                            }),
                          });
                        }, "Hybridní strop asistenta uložen.")}>Uložit</button>
                      </span>
                    </td>
                  )}
                  <td className="num">
                    {a.budget_paused ? (
                      <button className="btn ghost sm" disabled={busy} onClick={() => void run(async () => { await api(`/admin/pricing/assistants/${a.id}/reactivate`, { method: "POST", body: "{}" }); }, "Asistent reaktivován po kontrole limitů.")}>Reaktivovat</button>
                    ) : (
                      <button className="btn ghost sm" disabled={busy} onClick={() => void run(async () => { await api(`/admin/pricing/assistants/${a.id}/suspend`, { method: "POST", body: JSON.stringify({ reason: "manual_from_client_detail" }) }); }, "Asistent pozastaven.")}>Pozastavit</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.assistants.length === 0 && <Empty>Klient nemá asistenty.</Empty>}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api(`/admin/pricing/assistant-limits/${limitForm.assistantId}`, {
                method: "PUT",
                body: JSON.stringify({ dimension: limitForm.dimension, monthlyLimit: Number(limitForm.monthlyLimit) }),
              });
            }, "Limit asistenta uložen.");
          }}
          style={{ marginTop: 12 }}
        >
          <div className="form-grid">
            <div className="field">
              <label>Asistent</label>
              <select className="select" required value={limitForm.assistantId} onChange={(e) => setLimitForm((f) => ({ ...f, assistantId: e.target.value }))}>
                <option value="">Vyberte asistenta…</option>
                {data.assistants.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </div>
            <div className="field">
              <label>Položka</label>
              <select className="select" value={limitForm.dimension} onChange={(e) => setLimitForm((f) => ({ ...f, dimension: e.target.value }))}>
                <option value="voice_minutes">Hovory (min)</option>
                <option value="sms">SMS</option>
                <option value="whatsapp_messages">WhatsApp</option>
                <option value="email">E-mail</option>
              </select>
            </div>
            <div className="field">
              <label>Limit za měsíc</label>
              <input className="input" inputMode="decimal" required value={limitForm.monthlyLimit} onChange={(e) => setLimitForm((f) => ({ ...f, monthlyLimit: e.target.value }))} />
            </div>
          </div>
          <div style={{ marginTop: 8 }}><button className="btn sm" disabled={busy} type="submit">Nastavit limit asistenta</button></div>
        </form>
      </Card>

      <div className="grid grid-main">
        <Card title="Tarif a dohoda" subtitle="Uložení založí novou verzi tarifu a novou dohodu; historie se nepřepisuje">
          <div className="form-grid">
            <div className="field"><label>Měsíční poplatek (Kč)</label><input className="input" inputMode="decimal" value={tariffForm.monthlyFee} onChange={setTariff("monthlyFee")} /></div>
            <div className="field"><label>Zahrnuté minuty</label><input className="input" inputMode="decimal" value={tariffForm.includedMinutes} onChange={setTariff("includedMinutes")} /></div>
            <div className="field"><label>Cena nad limit (Kč/min)</label><input className="input" inputMode="decimal" value={tariffForm.overagePrice} onChange={setTariff("overagePrice")} /></div>
            <div className="field">
              <label>Komerční model</label>
              <select className="select" value={tariffForm.model} onChange={setTariff("model")}>
                {MODEL_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
            <div className="field">
              <label>Režim allowance</label>
              <select className="select" value={tariffForm.allowanceMode} onChange={setTariff("allowanceMode")}>
                <option value="shared">Sdílená pro klienta</option>
                <option value="per_assistant">Samostatná per asistent</option>
                <option value="hybrid">Hybridní</option>
              </select>
            </div>
            <div className="field"><label>Práh pozastavení kreditu (Kč)</label><input className="input" inputMode="decimal" value={tariffForm.suspensionThresholdCzk} onChange={setTariff("suspensionThresholdCzk")} /></div>
            <div className="field"><label>Minimální zůstatek (Kč)</label><input className="input" inputMode="decimal" value={tariffForm.minBalanceCzk} onChange={setTariff("minBalanceCzk")} /></div>
            <div className="field"><label>Měsíční výdajový strop (Kč)</label><input className="input" inputMode="decimal" value={tariffForm.spendingLimitCzk} onChange={setTariff("spendingLimitCzk")} placeholder="bez stropu" /></div>
            <div className="field"><label>Tvrdý limit hlasu (min/měsíc)</label><input className="input" inputMode="decimal" value={tariffForm.hardLimitQuantity} onChange={setTariff("hardLimitQuantity")} placeholder="bez tvrdého limitu" /></div>
          </div>
          <Switch
            checked={tariffForm.overageEnabled}
            onChange={(v) => setTariffForm((f) => ({ ...f, overageEnabled: v }))}
            label="Overage povolen"
          />
          <div style={{ marginTop: 10 }}>
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => void run(async () => {
                const commercial: CommercialForm = {
                  enabled: true,
                  model: tariffForm.model,
                  overageEnabled: tariffForm.overageEnabled,
                  hardLimitEnabled: tariffForm.model === "hard_limit",
                  hardLimitQuantity: tariffForm.hardLimitQuantity,
                  spendingLimitCzk: tariffForm.spendingLimitCzk,
                  suspensionThresholdCzk: tariffForm.suspensionThresholdCzk,
                  minBalanceCzk: tariffForm.minBalanceCzk,
                  allowanceMode: tariffForm.allowanceMode,
                };
                const base = {
                  name: data.client.company_name,
                  monthlyFee: Number(tariffForm.monthlyFee || 0),
                  includedMinutes: Number(tariffForm.includedMinutes || 0),
                  overagePrice: Number(tariffForm.overagePrice || 0),
                };
                if (data.tariff) {
                  await api(`/admin/pricing/tariffs/${data.tariff.id}`, {
                    method: "PATCH",
                    body: JSON.stringify({
                      commercialModel: tariffModelFor(commercial.model),
                      monthlyFee: base.monthlyFee,
                      overageEnabled: commercial.overageEnabled,
                      hardLimitEnabled: commercial.hardLimitEnabled,
                      spendingLimitCzk: commercial.spendingLimitCzk.trim() === "" ? null : Number(commercial.spendingLimitCzk),
                      lines: [{
                        dimension: "voice_minutes", unit: "minute",
                        includedQuantity: base.includedMinutes, overageUnitPrice: base.overagePrice,
                        currency: "CZK", overageEnabled: commercial.overageEnabled,
                        hardLimitQuantity: commercial.hardLimitQuantity.trim() === "" ? null : Number(commercial.hardLimitQuantity),
                      }],
                    }),
                  });
                  await api("/admin/pricing/agreements", {
                    method: "POST",
                    body: JSON.stringify({
                      clientId,
                      tariffId: data.tariff.id,
                      allowanceMode: commercial.allowanceMode,
                      minBalanceCzk: Number(commercial.minBalanceCzk || 0),
                      suspensionThresholdCzk: Number(commercial.suspensionThresholdCzk || 0),
                    }),
                  });
                } else {
                  await createCommercialTariffAgreement(clientId, commercial, base);
                }
              }, "Tarif a dohoda uloženy jako nová verze.")}
            >
              Uložit tarif a dohodu
            </button>
          </div>
        </Card>

        <Card title="Kredit a měsíční poplatek" subtitle="Pohyby se zapisují do finančního ledgeru">
          <div className="field">
            <label>Dobít kredit (Kč)</label>
            <input className="input" inputMode="decimal" value={creditAmount} onChange={(e) => setCreditAmount(e.target.value)} style={{ maxWidth: 200 }} />
          </div>
          <div className="row wrap" style={{ gap: 8, marginTop: 8 }}>
            <button className="btn" disabled={busy} onClick={() => void run(async () => {
              await api(`/admin/pricing/clients/${clientId}/credit`, {
                method: "POST",
                body: JSON.stringify({ amountCzk: Number(creditAmount), idempotencyKey: idempotencyKey(), reason: "dobití z detailu klienta" }),
              });
            }, "Kredit připsán do ledgeru.")}>Připsat kredit</button>
            <button className="btn ghost" disabled={busy} onClick={() => void run(async () => {
              await api(`/admin/pricing/clients/${clientId}/subscription-charge`, {
                method: "POST",
                body: JSON.stringify({ idempotencyKey: idempotencyKey(), reason: "měsíční poplatek" }),
              });
            }, "Měsíční poplatek zaúčtován.")}>Zaúčtovat měsíční poplatek</button>
          </div>
          <p className="cell-sub" style={{ marginTop: 8 }}>
            Připsání kreditu asistenty automaticky neobnoví – nejdřív zkontrolujte limity a pak asistenta reaktivujte výše.
          </p>
        </Card>
      </div>

      <Card title="Opakované účtování předplatného" subtitle="Automatické účtování podle plánu; předpis se nezaměňuje se zaplacenou externí platbou">
        {billing.loading && <div className="skeleton" style={{ height: 80 }} />}
        {billing.error && <Empty>Plán účtování se nepodařilo načíst. <button className="btn ghost sm" onClick={() => void billing.reload()}>Zkusit znovu</button></Empty>}
        {!billing.loading && !billing.error && (() => {
          const subs = billing.data?.subscriptions ?? [];
          const sub = subs.find((s) => s.status === "active" || s.status === "paused") ?? subs[0];
          if (!sub) {
            return (
              <div>
                <p className="cell-sub">Zatím není nastaven plán opakovaného účtování.</p>
                <button
                  className="btn sm"
                  disabled={busy || !data.agreement}
                  onClick={() => void run(async () => {
                    await api("/admin/pricing/subscriptions", {
                      method: "POST",
                      body: JSON.stringify({ clientId, agreementId: data.agreement!.id }),
                    });
                  }, "Plán opakovaného účtování založen.")}
                >
                  Založit plán z aktivní dohody
                </button>
                {!data.agreement && <p className="cell-sub" style={{ marginTop: 6 }}>Nejprve je potřeba aktivní dohoda.</p>}
              </div>
            );
          }
          const act = (action: string, label: string) => (
            <button className="btn ghost sm" disabled={busy} onClick={() => void run(async () => {
              await api(`/admin/pricing/subscriptions/${sub.id}/${action}`, { method: "POST", body: "{}" });
            }, label)}>{label.replace(/^Plán /, "")}</button>
          );
          return (
            <div>
              <div className="grid grid-4">
                <Kpi label="Stav plánu" value={BILLING_STATE_LABELS[sub.status] ?? sub.status} foot={`den účtování: ${sub.billing_day}.`} />
                <Kpi label="Příští účtování" value={String(sub.next_billing_date).slice(0, 10)} foot={`perioda ${sub.period_months} měs.`} />
                <Kpi label="Poslední období" value={sub.last_billing_period ? String(sub.last_billing_period).slice(0, 10) : "—"} foot={sub.last_status ? (BILLING_STATE_LABELS[sub.last_status] ?? sub.last_status) : "bez účtování"} />
                <Kpi label="Poslední částka" value={sub.last_charge_amount_czk != null ? czk2(Number(sub.last_charge_amount_czk)) : "—"} foot={sub.payment_method === "prepaid_credit" ? "inkaso z kreditu" : "bez brány: jen předpis"} />
              </div>
              <div className="row wrap" style={{ gap: 8, marginTop: 10 }}>
                {sub.status === "active" && act("pause", "Plán pozastavit")}
                {sub.status === "paused" && act("resume", "Plán obnovit")}
                {(sub.status === "active" || sub.status === "paused") && act("cancel", "Plán zrušit")}
                {(sub.status === "active" || sub.status === "paused") && (
                  <button className="btn ghost sm" disabled={busy} onClick={() => void run(async () => {
                    await api(`/admin/pricing/subscriptions/${sub.id}/run-now`, { method: "POST", body: "{}" });
                  }, "Období zaúčtováno nyní.")}>Zaúčtovat následující období nyní</button>
                )}
                {sub.last_status === "failed" && (
                  <button className="btn ghost sm" disabled={busy} onClick={() => void run(async () => {
                    await api(`/admin/pricing/subscriptions/${sub.id}/retry`, { method: "POST", body: "{}" });
                  }, "Opakování účtování dokončeno.")}>Zkusit znovu selhané účtování</button>
                )}
                <button className="btn ghost sm" disabled={busy} onClick={() => void run(async () => {
                  const detail = await api<{ charges: Record<string, unknown>[] }>(`/admin/pricing/subscriptions/${sub.id}`);
                  setCharges(detail.charges ?? []);
                }, "Historie účtování načtena.")}>Historie účtování</button>
              </div>
              {charges.length > 0 && (
                <div className="table-wrap" style={{ marginTop: 10 }}>
                  <table>
                    <thead><tr><th>Období</th><th className="num">Částka</th><th>Stav</th><th>Kanál</th><th className="num">Pokusy</th><th>Důvod</th></tr></thead>
                    <tbody>
                      {charges.map((c) => (
                        <tr key={String(c.id)}>
                          <td>{String(c.period_key).slice(0, 10)}</td>
                          <td className="num">{czk2(Number(c.amount_czk))}</td>
                          <td>{BILLING_STATE_LABELS[String(c.status)] ?? String(c.status)}</td>
                          <td>{String(c.payment_method)}</td>
                          <td className="num">{num(Number(c.attempts))}</td>
                          <td>{String(c.failure_reason ?? "")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })()}
      </Card>

      <Card title="Finanční ledger" subtitle="Neměnné pohyby zákazníka (posledních 30)">
        <div className="table-wrap">
          <table>
            <thead><tr><th>Čas</th><th>Typ</th><th className="num">Částka</th><th>Zdroj</th></tr></thead>
            <tbody>
              {data.ledger.map((entry) => (
                <tr key={entry.id}>
                  <td>{entry.occurred_at}</td>
                  <td>{entry.type}</td>
                  <td className="num">{czk2(Number(entry.amount_czk))}</td>
                  <td>{entry.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.ledger.length === 0 && <Empty>Zatím žádné pohyby v ledgeru.</Empty>}
        </div>
      </Card>
    </div>
  );
}
