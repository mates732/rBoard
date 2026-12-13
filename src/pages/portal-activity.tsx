import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ChevronLeft, ChevronRight, PhoneIncoming, PhoneOutgoing, Search } from "lucide-react";
import { dateTimeCz, duration, num, useApi } from "../api";
import { Card, Empty, ErrorState, PageHead } from "../components/ui";
import { OutboundStatusBadge, SimulatedTag } from "../components/outbound";

/** Jedna interakce tak, jak ji vrací `/api/portal/activity`. */
export type ActivityRow = {
  id: string;
  channel: string;
  assistant_id: string | null;
  assistant_name: string;
  occurred_at: string;
  caller_number: string;
  recipient_number: string | null;
  direction: "inbound" | "outbound" | string;
  duration_seconds: number;
  call_status: string | null;
  outcome: string;
  outcome_detail: string | null;
  summary: string | null;
  has_transcript: boolean;
  has_recording: boolean;
  /** U odchozích hovorů a SMS, kde to backend umí říct. */
  simulated?: boolean;
};

type ActivityResponse = {
  activities: ActivityRow[];
  total: number;
  page: number;
  limit: number;
  pageCount: number;
  assistants: { id: string; name: string }[];
  filters: {
    period: string;
    outcome: string | null;
    direction: string | null;
    assistant: string | null;
    q: string;
  };
};

/** České popisky výsledků – stejné jako jinde v portálu. */
export const OUTCOME_LABELS: Record<string, string> = {
  answered: "Vyřízeno",
  transferred: "Přesměrováno",
  missed: "Nezvednuto",
  voicemail: "Hlasová schránka",
};

const OUTCOME_TONES: Record<string, string> = {
  answered: "ok",
  transferred: "info",
  missed: "danger",
  voicemail: "warn",
};

const PERIODS = [
  ["7d", "Posledních 7 dní"],
  ["30d", "Posledních 30 dní"],
  ["90d", "Posledních 90 dní"],
  ["all", "Vše"],
] as const;

/** Odznak výsledku – vlastní, protože `StatusBadge` zná jen klienty/asistenty. */
export function OutcomeBadge({ outcome }: { outcome: string }) {
  const tone = OUTCOME_TONES[outcome] ?? "neutral";
  return (
    <span className={`badge ${tone}`}>
      <span className="badge-dot" />
      {OUTCOME_LABELS[outcome] ?? outcome}
    </span>
  );
}

/** Stavy SMS. Hovory mají `outcome`, SMS mají `status` v `call_status`. */
const SMS_STATUS_LABELS: Record<string, string> = {
  queued: "Čeká",
  sent: "Odesláno",
  delivered: "Doručeno",
  failed: "Selhalo",
  received: "Přijato",
};

const SMS_STATUS_TONES: Record<string, string> = {
  queued: "warn",
  sent: "info",
  delivered: "ok",
  failed: "danger",
  received: "info",
};

/** Stavy WhatsApp konverzace. */
const WHATSAPP_STATUS_LABELS: Record<string, string> = {
  open: "Otevřená",
  pending: "Čeká",
  closed: "Uzavřená",
};

const WHATSAPP_STATUS_TONES: Record<string, string> = {
  open: "info",
  pending: "warn",
  closed: "neutral",
};

/** Odznak podle kanálu. SMS ani WhatsApp nemají `outcome`, nesmí se vydávat za hovor. */
export function ActivityBadge({ row }: { row: ActivityRow }) {
  if (row.channel === "whatsapp") {
    const status = row.call_status ?? "";
    return (
      <span className={`badge ${WHATSAPP_STATUS_TONES[status] ?? "neutral"}`}>
        <span className="badge-dot" />
        {WHATSAPP_STATUS_LABELS[status] ?? "WhatsApp"}
      </span>
    );
  }
  if (row.channel === "sms") {
    const status = row.call_status ?? "";
    return (
      <span className={`badge ${SMS_STATUS_TONES[status] ?? "neutral"}`}>
        <span className="badge-dot" />
        {SMS_STATUS_LABELS[status] ?? "SMS"}
      </span>
    );
  }
  if (row.channel === "outbound") {
    // Stav požadavku/hovoru, ne `outcome`: „Ve frontě“ není výsledek hovoru.
    return <OutboundStatusBadge status={row.call_status ?? ""} />;
  }
  return <OutcomeBadge outcome={row.outcome} />;
}

/** Popisek kanálu. Připraveno i pro SMS a WhatsApp, až budou mít data. */
const CHANNEL_LABELS: Record<string, string> = {
  call: "Hovor",
  sms: "SMS",
  whatsapp: "WhatsApp",
  outbound: "Odchozí hovor",
};

