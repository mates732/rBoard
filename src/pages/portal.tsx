import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { AlertTriangle, CheckCircle2, Info, PhoneCall, Wallet } from "lucide-react";
import {
  api,
  czk,
  czk2,
  dateCz,
  dateTimeCz,
  duration,
  num,
  relative,
  useApi,
  type Assistant,
  type BudgetProfile,
  type ClientRow,
  type Invoice,
  type Notification,
  type SeriesPoint,
} from "../api";
import {
  BarChart,
  Card,
  Delta,
  ErrorState,
  Donut,
  Empty,
  Kpi,
  PageHead,
  Progress,
  SERVICE_LABELS,
  StatusBadge,
  Toast,
  TrendChart,
} from "../components/ui";
import { firstName, sentence } from "../names";

type PortalOverview = {
  client: ClientRow;
  kpis: {
    callsNow: number;
    callsPrev: number;
    minutesNow: number;
    answered: number;
    transferred: number;
    missed: number;
    successRate: number;
    usageCzk: number;
  };
  budget: BudgetProfile | null;
  assistants: Assistant[];
  limits: { id: string; service: string; unit: string; included_quantity: number; used: number; pct: number }[];
  usage: { service: string; unit: string; quantity: number; amount: number }[];
  recentCalls: CallRow[];
  invoices: Invoice[];
  notifications: Notification[];
  series: SeriesPoint[];
};

type CallRow = {
  id: string;
  caller_number: string;
  started_at: string;
  duration_seconds: number;
  outcome: string;
  summary: string | null;
  assistant_name?: string;
  assistant_id?: string;
};

const OUTCOME: Record<string, { label: string; tone: string }> = {
  answered: { label: "Vyřízeno", tone: "ok" },
  transferred: { label: "Předáno", tone: "info" },
  missed: { label: "Zmeškáno", tone: "danger" },
  voicemail: { label: "Hlasová schránka", tone: "warn" },
};

