import { Link, useParams } from "react-router-dom";
import {
  ArrowLeft,
  Clock,
  Download,
  FileText,
  PhoneIncoming,
  PhoneOutgoing,
  User,
} from "lucide-react";
import { dateTimeCz, duration, useApi } from "../api";
import { Card, Empty, ErrorState, PageHead } from "../components/ui";
import { OutboundStatusBadge, OutboundTimeline, SimulatedTag } from "../components/outbound";
import { formatOutboundPhone, type OutboundCall, type OutboundEvent } from "../outbound";
import { ActivityBadge, OUTCOME_LABELS, OutcomeBadge, type ActivityRow } from "./portal-activity";

type TranscriptMessage = {
  role?: string;
  message?: string;
  text?: string;
  secondsFromStart?: number;
};

type ActivityDetail = ActivityRow & {
  /** Jen u SMS – plný text a naše bezpečná věta o selhání. */
  smsBody?: string | null;
  smsError?: string | null;
  smsSentAt?: string | null;
  smsDeliveredAt?: string | null;
  smsCreatedAt?: string | null;
  smsAttempts?: number;
  simulated?: boolean;
  /** WhatsApp: celé vlákno jen když na funkci klient má právo. */
  whatsapp?: {
    conversation: { id: string; contact_phone: string; contact_name: string | null; status: string; unread_count: number };
    messages: {
      id: string;
      direction: string;
      body: string;
      status: string;
      error_message: string | null;
      simulated: boolean;
      created_at: string;
    }[];
  } | null;
  /** Odchozí hovor: požadavek + historie stavů. Nikdy provider ani scénář. */
  outbound?: {
    call: OutboundCall;
    events: OutboundEvent[];
  } | null;
  transcript: string | null;
  /** Strukturované zprávy od poskytovatele – pořadí a role jsou součást dat. */
  transcriptMessages: TranscriptMessage[] | null;
  recordingUrl: string | null;
};

const ROLE_LABELS: Record<string, string> = {
  bot: "Asistent",
  assistant: "Asistent",
  ai: "Asistent",
  user: "Volající",
  customer: "Volající",
  human: "Operátor",
  system: "Systém",
  tool: "Nástroj",
};

/** Sekundy od začátku jako `m:ss`; chybějící časování se nepočítá. */
function stamp(seconds?: number): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * Detail jedné interakce.
 *
 * Data jdou z `/api/portal/activity/:id`, který ověřuje vlastnictví hovoru
 * i zapnutou prémiovou funkci. Přepis a nahrávka se zobrazí jen když je
 * poskytovatel skutečně dodal – chybějící údaj se nikdy nedopočítává.
 */