/**
 * Aktivita – historie interakcí asistentů.
 *
 * Prémiová funkce. Když ji klient nemá zapnutou, stránka se vůbec nevykreslí:
 * router na ni nepustí a API stejně vrátí 403. Tady se tedy předpokládá, že
 * přístup už byl povolen – ale data jdou vždy z vlastního účtu (session).
 *
 * Filtry držíme v URL (`?period=&outcome=&assistant=&q=&page=`), aby šel
 * odkaz poslat a obnovení stránky nic neztratilo.
 */
export function PortalActivity() {
  const [params, setParams] = useSearchParams();

  const period = params.get("period") ?? "30d";
  const outcome = params.get("outcome") ?? "";
  const assistant = params.get("assistant") ?? "";
  const q = params.get("q") ?? "";
  const page = Math.max(1, Number(params.get("page") ?? 1) || 1);
  /** Text v poli hledání se aplikuje po odeslání, aby se neposílal každý znak. */
  const [search, setSearch] = useState(q);

  useEffect(() => setSearch(q), [q]);

  const path = useMemo(() => {
    const query = new URLSearchParams();
    query.set("period", period);
    if (outcome) query.set("outcome", outcome);
    if (assistant) query.set("assistant", assistant);
    if (q) query.set("q", q);
    query.set("page", String(page));
    return `/portal/activity?${query.toString()}`;
  }, [period, outcome, assistant, q, page]);

  const { data, loading, error, reload } = useApi<ActivityResponse>(path);

  /** Změna filtru vždy vrací na první stránku – jinak by šlo zůstat na prázdné. */
  function update(next: Record<string, string | null>) {
    const merged = new URLSearchParams(params);
    for (const [key, value] of Object.entries(next)) {
      if (value) merged.set(key, value);
      else merged.delete(key);
    }
    if (!("page" in next)) merged.delete("page");
    setParams(merged, { replace: true });
  }

  function submitSearch(event: React.FormEvent) {
    event.preventDefault();
    update({ q: search.trim() || null });
  }

  const filtersActive = Boolean(outcome || assistant || q || period !== "30d");

  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead
        title="Aktivita"
        lead="Co vaši asistenti vyřídili – hovory, jejich délka a výsledek."
        actions={
          filtersActive ? (
            <button
              className="btn sm"
              onClick={() => setParams(new URLSearchParams(), { replace: true })}
            >
              Zrušit filtry
            </button>
          ) : undefined
        }
      />

      <Card title="Filtry">
        <div className="form-grid">
          <div className="field">
            <label htmlFor="activity-period">Období</label>
            <select
              id="activity-period"
              className="select"
              value={period}
              onChange={(event) => update({ period: event.target.value })}
            >
              {PERIODS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="activity-assistant">Asistent</label>
            <select
              id="activity-assistant"
              className="select"
              value={assistant}
              onChange={(event) => update({ assistant: event.target.value || null })}
              disabled={!data?.assistants.length}
            >
              <option value="">Všichni asistenti</option>
              {/* Jen skuteční asistenti – žádné vymyšlené možnosti. */}
              {(data?.assistants ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="activity-outcome">Výsledek</label>
            <select
              id="activity-outcome"
              className="select"
              value={outcome}
              onChange={(event) => update({ outcome: event.target.value || null })}
            >
              <option value="">Všechny výsledky</option>
              {Object.entries(OUTCOME_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="activity-phone">Telefonní číslo</label>
            <form className="search" onSubmit={submitSearch}>
              <Search />
              <input
                id="activity-phone"
                className="input"
                inputMode="tel"
                placeholder="např. 601 224"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </form>
          </div>
        </div>
      </Card>

      {loading && <div className="skeleton" style={{ height: 240 }} />}

      {!loading && (error || !data) && (
        <ErrorState title="Aktivita" message={error} onRetry={() => void reload()} />
      )}

      {!loading && data && (
        <>
          <ActivityStats data={data} />

          <Card
            title="Historie interakcí"
            subtitle={
              data.total > 0
                ? `${num(data.total)} ${data.total === 1 ? "záznam" : data.total < 5 ? "záznamy" : "záznamů"}`
                : undefined
            }
            flush
          >
            {data.activities.length === 0 ? (
              <Empty>
                {filtersActive
                  ? "Pro zvolené filtry se nic nenašlo. Zkuste širší období nebo zrušte filtry."
                  : "Zatím žádné interakce. Jakmile asistent vyřídí první hovor, objeví se tady."}
              </Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Datum a čas</th>
                      <th>Číslo</th>
                      <th>Asistent</th>
                      <th>Směr</th>
                      <th className="num">Délka</th>
                      <th>Výsledek</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {data.activities.map((row) => (
                      <tr key={row.id}>
                        <td>
                          <div>{dateTimeCz(row.occurred_at)}</div>
                          <div className="cell-sub">{CHANNEL_LABELS[row.channel] ?? row.channel}</div>
                        </td>
                        <td className="mono">
                          {row.channel === "outbound"
                            ? row.recipient_number || "—"
                            : row.caller_number || "—"}
                          {(row.channel === "whatsapp" || row.channel === "outbound") && row.summary ? (
                            <div
                              className="cell-sub"
                              style={{
                                maxWidth: 260,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {row.summary}
                            </div>
                          ) : null}
                        </td>
                        <td>{row.assistant_name}</td>
                        <td>
                          <span className="row" style={{ gap: 5 }}>
                            {row.direction === "outbound" ? (
                              <PhoneOutgoing size={13} style={{ color: "var(--muted)" }} />
                            ) : (
                              <PhoneIncoming size={13} style={{ color: "var(--muted)" }} />
                            )}
                            {row.direction === "outbound" ? "Odchozí" : "Příchozí"}
                          </span>
                        </td>
                        <td className="num">
                          {row.channel === "call" ||
                          (row.channel === "outbound" && row.duration_seconds > 0)
                            ? duration(row.duration_seconds)
                            : "—"}
                        </td>
                        <td>
                          <div className="row" style={{ gap: 5, flexWrap: "wrap" }}>
                            <ActivityBadge row={row} />
                            {row.channel === "outbound" && row.simulated && <SimulatedTag />}
                          </div>
                        </td>
                        <td className="num">
                          <Link className="btn sm" to={`/portal/aktivita/${row.id}`}>
                            Detail
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {data.pageCount > 1 && (
            <div className="between">
              <span className="cell-sub">
                Strana {data.page} z {data.pageCount}
              </span>
              <div className="row" style={{ gap: 8 }}>
                <button
                  className="btn sm"
                  disabled={data.page <= 1}
                  onClick={() => update({ page: String(data.page - 1) })}
                >
                  <ChevronLeft size={14} /> Předchozí
                </button>
                <button
                  className="btn sm"
                  disabled={data.page >= data.pageCount}
                  onClick={() => update({ page: String(data.page + 1) })}
                >
                  Další <ChevronRight size={14} />
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Souhrn nad tabulkou.
 *
 * Vše se počítá z dat, která jsou skutečně v odpovědi. Pozor: endpoint vrací
 * jednu stránku, takže souhrn popisuje **zobrazenou stránku**, ne celý účet.
 * Je to tak schválně – vymýšlet celkové součty z neúplných dat by lhalo.
 * Text to říká nahlas, aby čísla nikdo nečetl jako celkovou statistiku.
 */
function ActivityStats({ data }: { data: ActivityResponse }) {
  const rows = data.activities;
  const calls = rows.filter((row) => row.channel === "call" || row.channel === "outbound");
  const seconds = calls.reduce((sum, row) => sum + row.duration_seconds, 0);
  const answered = calls.filter((row) => row.outcome === "answered").length;

  // Když je vše na jedné stránce, jsou čísla úplná a text to může říct.
  const complete = data.pageCount <= 1;
  const scope = complete ? "za zvolené období" : "na této stránce";

  return (
    <div className="grid grid-4">
      <div className="card kpi">
        <div className="kpi-label">Interakce</div>
        <div className="kpi-value">{num(complete ? data.total : rows.length)}</div>
        <div className="kpi-foot">{scope}</div>
      </div>
      <div className="card kpi">
        <div className="kpi-label">Hovory</div>
        <div className="kpi-value">{num(calls.length)}</div>
        <div className="kpi-foot">{scope}</div>
      </div>
      <div className="card kpi">
        <div className="kpi-label">Celková délka</div>
        <div className="kpi-value">
          {Math.round(seconds / 60)}
          <small>min</small>
        </div>
        <div className="kpi-foot">{scope}</div>
      </div>
      <div className="card kpi">
        <div className="kpi-label">Vyřízeno</div>
        <div className="kpi-value">{num(answered)}</div>
        <div className="kpi-foot">
          {calls.length > 0 ? `${Math.round((answered / calls.length) * 100)} % hovorů` : scope}
        </div>
      </div>
    </div>
  );
}
