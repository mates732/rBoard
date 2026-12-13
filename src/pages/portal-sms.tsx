import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  MessageSquare,
  RotateCw,
  Send,
} from "lucide-react";
import { api, dateTimeCz, idempotencyKey, useApi } from "../api";
import { Card, Empty, ErrorState, PageHead, Toast } from "../components/ui";

/**
 * SMS v klientském portálu.
 *
 * Backend rozhoduje, jestli klient vidí `live` (produkční brána), nebo
 * `simulation` (demo účet v neprodukčním prostředí). Simulace je vždy
 * viditelně označená – nikdy se nevydává za reálné odeslání.
 *
 * Portál nikdy nedostane interní náklady, konfiguraci poskytovatele ani
 * surové chybové texty operátora. Chybová věta je naše (viz server/sms.ts).
 */

type SmsMessage = {
  id: string;
  assistant_id: string | null;
  direction: "inbound" | "outbound" | string;
  from: string;
  to: string;
  body: string;
  status: string;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  simulated: boolean;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
};

type SmsResponse = {
  messages: SmsMessage[];
  total: number;
  page: number;
  limit: number;
  pageCount: number;
  mode: "live" | "simulation";
  filters: { status: string | null; direction: string | null };
};

const STATUS_LABELS: Record<string, string> = {
  queued: "Čeká",
  sent: "Odesláno",
  delivered: "Doručeno",
  failed: "Selhalo",
  received: "Přijato",
};

const STATUS_TONES: Record<string, string> = {
  queued: "warn",
  sent: "info",
  delivered: "ok",
  failed: "danger",
  received: "info",
};

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`badge ${STATUS_TONES[status] ?? "neutral"}`}>
      <span className="badge-dot" />
      {STATUS_LABELS[status] ?? status}
    </span>
  );
}