export function PortalActivityDetail() {
  const { id } = useParams();
  const { data, loading, error, reload } = useApi<{ activity: ActivityDetail }>(
    `/portal/activity/${id}`,
  );

  if (loading) {
    return (
      <div className="stack" style={{ gap: 18 }}>
        <div className="skeleton" style={{ height: 70, width: "40%" }} />
        <div className="skeleton" style={{ height: 260 }} />
      </div>
    );
  }

  if (error || !data) {
    return (
      <ErrorState
        title="Detail interakce"
        message={error ?? "Záznam nebyl nalezen."}
        onRetry={() => void reload()}
      />
    );
  }

  const row = data.activity;
  const unavailable = <span style={{ color: "var(--muted)" }}>Není k dispozici</span>;

  // SMS má vlastní detail – nemá přepis, nahrávku ani délku hovoru, takže
  // vydávat ji za hovor by mátlo. Text a chyba jsou jen tady, ne v seznamu.
  if (row.channel === "sms") return <SmsDetail row={row} />;
  if (row.channel === "whatsapp") return <WhatsappDetail row={row} />;
  if (row.channel === "outbound") return <OutboundDetail row={row} />;

  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead
        title="Detail interakce"
        lead={`${dateTimeCz(row.occurred_at)} · ${row.assistant_name}`}
        actions={
          <Link className="btn" to="/portal/aktivita">
            <ArrowLeft size={15} /> Zpět na aktivitu
          </Link>
        }
      />

      <div className="grid grid-4">
        <div className="card kpi">
          <div className="kpi-label">Délka</div>
          <div className="kpi-value">
            {duration(row.duration_seconds)}
            <small>min</small>
          </div>
          <div className="kpi-foot">délka hovoru</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Směr</div>
          <div className="kpi-value" style={{ fontSize: 18 }}>
            {row.direction === "outbound" ? "Odchozí" : "Příchozí"}
          </div>
          <div className="kpi-foot">{row.channel === "call" ? "hovor" : row.channel}</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Výsledek</div>
          <div style={{ marginTop: 6 }}>
            <OutcomeBadge outcome={row.outcome} />
          </div>
          <div className="kpi-foot">{row.call_status ?? "stav neuveden"}</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Kanál</div>
          <div className="kpi-value" style={{ fontSize: 18 }}>
            {row.channel === "call" ? "Hovor" : row.channel}
          </div>
          <div className="kpi-foot">{row.has_recording ? "nahrávka k dispozici" : "bez nahrávky"}</div>
        </div>
      </div>

      <div className="grid grid-main">
        <div className="stack">
          <Card title="Průběh hovoru">
            <dl className="dl">
              <dt>Datum a čas</dt>
              <dd>{dateTimeCz(row.occurred_at)}</dd>

              <dt>Volající</dt>
              <dd className="mono row" style={{ gap: 6 }}>
                <User size={13} style={{ color: "var(--muted)" }} />
                {row.caller_number || unavailable}
              </dd>

              <dt>Příjemce</dt>
              <dd className="mono">
                {row.recipient_number ? (
                  row.recipient_number
                ) : (
                  <span style={{ color: "var(--muted)" }}>Není k dispozici</span>
                )}
              </dd>

              <dt>Asistent</dt>
              <dd>
                {row.assistant_id ? (
                  <Link to={`/portal/asistent/${row.assistant_id}`}>{row.assistant_name}</Link>
                ) : (
                  row.assistant_name
                )}
              </dd>

              <dt>Směr</dt>
              <dd className="row" style={{ gap: 6 }}>
                {row.direction === "outbound" ? (
                  <PhoneOutgoing size={14} style={{ color: "var(--muted)" }} />
                ) : (
                  <PhoneIncoming size={14} style={{ color: "var(--muted)" }} />
                )}
                {row.direction === "outbound" ? "Odchozí" : "Příchozí"}
              </dd>

              <dt>Délka</dt>
              <dd className="row" style={{ gap: 6 }}>
                <Clock size={14} style={{ color: "var(--muted)" }} />
                {duration(row.duration_seconds)}
              </dd>

              <dt>Výsledek</dt>
              <dd>{OUTCOME_LABELS[row.outcome] ?? row.outcome}</dd>

              <dt>Stav</dt>
              <dd>{row.call_status ?? <span style={{ color: "var(--muted)" }}>Není k dispozici</span>}</dd>
            </dl>
          </Card>

          <Card title="Shrnutí konverzace">
            {row.summary ? <p style={{ margin: 0, lineHeight: 1.6 }}>{row.summary}</p> : <Empty>Shrnutí není k dispozici.</Empty>}
            {row.outcome_detail && (
              <p className="cell-sub" style={{ marginTop: 10 }}>
                Poznámka k výsledku: {row.outcome_detail}
              </p>
            )}
          </Card>

          <Card title="Přepis hovoru" subtitle={row.has_transcript ? undefined : "Poskytovatel přepis nedodal"}>
            {row.transcriptMessages?.length ? (
              // Strukturované zprávy zachovávají pořadí i role; text se
              // nezjednodušuje, jen se jinak zobrazí.
              <ol className="transcript-lines">
                {row.transcriptMessages.map((item, index) => {
                  const text = item.message ?? item.text ?? "";
                  if (!text.trim()) return null;
                  const role = ROLE_LABELS[String(item.role ?? "").toLowerCase()] ?? (item.role || "Záznam");
                  const time = stamp(item.secondsFromStart);
                  return (
                    <li key={index} className="transcript-line">
                      <span className="transcript-role">{role}</span>
                      <span className="transcript-text">{text}</span>
                      {time && <span className="transcript-time">{time}</span>}
                    </li>
                  );
                })}
              </ol>
            ) : row.transcript ? (
              // Fallback: poskytovatel dodal jen prostý text.
              <div className="transcript">{row.transcript}</div>
            ) : (
              <Empty>Přepis pro tento hovor není k dispozici.</Empty>
            )}
          </Card>
        </div>

        <div className="stack">
          <Card title="Nahrávka" flush>
            <div style={{ padding: "16px 18px" }}>
              {row.recordingUrl ? (
                <div className="stack" style={{ gap: 10 }}>
                  {/* Odkaz míří na náš proxy endpoint, který při každém
                      stažení znovu ověří vlastnictví i oprávnění. */}
                  <audio controls src={row.recordingUrl} style={{ width: "100%" }} />
                  <a className="btn sm" href={row.recordingUrl} target="_blank" rel="noreferrer">
                    <Download size={14} /> Otevřít nahrávku
                  </a>
                </div>
              ) : (
                <Empty>Nahrávka není k dispozici.</Empty>
              )}
            </div>
          </Card>

          <Card title="Co to znamená" flush>
            <div style={{ padding: "14px 18px", fontSize: 12.5, color: "var(--muted)", lineHeight: 1.65 }}>
              <p style={{ margin: 0 }}>
                <FileText size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                Přepis a nahrávku ukládáme jen tehdy, když je dodá poskytovatel hlasové služby.
                Pokud u hovoru nejsou, znamená to, že je nemáme – nic nedopočítáváme.
              </p>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}

