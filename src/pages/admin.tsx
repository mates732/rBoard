import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Download,
  ExternalLink,
  PhoneCall,
  Plus,
  Search,
  Trash2,
  Wallet,
} from "lucide-react";
import {
  api,
  czk,
  czk2,
  dateCz,
  dateTimeCz,
  duration,
  idempotencyKey,
  num,
  relative,
  useApi,
  type Assistant,
  type BudgetProfile,
  type ClientRow,
  type Invoice,
  type Notification,
  type Overview,
} from "../api";
import { AssistantEditModal, BudgetBar, BudgetPanel, BudgetRatesModal, PostBudgetBadge, SyncBadge, Switch } from "../components/budget";
import { AssistantCreateModal } from "../components/assistant";
import { ClientFeatures } from "../components/client-features";
import { ClientFinancialPanel, CommercialFields, createCommercialTariffAgreement, defaultCommercial, isPrepaidModel, tariffModelFor, type CommercialForm } from "./commercial-client";
import {
  BarChart,
  Card,
  Delta,
  Donut,
  Empty,
  Kpi,
  MockTag,
  Modal,
  PageHead,
  Progress,
  SERVICE_LABELS,
  StatusBadge,
  Toast,
  TrendChart,
} from "../components/ui";

/* -------------------------------- overview -------------------------------- */