export function PortalSms() {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const [direction, setDirection] = useState("");
  const [to, setTo] = useState("");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const path = useMemo(() => {
    const query = new URLSearchParams();
    if (status) query.set("status", status);
    if (direction) query.set("direction", direction);
    query.set("page", String(page));
    return `/portal/sms?${query.toString()}`;
  }, [status, direction, page]);

  const { data, loading, error, reload } = useApi<SmsResponse>(path);
  const simulated = data?.mode === "simulation";

  async function send(event: React.FormEvent) {
    event.preventDefault();
    setFormError(null);
    setSending(true);
    try {
      const result = await api<{ message: SmsMessage; duplicate: boolean }>("/portal/sms", {
        method: "POST",
        // Klíč se generuje pro každé odeslání; opakované kliknutí se stejným
        // klíčem by neodeslalo druhou zprávu (idempotence na serveru).
        headers: { "Idempotency-Key": idempotencyKey() },
        body: JSON.stringify({ to, body: text }),
      });
      setToast(
        result.message.status === "failed"
          ? (result.message.error_message ?? "Zprávu se nepodařilo odeslat.")
          : simulated
            ? "Simulovaná zpráva vytvořena."
            : "Zpráva odeslána.",
      );
      setText("");
      await reload();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Zprávu se nepodařilo odeslat.");
    } finally {
      setSending(false);
    }
  }

  async function retry(id: string) {
    setBusyId(id);
    try {
      await api<{ message: SmsMessage }>(`/portal/sms/${id}/retry`, { method: "POST" });
      setToast("Zpráva znovu odeslána.");
      await reload();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Opakování se nepodařilo.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="stack" style={{ gap: 18 }}>
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="SMS"
        lead="Zprávy, které vaši asistenti odeslali nebo přijali."
      />

      {simulated && (
        <div className="alert warn" role="status">
          <AlertTriangle size={15} />
          <div className="alert-body">
            <strong>Simulační režim.</strong> Tato ukázková databáze nemá zapojenou
            produkční SMS bránu. Zprávy se nikam neodesílají a jsou označené jako
            „Simulováno“.
          </div>
        </div>
      )}

      <div className="grid grid-main">
        <div className="stack">
          <Card
            title="Historie zpráv"
            actions={
              <div className="row" style={{ gap: 8 }}>
                <select
                  className="select"
                  aria-label="Filtr stavu"
                  value={status}
                  onChange={(event) => {
                    setStatus(event.target.value);
                    setPage(1);
                  }}
                >
                  <option value="">Všechny stavy</option>
                  {Object.entries(STATUS_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
                <select
                  className="select"
                  aria-label="Filtr směru"
                  value={direction}
                  onChange={(event) => {
                    setDirection(event.target.value);
                    setPage(1);
                  }}
                >
                  <option value="">Oba směry</option>
                  <option value="outbound">Odchozí</option>
                  <option value="inbound">Příchozí</option>
                </select>
              </div>
            }
            flush
          >
            {loading && <div className="skeleton" style={{ height: 200, margin: 18 }} />}
            {!loading && error && (
              <div style={{ padding: 18 }}>
                <ErrorState
                  title="SMS se nepodařilo načíst"
                  message={error}
                  onRetry={() => void reload()}
                />
              </div>
            )}
            {!loading && !error && data && data.messages.length === 0 && (
              <Empty>Zatím žádné zprávy.</Empty>
            )}
            {!loading && !error && data && data.messages.length > 0 && (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Datum</th>
                      <th>Protějšek</th>
                      <th>Text</th>
                      <th>Stav</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {data.messages.map((message) => (
                      <tr key={message.id}>
                        <td>
                          <div>{dateTimeCz(message.created_at)}</div>
                          <div className="cell-sub">
                            {message.direction === "outbound" ? "Odchozí" : "Příchozí"}
                            {message.simulated ? " · Simulováno" : ""}
                          </div>
                        </td>
                        <td className="mono">
                          {message.direction === "outbound" ? message.to : message.from}
                        </td>
                        <td style={{ maxWidth: 320 }}>
                          <div className="cell-sub" style={{ fontSize: 12.5, color: "var(--ink)" }}>
                            {message.body.length > 90
                              ? `${message.body.slice(0, 90)}…`
                              : message.body}
                          </div>
                        </td>
                        <td>
                          <StatusBadge status={message.status} />
                        </td>
                        <td className="num">
                          <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
                            {(message.status === "failed" || message.status === "queued") && (
                              <button
                                className="btn sm"
                                disabled={busyId === message.id}
                                onClick={() => void retry(message.id)}
                                title="Zkusit odeslat znovu"
                              >
                                <RotateCw size={13} /> Znovu
                              </button>
                            )}
                            <Link className="btn sm" to={`/portal/aktivita/${message.id}`}>
                              Detail
                            </Link>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {data && data.pageCount > 1 && (
            <div className="between">
              <span className="cell-sub">
                Strana {data.page} z {data.pageCount}
              </span>
              <div className="row" style={{ gap: 8 }}>
                <button
                  className="btn sm"
                  disabled={data.page <= 1}
                  onClick={() => setPage(data.page - 1)}
                >
                  <ChevronLeft size={14} /> Předchozí
                </button>
                <button
                  className="btn sm"
                  disabled={data.page >= data.pageCount}
                  onClick={() => setPage(data.page + 1)}
                >
                  Další <ChevronRight size={14} />
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="stack">
          <Card title="Nová zpráva" subtitle={simulated ? "Simulace – nikam se neodešle" : undefined}>
            <form className="stack" style={{ gap: 12 }} onSubmit={send}>
              <div className="field">
                <label htmlFor="sms-to">Příjemce</label>
                <input
                  id="sms-to"
                  className="input"
                  inputMode="tel"
                  placeholder="+420 777 123 456"
                  value={to}
                  onChange={(event) => setTo(event.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="sms-body">Text zprávy</label>
                <textarea
                  id="sms-body"
                  className="textarea"
                  rows={5}
                  maxLength={1600}
                  placeholder="Dobrý den, vaše objednávka je připravena."
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  required
                />
                <span className="hint">{text.length} / 1600 znaků</span>
              </div>
              {formError && (
                <div className="alert danger" role="alert">
                  <AlertTriangle size={15} />
                  <div className="alert-body">{formError}</div>
                </div>
              )}
              <button className="btn primary" type="submit" disabled={sending}>
                <Send size={15} /> {sending ? "Odesílám…" : simulated ? "Vytvořit simulaci" : "Odeslat SMS"}
              </button>
            </form>
          </Card>

          <Card title="Jak to funguje" flush>
            <div style={{ padding: "14px 18px", fontSize: 12.5, color: "var(--muted)", lineHeight: 1.65 }}>
              <p style={{ margin: 0 }}>
                <MessageSquare size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                Zprávy se ukládají do historie a objeví se i v Activity Center. Doručení
                potvrzuje poskytovatel; dokud potvrzení nedorazí, zpráva zůstává ve stavu
                „Čeká“ a můžete ji zkusit odeslat znovu.
              </p>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