export function PortalDashboard() {
  const { data, loading, error, reload } = useApi<PortalOverview>("/portal/overview");

  if (loading) return <div className="stack"><div className="skeleton" style={{ height: 90 }} /><div className="skeleton" style={{ height: 220 }} /></div>;
  if (error || !data) {
    return <ErrorState title="Přehled" message={error} onRetry={() => void reload()} />;
  }

  const k = data.kpis;
  const client = data.client;
  const unread = data.notifications.filter((n) => !n.read_at);
  // Titul v `contact_name` („MUDr.“) nesmí skončit v oslovení.
  const given = firstName(client.contact_name);
  const greeting = given ? `Dobrý den, ${given}` : "Dobrý den";

  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead
        title={greeting}
        lead={`Přehled služeb pro ${sentence(client.company_name)} Data za aktuální měsíc.`}
        actions={<StatusBadge kind="client" value={client.status} />}
      />

      {unread.filter((n) => n.severity !== "info").length > 0 && (
        <div className="stack" style={{ gap: 8 }}>
          {unread.filter((n) => n.severity !== "info").slice(0, 2).map((notification) => (
            <div key={notification.id} className="notice" style={notification.severity === "critical" ? { background: "var(--danger-soft)", borderColor: "#efcdc7", color: "var(--danger)" } : undefined}>
              <strong>{notification.title}</strong> · {notification.body}
            </div>
          ))}
        </div>
      )}

      <div className="grid grid-4">
        <Kpi label="Hovory tento měsíc" value={num(k.callsNow)} foot={<Delta current={k.callsNow} previous={k.callsPrev} />} />
        <Kpi label="Délka hovorů" value={num(k.minutesNow)} unit="min" foot={<span>celkem za období</span>} />
        <Kpi label="Úspěšnost vyřízení" value={`${k.successRate} %`} foot={<span>{k.answered} vyřízeno, {k.transferred} předáno</span>} />
        <Kpi
          label={client.billing_model === "prepaid" ? "Zůstatek kreditu" : "Spotřeba služeb"}
          value={czk(client.billing_model === "prepaid" ? client.credit_balance_czk : k.usageCzk)}
          foot={<span>{client.billing_model === "prepaid" ? "odečítá se z kreditu" : "nad rámec paušálu"}</span>}
        />
      </div>

      {data.budget && <BudgetStrip budget={data.budget} />}

      <div className="grid grid-main">
        <Card title="Hovory v čase" subtitle="Posledních 6 měsíců">
          <TrendChart series={data.series} metric="calls" />
        </Card>
        <Card title="Využití limitů" subtitle="Aktuální období" flush>
          <div style={{ padding: "14px 18px" }}>
            {data.limits.length === 0 && <Empty>Limity nejsou nastavené.</Empty>}
            {data.limits.map((limit) => (
              <div key={limit.id} style={{ marginBottom: 16 }}>
                <div className="between" style={{ marginBottom: 5 }}>
                  <span style={{ fontSize: 13 }}>{SERVICE_LABELS[limit.service] ?? limit.service}</span>
                  <span style={{ fontSize: 12, color: "var(--muted)" }}>
                    {num(limit.used, 1)} / {num(limit.included_quantity)} {limit.unit === "minute" ? "min" : "zpráv"}
                  </span>
                </div>
                <Progress value={limit.used} max={limit.included_quantity} />
                {limit.pct >= 90 && <div className="cell-sub" style={{ color: "var(--warn)" }}>Blížíte se limitu. Obraťte se na nás pro navýšení.</div>}
              </div>
            ))}
            {client.billing_model === "prepaid" && (
              <div style={{ marginTop: 8 }}>
                <div className="between" style={{ marginBottom: 5 }}>
                  <span style={{ fontSize: 13 }}>Kredit</span>
                  <span style={{ fontSize: 12, color: "var(--muted)" }}>{czk(client.credit_balance_czk)}</span>
                </div>
                <Progress value={Number(client.credit_balance_czk)} max={Math.max(Number(client.credit_balance_czk), 1000)} />
              </div>
            )}
          </div>
        </Card>
      </div>

      <div className="grid grid-main">
        <Card
          title="Vaši asistenti"
          subtitle="Stav služeb"
          actions={<Link className="btn sm" to="/portal/asistenti">Vše</Link>}
          flush
        >
          <div style={{ padding: "4px 18px 14px" }}>
            {data.assistants.map((assistant) => (
              <div key={assistant.id} className="between" style={{ padding: "10px 0", borderBottom: "1px solid var(--line)" }}>
                <div>
                  <div style={{ fontWeight: 550, fontSize: 13 }}>{assistant.name}</div>
                  <div className="cell-sub mono">{assistant.phone_number}</div>
                </div>
                <Link className="btn sm" to={`/portal/hovory?asistent=${assistant.id}`}>Hovory</Link>
              </div>
            ))}
            {data.assistants.length === 0 && <Empty>Zatím nemáte aktivního asistenta.</Empty>}
          </div>
        </Card>

        <Card title="Poslední hovory" subtitle="Nejnovější záznamy" actions={<Link className="btn sm" to="/portal/hovory">Vše</Link>} flush>
          {data.recentCalls.length === 0 ? <Empty>Zatím žádné hovory.</Empty> : data.recentCalls.slice(0, 4).map((call) => (
            <div key={call.id} className="alert-item">
              <div className="alert-icon badge info" style={{ border: 0 }}><PhoneCall /></div>
              <div className="alert-body">
                <strong className="mono">{call.caller_number}</strong>
                <p>{call.summary ?? "Bez přepisu"} · {duration(call.duration_seconds)}</p>
              </div>
              <div style={{ marginLeft: "auto", textAlign: "right" }}>
                <StatusBadge kind="severity" value={call.outcome === "missed" ? "warning" : "info"} />
                <div className="cell-sub">{relative(call.started_at)}</div>
              </div>
            </div>
          ))}
        </Card>
      </div>
    </div>
  );
}

/**
 * Krátký pruh rozpočtu na Přehledu.
 *
 * Záměrně ukazuje jen tři čísla a odkazuje na plnou stránku – Přehled má
 * odpovědět „jak jsem na tom“, ne suplovat Rozpočet. Čerpání se počítá
 * z `budget` v `/portal/overview`, tedy z vlastního účtu klienta.
 */
