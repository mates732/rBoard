import { useMemo } from "react";
import { Link } from "react-router-dom";
import { Info, Wallet } from "lucide-react";
import { czk2, num, useApi, type BudgetProfile } from "../api";
import { Card, Empty, ErrorState, PageHead, SERVICE_LABELS } from "../components/ui";

/** Jedna sazba nad rozpočet tak, jak ji vidí klient. */
type ClientRate = {
  service: string;
  unit: string;
  rateCzk: number;
  source: "global" | "override";
};

type ClientBudgetResponse = {
  budget: BudgetProfile;
  rates: ClientRate[];
  history: {
    period: string;
    budgetCzk: number;
    postBudgetCzk: number;
    totalCzk: number;
    events: number;
  }[];
};

/** „2026-12“ → „prosinec 2026“ – bez date-fns, jen pro sedm měsíců, které potřebujeme. */
const MONTHS_LONG = [
  "leden", "únor", "březen", "duben", "květen", "červen",
  "červenec", "srpen", "září", "říjen", "listopad", "prosinec",
];

function periodLabel(period: string) {
  const [year, month] = period.split("-");
  const index = Number(month) - 1;
  if (!year || Number.isNaN(index) || !MONTHS_LONG[index]) return period;
  return `${MONTHS_LONG[index]} ${year}`;
}

/**
 * Rozpočet klienta – read-only.
 *
 * Vychází z jediného zdroje: `GET /api/portal/budget`, který bere klienta ze
 * session. Všechna čísla jsou tedy jeho vlastní. Stránka záměrně nemá žádný
 * ovládací prvek pro změnu rozpočtu ani sazeb – to je práce administrátora.
 */
type CommercialResponse = {
  agreement: {
    tariffName: string;
    commercialModel: string;
    tariffVersion: number;
    monthlyFeeCzk: number;
    currency: string;
    status: string;
  } | null;
  lines: {
    dimension: string;
    unit: string;
    includedQuantity: number;
    usedQuantity: number;
    remainingQuantity: number;
    overageUnitPrice: number;
    currency: string;
    hardLimitQuantity?: number | null;
    overageEnabled?: boolean;
  }[];
  prepaidBalanceCzk: number;
  creditBalanceCzk?: number;
  thresholds: {
    minBalanceCzk: number;
    suspensionThresholdCzk: number;
    lowBalanceThresholdCzk: number | null;
  } | null;
  enforcement: { state: string; percent: string; reason: string } | null;
};

const DIMENSION_LABELS: Record<string, string> = {
  voice_minutes: "Hovory",
  sms: "SMS",
  whatsapp_messages: "WhatsApp zprávy",
  whatsapp: "WhatsApp zprávy",
  email: "E-maily",
};

const COMMERCIAL_STATE_LABELS: Record<string, string> = {
  ACTIVE: "Aktivní",
  WARNING: "Blíží se limitu",
  LIMIT_REACHED: "Limit dosažen",
  SUSPENSION_PENDING: "Pozastavování…",
  SUSPENDED: "Pozastaveno – limit vyčerpán",
  MANUAL_OVERRIDE: "Pozastaveno administrátorem",
};

type PortalLedgerEntry = {
  id: string;
  type: string;
  amountCzk: number;
  currency: string;
  occurredAt: string;
};

const LEDGER_LABELS: Record<string, string> = {
  credit_addition: "Dobití kreditu",
  credit_deduction: "Spotřeba kreditu",
  included_usage: "Využití v ceně tarifu",
  overage_charge: "Nadlimitní spotřeba",
  subscription_charge: "Měsíční poplatek",
  refund: "Vrácení prostředků",
  adjustment_credit: "Dobropis",
  adjustment_debit: "Úprava na vrub",
  waiver: "Odpuštění poplatku",
  correction: "Korekce",
  prepaid_recharge_auto: "Automatické dobití",
  payment: "Platba",
};