/** Detail SMS zprávy. Stejná data jako hovor, ale jiné otázky. */
function SmsDetail({ row }: { row: ActivityDetail }) {
  const unavailable = <span style={{ color: "var(--muted)" }}>Není k dispozici</span>;
  const status = row.call_status ?? "";
  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead
        title="Detail zprávy"
        lead={`${dateTimeCz(row.occurred_at)} · ${row.assistant_name}`}
        actions={
          <Link className="btn" to="/portal/aktivita">
            <ArrowLeft size={15} /> Zpět na aktivitu
          </Link>
        }
      />

      {row.simulated && (
        <div className="alert warn" role="status">
          <FileText size={15} />
          <div className="alert-body">
            <strong>Simulovaná zpráva.</strong> Vznikla v ukázkovém režimu, nikam se
            neodeslala a nepředstavuje reálný provoz.
          </div>
        </div>
      )}

      <div className="grid grid-4">
        <div className="card kpi">
          <div className="kpi-label">Směr</div>
          <div className="kpi-value" style={{ fontSize: 18 }}>
            {row.direction === "outbound" ? "Odchozí" : "Příchozí"}
          </div>
          <div className="kpi-foot">SMS</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Stav</div>
          <div style={{ marginTop: 6 }}>
            <ActivityBadge row={row} />
          </div>
          <div className="kpi-foot">{row.smsAttempts ? `pokusů: ${row.smsAttempts}` : "bez pokusu"}</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Odesláno</div>
          <div className="kpi-value" style={{ fontSize: 15 }}>
            {row.smsSentAt ? dateTimeCz(row.smsSentAt) : "—"}
          </div>
          <div className="kpi-foot">předání operátorovi</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Doručeno</div>
          <div className="kpi-value" style={{ fontSize: 15 }}>
            {row.smsDeliveredAt ? dateTimeCz(row.smsDeliveredAt) : "—"}
          </div>
          <div className="kpi-foot">potvrzení doručení</div>
        </div>
      </div>

      <div className="grid grid-main">
        <div className="stack">
          <Card title="Text zprávy">
            <p style={{ margin: 0, whiteSpace: "pre-wrap", lineHeight: 1.65 }}>
              {row.smsBody ?? row.summary ?? unavailable}
            </p>
          </Card>

          {row.smsError && (
            <Card title="Proč se zpráva nepodařila">
              <p style={{ margin: 0, lineHeight: 1.6 }}>{row.smsError}</p>
              <p className="cell-sub" style={{ marginTop: 8 }}>
                Zobrazujeme naše shrnutí, ne surovou odpověď operátora.
              </p>
            </Card>
          )}
        </div>

        <div className="stack">
          <Card title="Údaje" flush>
            <div style={{ padding: "14px 18px" }}>
              <dl className="dl">
                <dt>Odesílatel</dt>
                <dd className="mono">{row.caller_number || unavailable}</dd>
                <dt>Příjemce</dt>
                <dd className="mono">{row.recipient_number || unavailable}</dd>
                <dt>Vytvořeno</dt>
                <dd>{row.smsCreatedAt ? dateTimeCz(row.smsCreatedAt) : unavailable}</dd>
                <dt>Stav</dt>
                <dd>{status ? status : unavailable}</dd>
              </dl>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}