function BudgetStrip({ budget }: { budget: BudgetProfile }) {
  const unlimited = budget.unlimited || budget.budgetCzk <= 0;
  const percent = unlimited ? 0 : Math.min(100, budget.percent);
  const tone = percent >= 90 ? "danger" : percent >= 75 ? "warn" : "";
  const remaining = unlimited ? 0 : Math.max(0, budget.remainingCzk);

  return (
    <Card
      title="Rozpočet na tento měsíc"
      subtitle={unlimited ? "Bez měsíčního limitu" : `Zbývá ${czk2(remaining)} z ${czk2(budget.budgetCzk)}`}
      actions={<Link className="btn sm" to="/portal/rozpocet">Detail rozpočtu</Link>}
    >
      <div className="budget-track-wrap">
        <div
          className="budget-track"
          role="img"
          aria-label={unlimited ? "Bez měsíčního limitu." : `Vyčerpáno ${num(percent, 1)} % rozpočtu.`}
        >
          {unlimited ? (
            <span className="budget-track-unlimited" style={{ width: "100%" }} />
          ) : (
            <>
              <span className={`budget-track-budget ${tone}`} style={{ width: `${percent}%` }} />
              {budget.postBudgetCzk > 0 && budget.budgetCzk > 0 && (
                <span
                  className="budget-track-post"
                  style={{ width: `${Math.min(100, Math.round((budget.postBudgetCzk / budget.budgetCzk) * 100))}%` }}
                />
              )}
            </>
          )}
        </div>
        <div className="budget-track-scale cell-sub">
          <span>
            {czk2(budget.usedCzk)}
            {unlimited ? " vyčerpáno" : ` z ${czk2(budget.budgetCzk)}`}
            {!unlimited && ` · ${num(percent, 1)} %`}
          </span>
          {budget.postBudgetCzk > 0 && (
            <span className="post">+ {czk2(budget.postBudgetCzk)} nad rozpočet</span>
          )}
        </div>
      </div>
    </Card>
  );
}

/* ---------------------------------- calls ---------------------------------- */

