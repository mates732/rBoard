import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Inbox,
  RotateCw,
  Send,
  Smartphone,
} from "lucide-react";
import { api, dateTimeCz, idempotencyKey, useApi } from "../api";
import { Card, Empty, ErrorState, PageHead, Toast } from "../components/ui";

/**
 * Administrátorský simulátor SMS.
 *
 * Záměrně **není** „poslat komukoli“: v této fázi neexistuje živý poskytovatel.
 * Admin může posílat jen demo klientům se zapnutou funkcí SMS a jen
 * v neprodukčním prostředí; server to ověřuje u každého požadavku
 * (`smsSimulationAllowed`), ne jen tady v UI.
 *
 * Každá simulace jde do auditu (`sms.sent_simulated`, `sms.inbound_simulated`).
 */

type AdminSmsMessage = {
  id: string;
  client_id?: string;
  client_name?: string;
  direction: string;
  from: string;
  to: string;
  body: string;
  status: string;
  error_message: string | null;
  attempts: number;
  simulated: boolean;
  created_at: string;
};

type AdminSmsResponse = {
  messages: AdminSmsMessage[];
  total: number;
  page: number;
  pageCount: number;
  clients: { id: string; company_name: string; data_origin: string; sms_service: boolean }[];
  filters: { client: string | null; status: string | null; direction: string | null };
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

const SCENARIOS = [
  ["delivered", "Doručeno – simulace úspěchu"],
  ["sent", "Odesláno – bez potvrzení doručení"],
  ["pending", "Čeká – první pokus visí, druhý dorovná"],
  ["failed", "Selhalo – bezpečná chyba"],
] as const;

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`badge ${STATUS_TONES[status] ?? "neutral"}`}>
      <span className="badge-dot" />
      {STATUS_LABELS[status] ?? status}
    </span>
  );
}