/** Detail WhatsApp konverzace – vlákno, ne jedna bublina. */
function WhatsappDetail({ row }: { row: ActivityDetail }) {
  const unavailable = <span style={{ color: "var(--muted)" }}>Není k dispozici</span>;
  const thread = row.whatsapp;
  const LABELS: Record<string, string> = {
    open: "Otevřená",
    pending: "Čeká",
    closed: "Uzavřená",
  };
  const MESSAGE_LABELS: Record<string, string> = {
    queued: "Zařazeno",
    sent: "Odesláno",
    delivered: "Doručeno",
    read: "Přečteno",
    failed: "Selhalo",
    received: "Přijato",
  };

  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead
        title="Detail konverzace"
        lead={`${dateTimeCz(row.occurred_at)} · ${row.assistant_name}`}
        actions={
          <Link className="btn" to="/portal/aktivita">
            <ArrowLeft size={15} /> Zpět na aktivitu
          </Link>
        }
      />

      {row.simulated && (
        <div className="alert warn" role="status">
          <FileText size={15} />
          <div className="alert-body">
            <strong>Simulovaná konverzace.</strong> Vznikla v ukázkovém režimu, nikam se
            neodeslala a nepředstavuje reálný provoz.
          </div>
        </div>
      )}

      <div className="grid grid-4">
        <div className="card kpi">
          <div className="kpi-label">Kontakt</div>
          <div className="kpi-value" style={{ fontSize: 18 }}>
            {thread?.conversation.contact_name ?? row.caller_number ?? "—"}
          </div>
          <div className="kpi-foot mono">{row.caller_number}</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Stav konverzace</div>
          <div className="kpi-value" style={{ fontSize: 18 }}>
            {LABELS[row.call_status ?? ""] ?? unavailable}
          </div>
          <div className="kpi-foot">životní cyklus vlákna</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Zprávy</div>
          <div className="kpi-value">{thread?.messages.length ?? 0}</div>
          <div className="kpi-foot">v tomto vlákně</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Nepřečtené</div>
          <div className="kpi-value">{thread?.conversation.unread_count ?? 0}</div>
          <div className="kpi-foot">příchozí bez otevření</div>
        </div>
      </div>

      <Card title="Vlákno" flush>
        {!thread || thread.messages.length === 0 ? (
          <Empty>Konverzace zatím nemá zprávy.</Empty>
        ) : (
          <div className="wa-thread" style={{ maxHeight: 520, background: "var(--surface)" }}>
            {thread.messages.map((message) => (
              <div
                key={message.id}
                className={`wa-bubble ${message.direction === "outbound" ? "out" : "in"}${
                  message.status === "failed" ? " failed" : ""
                }`}
              >
                <p>{message.body}</p>
                <div className="wa-meta">
                  <span>{dateTimeCz(message.created_at)}</span>
                  <span>{MESSAGE_LABELS[message.status] ?? message.status}</span>
                  {message.simulated && <span className="tag-origin">Simulováno</span>}
                </div>
                {message.error_message && (
                  <p className="cell-sub" style={{ marginTop: 6, color: "var(--danger)" }}>
                    {message.error_message}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

/**
 * Detail odchozího hovoru.
 *
 * Jeden záznam v Activity Center = jeden požadavek, i když se mezitím posunul
 * do simulovaného hovoru. Historie stavů je proto tady, ne jako další řádky
 * v seznamu. Žádný přepis ani nahrávka u simulace neexistují.
 */
function OutboundDetail({ row }: { row: ActivityDetail }) {
  const unavailable = <span style={{ color: "var(--muted)" }}>Není k dispozici</span>;
  const call = row.outbound?.call;
  const events = row.outbound?.events ?? [];

  if (!call) {
    return (
      <div className="stack" style={{ gap: 18 }}>
        <PageHead
          title="Detail odchozího hovoru"
          actions={
            <Link className="btn" to="/portal/aktivita">
              <ArrowLeft size={15} /> Zpět na aktivitu
            </Link>
          }
        />
        <Card>
          <Empty>Detail hovoru se nepodařilo načíst.</Empty>
        </Card>
      </div>
    );
  }

  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead
        title="Detail odchozího hovoru"
        lead={`${dateTimeCz(row.occurred_at)} · ${row.assistant_name}`}
        actions={
          <div className="row" style={{ gap: 8 }}>
            <Link className="btn sm" to="/portal/outbound">
              <PhoneOutgoing size={14} /> Odchozí hovory
            </Link>
            <Link className="btn" to="/portal/aktivita">
              <ArrowLeft size={15} /> Zpět na aktivitu
            </Link>
          </div>
        }
      />

      {row.simulated && (
        <div className="alert warn" role="status">
          <FileText size={15} />
          <div className="alert-body">
            <strong>Simulovaný hovor.</strong> Vznikl v ukázkovém režimu, žádný
            telefonát neproběhl a nic se neúčtovalo. <SimulatedTag />
          </div>
        </div>
      )}

      <div className="grid grid-4">
        <div className="card kpi">
          <div className="kpi-label">Stav</div>
          <div style={{ marginTop: 6 }}>
            <OutboundStatusBadge status={call.status} />
          </div>
          <div className="kpi-foot">
            {call.attempts > 0 ? `pokusů: ${call.attempts + 1}` : "první pokus"}
          </div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Délka</div>
          <div className="kpi-value">
            {call.duration_seconds ? duration(call.duration_seconds) : "—"}
            {call.duration_seconds ? <small>min</small> : null}
          </div>
          <div className="kpi-foot">simulovaný hovor</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Vytvořeno</div>
          <div className="kpi-value" style={{ fontSize: 15 }}>
            {dateTimeCz(call.created_at)}
          </div>
          <div className="kpi-foot">{call.scheduled_for ? "naplánovaný požadavek" : "hned do fronty"}</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Směr</div>
          <div className="kpi-value" style={{ fontSize: 18 }}>
            Odchozí
          </div>
          <div className="kpi-foot">volá asistent klienta</div>
        </div>
      </div>

      <div className="grid grid-main">
        <div className="stack">
          <Card title="Účel hovoru">
            <p style={{ margin: 0, whiteSpace: "pre-wrap", lineHeight: 1.65 }}>{call.purpose}</p>
          </Card>

          <Card title="Průběh hovoru">
            <OutboundTimeline events={events} />
          </Card>
        </div>

        <div className="stack">
          <Card title="Údaje" flush>
            <div style={{ padding: "14px 18px" }}>
              <dl className="dl">
                <dt>Příjemce</dt>
                <dd className="mono">{formatOutboundPhone(call.recipient_phone)}</dd>
                <dt>Kontakt</dt>
                <dd>{call.contact_name || unavailable}</dd>
                <dt>Asistent</dt>
                <dd>{call.assistant_name || row.assistant_name || unavailable}</dd>
                <dt>Naplánováno</dt>
                <dd>{call.scheduled_for ? dateTimeCz(call.scheduled_for) : "—"}</dd>
                <dt>Výsledek</dt>
                <dd>
                  {call.outcome ? (
                    <OutcomeBadge outcome={call.outcome} />
                  ) : (
                    call.result_note || "Zatím bez výsledku"
                  )}
                </dd>
                {call.result_note && call.outcome && (
                  <>
                    <dt>Poznámka</dt>
                    <dd>{call.result_note}</dd>
                  </>
                )}
                {call.error_message && (
                  <>
                    <dt>Chyba</dt>
                    <dd style={{ color: "var(--danger)" }}>{call.error_message}</dd>
                  </>
                )}
              </dl>
            </div>
          </Card>

          <Card title="Co to znamená" flush>
            <div style={{ padding: "14px 18px", fontSize: 12.5, color: "var(--muted)", lineHeight: 1.65 }}>
              <p style={{ margin: 0 }}>
                <PhoneOutgoing size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                Jeden požadavek = jeden záznam, i když se z něj stal simulovaný
                hovor. Přepis a nahrávka u simulace neexistují – nic je
                nedopočítáváme.
              </p>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