export function PortalCalls() {
  const [page, setPage] = useState(1);
  const { data, loading, error } = useApi<{ calls: CallRow[]; total: number; pageSize: number }>(`/portal/calls?page=${page}`);

  return (
    <div className="stack">
      <PageHead title="Historie hovorů" lead="Přehled všech hovorů vyřízených vašimi asistenty." />
      <Card flush>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Čas</th><th>Volající</th><th>Asistent</th><th>Výsledek</th><th className="num">Délka</th><th>Shrnutí</th></tr></thead>
            <tbody>
              {loading && <tr><td colSpan={6}><div className="skeleton" style={{ height: 18 }} /></td></tr>}
              {!loading && (data?.calls.length ?? 0) === 0 && <tr><td colSpan={6}><Empty>{error ?? "Žádné hovory."}</Empty></td></tr>}
              {data?.calls.map((call) => (
                <tr key={call.id}>
                  <td style={{ whiteSpace: "nowrap", fontSize: 12.5 }}>{dateTimeCz(call.started_at)}</td>
                  <td className="mono">{call.caller_number}</td>
                  <td>{call.assistant_name ?? "—"}</td>
                  <td><span className={`badge ${OUTCOME[call.outcome]?.tone ?? "neutral"}`}><span className="badge-dot" />{OUTCOME[call.outcome]?.label ?? call.outcome}</span></td>
                  <td className="num">{duration(call.duration_seconds)}</td>
                  <td style={{ fontSize: 12.5, color: "var(--muted)", maxWidth: 380 }}>{call.summary ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      {data && data.total > data.pageSize && (
        <div className="row" style={{ justifyContent: "center" }}>
          <button className="btn sm" disabled={page === 1} onClick={() => setPage((p) => p - 1)}>Předchozí</button>
          <span style={{ fontSize: 12.5, color: "var(--muted)" }}>Strana {page} z {Math.ceil(data.total / data.pageSize)}</span>
          <button className="btn sm" disabled={page >= Math.ceil(data.total / data.pageSize)} onClick={() => setPage((p) => p + 1)}>Další</button>
        </div>
      )}
    </div>
  );
}

/* ---------------------------------- usage ---------------------------------- */

export function PortalUsage() {
  const { data, loading, error, reload } = useApi<{
    events: { id: string; service: string; event_type: string; quantity: number; unit: string; occurred_at: string; amount_czk: string }[];
    byService: { service: string; unit: string; quantity: number; amount: number }[];
    limits: { id: string; service: string; unit: string; included_quantity: number; used: number; pct: number }[];
    series: SeriesPoint[];
  }>("/portal/usage");

  if (loading) return <div className="skeleton" style={{ height: 220 }} />;
  if (error || !data) {
    return <ErrorState title="Spotřeba" message={error} onRetry={() => void reload()} />;
  }

  const total = data.byService.reduce((sum, row) => sum + row.amount, 0);
  const colors = ["var(--accent)", "var(--info)", "var(--warn)", "#6b5a94"];

  return (
    <div className="stack">
      <PageHead title="Spotřeba" lead="Kolik služeb jste v tomto období využili a jak se to promítá do vyúčtování." />
      <div className="grid grid-main">
        <Card title="Spotřeba po měsících">
          <TrendChart series={data.series} metric="minutes" />
        </Card>
        <Card title="Rozpad podle služeb" subtitle={`Celkem ${czk(total)}`}>
          <Donut
            slices={data.byService.map((row, index) => ({ label: SERVICE_LABELS[row.service] ?? row.service, value: row.amount, color: colors[index % colors.length] }))}
            total={total}
            label={czk(total, true)}
          />
        </Card>
      </div>

      <Card title="Limity" flush>
        <div style={{ padding: "14px 18px" }}>
          {data.limits.map((limit) => (
            <div key={limit.id} style={{ marginBottom: 14 }}>
              <div className="between" style={{ marginBottom: 5 }}>
                <span style={{ fontSize: 13 }}>{SERVICE_LABELS[limit.service] ?? limit.service}</span>
                <span style={{ fontSize: 12, color: "var(--muted)" }}>{num(limit.used, 1)} / {num(limit.included_quantity)}</span>
              </div>
              <Progress value={limit.used} max={limit.included_quantity} />
            </div>
          ))}
          {data.limits.length === 0 && <Empty>Limity nejsou nastavené.</Empty>}
        </div>
      </Card>

      <Card title="Záznamy spotřeby" subtitle="Posledních 30 událostí" flush>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Čas</th><th>Služba</th><th>Typ</th><th className="num">Množství</th><th className="num">Částka</th></tr></thead>
            <tbody>
              {data.events.map((event) => (
                <tr key={event.id}>
                  <td>{dateTimeCz(event.occurred_at)}</td>
                  <td>{SERVICE_LABELS[event.service] ?? event.service}</td>
                  <td className="mono" style={{ fontSize: 12 }}>{event.event_type}</td>
                  <td className="num">{num(event.quantity, 1)} {event.unit === "minute" ? "min" : ""}</td>
                  <td className="num">{czk(event.amount_czk)}</td>
                </tr>
              ))}
              {data.events.length === 0 && <tr><td colSpan={5}><Empty>V tomto období jste nic nevyužili.</Empty></td></tr>}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

/* --------------------------------- billing --------------------------------- */

export function PortalBilling() {
  const { data, loading, error, reload } = useApi<{
    client: ClientRow;
    invoices: Invoice[];
    payments: { id: string; amount_czk: string; method: string; reference: string | null; paid_at: string }[];
  }>("/portal/billing");

  if (loading) return <div className="skeleton" style={{ height: 200 }} />;
  if (error || !data) {
    return <ErrorState title="Fakturace a platby" message={error} onRetry={() => void reload()} />;
  }

  const c = data.client;
  const paid = data.payments.reduce((sum, p) => sum + Number(p.amount_czk), 0);
  const open = data.invoices.filter((i) => i.status === "due" || i.status === "overdue").reduce((sum, i) => sum + Number(i.amount_czk), 0);

  return (
    <div className="stack">
      <PageHead title="Fakturace a platby" lead="Vaše faktury, uhrazené platby a nastavení účtování." />
      <div className="grid grid-3">
        <Card>
          <div className="kpi-label">Způsob účtování</div>
          <div className="kpi-value" style={{ fontSize: 20, marginTop: 8 }}>{c.billing_model === "prepaid" ? "Předplacený kredit" : "Měsíční paušál"}</div>
          <div className="kpi-foot" style={{ marginTop: 6 }}>{c.billing_model === "prepaid" ? `Zůstatek ${czk(c.credit_balance_czk)}` : `${czk(c.monthly_fee_czk)} / měsíc`}</div>
        </Card>
        <Card><div className="kpi-label">Neuhrazeno</div><div className="kpi-value" style={{ marginTop: 8 }}>{czk(open)}</div></Card>
        <Card><div className="kpi-label">Uhrazeno celkem</div><div className="kpi-value" style={{ marginTop: 8 }}>{czk(paid)}</div></Card>
      </div>

      <Card title="Faktury" flush>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Číslo</th><th>Vystaveno</th><th>Splatnost</th><th className="num">Částka</th><th>Stav</th></tr></thead>
            <tbody>
              {data.invoices.map((invoice) => (
                <tr key={invoice.id}>
                  <td className="strong">{invoice.number}</td>
                  <td>{dateCz(invoice.issued_at)}</td>
                  <td>{dateCz(invoice.due_at)}</td>
                  <td className="num">{czk(invoice.amount_czk)}</td>
                  <td><StatusBadge kind="invoice" value={invoice.status} /></td>
                </tr>
              ))}
              {data.invoices.length === 0 && <tr><td colSpan={5}><Empty>Zatím žádné faktury.</Empty></td></tr>}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Platby" flush>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Datum</th><th>Metoda</th><th>Reference</th><th className="num">Částka</th></tr></thead>
            <tbody>
              {data.payments.map((payment) => (
                <tr key={payment.id}>
                  <td>{dateCz(payment.paid_at)}</td>
                  <td>{{ bank: "Bankovní převod", card: "Karta", credit: "Kredit", cash: "Hotovost" }[payment.method] ?? payment.method}</td>
                  <td style={{ color: "var(--muted)", fontSize: 12.5 }}>{payment.reference ?? "—"}</td>
                  <td className="num">{czk(payment.amount_czk)}</td>
                </tr>
              ))}
              {data.payments.length === 0 && <tr><td colSpan={4}><Empty>Zatím žádné platby.</Empty></td></tr>}
            </tbody>
          </table>
        </div>
      </Card>
      <p className="notice" style={{ margin: 0 }}>Online platby a stahování PDF faktur připravujeme. Pro platbu použijte údaje z faktury.</p>
    </div>
  );
}

/* --------------------------------- settings -------------------------------- */

export function PortalSettings() {
  const { data, loading, error, reload } = useApi<PortalOverview>("/portal/overview");
  const [form, setForm] = useState({ contact_name: "", phone: "", email: "" });
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useMemo(() => {
    if (data && !loaded) {
      setForm({ contact_name: data.client.contact_name, phone: data.client.phone, email: data.client.email });
      setLoaded(true);
    }
  }, [data, loaded]);

  if (loading) return <div className="skeleton" style={{ height: 180 }} />;
  if (error || !data) {
    return <ErrorState title="Nastavení" message={error} onRetry={() => void reload()} />;
  }

  async function save() {
    setBusy(true);
    setErrorMsg(null);
    try {
      await api("/portal/settings", { method: "PATCH", body: JSON.stringify(form) });
      setToast("Kontaktní údaje byly uloženy.");
      void reload();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Uložení se nepodařilo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead title="Nastavení" lead="Kontaktní údaje a přehled vašich služeb." />
      <div className="grid grid-main">
        <Card title="Kontaktní údaje" subtitle="Používáme je pro fakturaci a komunikaci">
          <div className="stack">
            {errorMsg && <div className="error-box">{errorMsg}</div>}
            <div className="form-grid">
              <div className="field"><label>Kontaktní osoba</label><input className="input" value={form.contact_name} onChange={(e) => setForm({ ...form, contact_name: e.target.value })} /></div>
              <div className="field"><label>Telefon</label><input className="input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></div>
              <div className="field"><label>E-mail</label><input className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></div>
              <div className="field"><label>Společnost</label><input className="input" value={data.client.company_name} disabled /></div>
            </div>
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button className="btn primary" onClick={save} disabled={busy}>{busy ? "Ukládám…" : "Uložit změny"}</button>
            </div>
          </div>
        </Card>
        <Card title="Vaše služby" flush>
          <div style={{ padding: "10px 18px 16px" }}>
            {data.assistants.map((assistant) => (
              <div key={assistant.id} className="between" style={{ padding: "9px 0", borderBottom: "1px solid var(--line)" }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 550 }}>{assistant.name}</div>
                  <div className="cell-sub mono">{assistant.phone_number}</div>
                </div>
                <StatusBadge kind="assistant" value={assistant.status} />
              </div>
            ))}
            <div className="between" style={{ padding: "12px 0 0", fontSize: 12.5, color: "var(--muted)" }}>
              <span>Tarif</span>
              <span>{data.client.billing_model === "prepaid" ? "Předplacený kredit" : `Paušál ${czk(data.client.monthly_fee_czk)}`}</span>
            </div>
          </div>
        </Card>
      </div>
      <Card title="Upozornění" flush>
        {data.notifications.length === 0 && <Empty>Žádná upozornění.</Empty>}
        {data.notifications.map((notification) => (
          <div className="alert-item" key={notification.id}>
            <div className={`alert-icon ${notification.severity === "critical" ? "badge danger" : notification.severity === "warning" ? "badge warn" : "badge info"}`} style={{ border: 0 }}>
              {notification.severity === "critical" ? <AlertTriangle /> : notification.severity === "warning" ? <Wallet /> : <Info />}
            </div>
            <div className="alert-body">
              <strong>{notification.title}</strong>
              <p>{notification.body}</p>
            </div>
            <span className="alert-time">{relative(notification.created_at)}</span>
          </div>
        ))}
      </Card>
    </div>
  );
}

/* ------------------------------ assistant detail ---------------------------- */

export function PortalAssistant() {
  const { id } = useParams();
  const { data, loading, error, reload } = useApi<{ assistant: Assistant; recentCalls: CallRow[] }>(
    `/portal/assistants/${id}`,
  );

  if (loading) return <div className="skeleton" style={{ height: 180 }} />;
  if (error || !data) {
    return <ErrorState title="Asistent" message={error} onRetry={() => void reload()} />;
  }

  return (
    <div className="stack">
      <PageHead title={data.assistant.name} lead={`${data.assistant.phone_number} · ${data.assistant.provider}`} actions={<StatusBadge kind="assistant" value={data.assistant.status} />} />
      <div className="grid grid-2">
        <Card title="Údaje asistenta" subtitle="Jak ho vidí vaši volající">
          <dl className="dl">
            <div style={{ display: "contents" }}><dt>Název</dt><dd>{data.assistant.name}</dd></div>
            <div style={{ display: "contents" }}><dt>Telefonní číslo</dt><dd className="mono">{data.assistant.phone_number}</dd></div>
            <div style={{ display: "contents" }}><dt>Poskytovatel</dt><dd>{data.assistant.provider}</dd></div>
          </dl>
          <p className="notice" style={{ marginTop: 12 }}>
            Technickou konfiguraci a napojení na poskytovatele spravuje váš správce rBoardu.
          </p>
        </Card>
        <Card title="Poslední hovory" flush>
          {data.recentCalls.slice(0, 6).map((call) => (
            <div key={call.id} className="alert-item">
              <div className="alert-body">
                <strong className="mono">{call.caller_number}</strong>
                <p>{dateTimeCz(call.started_at)} · {duration(call.duration_seconds)}</p>
              </div>
            </div>
          ))}
          {data.recentCalls.length === 0 && <Empty>Žádné hovory.</Empty>}
        </Card>
      </div>
    </div>
  );
}

export const _unused = { BarChart, CheckCircle2 };