export function AdminSms() {
  const [client, setClient] = useState("");
  const [status, setStatus] = useState("");
  const [direction, setDirection] = useState("");
  const [page, setPage] = useState(1);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [sendClient, setSendClient] = useState("");
  const [to, setTo] = useState("");
  const [text, setText] = useState("");
  const [scenario, setScenario] = useState<string>("delivered");

  const [inClient, setInClient] = useState("");
  const [inFrom, setInFrom] = useState("");
  const [inText, setInText] = useState("");

  const path = useMemo(() => {
    const query = new URLSearchParams();
    if (client) query.set("client", client);
    if (status) query.set("status", status);
    if (direction) query.set("direction", direction);
    query.set("page", String(page));
    return `/admin/sms?${query.toString()}`;
  }, [client, status, direction, page]);

  const { data, loading, error, reload } = useApi<AdminSmsResponse>(path);

  /** Jen demo klienti se zapnutou funkcí – server to znovu ověří. */
  const eligible = (data?.clients ?? []).filter((item) => item.data_origin === "mock" && item.sms_service);

  async function sendOutbound(event: React.FormEvent) {
    event.preventDefault();
    setFormError(null);
    setBusy(true);
    try {
      const result = await api<{ message: AdminSmsMessage }>("/admin/sms", {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey() },
        body: JSON.stringify({ clientId: sendClient, to, body: text, scenario }),
      });
      setToast(`Simulace: ${STATUS_LABELS[result.message.status] ?? result.message.status}.`);
      setText("");
      await reload();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Simulace se nepodařila.");
    } finally {
      setBusy(false);
    }
  }

  async function sendInbound(event: React.FormEvent) {
    event.preventDefault();
    setFormError(null);
    setBusy(true);
    try {
      const result = await api<{ message: AdminSmsMessage; duplicate: boolean }>("/admin/sms/inbound", {
        method: "POST",
        body: JSON.stringify({ clientId: inClient, from: inFrom, body: inText }),
      });
      setToast(result.duplicate ? "Stejná zpráva už existuje – nevytvořena duplicita." : "Příchozí zpráva simulována.");
      setInText("");
      await reload();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Simulace se nepodařila.");
    } finally {
      setBusy(false);
    }
  }

  async function retry(id: string) {
    try {
      await api<{ message: AdminSmsMessage }>(`/admin/sms/${id}/retry`, { method: "POST" });
      setToast("Opakování simulováno.");
      await reload();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Opakování se nepodařilo.");
    }
  }

  return (
    <div className="stack" style={{ gap: 18 }}>
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="SMS simulátor"
        lead="Nacvičení odeslání, doručení, selhání a příjmu. Data jsou ukázková a v produkci se tento nástroj nepoužívá."
      />

      <div className="alert warn" role="status">
        <AlertTriangle size={15} />
        <div className="alert-body">
          <strong>Simulátor, ne integrace.</strong> Nic se neodesílá. Slouží k ověření
          stavů, historie, opakování a zobrazení v portálu. Produkční brána se doplní
          v integrační fázi.
        </div>
      </div>

      <Card title="Filtry">
        <div className="grid grid-3">
          <div className="field">
            <label htmlFor="admin-sms-filter-client">Klient</label>
            <select
              id="admin-sms-filter-client"
              className="select"
              value={client}
              onChange={(event) => {
                setClient(event.target.value);
                setPage(1);
              }}
            >
              <option value="">Všichni klienti</option>
              {(data?.clients ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.company_name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="admin-sms-filter-status">Stav</label>
            <select
              id="admin-sms-filter-status"
              className="select"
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
          </div>
          <div className="field">
            <label htmlFor="admin-sms-filter-direction">Směr</label>
            <select
              id="admin-sms-filter-direction"
              className="select"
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
        </div>
      </Card>

      <Card flush>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Datum</th>
                <th>Klient</th>
                <th>Směr</th>
                <th>Protějšek</th>
                <th>Text</th>
                <th>Stav</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr>
                  <td colSpan={7} style={{ padding: 24, color: "var(--muted)" }}>
                    Načítám…
                  </td>
                </tr>
              )}
              {!loading && error && (
                <tr>
                  <td colSpan={7} style={{ padding: 18 }}>
                    <ErrorState title="SMS se nepodařilo načíst" message={error} onRetry={() => void reload()} />
                  </td>
                </tr>
              )}
              {!loading && !error && data?.messages.length === 0 && (
                <tr>
                  <td colSpan={7}>
                    <Empty>Zatím žádné zprávy. Použijte formuláře níže.</Empty>
                  </td>
                </tr>
              )}
              {!loading &&
                !error &&
                data?.messages.map((message) => (
                  <tr key={message.id}>
                    <td>{dateTimeCz(message.created_at)}</td>
                    <td>{message.client_name ?? "—"}</td>
                    <td>{message.direction === "outbound" ? "Odchozí" : "Příchozí"}</td>
                    <td className="mono">
                      {message.direction === "outbound" ? message.to : message.from}
                    </td>
                    <td style={{ maxWidth: 280 }}>
                      <div className="cell-sub" style={{ fontSize: 12.5, color: "var(--ink)" }}>
                        {message.body.length > 70 ? `${message.body.slice(0, 70)}…` : message.body}
                      </div>
                      {message.error_message && (
                        <div className="cell-sub" style={{ color: "var(--danger)" }}>
                          {message.error_message}
                        </div>
                      )}
                    </td>
                    <td>
                      <StatusBadge status={message.status} />
                    </td>
                    <td className="num">
                      {(message.status === "failed" || message.status === "queued") && (
                        <button className="btn sm" onClick={() => void retry(message.id)}>
                          <RotateCw size={13} /> Znovu
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </Card>

      {data && data.pageCount > 1 && (
        <div className="between">
          <span className="cell-sub">
            Strana {data.page} z {data.pageCount}
          </span>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn sm" disabled={data.page <= 1} onClick={() => setPage(data.page - 1)}>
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

      <div className="grid grid-2">
        <Card title="Simulovat odchozí zprávu" subtitle="Klient uvidí zprávu ve svém portálu">
          <form className="stack" style={{ gap: 12 }} onSubmit={sendOutbound}>
            <div className="field">
              <label htmlFor="admin-sms-client">Demo klient</label>
              <select
                id="admin-sms-client"
                className="select"
                value={sendClient}
                onChange={(event) => setSendClient(event.target.value)}
                required
              >
                <option value="">Vyberte klienta…</option>
                {eligible.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.company_name}
                  </option>
                ))}
              </select>
              <span className="hint">Nabídka obsahuje jen demo klienty s aktivní SMS službou.</span>
            </div>
            <div className="field">
              <label htmlFor="admin-sms-to">Příjemce</label>
              <input
                id="admin-sms-to"
                className="input"
                placeholder="+420 777 123 456"
                value={to}
                onChange={(event) => setTo(event.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="admin-sms-text">Text</label>
              <textarea
                id="admin-sms-text"
                className="textarea"
                rows={3}
                maxLength={1600}
                value={text}
                onChange={(event) => setText(event.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="admin-sms-scenario">Scénář</label>
              <select
                id="admin-sms-scenario"
                className="select"
                value={scenario}
                onChange={(event) => setScenario(event.target.value)}
              >
                {SCENARIOS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            {formError && (
              <div className="alert danger" role="alert">
                <AlertTriangle size={15} />
                <div className="alert-body">{formError}</div>
              </div>
            )}
            <button className="btn primary" type="submit" disabled={busy || !sendClient}>
              <Send size={15} /> Vytvořit simulaci
            </button>
          </form>
        </Card>

        <Card title="Simulovat příchozí zprávu" subtitle="Ověří příjem a ochranu proti duplicitě">
          <form className="stack" style={{ gap: 12 }} onSubmit={sendInbound}>
            <div className="field">
              <label htmlFor="admin-sms-in-client">Demo klient</label>
              <select
                id="admin-sms-in-client"
                className="select"
                value={inClient}
                onChange={(event) => setInClient(event.target.value)}
                required
              >
                <option value="">Vyberte klienta…</option>
                {eligible.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.company_name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="admin-sms-in-from">Odesílatel</label>
              <input
                id="admin-sms-in-from"
                className="input"
                placeholder="+420 605 111 222"
                value={inFrom}
                onChange={(event) => setInFrom(event.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="admin-sms-in-text">Text</label>
              <textarea
                id="admin-sms-in-text"
                className="textarea"
                rows={3}
                maxLength={1600}
                value={inText}
                onChange={(event) => setInText(event.target.value)}
                required
              />
            </div>
            <button className="btn" type="submit" disabled={busy || !inClient}>
              <Inbox size={15} /> Vytvořit příchozí
            </button>
            <span className="hint">
              <Smartphone size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
              Stejný text od stejného čísla podruhé nevytvoří novou zprávu.
            </span>
          </form>
        </Card>
      </div>
    </div>
  );
}