function PortalLedgerHistory() {
  const { data, loading } = useApi<{ entries: PortalLedgerEntry[] }>("/portal/commercial/ledger?limit=30");
  if (loading) return null;
  const entries = data?.entries ?? [];
  if (entries.length === 0) return null;
  return (
    <Card title="Pohyby na účtu" subtitle="Poslední finanční pohyby podle vašeho tarifu">
      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Datum</th><th>Typ</th><th className="num">Částka</th></tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.id}>
                <td>{entry.occurredAt}</td>
                <td>{LEDGER_LABELS[entry.type] ?? entry.type}</td>
                <td className="num">{entry.amountCzk !== 0 ? czk2(entry.amountCzk) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function CommercialSection() {
  const { data, loading, error } = useApi<CommercialResponse>("/portal/commercial");
  if (loading) return null;
  if (error || !data) {
    return (
      <Card title="Váš tarif">
        <Empty>Komerční přehled se momentálně nepodařilo načíst. Rozpočet výše zůstává platný.</Empty>
      </Card>
    );
  }
  if (!data.agreement) {
    return (
      <Card title="Váš tarif">
        <Empty>Váš účet zatím nemá aktivní tarif. Platí sazby rozpočtu uvedené níže.</Empty>
      </Card>
    );
  }
  const agreement = data.agreement;
  return (
    <Card
      title="Váš tarif"
      subtitle={`${agreement.tariffName} · váš měsíční poplatek ${czk2(agreement.monthlyFeeCzk)} ${agreement.currency}`}
    >
      {data.lines.length === 0 ? (
        <Empty>Tarif neobsahuje žádné měřené položky.</Empty>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Položka</th>
                <th className="num">V ceně</th>
                <th className="num">Využito</th>
                <th className="num">Zbývá</th>
                <th className="num">Nad limit</th>
              </tr>
            </thead>
            <tbody>
              {data.lines.map((line) => (
                <tr key={line.dimension}>
                  <td>
                    {DIMENSION_LABELS[line.dimension] ?? line.dimension}
                    <div className="cell-sub">za {line.unit}</div>
                  </td>
                  <td className="num">{num(line.includedQuantity, 1)}</td>
                  <td className="num">{num(line.usedQuantity, 1)}</td>
                  <td className="num">{num(line.remainingQuantity, 1)}</td>
                  <td className="num">
                    {line.overageUnitPrice > 0
                      ? `${czk2(line.overageUnitPrice)} ${line.currency}`
                      : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="row wrap" style={{ gap: 8, marginTop: 10 }}>
        {data.enforcement && (
          <span className={`badge ${data.enforcement.state === "ACTIVE" ? "neutral" : data.enforcement.state === "WARNING" ? "warn" : "danger"}`}>
            {COMMERCIAL_STATE_LABELS[data.enforcement.state] ?? data.enforcement.state}
            {Number(data.enforcement.percent) > 0 ? ` · ${num(Number(data.enforcement.percent), 0)} %` : ""}
          </span>
        )}
        <span className="badge neutral">Zůstatek kreditu: {czk2(data.creditBalanceCzk ?? data.prepaidBalanceCzk)}</span>
        {data.thresholds && data.thresholds.suspensionThresholdCzk > 0 && (
          <span className="badge neutral">Pozastavení při zůstatku ≤ {czk2(data.thresholds.suspensionThresholdCzk)}</span>
        )}
      </div>
      <p className="cell-sub" style={{ marginTop: 8 }}>
        Nadlimitní spotřeba se účtuje podle ceníku výše. Po vyčerpání předplaceného kreditu nebo tvrdého limitu se asistent automaticky pozastaví; po dobití kreditu požádejte administrátora o obnovení.
      </p>
    </Card>
  );
}

export function PortalBudget() {
  const { data, loading, error, reload } = useApi<ClientBudgetResponse>("/portal/budget");

  const history = useMemo(() => {
    if (!data) return [];
    // Nejvyšší měsíc určuje měřítko, aby byly sloupce srovnatelné.
    return data.history.slice(0, 6);
  }, [data]);

  if (loading) {
    return (
      <div className="stack">
        <div className="skeleton" style={{ height: 90 }} />
        <div className="skeleton" style={{ height: 220 }} />
      </div>
    );
  }
  if (error || !data) {
    return (
      <ErrorState
        title="Rozpočet"
        message={error ?? "Rozpočet se nepodařilo načíst."}
        onRetry={reload}
      />
    );
  }

  const budget = data.budget;
  const unlimited = budget.unlimited || budget.budgetCzk <= 0;
  const used = budget.usedCzk;
  const percent = unlimited ? 0 : Math.min(100, budget.percent);
  const remaining = unlimited ? 0 : Math.max(0, budget.remainingCzk);
  const overBudget = !unlimited && used >= budget.budgetCzk;
  const tone = percent >= 90 ? "danger" : percent >= 75 ? "warn" : "";

  // Podíl spotřeby nad rozpočet vůči rozpočtu – jen pro vizuální pruh.
  const postShare =
    !unlimited && budget.postBudgetCzk > 0
      ? Math.min(100, Math.round((budget.postBudgetCzk / budget.budgetCzk) * 100))
      : 0;

  const maxHistory = Math.max(
    1,
    ...history.map((row) => row.budgetCzk + row.postBudgetCzk),
  );

  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead
        title="Rozpočet"
        lead={`Přehled čerpání za ${periodLabel(budget.period)}. Rozpočet a sazby nastavuje váš správce rBoardu.`}
      />

      {/* ------------------------------ metriky ------------------------------ */}
      <div className="grid grid-4">
        <div className="card kpi">
          <div className="kpi-label">Měsíční rozpočet</div>
          <div className="kpi-value">{unlimited ? "bez limitu" : czk2(budget.budgetCzk)}</div>
          <div className="kpi-foot">{unlimited ? "účtuje se podle spotřeby" : "na aktuální měsíc"}</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Vyčerpáno</div>
          <div className="kpi-value">{czk2(used)}</div>
          <div className="kpi-foot">{budget.period}</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Zbývá</div>
          <div className="kpi-value" style={overBudget ? { color: "var(--danger)" } : undefined}>
            {unlimited ? "—" : czk2(remaining)}
          </div>
          <div className="kpi-foot">{unlimited ? "bez měsíčního limitu" : "do vyčerpání rozpočtu"}</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Využito</div>
          <div className="kpi-value" style={tone ? { color: tone === "danger" ? "var(--danger)" : "var(--warn)" } : undefined}>
            {unlimited ? "—" : `${num(percent, 1)} %`}
          </div>
          <div className="kpi-foot">{unlimited ? "limit není nastavený" : `z ${czk2(budget.budgetCzk)}`}</div>
        </div>
      </div>

      {/* ------------------------------- pruh -------------------------------- */}
      <Card title="Čerpání rozpočtu" subtitle="Kolik z měsíčního rozpočtu je už pryč">
        <div className="budget-track-wrap">
          <div
            className="budget-track"
            role="img"
            aria-label={
              unlimited
                ? "Rozpočet bez limitu."
                : `Vyčerpáno ${num(percent, 1)} % rozpočtu${
                    budget.postBudgetCzk > 0 ? `, nad rozpočet ${czk2(budget.postBudgetCzk)}` : ""
                  }.`
            }
          >
            {unlimited ? (
              <span className="budget-track-budget" style={{ width: "100%" }} />
            ) : (
              <>
                <span className={`budget-track-budget ${tone}`} style={{ width: `${percent}%` }} />
                {postShare > 0 && (
                  <span className="budget-track-post" style={{ width: `${postShare}%` }} />
                )}
              </>
            )}
          </div>
          <div className="budget-track-scale cell-sub">
            {unlimited ? (
              <span>Bez měsíčního limitu – veškerá spotřeba se účtuje běžně.</span>
            ) : (
              <>
                <span>
                  {czk2(used)} z {czk2(budget.budgetCzk)}
                </span>
                {budget.postBudgetCzk > 0 && (
                  <span className="post">+ {czk2(budget.postBudgetCzk)} nad rozpočet</span>
                )}
              </>
            )}
          </div>
        </div>

        <p className="notice" style={{ marginTop: 14, marginBottom: 0 }}>
          {unlimited
            ? "Měsíční limit nemáte nastavený. Spotřeba se účtuje podle sazebníku níže."
            : overBudget
              ? budget.postBudgetEnabled
                ? "Rozpočet je vyčerpaný. Asistent pokračuje a další spotřeba se účtuje podle sazebníku níže."
                : "Rozpočet je vyčerpaný. Asistent je pozastavený, dokud se rozpočet nenavýší."
              : budget.postBudgetEnabled
                ? "Po vyčerpání rozpočtu asistent pokračuje; spotřeba navíc se účtuje podle sazebníku níže."
                : "Po vyčerpání rozpočtu se asistent automaticky pozastaví."}
        </p>
      </Card>

      <CommercialSection />
      <PortalLedgerHistory />

      {/* --------------------------- nad rozpočet ---------------------------- */}
      <div className="grid grid-main">
        <Card title="Spotřeba nad rozpočet" subtitle="Kolik se letos utratilo nad měsíční limit">
          <div className="kpi-label">Nad rozpočet za {periodLabel(budget.period)}</div>
          <div className={`budget-figure ${budget.postBudgetCzk > 0 ? "warn" : ""}`}>
            {czk2(budget.postBudgetCzk)}
          </div>
          <p style={{ margin: "10px 0 0", fontSize: 13, color: "var(--muted)" }}>
            {budget.postBudgetEnabled
              ? "Po vyčerpání rozpočtu služba běží dál a spotřeba navíc se účtuje zvlášť podle sazebníku vpravo."
              : "Po vyčerpání rozpočtu se asistent zastaví. Nad rozpočet se proto nic nedoplácí."}
          </p>
          <p style={{ margin: "8px 0 0", fontSize: 13, color: "var(--muted)" }}>
            {unlimited
              ? "Měsíční limit nemáte nastavený, takže se vše účtuje jako běžná spotřeba."
              : `Do rozpočtu se počítá prvních ${czk2(budget.budgetCzk)} za měsíc, zbytek jde nad něj.`}
          </p>
        </Card>

        <Card title="Vaše sazby" subtitle="Ceny, které platíte za služby" flush>
          {data.rates.length === 0 ? (
            <Empty>Sazby nejsou nastavené.</Empty>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Služba</th>
                    <th className="num">Sazba</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rates.map((rate) => (
                    <tr key={rate.service}>
                      <td>
                        {SERVICE_LABELS[rate.service] ?? rate.service}
                        <div className="cell-sub">
                          {rate.source === "override" ? "cena sjednaná pro váš účet" : "standardní sazba"}
                        </div>
                      </td>
                      <td className="num">
                        {czk2(rate.rateCzk)} <span className="cell-sub">/ {rate.unit}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      {/* ------------------------------ historie ----------------------------- */}
      <Card title="Historie po měsících" subtitle="Spotřeba do rozpočtu a nad něj">
        {history.length === 0 ? (
          <Empty>Zatím žádná spotřeba.</Empty>
        ) : (
          <>
            <div className="budget-history">
              {history.map((row) => {
                const baseWidth = (row.budgetCzk / maxHistory) * 100;
                const overWidth = (row.postBudgetCzk / maxHistory) * 100;
                return (
                  <div className="budget-history-row" key={row.period}>
                    <span className="mono cell-sub">{row.period}</span>
                    <div
                      className="budget-history-bar"
                      title={`${row.period}: ${czk2(row.budgetCzk)} do rozpočtu${
                        row.postBudgetCzk > 0 ? ` + ${czk2(row.postBudgetCzk)} nad rozpočet` : ""
                      }`}
                    >
                      <span className="base" style={{ width: `${baseWidth}%` }} />
                      <span className="over" style={{ width: `${overWidth}%` }} />
                    </div>
                    <span className="num" style={{ fontSize: 12 }}>
                      {czk2(row.totalCzk)}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="table-wrap" style={{ marginTop: 16 }}>
              <table>
                <thead>
                  <tr>
                    <th>Období</th>
                    <th className="num">Do rozpočtu</th>
                    <th className="num">Nad rozpočet</th>
                    <th className="num">Celkem</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((row) => (
                    <tr key={row.period}>
                      <td>{periodLabel(row.period)}</td>
                      <td className="num">{czk2(row.budgetCzk)}</td>
                      <td className="num">{row.postBudgetCzk > 0 ? czk2(row.postBudgetCzk) : "—"}</td>
                      <td className="num strong">{czk2(row.totalCzk)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Card>

      <div className="notice row" style={{ gap: 8, alignItems: "flex-start", margin: 0 }}>
        <Wallet size={16} style={{ marginTop: 2, flexShrink: 0 }} />
        <span>
          Rozpočet a sazby mění pouze správce rBoardu. Potřebujete navýšit limit nebo
          upravit ceny? <Link to="/portal/nastaveni">Napište nám</Link> – ozveme se obratem.
        </span>
      </div>
      <p className="cell-sub" style={{ margin: 0 }}>
        <Info size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
        Částky jsou uvedené bez DPH a vycházejí z vaší skutečné spotřeby.
      </p>
    </div>
  );
}