export function AdminOverview() {
  const { data, loading, error } = useApi<Overview>("/admin/overview");

  if (loading) return <div className="stack"><div className="skeleton" style={{ height: 90 }} /><div className="skeleton" style={{ height: 240 }} /></div>;
  if (error || !data) return <Card title="Přehled"><Empty>{error ?? "Data se nepodařilo načíst."}</Empty></Card>;

  const k = data.kpis;
  const topClients = data.clients.slice(0, 5);

  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead
        title="Přehled podnikání"
        lead="Aktuální měsíc napříč klienty, asistenty, spotřebou a financemi."
        actions={<span className="badge neutral">Aktualizováno {new Date().toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit" })}</span>}
      />

      <div className="grid grid-4">
        <Kpi label="Aktivní klienti" value={k.activeClients} foot={<span>{k.totalClients} celkem, {k.totalClients - k.activeClients} pozastaveno</span>} />
        <Kpi
          label="Aktivní asistenti"
          value={k.activeAssistants}
          unit={`/ ${k.totalAssistants}`}
          foot={k.errorAssistants > 0 ? <span style={{ color: "var(--danger)" }}>{k.errorAssistants} s chybou</span> : <span>bez chyb</span>}
        />
        <Kpi label="Hovory tento měsíc" value={num(k.callsNow)} foot={<Delta current={k.callsNow} previous={k.callsPrev} />} />
        <Kpi label="Délka hovorů" value={num(k.minutesNow)} unit="min" foot={<span>průměr {k.callsNow ? Math.round((k.minutesNow * 60) / k.callsNow) : 0} s / hovor</span>} />
      </div>

      <div className="grid grid-4">
        <Kpi label="Spotřeba služeb" value={czk(k.usageNow)} foot={<Delta current={k.usageNow} previous={k.usagePrev} invert />} />
        <Kpi label="Měsíční tržby" value={czk(k.revenue)} foot={<span>{czk(k.mrr)} paušály + {czk(k.usageNow)} spotřeba</span>} />
        <Kpi label="Neuhrazené faktury" value={czk(k.outstanding)} foot={<span style={{ color: k.outstandingCount ? "var(--warn)" : undefined }}>{k.outstandingCount} faktur k úhradě</span>} />
        <Kpi label="Hrubá marže" value={czk(k.margin)} foot={<span>{k.marginPct} % z tržeb · náklady {czk(k.costs)}</span>} />
      </div>

      <div className="grid grid-main">
        <Card title="Tržby a náklady" subtitle="Posledních 6 měsíců" actions={<span className="badge neutral">měsíčně</span>}>
          <TrendChart series={data.series} metric="finance" />
        </Card>
        <Card title="Kritická upozornění" subtitle="Vyžadují pozornost" actions={<Link className="btn sm" to="/admin/upozorneni">Vše</Link>} flush>
          {data.alerts.length === 0 ? (
            <Empty>Žádná otevřená upozornění.</Empty>
          ) : (
            data.alerts.slice(0, 4).map((alert) => (
              <div className="alert-item" key={alert.id}>
                <div className={`alert-icon ${alert.severity === "critical" ? "badge danger" : "badge warn"}`} style={{ border: 0 }}>
                  <AlertTriangle />
                </div>
                <div className="alert-body">
                  <strong>{alert.title}</strong>
                  <p>{alert.body}</p>
                </div>
                <span className="alert-time">{relative(alert.created_at)}</span>
              </div>
            ))
          )}
        </Card>
      </div>

      <div className="grid grid-main">
        <Card title="Největší klienti podle spotřeby" subtitle="Aktuální období" flush>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Klient</th>
                  <th className="num">Asistenti</th>
                  <th className="num">Minuty</th>
                  <th className="num">Spotřeba</th>
                  <th className="num">Neuhrazeno</th>
                </tr>
              </thead>
              <tbody>
                {topClients.map((client) => (
                  <tr key={client.id}>
                    <td>
                      <Link className="table-link" to={`/admin/klienti/${client.id}`}>{client.company_name}</Link>
                      <div className="cell-sub">{client.billing_model === "prepaid" ? "Předplacený kredit" : "Paušál + nadlimit"}</div>
                    </td>
                    <td className="num">{num(client.assistants)}</td>
                    <td className="num">{num(client.minutes)}</td>
                    <td className="num">{czk(client.usage_czk)}</td>
                    <td className="num" style={{ color: Number(client.outstanding) > 0 ? "var(--warn)" : undefined }}>{czk(client.outstanding)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>

        <Card title="Blíží se limitu" subtitle="Upozornění na 75 / 90 / 100 %" flush>
          {data.nearLimit.length === 0 ? <Empty>Žádný klient se neblíží limitu.</Empty> : (
            <div style={{ padding: "4px 18px 14px" }}>
              {data.nearLimit.map((row) => (
                <div key={`${row.clientId}-${row.service}`} style={{ padding: "11px 0", borderBottom: "1px solid var(--line)" }}>
                  <div className="between" style={{ marginBottom: 6 }}>
                    <Link className="table-link" to={`/admin/klienti/${row.clientId}`}>{row.companyName}</Link>
                    <span style={{ fontSize: 11.5, color: "var(--muted)" }}>{SERVICE_LABELS[row.service]}</span>
                  </div>
                  <Progress value={row.used} max={row.limit} />
                  <div className="cell-sub">{num(row.used, 1)} z {num(row.limit)} {row.unit === "minute" ? "min" : "zpráv"}</div>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

/* --------------------------------- clients -------------------------------- */

export function AdminClients() {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [sort, setSort] = useState("name");
  const [creating, setCreating] = useState(false);
  const [confirming, setConfirming] = useState<{ client: ClientRow; mode: "archive" | "delete" } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Archivované klienty server ve výchozím seznamu vynechává – vyžádáme je jen
  // při filtru "Archivovaní", aby se nemíchali do provozního přehledu.
  const path = status === "archived" ? "/admin/clients?archived=true" : "/admin/clients";
  const { data, loading, error, reload } = useApi<{ clients: ClientRow[] }>(path);

  const clients = useMemo(() => {
    const list = data?.clients ?? [];
    const needle = query.trim().toLowerCase();
    return list
      .filter((client) => (status === "all" || status === "archived" ? true : client.status === status))
      .filter((client) =>
        !needle ||
        `${client.company_name} ${client.contact_name} ${client.email} ${client.ico}`
          .toLowerCase()
          .includes(needle),
      )
      .sort((a, b) => {
        if (sort === "usage") return Number(b.budget_used_czk ?? 0) - Number(a.budget_used_czk ?? 0);
        if (sort === "percent") return Number(b.budget_percent ?? 0) - Number(a.budget_percent ?? 0);
        if (sort === "budget") return Number(b.monthly_budget_czk ?? 0) - Number(a.monthly_budget_czk ?? 0);
        return String(a.company_name).localeCompare(String(b.company_name), "cs");
      });
  }, [data, query, status, sort]);

  const summary = useMemo(() => {
    const list = data?.clients ?? [];
    const active = list.filter((c) => !c.archived_at);
    const atRisk = active.filter((c) => (c.budget_percent ?? 0) >= 90).length;
    const postBudget = active.filter((c) => c.post_budget_enabled).length;
    const paused = active.filter((c) => Number(c.budget_paused_assistants ?? 0) > 0).length;
    return { total: active.length, atRisk, postBudget, paused };
  }, [data]);

  function overallStatus(client: ClientRow) {
    if (client.archived_at) return { tone: "neutral", label: "Archivován" };
    if (Number(client.budget_paused_assistants ?? 0) > 0) return { tone: "danger", label: "Pozastaven rozpočtem" };
    if (Number(client.active_assistants ?? 0) > 0) return { tone: "ok", label: "V provozu" };
    if (Number(client.assistant_count ?? 0) > 0) return { tone: "warn", label: "Asistent neběží" };
    return { tone: "neutral", label: "Bez asistenta" };
  }

  async function act() {
    if (!confirming) return;
    setBusy(true);
    try {
      if (confirming.mode === "archive") {
        await api(`/admin/clients/${confirming.client.id}/archive`, { method: "POST", body: JSON.stringify({ archived: true }) });
        setToast(`Klient ${confirming.client.company_name} byl archivován.`);
      } else {
        await api(`/admin/clients/${confirming.client.id}`, { method: "DELETE" });
        setToast(`Klient ${confirming.client.company_name} byl smazán.`);
      }
      setConfirming(null);
      void reload();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Operace se nezdařila.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="Klienti"
        lead="Klientské účty, rozpočty a stav asistentů. Každý klient vidí jen svá data."
        actions={
          <button className="btn primary" onClick={() => setCreating(true)}><Plus /> Nový klient</button>
        }
      />

      <div className="grid grid-4">
        <Kpi label="Aktivních klientů" value={String(summary.total)} foot={<span>bez archivovaných</span>} />
        <Kpi label="Blízko rozpočtu" value={String(summary.atRisk)} foot={<span>90 % a více</span>} />
        <Kpi label="Pokračuje nad rozpočet" value={String(summary.postBudget)} foot={<span>post-budget zapnutý</span>} />
        <Kpi label="Pozastaveno rozpočtem" value={String(summary.paused)} foot={<span>asistenti čekají na nový měsíc</span>} />
      </div>

      <Card
        flush
        title="Seznam klientů"
        subtitle={`${clients.length} záznamů`}
        actions={
          <div className="row wrap" style={{ gap: 8 }}>
            <div className="search">
              <Search />
              <input
                className="input"
                placeholder="Hledat firmu, kontakt, IČO…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                style={{ width: 230 }}
                aria-label="Hledat klienta"
              />
            </div>
            <select className="select" value={status} onChange={(e) => setStatus(e.target.value)} style={{ width: 150 }} aria-label="Filtr stavu">
              <option value="all">Všechny stavy</option>
              <option value="active">Aktivní</option>
              <option value="trial">Zkušební</option>
              <option value="paused">Pozastavení</option>
              <option value="ended">Ukončení</option>
              <option value="archived">Archivovaní</option>
            </select>
            <select className="select" value={sort} onChange={(e) => setSort(e.target.value)} style={{ width: 160 }} aria-label="Řazení">
              <option value="name">Podle názvu</option>
              <option value="usage">Podle čerpání</option>
              <option value="percent">Podle % rozpočtu</option>
              <option value="budget">Podle rozpočtu</option>
            </select>
          </div>
        }
      >
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Klient</th>
                <th>Asistent</th>
                <th className="num">Měsíční rozpočet</th>
                <th className="num">Vyčerpáno</th>
                <th>Zbývá</th>
                <th>Po rozpočtu</th>
                <th>Stav</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {loading && <tr><td colSpan={8}><div className="skeleton" style={{ height: 18 }} /></td></tr>}
              {!loading && clients.length === 0 && (
                <tr><td colSpan={8}><Empty>{error ?? "Žádný klient neodpovídá filtru."}</Empty></td></tr>
              )}
              {clients.map((client) => {
                const state = overallStatus(client);
                const budget = Number(client.monthly_budget_czk ?? 0);
                const used = Number(client.budget_used_czk ?? 0);
                return (
                  <tr key={client.id}>
                    <td>
                      <Link className="table-link" to={`/admin/klienti/${client.id}`}>{client.company_name}</Link>
                      <div className="cell-sub">{client.contact_name} · IČO {client.ico}</div>
                    </td>
                    <td>
                      {Number(client.assistant_count ?? 0) === 0 ? (
                        <span className="cell-sub">žádný</span>
                      ) : Number(client.budget_paused_assistants ?? 0) > 0 ? (
                        <span className="badge danger"><span className="badge-dot" />pozastaven</span>
                      ) : Number(client.active_assistants ?? 0) > 0 ? (
                        <span className="badge ok"><span className="badge-dot" />aktivní</span>
                      ) : (
                        <span className="badge neutral"><span className="badge-dot" />neaktivní</span>
                      )}
                      <div className="cell-sub">{client.active_assistants ?? 0}/{client.assistant_count ?? 0} asistentů</div>
                    </td>
                    <td className="num">{budget > 0 ? czk2(budget) : <span className="cell-sub">bez limitu</span>}</td>
                    <td className="num">
                      {czk2(used)}
                      {budget > 0 && <div className="cell-sub">{num(client.budget_percent, 1)} %</div>}
                    </td>
                    <td><BudgetBar budget={budget} used={used} remaining={client.budget_remaining_czk ?? null} /></td>
                    <td><PostBudgetBadge enabled={Boolean(client.post_budget_enabled)} over={budget > 0 && used >= budget} /></td>
                    <td><span className={`badge ${state.tone}`}><span className="badge-dot" />{state.label}</span></td>
                    <td className="num">
                      <div className="row" style={{ gap: 4, justifyContent: "flex-end" }}>
                        {client.archived_at ? (
                          <button
                            className="btn sm"
                            title="Obnovit klienta z archivu"
                            aria-label={`Obnovit ${client.company_name} z archivu`}
                            onClick={async () => {
                              try {
                                await api(`/admin/clients/${client.id}/archive`, { method: "POST", body: JSON.stringify({ archived: false }) });
                                setToast(`Klient ${client.company_name} byl obnoven z archivu.`);
                                void reload();
                              } catch (err) {
                                setToast(err instanceof Error ? err.message : "Obnovení se nezdařilo.");
                              }
                            }}
                          >
                            <ArchiveRestore size={14} />
                          </button>
                        ) : (
                          <>
                            <button
                              className="btn sm icon"
                              title="Archivovat klienta"
                              aria-label={`Archivovat ${client.company_name}`}
                              onClick={() => setConfirming({ client, mode: "archive" })}
                            >
                              <Archive size={14} />
                            </button>
                            <button
                              className="btn sm icon danger"
                              title="Smazat klienta"
                              aria-label={`Smazat ${client.company_name}`}
                              onClick={() => setConfirming({ client, mode: "delete" })}
                            >
                              <Trash2 size={14} />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {creating && (
        <CreateClientModal
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            setToast("Klient byl vytvořen a může se přihlásit.");
            void reload();
          }}
        />
      )}

      {confirming && (
        <Modal
          title={confirming.mode === "archive" ? "Archivovat klienta" : "Smazat klienta"}
          onClose={() => setConfirming(null)}
          footer={
            <>
              <button className="btn" onClick={() => setConfirming(null)} disabled={busy}>Zrušit</button>
              <button className={`btn ${confirming.mode === "delete" ? "danger" : "primary"}`} onClick={act} disabled={busy}>
                {busy ? "Provádím…" : confirming.mode === "archive" ? "Archivovat" : "Smazat"}
              </button>
            </>
          }
        >
          <p style={{ fontSize: 13.5 }}>
            {confirming.mode === "archive" ? (
              <>
                Klient <strong>{confirming.client.company_name}</strong> se skryje z provozu a jeho asistenti se
                pozastaví. Všechna data, historie i rozpočet zůstanou zachované a klienta lze kdykoliv obnovit.
              </>
            ) : (
              <>
                Smazání je nevratné. Povolí se jen klientovi bez spotřeby, faktur a hovorů — u ostatních použijte
                archivaci. Přihlašovací účet klienta se smaže.
              </>
            )}
          </p>
        </Modal>
      )}

      <p className="notice" style={{ margin: 0 }}>
        Pokud jsou v databázi demo data, mají v rozhraní značku <span className="tag-origin">demo</span>. Produkční záznamy se zobrazují bez označení.
      </p>
    </div>
  );
}

/* ------------------------------ client detail ------------------------------ */

type ClientDetailData = {
  client: ClientRow & { notes: string | null };
  assistants: Assistant[];
  services: { id: string; kind: string; name: string; status: string; monthly_price_czk: string; activated_at: string }[];
  limits: { id: string; service: string; unit: string; included_quantity: number; used: number; amount: number; pct: number }[];
  usage: { service: string; unit: string; quantity: number; amount: number; cost: number }[];
  invoices: Invoice[];
  payments: { id: string; amount_czk: string; method: string; reference: string | null; paid_at: string }[];
  audit: { id: string; action: string; created_at: string; actor_email: string; changes: Record<string, unknown> }[];
  series: { label: string; calls: number; revenueCzk: number; costCzk: number; minutes: number }[];
  callsByDay: { day: string; calls: number; minutes: number }[];
  finance: { revenueNow: number; usageNow: number; costNow: number; marginNow: number; outstanding: number; paidTotal: number };
  budget: BudgetProfile | null;
  budgetHistory: { period: string; budgetCzk: number; postBudgetCzk: number; totalCzk: number; events: number }[];
  recentBillable: {
    id: string;
    service: string;
    event_type: string;
    quantity: string | number;
    unit: string;
    occurred_at: string;
    budgetCzk: number;
    postBudgetCzk: number;
    external_id: string;
    data_origin: string;
  }[];
};

export function AdminClientDetail() {
  const { id } = useParams();
  const { data, loading, error, reload } = useApi<ClientDetailData>(`/admin/clients/${id}`);
  const [tab, setTab] = useState<
    "prehled" | "rozpocet" | "sluzby" | "spotreba" | "finance" | "historie" | "premium"
  >("prehled");
  const [editing, setEditing] = useState(false);
  const [credit, setCredit] = useState(false);
  const [ratesOpen, setRatesOpen] = useState(false);
  const [editingAssistant, setEditingAssistant] = useState<Assistant | null>(null);
  const [createAssistant, setCreateAssistant] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const rates = useApi<{ rates: { service: string; unit: string; rate_czk: string }[] }>("/admin/budget-rates");

  if (loading) return <div className="skeleton" style={{ height: 220 }} />;
  if (error || !data) return <Card title="Detail klienta"><Empty>{error ?? "Klient nebyl nalezen."}</Empty></Card>;

  const c = data.client;

  return (
    <div className="stack">
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title={c.company_name}
        lead={`${c.contact_name} · IČO ${c.ico} · klient od ${dateCz(c.created_at)}`}
        actions={
          <>
            <Link className="btn" to="/admin/klienti">Zpět na klienty</Link>
            <button className="btn" onClick={() => setEditing(true)}>Upravit údaje</button>
            {c.billing_model === "prepaid" && (
              <button className="btn primary" onClick={() => setCredit(true)}><Wallet /> Dobít kredit</button>
            )}
          </>
        }
      />

      <div className="row wrap" style={{ gap: 8 }}>
        <StatusBadge kind="client" value={c.status} />
        <span className="badge neutral">{c.billing_model === "prepaid" ? "Předplacený kredit" : "Paušál + nadlimit"}</span>
        <span className="badge neutral">{c.active_assistants ?? 0} aktivních asistentů</span>
        <MockTag origin="mock" />
      </div>

      <div className="grid grid-4">
        <Kpi label="Výnosy tento měsíc" value={czk(data.finance.revenueNow)} foot={<span>paušál + spotřeba</span>} />
        <Kpi label="Spotřeba služeb" value={czk(data.finance.usageNow)} foot={<span>Vapi, SMS, integrace</span>} />
        <Kpi label="Hrubá marže" value={czk(data.finance.marginNow)} foot={<span>náklady {czk(data.finance.costNow)}</span>} />
        <Kpi
          label={c.billing_model === "prepaid" ? "Zůstatek kreditu" : "Neuhrazeno"}
          value={czk(c.billing_model === "prepaid" ? c.credit_balance_czk : data.finance.outstanding)}
          foot={<span>{c.billing_model === "prepaid" ? `práh upozornění ${c.credit_threshold_pct} %` : `${data.invoices.filter((i) => i.status === "due" || i.status === "overdue").length} faktur`}</span>}
        />
      </div>

      <div className="tabs">
        {([
          ["prehled", "Přehled"],
          ["rozpocet", "Rozpočet"],
          ["sluzby", "Služby a asistenti"],
          ["spotreba", "Spotřeba a limity"],
          ["finance", "Finance"],
          ["historie", "Historie změn"],
          ["premium", "Prémiové funkce"],
        ] as const).map(([key, label]) => (
          <button key={key} className={tab === key ? "active" : ""} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>

      {tab === "prehled" && (
        <div className="grid grid-main">
          <div className="stack">
            <Card title="Vývoj klienta" subtitle="Tržby, náklady a hovory za 6 měsíců">
              <TrendChart series={data.series} metric="finance" />
            </Card>
            <Card title="Hovory za posledních 30 dní" subtitle="Denní objem">
              <BarChart points={data.callsByDay.slice(-14).map((d) => ({ label: d.day.slice(8), value: d.calls }))} />
            </Card>
          </div>
          <div className="stack">
            <Card
              title="Měsíční rozpočet"
              subtitle={data.budget?.period ? `období ${data.budget.period}` : undefined}
              actions={<button className="btn sm" onClick={() => setTab("rozpocet")}>Upravit</button>}
            >
              {data.budget ? (
                <div className="stack" style={{ gap: 10 }}>
                  <div className="budget-meters" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
                    <div>
                      <div className="kpi-label">Rozpočet</div>
                      <div className="budget-figure sm">{data.budget.budgetCzk > 0 ? czk2(data.budget.budgetCzk) : "bez limitu"}</div>
                    </div>
                    <div>
                      <div className="kpi-label">Vyčerpáno</div>
                      <div className="budget-figure sm">{czk2(data.budget.usedCzk)}</div>
                    </div>
                    <div>
                      <div className="kpi-label">Zbývá</div>
                      <div className="budget-figure sm">{data.budget.budgetCzk > 0 ? czk2(data.budget.remainingCzk) : "—"}</div>
                    </div>
                  </div>
                  <Progress value={data.budget.usedCzk} max={data.budget.budgetCzk || 1} />
                  <div className="row wrap" style={{ gap: 8 }}>
                    <PostBudgetBadge enabled={data.budget.postBudgetEnabled} over={data.budget.budgetCzk > 0 && data.budget.usedCzk >= data.budget.budgetCzk} />
                    {data.budget.postBudgetCzk > 0 && (
                      <span className="badge warn">nad rozpočet {czk2(data.budget.postBudgetCzk)}</span>
                    )}
                  </div>
                </div>
              ) : (
                <Empty>Rozpočet není nastaven.</Empty>
              )}
            </Card>
            <Card title="Fakturační údaje">
              <dl className="dl">
                <dt>Společnost</dt><dd>{c.company_name}</dd>
                <dt>Kontakt</dt><dd>{c.contact_name}</dd>
                <dt>E-mail</dt><dd>{c.email}</dd>
                <dt>Telefon</dt><dd>{c.phone}</dd>
                <dt>IČO / DIČ</dt><dd>{c.ico} / {c.dic ?? "—"}</dd>
                <dt>Adresa</dt><dd>{c.street}, {c.zip} {c.city}</dd>
                <dt>Účtování</dt><dd>{c.billing_model === "prepaid" ? "Předplacený kredit" : `Paušál ${czk(c.monthly_fee_czk)} / měs.`}</dd>
                <dt>Zahrnuto</dt><dd>{num(c.included_minutes)} minut / měsíc</dd>
                <dt>Nadlimit</dt><dd>{Number(c.overage_rate_czk).toLocaleString("cs-CZ")} Kč / min</dd>
              </dl>
              {c.notes && <p style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--line)", fontSize: 12.5, color: "var(--muted)" }}>{c.notes}</p>}
            </Card>
            <Card title="Aktivní služby" flush>
              <div style={{ padding: "8px 18px 14px" }}>
                {data.services.map((service) => (
                  <div key={service.id} className="between" style={{ padding: "7px 0", fontSize: 13, borderBottom: "1px solid var(--line)" }}>
                    <span>{service.name}</span>
                    <span className="mono" style={{ color: "var(--muted)" }}>{czk(service.monthly_price_czk)}</span>
                  </div>
                ))}
                {data.services.length === 0 && <Empty>Žádné služby.</Empty>}
              </div>
            </Card>
          </div>
        </div>
      )}

      {tab === "rozpocet" && (
        <div className="grid grid-main">
          <div className="stack">
            <Card title="Měsíční rozpočet" subtitle={`Období ${data.budget?.period ?? "—"} · Europe/Prague`}>
              {data.budget ? (
                <BudgetPanel
                  clientId={c.id}
                  budget={data.budget}
                  rates={rates.data?.rates ?? []}
                  onSaved={() => { void reload(); void rates.reload(); }}
                  onToast={(message) => { setToast(message); void reload(); }}
                  onEditRates={() => setRatesOpen(true)}
                />
              ) : (
                <Empty>Rozpočet se nepodařilo načíst.</Empty>
              )}
            </Card>

            <Card
              title="Historie po měsících"
              subtitle="Běžná spotřeba a spotřeba nad rozpočet"
              flush
            >
              {data.budgetHistory.length > 0 && (
                <div style={{ padding: "14px 16px 6px" }}>
                  <div className="budget-history">
                    {(() => {
                      // Měřítko: nejvyšší celkový měsíc, aby byly měsíce srovnatelné.
                      const max = Math.max(
                        ...data.budgetHistory.map((row) => Math.max(row.budgetCzk + row.postBudgetCzk, 1)),
                      );
                      return data.budgetHistory
                        .slice()
                        .reverse()
                        .map((row) => {
                          const total = row.budgetCzk + row.postBudgetCzk;
                          const baseWidth = (row.budgetCzk / max) * 100;
                          const overWidth = (row.postBudgetCzk / max) * 100;
                          return (
                            <div className="budget-history-row" key={row.period}>
                              <span className="mono cell-sub">{row.period}</span>
                              <div
                                className="budget-history-bar"
                                title={`${row.period}: ${czk2(row.budgetCzk)} do rozpočtu${row.postBudgetCzk > 0 ? ` + ${czk2(row.postBudgetCzk)} nad rozpočet` : ""}`}
                              >
                                <span className="base" style={{ width: `${baseWidth}%` }} />
                                <span className="over" style={{ width: `${overWidth}%` }} />
                              </div>
                              <span className="num" style={{ fontSize: 12 }}>{czk2(total)}</span>
                            </div>
                          );
                        });
                    })()}
                  </div>
                </div>
              )}
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Období</th>
                      <th className="num">Do rozpočtu</th>
                      <th className="num">Nad rozpočet</th>
                      <th className="num">Celkem</th>
                      <th className="num">Událostí</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.budgetHistory.map((row) => (
                      <tr key={row.period}>
                        <td className="strong mono">{row.period}</td>
                        <td className="num">{czk2(row.budgetCzk)}</td>
                        <td className="num" style={{ color: row.postBudgetCzk > 0 ? "var(--warn)" : undefined }}>
                          {czk2(row.postBudgetCzk)}
                        </td>
                        <td className="num">{czk2(row.totalCzk)}</td>
                        <td className="num">{row.events}</td>
                      </tr>
                    ))}
                    {data.budgetHistory.length === 0 && (
                      <tr><td colSpan={5}><Empty>Zatím žádná spotřeba.</Empty></td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>

          <Card title="Poslední účtované události" subtitle="Idempotence podle external_id" flush>
            <div style={{ padding: "4px 16px 14px" }}>
              {data.recentBillable.map((event) => (
                <div key={event.id} style={{ padding: "9px 0", borderBottom: "1px solid var(--line)", fontSize: 12.5 }}>
                  <div className="between">
                    <span>
                      {SERVICE_LABELS[event.service] ?? event.service}
                      <span className="cell-sub" style={{ display: "inline", marginLeft: 6 }}>
                        {num(event.quantity, 1)} {event.unit}
                      </span>
                    </span>
                    <span className="mono">{czk2(event.budgetCzk + event.postBudgetCzk)}</span>
                  </div>
                  <div className="between" style={{ marginTop: 2 }}>
                    <span className="cell-sub">
                      {dateTimeCz(event.occurred_at)}
                      {event.postBudgetCzk > 0 && (
                        <span style={{ color: "var(--warn)" }}> · nad rozpočet {czk2(event.postBudgetCzk)}</span>
                      )}
                    </span>
                    <MockTag origin={event.data_origin} />
                  </div>
                </div>
              ))}
              {data.recentBillable.length === 0 && <Empty>Žádné události.</Empty>}
            </div>
          </Card>
        </div>
      )}

      {tab === "sluzby" && (
        <Card
          title="Virtuální asistenti"
          subtitle="rBoard vede existující asistenty Vapi – sám je nevytváří"
          actions={<button className="btn sm primary" onClick={() => setCreateAssistant(true)}><Plus /> Přidat asistenta</button>}
          flush
        >
          <div className="table-wrap">
            <table>
              <thead><tr><th>Název</th><th>Číslo</th><th>Vapi</th><th>Stav</th><th>U Vapi</th><th className="num">Minuty</th><th></th></tr></thead>
              <tbody>
                {data.assistants.map((assistant) => (
                  <tr key={assistant.id}>
                    <td className="strong">{assistant.name} <MockTag origin={assistant.data_origin} /></td>
                    <td className="mono">{assistant.phone_number}</td>
                    <td>
                      <div className="vapi-cell">
                        <span className="cell-sub mono">{assistant.external_id}</span>
                        {assistant.dashboard_url ? (
                          <a className="vapi-link" href={assistant.dashboard_url} target="_blank" rel="noreferrer noopener">
                            <ExternalLink /> Vapi dashboard
                          </a>
                        ) : (
                          <span className="cell-sub">odkaz není vyplněn</span>
                        )}
                      </div>
                    </td>
                    <td>
                      <StatusBadge kind="assistant" value={assistant.status} />
                      {assistant.budget_paused && <div className="cell-sub" style={{ color: "var(--danger)" }}>pozastaven rozpočtem</div>}
                    </td>
                    <td><SyncBadge assistant={assistant} /></td>
                    <td className="num">{num(assistant.minutes)}</td>
                    <td className="num"><button className="btn sm" onClick={() => setEditingAssistant(assistant)}>Upravit</button></td>
                  </tr>
                ))}
                {data.assistants.length === 0 && (
                  <tr>
                    <td colSpan={6}>
                      <Empty>
                        Tento klient zatím nemá asistenta.{" "}
                        <button className="btn sm primary" onClick={() => setCreateAssistant(true)}><Plus /> Přidat asistenta</button>
                      </Empty>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/*
        Samostatná sekce: prémiové funkce jsou volitelné rozšíření portálu,
        ne součást běžné konfigurace klienta. Vypnutí jen zavře přístup.
      */}
      {tab === "premium" && (
        <div className="stack" style={{ gap: 18 }}>
          <div className="card" style={{ padding: "14px 18px" }}>
            <p style={{ margin: 0, fontSize: 12.5, color: "var(--muted)", lineHeight: 1.65 }}>
              Prémiové funkce rozšiřují klientský portál. Po zapnutí se klientovi
              v levém menu objeví nová stránka. Vypnutím se nic nemaže – historie
              zůstává a po opětovném zapnutí je zase celá.
            </p>
          </div>
          <ClientFeatures clientId={c.id} />
        </div>
      )}

      {tab === "spotreba" && (
        <div className="grid grid-main">
          <Card title="Spotřeba podle služeb" subtitle="Aktuální období" flush>
            <div className="table-wrap">
              <table>
                <thead><tr><th>Služba</th><th className="num">Množství</th><th className="num">Vyčísleno</th><th className="num">Náklad</th></tr></thead>
                <tbody>
                  {data.usage.map((row) => (
                    <tr key={row.service}>
                      <td>{SERVICE_LABELS[row.service] ?? row.service}</td>
                      <td className="num">{num(row.quantity, 1)} {row.unit === "minute" ? "min" : ""}</td>
                      <td className="num">{czk(row.amount)}</td>
                      <td className="num" style={{ color: "var(--muted)" }}>{czk(row.cost)}</td>
                    </tr>
                  ))}
                  {data.usage.length === 0 && <tr><td colSpan={4}><Empty>Bez spotřeby.</Empty></td></tr>}
                </tbody>
              </table>
            </div>
          </Card>
          <Card title="Limity a čerpání" subtitle="Upozornění při 75 / 90 / 100 %">
            {data.limits.map((limit) => (
              <div key={limit.id} style={{ marginBottom: 16 }}>
                <div className="between" style={{ marginBottom: 5 }}>
                  <span style={{ fontSize: 13 }}>{SERVICE_LABELS[limit.service] ?? limit.service}</span>
                  <span style={{ fontSize: 12, color: "var(--muted)" }}>{num(limit.used, 1)} / {num(limit.included_quantity)}</span>
                </div>
                <Progress value={limit.used} max={limit.included_quantity} />
              </div>
            ))}
            {data.limits.length === 0 && <Empty>Limity nejsou nastavené.</Empty>}
          </Card>
        </div>
      )}

      {tab === "finance" && (
        <div className="stack">
          <ClientFinancialPanel clientId={c.id} />
          <div className="grid grid-3">
            <Card><div className="kpi-label">Uhrazeno celkem</div><div className="kpi-value" style={{ marginTop: 8 }}>{czk(data.finance.paidTotal)}</div></Card>
            <Card><div className="kpi-label">Neuhrazeno</div><div className="kpi-value" style={{ marginTop: 8 }}>{czk(data.finance.outstanding)}</div></Card>
            <Card><div className="kpi-label">Náklady na provoz</div><div className="kpi-value" style={{ marginTop: 8 }}>{czk(data.finance.costNow)}</div></Card>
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
        </div>
      )}

      {tab === "historie" && (
        <Card title="Historie změn" subtitle="Audit log tohoto klienta" flush>
          <div style={{ padding: "6px 18px 16px" }}>
            {data.audit.map((entry) => (
              <div key={entry.id} style={{ padding: "10px 0", borderBottom: "1px solid var(--line)", fontSize: 12.5 }}>
                <div className="between">
                  <span className="mono" style={{ fontWeight: 560 }}>{entry.action}</span>
                  <span style={{ color: "var(--muted)" }}>{dateTimeCz(entry.created_at)}</span>
                </div>
                <div style={{ color: "var(--muted)", marginTop: 2 }}>{entry.actor_email}</div>
              </div>
            ))}
            {data.audit.length === 0 && <Empty>Zatím žádné zaznamenané změny.</Empty>}
          </div>
        </Card>
      )}

      {editing && <ClientEditModal client={c} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); setToast("Údaje klienta byly uloženy."); void reload(); }} />}
      {ratesOpen && (
        <BudgetRatesModal
          rates={rates.data?.rates ?? []}
          onClose={() => setRatesOpen(false)}
          onSaved={() => { setRatesOpen(false); setToast("Sazebník byl uložen."); void rates.reload(); void reload(); }}
        />
      )}
      {editingAssistant && (
        <AssistantEditModal
          assistant={editingAssistant}
          onClose={() => setEditingAssistant(null)}
          onSaved={() => { setEditingAssistant(null); setToast("Asistent byl upraven."); void reload(); }}
        />
      )}
      {createAssistant && (
        <AssistantCreateModal
          clientId={c.id}
          clientName={c.company_name}
          onClose={() => setCreateAssistant(false)}
          onCreated={(assistant) => {
            setCreateAssistant(false);
            setToast(`Asistent ${assistant.name} byl založen. Stav u Vapi je zatím neověřený.`);
            void reload();
          }}
        />
      )}
      {credit && (
        <CreditModal
          clientId={c.id}
          onClose={() => setCredit(false)}
          onSaved={(balance) => { setCredit(false); setToast(`Kredit dobit. Nový zůstatek: ${czk(balance)}`); void reload(); }}
        />
      )}
    </div>
  );
}

/** Výchozí rozpočtové nastavení, které předvyplní formulář nového klienta. */
type BudgetDefaultsData = {
  defaults: { monthlyBudgetCzk: number; postBudgetEnabled: boolean; source: string };
  rates: { service: string; unit: string; rateCzk: number; isDefault: boolean }[];
};

const RATE_LABELS: Record<string, string> = {
  vapi: "Vapi hovor",
  sms: "SMS",
  whatsapp: "WhatsApp",
  email: "E-mail",
  other: "Ostatní",
};

function CreateClientModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [form, setForm] = useState({
    company_name: "",
    contact_name: "",
    email: "",
    phone: "",
    ico: "",
    street: "",
    city: "",
    zip: "",
    billing_model: "subscription" as "subscription" | "prepaid",
    monthly_fee_czk: 0,
    included_minutes: 0,
    overage_rate_czk: 0,
    credit_balance_czk: 0,
    password: "",
    status: "active" as "trial" | "active",
  });

  // Rozpočet: výchozí stav je „převzít globální nastavení“.
  const defaults = useApi<BudgetDefaultsData>("/admin/budget-defaults");
  const [budgetInherit, setBudgetInherit] = useState(true);
  const [budgetCzk, setBudgetCzk] = useState(0);
  const [postBudget, setPostBudget] = useState(false);
  const [postInherit, setPostInherit] = useState(true);
  const [ratesCustom, setRatesCustom] = useState(false);
  const [rateOverrides, setRateOverrides] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState(false);

  // Volitelný první asistent – zakládá se ve stejné transakci jako klient.
  const [withAssistant, setWithAssistant] = useState(false);
  const [assistant, setAssistant] = useState({
    name: "",
    phone_number: "",
    external_id: "",
    phone_number_id: "",
    dashboard_url: "",
  });
  const setAssistantField = (key: keyof typeof assistant, value: string) =>
    setAssistant((prev) => ({ ...prev, [key]: value }));

  const [commercial, setCommercial] = useState<CommercialForm>(defaultCommercial);
  const patchCommercial = (patch: Partial<CommercialForm>) =>
    setCommercial((prev) => ({ ...prev, ...patch }));

  // Předvyplnit jen jednou – uživatelův zásah se nesmí přepsat.
  useEffect(() => {
    if (!defaults.data || touched) return;
    setBudgetCzk(defaults.data.defaults.monthlyBudgetCzk);
    setPostBudget(defaults.data.defaults.postBudgetEnabled);
  }, [defaults.data, touched]);

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof form, value: string | number) => setForm((prev) => ({ ...prev, [key]: value }));

  const effectiveBudget = budgetInherit ? defaults.data?.defaults.monthlyBudgetCzk ?? 0 : budgetCzk;
  const effectivePost = postInherit ? defaults.data?.defaults.postBudgetEnabled ?? false : postBudget;
  const effectiveRates = (defaults.data?.rates ?? []).map((rate) => {
    const raw = rateOverrides[rate.service];
    const custom = ratesCustom && raw !== undefined && raw !== "" ? Number(raw) : null;
    return { ...rate, value: custom ?? rate.rateCzk, custom: custom !== null };
  });

  // Co brání odeslání u asistenta – stejná pravidla jako na serveru.
  const assistantProblems: string[] = [];
  if (withAssistant) {
    if (assistant.name.trim().length < 2) assistantProblems.push("název asistenta");
    if (assistant.phone_number.trim().length < 5) assistantProblems.push("telefonní číslo asistenta");
    if (assistant.external_id.trim().length < 3) assistantProblems.push("Vapi Assistant ID");
    if (assistant.dashboard_url && !/^https:\/\//i.test(assistant.dashboard_url.trim())) {
      assistantProblems.push("odkaz musí začínat https://");
    }
  }

  function validate(): string | null {
    if (assistantProblems.length) return `U asistenta chybí nebo je neplatné: ${assistantProblems.join(", ")}.`;
    if (!Number.isFinite(effectiveBudget) || effectiveBudget < 0) return "Rozpočet nesmí být záporný.";
    if (effectiveBudget > 10_000_000) return "Rozpočet je nepřiměřeně vysoký.";
    if (/\.\d{3,}/.test(String(effectiveBudget))) return "Rozpočet má nejvýše 2 desetinná místa.";
    for (const rate of effectiveRates) {
      if (!Number.isFinite(rate.value) || rate.value < 0) return `Sazba ${RATE_LABELS[rate.service] ?? rate.service} nesmí být záporná.`;
      if (rate.value > 10_000) return `Sazba ${RATE_LABELS[rate.service] ?? rate.service} je nepřiměřeně vysoká.`;
    }
    return null;
  }

  async function save() {
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const rates = ratesCustom
        ? Object.fromEntries(
            effectiveRates.filter((r) => r.custom).map((r) => [r.service, r.value]),
          )
        : undefined;
      const created = await api<{ client: { id: string } }>("/admin/clients", {
        method: "POST",
        body: JSON.stringify({
          ...form,
          ...(commercial.enabled
            ? {
                billing_model: isPrepaidModel(commercial.model) ? "prepaid" : "subscription",
                credit_balance_czk: 0,
              }
            : {}),
          // Vynechané pole = backend převezme globální výchozí hodnotu.
          ...(budgetInherit ? {} : { monthly_budget_czk: budgetCzk }),
          ...(postInherit ? {} : { post_budget_enabled: postBudget }),
          ...(rates && Object.keys(rates).length ? { rates } : {}),
          // Klient i první asistent vznikají v jedné transakci na serveru.
          ...(withAssistant
            ? {
                assistant: {
                  name: assistant.name.trim(),
                  phone_number: assistant.phone_number.trim(),
                  external_id: assistant.external_id.trim(),
                  ...(assistant.phone_number_id.trim() ? { phone_number_id: assistant.phone_number_id.trim() } : {}),
                  ...(assistant.dashboard_url.trim() ? { dashboard_url: assistant.dashboard_url.trim() } : {}),
                },
              }
            : {}),
        }),
      });
      if (commercial.enabled) {
        try {
          await createCommercialTariffAgreement(created.client.id, commercial, {
            name: form.company_name,
            monthlyFee: form.monthly_fee_czk,
            includedMinutes: form.included_minutes,
            overagePrice: form.overage_rate_czk,
          });
          if (isPrepaidModel(commercial.model) && Number(form.credit_balance_czk) > 0) {
            await api(`/admin/pricing/clients/${created.client.id}/credit`, {
              method: "POST",
              body: JSON.stringify({
                amountCzk: form.credit_balance_czk,
                idempotencyKey: idempotencyKey(),
                reason: "počáteční kredit",
              }),
            });
          }
        } catch (cerr) {
          setError(`Klient byl vytvořen, ale komerční nastavení se nedokončilo: ${cerr instanceof Error ? cerr.message : "neznámá chyba"}. Tarif a dohodu lze nastavit v detailu klienta.`);
          onCreated();
          return;
        }
      }
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Vytvoření se nezdařilo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Nový klient"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Zrušit</button>
          <button
            className="btn primary"
            onClick={save}
            disabled={busy || !form.company_name.trim() || !form.email.trim() || !form.password || assistantProblems.length > 0}
          >
            {busy ? "Vytvářím…" : "Vytvořit klienta"}
          </button>
        </>
      }
    >
      <div className="stack" style={{ gap: 14 }}>
        {error && <div className="error-box">{error}</div>}
        <div className="form-grid">
          <div className="field"><label>Společnost</label><input className="input" value={form.company_name} onChange={(e) => set("company_name", e.target.value)} /></div>
          <div className="field"><label>Kontaktní osoba</label><input className="input" value={form.contact_name} onChange={(e) => set("contact_name", e.target.value)} /></div>
          <div className="field"><label>E-mail (přihlášení)</label><input className="input" type="email" value={form.email} onChange={(e) => set("email", e.target.value)} /></div>
          <div className="field"><label>Telefon</label><input className="input" value={form.phone} onChange={(e) => set("phone", e.target.value)} /></div>
          <div className="field"><label>IČO</label><input className="input" inputMode="numeric" value={form.ico} onChange={(e) => set("ico", e.target.value)} /></div>
          <div className="field"><label>Ulice a číslo</label><input className="input" value={form.street} onChange={(e) => set("street", e.target.value)} /></div>
          <div className="field"><label>Město</label><input className="input" value={form.city} onChange={(e) => set("city", e.target.value)} /></div>
          <div className="field"><label>PSČ</label><input className="input" value={form.zip} onChange={(e) => set("zip", e.target.value)} /></div>
          <div className="field">
            <label>Způsob účtování</label>
            <select className="select" value={form.billing_model} onChange={(e) => set("billing_model", e.target.value)}>
              <option value="subscription">Měsíční paušál</option>
              <option value="prepaid">Předplacený kredit</option>
            </select>
          </div>
          <div className="field">
            <label>Stav</label>
            <select className="select" value={form.status} onChange={(e) => set("status", e.target.value)}>
              <option value="active">Aktivní</option>
              <option value="trial">Zkušební</option>
            </select>
          </div>
          <div className="field"><label>Měsíční paušál (Kč)</label><input className="input" type="number" min={0} value={form.monthly_fee_czk} onChange={(e) => set("monthly_fee_czk", Number(e.target.value))} /></div>
          <div className="field"><label>Zahrnuté minuty</label><input className="input" type="number" min={0} value={form.included_minutes} onChange={(e) => set("included_minutes", Number(e.target.value))} /></div>
          <div className="field"><label>Nadlimitní sazba (Kč/min)</label><input className="input" type="number" min={0} step="0.1" value={form.overage_rate_czk} onChange={(e) => set("overage_rate_czk", Number(e.target.value))} /></div>
          <div className="field"><label>Počáteční kredit (Kč)</label><input className="input" type="number" min={0} value={form.credit_balance_czk} onChange={(e) => set("credit_balance_czk", Number(e.target.value))} /></div>
        </div>

        <div className="stack" style={{ gap: 10, paddingTop: 4, borderTop: "1px solid var(--line)" }}>
          <strong style={{ fontSize: 13 }}>Komerční nastavení &amp; limity</strong>
          <CommercialFields value={commercial} onChange={patchCommercial} />
        </div>

        {/* ---------------------------- rozpočet ---------------------------- */}
        <div className="stack" style={{ gap: 10, paddingTop: 4, borderTop: "1px solid var(--line)" }}>
          <div className="between" style={{ alignItems: "baseline" }}>
            <strong style={{ fontSize: 13 }}>Měsíční rozpočet a režim</strong>
            <span className="hint">
              {defaults.data
                ? defaults.data.defaults.source === "database"
                  ? "Výchozí hodnoty z globálního nastavení"
                  : "Globální nastavení není uložené – použity neutrální hodnoty"
                : defaults.loading
                  ? "Načítám výchozí hodnoty…"
                  : "Výchozí hodnoty se nepodařilo načíst"}
            </span>
          </div>

          <Switch
            checked={budgetInherit}
            onChange={(next) => { setTouched(true); setBudgetInherit(next); }}
            label="Převzít výchozí měsíční rozpočet"
            hint={
              budgetInherit
                ? `Nový klient dostane ${czk2(effectiveBudget)}${effectiveBudget > 0 ? " měsíčně" : " – bez limitu"}.`
                : "Zadejte částku jen pro tohoto klienta."
            }
          />

          {!budgetInherit && (
            <div className="field">
              <label htmlFor="new-budget">Vlastní měsíční rozpočet (Kč)</label>
              <input
                id="new-budget"
                className="input"
                type="number"
                min={0}
                max={10_000_000}
                step="0.01"
                value={budgetCzk}
                onChange={(e) => { setTouched(true); setBudgetCzk(Number(e.target.value)); }}
                style={{ width: 190 }}
              />
              <span className="hint">0 znamená bez limitu. Přesná částka na haléře.</span>
            </div>
          )}

          <Switch
            checked={postInherit}
            onChange={(next) => { setTouched(true); setPostInherit(next); }}
            label="Převzít výchozí režim po vyčerpání rozpočtu"
            hint={
              postInherit
                ? `Platí výchozí nastavení: ${effectivePost ? "asistent pokračuje za sazebník" : "asistent se pozastaví"}.`
                : undefined
            }
          />
          {!postInherit && (
            <Switch
              checked={postBudget}
              onChange={(next) => { setTouched(true); setPostBudget(next); }}
              label="Pokračovat po vyčerpání rozpočtu"
              hint={
                postBudget
                  ? "Spotřeba nad rozpočet se účtuje podle sazebníku a vede odděleně."
                  : "Po dosažení rozpočtu se asistent pozastaví a další spotřeba se odmítne (HTTP 402)."
              }
            />
          )}

          <Switch
            checked={ratesCustom}
            onChange={(next) => { setTouched(true); setRatesCustom(next); }}
            label="Přizpůsobit sazby nad rozpočet"
            hint={
              ratesCustom
                ? "Vyplněná sazba platí jen pro tohoto klienta. Ostatní zůstanou převzaté z výchozího sazebníku."
                : "Klient převezme výchozí sazebník. Pozdější změna výchozích sazeb už jeho ceny nezmění."
            }
          />
          {ratesCustom && (
            <div className="form-grid">
              {effectiveRates.map((rate) => (
                <div className="field" key={rate.service}>
                  <label>{RATE_LABELS[rate.service] ?? rate.service} (Kč / {rate.unit})</label>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    step="0.01"
                    placeholder={String(rate.rateCzk)}
                    value={rateOverrides[rate.service] ?? ""}
                    onChange={(e) => { setTouched(true); setRateOverrides((prev) => ({ ...prev, [rate.service]: e.target.value })); }}
                  />
                  <span className="hint">
                    {rateOverrides[rate.service] ? `Vlastní sazba` : `Převzato ${num(rate.rateCzk, 2)} Kč`}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Souhrn před uložením – aby bylo vidět, co se opravdu uloží. */}
          <div className="budget-post" style={{ borderTop: "1px solid var(--line)", paddingTop: 8 }}>
            <div>
              <div className="kpi-label">Uloží se rozpočet</div>
              <div className="budget-figure sm">{effectiveBudget > 0 ? czk2(effectiveBudget) : "bez limitu"}</div>
              <div className="cell-sub">{budgetInherit ? "převzato" : "vlastní"}</div>
            </div>
            <div>
              <div className="kpi-label">Po vyčerpání</div>
              <div className="budget-figure sm">{effectivePost ? "pokračuje" : "pozastaví se"}</div>
              <div className="cell-sub">{postInherit ? "převzato" : "vlastní"}</div>
            </div>
            <div className="cell-sub">
              Sazby: {effectiveRates.map((r) => `${RATE_LABELS[r.service] ?? r.service} ${num(r.value, 2)} Kč`).join(" · ") || "—"}
            </div>
          </div>
        </div>

        {/* ------------------------ první asistent ------------------------- */}
        <div className="stack" style={{ gap: 10, paddingTop: 4, borderTop: "1px solid var(--line)" }}>
          <Switch
            checked={withAssistant}
            onChange={(v) => { setTouched(true); setWithAssistant(v); }}
            label="Založit hned prvního asistenta"
            hint={
              withAssistant
                ? "Klient i asistent vzniknou jedním krokem. Když cokoliv selže, nezůstane ani jedno."
                : "Asistenta můžete přidat i později v detailu klienta, záložka Služby a asistenti."
            }
          />

          {withAssistant && (
            <>
              <p className="notice" style={{ margin: 0 }}>
                rBoard asistenta u Vapi <strong>nevytváří</strong>. Zadejte ID asistenta, který už u Vapi existuje.
                Stav u Vapi zůstane neověřený, dokud ho nepotvrdí ověření.
              </p>
              <div className="form-grid">
                <div className="field">
                  <label>Název asistenta</label>
                  <input
                    className="input"
                    value={assistant.name}
                    onChange={(e) => setAssistantField("name", e.target.value)}
                    placeholder="Recepce – Praha"
                  />
                </div>
                <div className="field">
                  <label>Telefonní číslo</label>
                  <input
                    className="input mono"
                    value={assistant.phone_number}
                    onChange={(e) => setAssistantField("phone_number", e.target.value)}
                    placeholder="+420 777 123 456"
                  />
                </div>
                <div className="field">
                  <label>Vapi Assistant ID</label>
                  <input
                    className="input mono"
                    value={assistant.external_id}
                    onChange={(e) => setAssistantField("external_id", e.target.value)}
                    placeholder="6f1c9a2e-…"
                  />
                  <span className="hint">Povinné. Skutečné ID z Vapi, ne vymyšlené.</span>
                </div>
                <div className="field">
                  <label>Vapi Phone Number ID <span className="hint">(nepovinné)</span></label>
                  <input
                    className="input mono"
                    value={assistant.phone_number_id}
                    onChange={(e) => setAssistantField("phone_number_id", e.target.value)}
                  />
                  <span className="hint">Bez něj se číslo dohledá podle Assistant ID.</span>
                </div>
                <div className="field" style={{ gridColumn: "1 / -1" }}>
                  <label>Odkaz do Vapi dashboardu <span className="hint">(nepovinné)</span></label>
                  <input
                    className="input"
                    value={assistant.dashboard_url}
                    onChange={(e) => setAssistantField("dashboard_url", e.target.value)}
                    placeholder="https://dashboard.vapi.ai/assistants/…"
                  />
                </div>
              </div>
            </>
          )}
        </div>

        {/* ---------------------- souhrn před uložením --------------------- */}
        <div className="stack" style={{ gap: 8, paddingTop: 4, borderTop: "1px solid var(--line)" }}>
          <strong style={{ fontSize: 13 }}>Souhrn před vytvořením</strong>
          <div className="form-grid" style={{ fontSize: 12.5 }}>
            <div>
              <div className="kpi-label">Společnost</div>
              <div>{form.company_name.trim() || <span className="cell-sub">nevyplněno</span>}</div>
              <div className="cell-sub">{form.contact_name || "—"} · {form.email || "bez e-mailu"}</div>
            </div>
            <div>
              <div className="kpi-label">Fakturace</div>
              <div>{form.billing_model === "prepaid" ? "Předplacený kredit" : "Měsíční paušál"}</div>
              <div className="cell-sub">
                {form.monthly_fee_czk > 0 ? `${czk2(form.monthly_fee_czk)} / měsíc` : "bez paušálu"}
                {form.included_minutes > 0 ? ` · ${num(form.included_minutes)} min` : ""}
              </div>
            </div>
            <div>
              <div className="kpi-label">Asistent</div>
              {withAssistant ? (
                <>
                  <div>{assistant.name.trim() || <span className="cell-sub">chybí název</span>}</div>
                  <div className="cell-sub mono">{assistant.external_id.trim() || "chybí Vapi ID"}</div>
                </>
              ) : (
                <div className="cell-sub">zatím žádný</div>
              )}
            </div>
            <div>
              <div className="kpi-label">Měsíční rozpočet</div>
              <div className="budget-figure sm">{effectiveBudget > 0 ? czk2(effectiveBudget) : "bez limitu"}</div>
              <div className="cell-sub">{budgetInherit ? "převzato z výchozích hodnot" : "vlastní pro klienta"}</div>
            </div>
            <div>
              <div className="kpi-label">Po vyčerpání rozpočtu</div>
              <div>{effectivePost ? "pokračuje za sazebník" : "asistent se pozastaví"}</div>
              <div className="cell-sub">{postInherit ? "převzato z výchozích hodnot" : "vlastní pro klienta"}</div>
            </div>
            <div>
              <div className="kpi-label">Sazby nad rozpočet</div>
              <div className="cell-sub">
                {effectiveRates.length
                  ? effectiveRates
                      .map((r) => `${RATE_LABELS[r.service] ?? r.service} ${num(r.value, 2)} Kč${r.custom ? " (vlastní)" : " (převzato)"}`)
                      .join(" · ")
                  : "sazebník není načtený"}
              </div>
            </div>
          </div>
          <div className="cell-sub">
            Vše se uloží najednou: klient, přihlašovací účet, rozpočet se sazbami{withAssistant ? " i asistent" : ""}.
            Při chybě nevznikne nic napůl. Po uložení se sazby klientovi zamknou – pozdější změna globálního sazebníku je nezmění.
          </div>
        </div>

        <div className="field">
          <label>Počáteční heslo klienta</label>
          <input className="input" type="text" value={form.password} onChange={(e) => set("password", e.target.value)} autoComplete="new-password" />
          <span className="hint">Alespoň 10 znaků. Klient si heslo může později změnit.</span>
        </div>
        <p className="notice" style={{ margin: 0 }}>Vytvoří se klientský účet s přístupem pouze k vlastním datům (vynuceno RLS).</p>
      </div>
    </Modal>
  );
}

function ClientEditModal({ client, onClose, onSaved }: { client: ClientRow; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    company_name: client.company_name,
    contact_name: client.contact_name,
    email: client.email,
    phone: client.phone,
    ico: client.ico,
    street: client.street,
    city: client.city,
    zip: client.zip,
    status: client.status,
    billing_model: client.billing_model,
    monthly_fee_czk: Number(client.monthly_fee_czk),
    included_minutes: client.included_minutes,
    overage_rate_czk: Number(client.overage_rate_czk),
    credit_balance_czk: Number(client.credit_balance_czk),
    credit_threshold_pct: client.credit_threshold_pct,
    notes: client.notes ?? "",
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [commercial, setCommercial] = useState<CommercialForm>({
    ...defaultCommercial,
    enabled: false,
    model: client.billing_model === "prepaid" ? "prepaid" : "subscription_overage",
  });
  const patchCommercial = (patch: Partial<CommercialForm>) =>
    setCommercial((prev) => ({ ...prev, ...patch }));

  const set = (key: keyof typeof form, value: string | number) => setForm((prev) => ({ ...prev, [key]: value }));

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api(`/admin/clients/${client.id}`, { method: "PATCH", body: JSON.stringify(form) });
      if (commercial.enabled) {
        const agreementsData = await api<{ agreements: { tariff_id: string; status: string }[] }>(
          `/admin/pricing/agreements?client_id=${client.id}`,
        );
        const active = agreementsData.agreements.find((a) => a.status === "active");
        const base = {
          name: form.company_name,
          monthlyFee: form.monthly_fee_czk,
          includedMinutes: form.included_minutes,
          overagePrice: form.overage_rate_czk,
        };
        if (active) {
          await api(`/admin/pricing/tariffs/${active.tariff_id}`, {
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
              clientId: client.id,
              tariffId: active.tariff_id,
              allowanceMode: commercial.allowanceMode,
              minBalanceCzk: Number(commercial.minBalanceCzk || 0),
              suspensionThresholdCzk: Number(commercial.suspensionThresholdCzk || 0),
            }),
          });
        } else {
          await createCommercialTariffAgreement(client.id, commercial, base);
        }
      }
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Uložení se nezdařilo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Upravit klienta"
      onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Zrušit</button><button className="btn primary" onClick={save} disabled={busy}>{busy ? "Ukládám…" : "Uložit změny"}</button></>}
    >
      <div className="stack" style={{ gap: 14 }}>
        {error && <div className="error-box">{error}</div>}
        <div className="form-grid">
          <div className="field"><label>Společnost</label><input className="input" value={form.company_name} onChange={(e) => set("company_name", e.target.value)} /></div>
          <div className="field"><label>Kontaktní osoba</label><input className="input" value={form.contact_name} onChange={(e) => set("contact_name", e.target.value)} /></div>
          <div className="field"><label>E-mail</label><input className="input" type="email" value={form.email} onChange={(e) => set("email", e.target.value)} /></div>
          <div className="field"><label>Telefon</label><input className="input" value={form.phone} onChange={(e) => set("phone", e.target.value)} /></div>
          <div className="field"><label>IČO</label><input className="input" value={form.ico} onChange={(e) => set("ico", e.target.value)} /></div>
          <div className="field"><label>Ulice</label><input className="input" value={form.street} onChange={(e) => set("street", e.target.value)} /></div>
          <div className="field"><label>Město</label><input className="input" value={form.city} onChange={(e) => set("city", e.target.value)} /></div>
          <div className="field"><label>PSČ</label><input className="input" value={form.zip} onChange={(e) => set("zip", e.target.value)} /></div>
          <div className="field">
            <label>Stav spolupráce</label>
            <select className="select" value={form.status} onChange={(e) => set("status", e.target.value)}>
              <option value="trial">Zkušební</option><option value="active">Aktivní</option><option value="paused">Pozastaven</option><option value="ended">Ukončen</option>
            </select>
          </div>
          <div className="field">
            <label>Způsob účtování</label>
            <select className="select" value={form.billing_model} onChange={(e) => set("billing_model", e.target.value)}>
              <option value="subscription">Měsíční paušál</option><option value="prepaid">Předplacený kredit</option>
            </select>
          </div>
          <div className="field"><label>Měsíční paušál (Kč)</label><input className="input" type="number" min={0} value={form.monthly_fee_czk} onChange={(e) => set("monthly_fee_czk", Number(e.target.value))} /></div>
          <div className="field"><label>Zahrnuté minuty</label><input className="input" type="number" min={0} value={form.included_minutes} onChange={(e) => set("included_minutes", Number(e.target.value))} /></div>
          <div className="field"><label>Nadlimitní sazba (Kč/min)</label><input className="input" type="number" min={0} step="0.1" value={form.overage_rate_czk} onChange={(e) => set("overage_rate_czk", Number(e.target.value))} /></div>
          <div className="field"><label>Kredit (Kč)</label><input className="input" type="number" min={0} value={form.credit_balance_czk} onChange={(e) => set("credit_balance_czk", Number(e.target.value))} /></div>
        </div>
        <div className="stack" style={{ gap: 10, paddingTop: 4, borderTop: "1px solid var(--line)" }}>
          <strong style={{ fontSize: 13 }}>Komerční nastavení &amp; limity</strong>
          <CommercialFields value={commercial} onChange={patchCommercial} />
          <span className="hint">Zapnutím se uloží nová verze tarifu a nová dohoda podle polí výše (měsíční paušál, zahrnuté minuty, nadlimitní sazba).</span>
        </div>
        <div className="field"><label>Poznámky</label><textarea className="textarea" value={form.notes} onChange={(e) => set("notes", e.target.value)} /></div>
        <p className="notice" style={{ margin: 0 }}>Každá změna se zapíše do audit logu včetně původních hodnot.</p>
      </div>
    </Modal>
  );
}

function CreditModal({ clientId, onClose, onSaved }: { clientId: string; onClose: () => void; onSaved: (balance: number) => void }) {
  const [amount, setAmount] = useState(1000);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ balance: number }>(`/admin/clients/${clientId}/credit`, {
        method: "POST",
        body: JSON.stringify({ amount_czk: amount }),
      });
      onSaved(result.balance);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Dobití se nezdařilo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Dobít kredit"
      onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Zrušit</button><button className="btn primary" onClick={save} disabled={busy || amount <= 0}>{busy ? "Dobíjím…" : "Dobít kredit"}</button></>}
    >
      <div className="stack">
        {error && <div className="error-box">{error}</div>}
        <div className="field">
          <label>Částka (Kč)</label>
          <input className="input" type="number" min={1} max={100000} value={amount} onChange={(e) => setAmount(Number(e.target.value))} />
          <span className="hint">Dobití se eviduje jako platba a odešle se informace do audit logu.</span>
        </div>
        <div className="row wrap">
          {[500, 1000, 2500].map((value) => (
            <button key={value} className="btn sm" onClick={() => setAmount(value)}>{czk(value)}</button>
          ))}
        </div>
      </div>
    </Modal>
  );
}

/* -------------------------------- assistants ------------------------------- */

export function AdminAssistants() {
  const { data, loading, error, reload } = useApi<{ assistants: Assistant[] }>("/admin/assistants");
  const [toast, setToast] = useState<string | null>(null);
  const [status, setStatus] = useState("all");
  const [editing, setEditing] = useState<Assistant | null>(null);
  const [creating, setCreating] = useState(false);
  const clients = useApi<{ clients: ClientRow[] }>("/admin/clients");
  const [creatingFor, setCreatingFor] = useState<string | null>(null);

  const list = (data?.assistants ?? []).filter((a) => status === "all" || a.status === status);

  async function toggle(assistant: Assistant) {
    const next = assistant.status === "active" ? "paused" : "active";
    try {
      await api(`/admin/assistants/${assistant.id}`, { method: "PATCH", body: JSON.stringify({ status: next }) });
      setToast(`Asistent ${assistant.name} je nyní ${next === "active" ? "aktivní" : "pozastaven"}.`);
      void reload();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Změna se nezdařila.");
    }
  }

  return (
    <div className="stack">
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="Virtuální asistenti"
        lead="Přehled všech asistentů napříč klienty. Stavy a konfigurace jsou v Fázi 1 spravované ručně."
        actions={
          <div className="row" style={{ gap: 8 }}>
            <select className="select" value={status} onChange={(e) => setStatus(e.target.value)} style={{ width: 160 }}>
              <option value="all">Všechny stavy</option>
              <option value="active">Aktivní</option><option value="paused">Pozastavení</option>
              <option value="inactive">Neaktivní</option><option value="error">Chyba</option><option value="provisioning">Zřizuje se</option>
            </select>
            <button className="btn primary" onClick={() => setCreating(true)}><Plus /> Přidat asistenta</button>
          </div>
        }
      />
      <Card flush>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Asistent</th><th>Klient</th><th>Číslo</th><th>Vapi</th><th>Stav</th><th>U Vapi</th><th className="num">Minuty</th><th></th></tr></thead>
            <tbody>
              {loading && <tr><td colSpan={8}><div className="skeleton" style={{ height: 18 }} /></td></tr>}
              {!loading && list.length === 0 && <tr><td colSpan={8}><Empty>{error ?? "Žádný asistent neodpovídá filtru."}</Empty></td></tr>}
              {list.map((assistant) => (
                <tr key={assistant.id}>
                  <td className="strong">{assistant.name} <MockTag origin={assistant.data_origin} /></td>
                  <td>{assistant.company_name}</td>
                  <td className="mono">{assistant.phone_number}</td>
                  <td>
                    <div className="vapi-cell">
                      <span className="cell-sub mono">{assistant.external_id}</span>
                      {assistant.dashboard_url ? (
                        <a className="vapi-link" href={assistant.dashboard_url} target="_blank" rel="noreferrer noopener">
                          <ExternalLink /> Vapi
                        </a>
                      ) : (
                        <span className="cell-sub">odkaz chybí</span>
                      )}
                    </div>
                  </td>
                  <td>
                    <StatusBadge kind="assistant" value={assistant.status} />
                    {assistant.budget_paused && <div className="cell-sub" style={{ color: "var(--danger)" }}>rozpočet</div>}
                  </td>
                  <td><SyncBadge assistant={assistant} /></td>
                  <td className="num">{num(assistant.minutes)}</td>
                  <td className="num">
                    <div className="row" style={{ gap: 4, justifyContent: "flex-end" }}>
                      <button className="btn sm" onClick={() => setEditing(assistant)}>Upravit</button>
                      <button className="btn sm" onClick={() => toggle(assistant)}>
                        {assistant.status === "active" ? "Pozastavit" : "Aktivovat"}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <p className="notice" style={{ margin: 0 }}>
        Asistenta pozastaveného rozpočtem obnoví rBoard na začátku nového období. Skutečný stav u Vapi ukazuje sloupec
        „U Vapi“ – dokud ho worker neověří, zůstává neověřený.
      </p>
      {editing && (
        <AssistantEditModal
          assistant={editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); setToast("Asistent byl upraven."); void reload(); }}
        />
      )}

      {creating && (
        <Modal
          title="Přidat asistenta"
          onClose={() => { setCreating(false); setCreatingFor(null); }}
          footer={
            <>
              <button className="btn" onClick={() => { setCreating(false); setCreatingFor(null); }}>Zrušit</button>
              <button
                className="btn primary"
                disabled={!creatingFor}
                onClick={() => setCreating(false)}
              >
                Pokračovat
              </button>
            </>
          }
        >
          <div className="stack">
            <p className="notice" style={{ margin: 0 }}>
              Nejdřív vyberte klienta. Asistent se zakládá k existujícímu klientovi – rBoard sám klienty nevytváří.
            </p>
            {clients.loading && <div className="skeleton" style={{ height: 40 }} />}
            {clients.error && <div className="error-box">{clients.error}</div>}
            {clients.data && (
              <div className="field">
                <label htmlFor="assistant-client">Klient</label>
                <select
                  id="assistant-client"
                  className="select"
                  value={creatingFor ?? ""}
                  onChange={(e) => setCreatingFor(e.target.value || null)}
                >
                  <option value="">— vyberte klienta —</option>
                  {clients.data.clients.map((client) => (
                    <option key={client.id} value={client.id}>
                      {client.company_name}{client.archived_at ? " (archiv)" : ""}
                    </option>
                  ))}
                </select>
                <span className="hint">
                  {clients.data.clients.length === 0
                    ? "Zatím není žádný klient. Založte ho v sekci Klienti."
                    : "Archivovaní klienti jsou označení. Asistenta lze založit i jim."}
                </span>
              </div>
            )}
          </div>
        </Modal>
      )}

      {creatingFor && (
        <AssistantCreateModal
          clientId={creatingFor}
          clientName={clients.data?.clients.find((c) => c.id === creatingFor)?.company_name}
          onClose={() => setCreatingFor(null)}
          onCreated={(assistant) => {
            setCreatingFor(null);
            setCreating(false);
            setToast(`Asistent ${assistant.name} byl založen. Stav u Vapi je zatím neověřený.`);
            void reload();
          }}
        />
      )}
    </div>
  );
}

/* ---------------------------------- usage ---------------------------------- */

export function AdminUsage() {
  const { data, loading, error } = useApi<{
    byService: { service: string; unit: string; quantity: number; amount: number; cost: number; events: number }[];
    byClient: { id: string; company_name: string; billing_model: string; minutes: number; sms: number; amount: number; cost: number; limit_qty: number | null; limitPct: number }[];
    recent: { id: string; service: string; event_type: string; quantity: number; unit: string; occurred_at: string; amount_czk: string; company_name: string; external_id: string; data_origin: string }[];
    series: { label: string; calls: number; revenueCzk: number; costCzk: number; minutes: number }[];
  }>("/admin/usage");

  if (loading) return <div className="skeleton" style={{ height: 240 }} />;
  if (error || !data) return <Card title="Spotřeba"><Empty>{error ?? "Data se nepodařilo načíst."}</Empty></Card>;

  const total = data.byService.reduce((sum, row) => sum + row.amount, 0);
  const colors = ["var(--accent)", "var(--info)", "var(--warn)", "#6b5a94", "var(--danger)"];

  return (
    <div className="stack">
      <PageHead
        title="Spotřeba"
        lead="Usage ledger: každá účtovaná událost má klienta, službu, množství a externí identifikátor."
        actions={<span className="badge neutral">Období: tento měsíc</span>}
      />
      <div className="grid grid-main">
        <Card title="Spotřeba v čase" subtitle="Vyčíslená spotřeba po měsících">
          <TrendChart series={data.series} metric="finance" />
        </Card>
        <Card title="Podle služeb" subtitle="Aktuální měsíc">
          <Donut
            slices={data.byService.map((row, index) => ({ label: SERVICE_LABELS[row.service] ?? row.service, value: row.amount, color: colors[index % colors.length] }))}
            total={total}
            label={czk(total, true)}
          />
        </Card>
      </div>

      <Card title="Klienti a jejich čerpání" flush>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Klient</th><th className="num">Minuty</th><th className="num">SMS</th><th className="num">Vyčísleno</th><th className="num">Náklad</th><th style={{ width: 150 }}>Limit minut</th></tr></thead>
            <tbody>
              {data.byClient.map((row) => (
                <tr key={row.id}>
                  <td><Link className="table-link" to={`/admin/klienti/${row.id}`}>{row.company_name}</Link></td>
                  <td className="num">{num(row.minutes)}</td>
                  <td className="num">{num(row.sms)}</td>
                  <td className="num">{czk(row.amount)}</td>
                  <td className="num" style={{ color: "var(--muted)" }}>{czk(row.cost)}</td>
                  <td>{row.limit_qty ? <Progress value={row.minutes} max={row.limit_qty} /> : <span style={{ fontSize: 12, color: "var(--muted)" }}>bez limitu</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Poslední záznamy v ledgeru" subtitle="Idempotentní zápis podle external_id" flush>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Čas</th><th>Klient</th><th>Služba</th><th>Typ události</th><th className="num">Množství</th><th className="num">Částka</th><th>Externí ID</th></tr></thead>
            <tbody>
              {data.recent.map((event) => (
                <tr key={event.id}>
                  <td>{dateTimeCz(event.occurred_at)}</td>
                  <td>{event.company_name}</td>
                  <td>{SERVICE_LABELS[event.service] ?? event.service}</td>
                  <td className="mono" style={{ fontSize: 12 }}>{event.event_type}</td>
                  <td className="num">{num(event.quantity, 1)} {event.unit === "minute" ? "min" : ""}</td>
                  <td className="num">{czk(event.amount_czk)}</td>
                  <td className="mono" style={{ fontSize: 11, color: "var(--muted)" }}>{event.external_id.slice(0, 32)}…</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

/* --------------------------------- invoices -------------------------------- */

export function AdminInvoices() {
  const { data, loading, error, reload } = useApi<{ invoices: Invoice[]; totals: { status: string; count: number; amount: number }[] }>("/admin/invoices");
  const [toast, setToast] = useState<string | null>(null);

  async function markPaid(invoice: Invoice) {
    try {
      await api(`/admin/invoices/${invoice.id}/pay`, { method: "POST" });
      setToast(`Faktura ${invoice.number} označena jako uhrazená.`);
      void reload();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Změna se nezdařila.");
    }
  }

  if (loading) return <div className="skeleton" style={{ height: 200 }} />;
  if (error || !data) return <Card title="Fakturace"><Empty>{error ?? "Data se nepodařilo načíst."}</Empty></Card>;

  const sum = (status: string) => data.totals.find((t) => t.status === status)?.amount ?? 0;

  return (
    <div className="stack">
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead title="Fakturace" lead="Vystavené faktury, splatnosti a stav úhrad. Napojení na fakturační systém bude ve Fázi 4." actions={<button className="btn"><Download /> Export</button>} />
      <div className="grid grid-4">
        <Kpi label="Neuhrazeno" value={czk(sum("due") + sum("overdue"))} foot={<span>{data.totals.filter((t) => t.status === "due" || t.status === "overdue").reduce((s, t) => s + t.count, 0)} faktur</span>} />
        <Kpi label="Po splatnosti" value={czk(sum("overdue"))} foot={<span>{data.totals.find((t) => t.status === "overdue")?.count ?? 0} faktur</span>} />
        <Kpi label="Uhrazeno" value={czk(sum("paid"))} foot={<span>{data.totals.find((t) => t.status === "paid")?.count ?? 0} faktur</span>} />
        <Kpi label="Celkem vystaveno" value={czk(data.totals.reduce((s, t) => s + t.amount, 0))} foot={<span>{data.invoices.length} faktur</span>} />
      </div>
      <Card flush>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Faktura</th><th>Klient</th><th>Období</th><th>Splatnost</th><th className="num">Částka</th><th>Stav</th><th></th></tr></thead>
            <tbody>
              {data.invoices.map((invoice) => (
                <tr key={invoice.id}>
                  <td className="strong">{invoice.number}</td>
                  <td>{invoice.company_name}</td>
                  <td style={{ fontSize: 12, color: "var(--muted)" }}>{dateCz(invoice.period_start)} – {dateCz(invoice.period_end)}</td>
                  <td>{dateCz(invoice.due_at)}</td>
                  <td className="num">{czk(invoice.amount_czk)}</td>
                  <td><StatusBadge kind="invoice" value={invoice.status} /></td>
                  <td className="num">
                    {(invoice.status === "due" || invoice.status === "overdue") && (
                      <button className="btn sm" onClick={() => markPaid(invoice)}><CheckCircle2 /> Uhrazeno</button>
                    )}
                  </td>
                </tr>
              ))}
              {data.invoices.length === 0 && <tr><td colSpan={7}><Empty>Zatím žádné faktury.</Empty></td></tr>}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

/* ------------------------------- notifications ------------------------------ */

export function AdminNotifications() {
  const { data, loading, error, reload } = useApi<{ notifications: Notification[] }>("/admin/notifications");
  const [toast, setToast] = useState<string | null>(null);

  async function markRead(id: string) {
    await api(`/admin/notifications/${id}/read`, { method: "POST" });
    void reload();
  }

  return (
    <div className="stack">
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="Upozornění"
        lead="Limity, chyby asistentů, kredit a neuhrazené faktury. E-mailové notifikace připravíme ve Fázi 2."
        actions={<span className="badge neutral">{(data?.notifications ?? []).filter((n) => !n.read_at).length} nepřečtených</span>}
      />
      <Card flush>
        {loading && <div style={{ padding: 18 }}><div className="skeleton" style={{ height: 18 }} /></div>}
        {!loading && (data?.notifications.length ?? 0) === 0 && <Empty>{error ?? "Žádná upozornění."}</Empty>}
        {data?.notifications.map((notification) => (
          <div className="alert-item" key={notification.id} style={{ opacity: notification.read_at ? 0.62 : 1 }}>
            <div className={`alert-icon ${notification.severity === "critical" ? "badge danger" : notification.severity === "warning" ? "badge warn" : "badge info"}`} style={{ border: 0 }}>
              {notification.severity === "critical" ? <AlertTriangle /> : notification.type === "assistant_error" ? <Bot /> : <PhoneCall />}
            </div>
            <div className="alert-body">
              <strong>{notification.title}</strong>
              <p>{notification.body}</p>
              <div className="cell-sub">{notification.company_name ?? "Systém"} · {dateTimeCz(notification.created_at)}</div>
            </div>
            <div className="row" style={{ marginLeft: "auto", gap: 6 }}>
              {notification.link && <Link className="btn sm" to={notification.link}>Otevřít</Link>}
              {!notification.read_at && <button className="btn ghost sm" onClick={() => markRead(notification.id)} title="Označit jako přečtené"><CheckCircle2 /></button>}
            </div>
          </div>
        ))}
      </Card>
    </div>
  );
}

/* ----------------------------------- audit --------------------------------- */

const ACTION_LABELS: Record<string, string> = {
  "client.created": "Vytvoření klienta",
  "client.updated": "Změna údajů klienta",
  "client.credit_topped_up": "Dobití kreditu",
  "client.self_updated": "Klient upravil kontakt",
  "assistant.updated": "Změna asistenta",
  "assistant.status_changed": "Změna stavu asistenta",
  "client.tariff_changed": "Změna tarifu",
  "invoice.marked_paid": "Faktura uhrazena",
  "usage.event_recorded": "Zápis spotřeby",
};

export function AdminAudit() {
  const { data, loading, error } = useApi<{ logs: { id: string; action: string; actor_email: string; actor_name: string | null; entity_type: string; company_name: string; changes: Record<string, unknown>; created_at: string }[] }>("/admin/audit");
  const [query, setQuery] = useSearchParams();
  const filter = query.get("q") ?? "";

  const logs = (data?.logs ?? []).filter((log) =>
    `${log.action} ${log.actor_email} ${log.company_name} ${log.actor_name ?? ""}`.toLowerCase().includes(filter.toLowerCase()),
  );

  return (
    <div className="stack">
      <PageHead
        title="Audit log"
        lead="Každá administrativní změna je zaznamenaná s časem, uživatelem a původními hodnotami."
        actions={<div className="search"><Search /><input className="input" placeholder="Hledat akci, uživatele…" value={filter} onChange={(e) => { query.set("q", e.target.value); setQuery(query, { replace: true }); }} style={{ width: 250 }} /></div>}
      />
      <Card flush>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Čas</th><th>Akce</th><th>Uživatel</th><th>Objekt</th><th>Změna</th></tr></thead>
            <tbody>
              {loading && <tr><td colSpan={5}><div className="skeleton" style={{ height: 18 }} /></td></tr>}
              {!loading && logs.length === 0 && <tr><td colSpan={5}><Empty>{error ?? "Žádné záznamy."}</Empty></td></tr>}
              {logs.map((log) => (
                <tr key={log.id}>
                  <td style={{ whiteSpace: "nowrap", fontSize: 12.5 }}>{dateTimeCz(log.created_at)}</td>
                  <td className="strong">{ACTION_LABELS[log.action] ?? log.action}<div className="cell-sub mono">{log.action}</div></td>
                  <td>{log.actor_name ?? log.actor_email}<div className="cell-sub">{log.actor_email}</div></td>
                  <td>{log.company_name}<div className="cell-sub">{log.entity_type}</div></td>
                  <td><code style={{ fontSize: 11.5, color: "var(--muted)", wordBreak: "break-word" }}>{Object.keys(log.changes ?? {}).length ? JSON.stringify(log.changes).slice(0, 78) : "—"}</code></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

/* --------------------------------- helpers -------------------------------- */

export function NotUsed({ assistantId }: { assistantId: string }) {
  return <Link to={`/admin/klienti/${assistantId}`}><ArrowUpRight /></Link>;
}

export const _internal = { duration };
