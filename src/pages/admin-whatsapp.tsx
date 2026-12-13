import { useState } from "react";
import {
  AlertTriangle,
  Inbox,
  MessageCircle,
  Plus,
  RotateCw,
  Send,
} from "lucide-react";
import { api, dateTimeCz, idempotencyKey, useApi } from "../api";
import { Card, Empty, ErrorState, PageHead, Toast } from "../components/ui";

/**
 * Administrátorský simulátor WhatsApp.
 *
 * Záměrně **není** „napsat komukoli“: v této fázi neexistuje živý poskytovatel.
 * Admin může pracovat jen s demo klientem se zapnutou funkcí WhatsApp a jen
 * v neprodukčním prostředí; server to ověřuje u každého požadavku
 * (`whatsappSimulationAllowed`), ne jen tady v UI.
 *
 * Každá simulace jde do auditu (`whatsapp.*_simulated`).
 */

type AdminConversation = {
  id: string;
  client_id?: string;
  client_name?: string;
  contact_phone: string;
  contact_name: string | null;
  business_phone: string;
  status: string;
  unread_count: number;
  simulated: boolean;
  last_message_at: string;
  last_message: { body: string; direction: string; status: string; created_at: string } | null;
};

type AdminMessage = {
  id: string;
  conversation_id: string;
  direction: string;
  body: string;
  status: string;
  error_message: string | null;
  attempts: number;
  simulated: boolean;
  created_at: string;
};

type AdminList = {
  conversations: AdminConversation[];
  total: number;
  page: number;
  pageCount: number;
  clients: { id: string; company_name: string; data_origin: string; whatsapp_service: boolean }[];
  filters: { client: string | null; status: string | null; q: string };
};

type Thread = {
  conversation: AdminConversation;
  messages: AdminMessage[];
  events: { message_id: string; status: string; note: string | null; created_at: string }[];
};

const CONVERSATION_LABELS: Record<string, string> = {
  open: "Otevřená",
  pending: "Čeká",
  closed: "Uzavřená",
};
const CONVERSATION_TONES: Record<string, string> = {
  open: "info",
  pending: "warn",
  closed: "neutral",
};
const MESSAGE_LABELS: Record<string, string> = {
  queued: "Zařazeno",
  sent: "Odesláno",
  delivered: "Doručeno",
  read: "Přečteno",
  failed: "Selhalo",
  received: "Přijato",
};
const MESSAGE_TONES: Record<string, string> = {
  queued: "warn",
  sent: "info",
  delivered: "ok",
  read: "ok",
  failed: "danger",
  received: "info",
};
const SCENARIOS = [
  ["delivered", "Doručeno – simulace úspěchu"],
  ["sent", "Odesláno – bez potvrzení doručení"],
  ["read", "Přečteno – doručeno i přečteno"],
  ["pending", "Čeká – první pokus visí, druhý dorovná"],
  ["failed", "Selhalo – bezpečná chyba"],
] as const;

function StatusBadge({ status, kind }: { status: string; kind: "conversation" | "message" }) {
  const labels = kind === "conversation" ? CONVERSATION_LABELS : MESSAGE_LABELS;
  const tones = kind === "conversation" ? CONVERSATION_TONES : MESSAGE_TONES;
  return (
    <span className={`badge ${tones[status] ?? "neutral"}`}>
      <span className="badge-dot" />
      {labels[status] ?? status}
    </span>
  );
}

export function AdminWhatsapp() {
  const [client, setClient] = useState("");
  const [status, setStatus] = useState("");
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [sendClient, setSendClient] = useState("");
  const [sendPhone, setSendPhone] = useState("");
  const [sendName, setSendName] = useState("");
  const [sendText, setSendText] = useState("");
  const [scenario, setScenario] = useState("delivered");

  const [inClient, setInClient] = useState("");
  const [inFrom, setInFrom] = useState("");
  const [inName, setInName] = useState("");
  const [inText, setInText] = useState("");

  const [reply, setReply] = useState("");
  const [replyScenario, setReplyScenario] = useState("delivered");
  const [busy, setBusy] = useState(false);

  const query = new URLSearchParams();
  if (client) query.set("client", client);
  if (status) query.set("status", status);
  if (appliedSearch) query.set("q", appliedSearch);
  query.set("page", String(page));

  const list = useApi<AdminList>(`/admin/whatsapp/conversations?${query.toString()}`);
  const thread = useApi<Thread>(
    selectedId ? `/admin/whatsapp/conversations/${selectedId}` : null,
  );

  /** Jen demo klienti se zapnutou službou – server to znovu ověří. */
  const eligible = (list.data?.clients ?? []).filter(
    (item) => item.data_origin === "mock" && item.whatsapp_service,
  );

  async function refresh() {
    await Promise.all([list.reload(), thread.reload()]);
  }

  async function createConversation(event: React.FormEvent) {
    event.preventDefault();
    setFormError(null);
    setBusy(true);
    try {
      const result = await api<{ conversation: AdminConversation; message: AdminMessage }>(
        "/admin/whatsapp/conversations",
        {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey() },
          body: JSON.stringify({
            clientId: sendClient,
            contactPhone: sendPhone,
            contactName: sendName,
            body: sendText,
            scenario,
          }),
        },
      );
      setToast(`Simulace: ${MESSAGE_LABELS[result.message.status] ?? result.message.status}.`);
      setSendText("");
      setSelectedId(result.conversation.id);
      await refresh();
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
      const result = await api<{ conversation: AdminConversation; message: AdminMessage; duplicate: boolean }>(
        "/admin/whatsapp/inbound",
        {
          method: "POST",
          body: JSON.stringify({
            clientId: inClient,
            from: inFrom,
            contactName: inName,
            body: inText,
          }),
        },
      );
      setToast(
        result.duplicate
          ? "Stejná zpráva už existuje – nevytvořena duplicita."
          : "Příchozí zpráva simulována.",
      );
      setInText("");
      setSelectedId(result.conversation.id);
      await refresh();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Simulace se nepodařila.");
    } finally {
      setBusy(false);
    }
  }

  async function sendReply(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedId) return;
    setFormError(null);
    setBusy(true);
    try {
      await api(`/admin/whatsapp/conversations/${selectedId}/messages`, {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey() },
        body: JSON.stringify({ body: reply, scenario: replyScenario }),
      });
      setToast(`Simulace: ${MESSAGE_LABELS[replyScenario] ?? replyScenario}.`);
      setReply("");
      await refresh();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Simulace se nepodařila.");
    } finally {
      setBusy(false);
    }
  }

  async function retry(id: string) {
    try {
      await api(`/admin/whatsapp/messages/${id}/retry`, {
        method: "POST",
        body: JSON.stringify({ scenario: replyScenario }),
      });
      setToast("Opakování simulováno.");
      await refresh();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Opakování se nepodařilo.");
    }
  }

  async function changeStatus(next: "open" | "pending" | "closed") {
    if (!selectedId) return;
    try {
      await api(`/admin/whatsapp/conversations/${selectedId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: next }),
      });
      setToast("Stav konverzace změněn.");
      await refresh();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Stav se nepodařilo změnit.");
    }
  }

  const conversation = thread.data?.conversation ?? null;

  return (
    <div className="stack" style={{ gap: 18 }}>
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="WhatsApp simulátor"
        lead="Nacvičení konverzací, doručení, selhání, opakování a příjmu. Data jsou ukázková a v produkci se tento nástroj nepoužívá."
      />

      <div className="alert warn" role="status">
        <AlertTriangle size={15} />
        <div className="alert-body">
          <strong>Simulátor, ne integrace.</strong> Nic se neodesílá. Slouží k ověření
          stavů, historie, opakování a zobrazení v portálu. Produkční brána se doplní
          v integrační fázi.
        </div>
      </div>

      <div className="grid grid-2">
        <Card title="Simulovat odchozí konverzaci">
          <form className="stack" style={{ gap: 12 }} onSubmit={createConversation}>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="wa-admin-client">Klient</label>
                <select
                  id="wa-admin-client"
                  className="select"
                  value={sendClient}
                  onChange={(event) => setSendClient(event.target.value)}
                  required
                >
                  <option value="">Vyberte demo klienta</option>
                  {eligible.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.company_name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="wa-admin-scenario">Scénář</label>
                <select
                  id="wa-admin-scenario"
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
              <div className="field">
                <label htmlFor="wa-admin-phone">Telefon kontaktu</label>
                <input
                  id="wa-admin-phone"
                  className="input"
                  inputMode="tel"
                  placeholder="+420 777 123 456"
                  value={sendPhone}
                  onChange={(event) => setSendPhone(event.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="wa-admin-name">Jméno kontaktu</label>
                <input
                  id="wa-admin-name"
                  className="input"
                  placeholder="Nepovinné"
                  value={sendName}
                  onChange={(event) => setSendName(event.target.value)}
                />
              </div>
            </div>
            <div className="field">
              <label htmlFor="wa-admin-text">Text zprávy</label>
              <textarea
                id="wa-admin-text"
                className="textarea"
                value={sendText}
                onChange={(event) => setSendText(event.target.value)}
                required
              />
            </div>
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button className="btn primary" disabled={busy || !eligible.length}>
                <Plus size={15} /> Vytvořit konverzaci
              </button>
            </div>
            {!eligible.length && (
              <p className="cell-sub">
                Zatím není žádný demo klient s aktivní službou WhatsApp. Zapněte ji
                v detailu klienta.
              </p>
            )}
          </form>
        </Card>

        <Card title="Simulovat příchozí zprávu">
          <form className="stack" style={{ gap: 12 }} onSubmit={sendInbound}>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="wa-in-client">Klient</label>
                <select
                  id="wa-in-client"
                  className="select"
                  value={inClient}
                  onChange={(event) => setInClient(event.target.value)}
                  required
                >
                  <option value="">Vyberte demo klienta</option>
                  {eligible.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.company_name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="wa-in-from">Telefon kontaktu</label>
                <input
                  id="wa-in-from"
                  className="input"
                  inputMode="tel"
                  placeholder="+420 605 111 222"
                  value={inFrom}
                  onChange={(event) => setInFrom(event.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="wa-in-name">Jméno kontaktu</label>
                <input
                  id="wa-in-name"
                  className="input"
                  placeholder="Nepovinné"
                  value={inName}
                  onChange={(event) => setInName(event.target.value)}
                />
              </div>
            </div>
            <div className="field">
              <label htmlFor="wa-in-text">Text zprávy</label>
              <textarea
                id="wa-in-text"
                className="textarea"
                value={inText}
                onChange={(event) => setInText(event.target.value)}
                required
              />
            </div>
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button className="btn primary" disabled={busy || !eligible.length}>
                <Inbox size={15} /> Přijmout zprávu
              </button>
            </div>
          </form>
        </Card>
      </div>

      {formError && <p className="alert danger">{formError}</p>}

      <div className="wa-layout">
        <Card title="Konverzace" flush>
          <div className="wa-filters">
            <select
              className="select"
              aria-label="Filtr klienta"
              value={client}
              onChange={(event) => {
                setClient(event.target.value);
                setPage(1);
              }}
            >
              <option value="">Všichni klienti</option>
              {(list.data?.clients ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.company_name}
                </option>
              ))}
            </select>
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
              <option value="open">Otevřené</option>
              <option value="pending">Čekající</option>
              <option value="closed">Uzavřené</option>
            </select>
            <form
              className="search"
              onSubmit={(event) => {
                event.preventDefault();
                setAppliedSearch(search.trim());
                setPage(1);
              }}
            >
              <MessageCircle />
              <input
                className="input"
                placeholder="Jméno nebo číslo"
                aria-label="Hledat konverzaci"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </form>
          </div>

          {list.loading && !list.data && <div className="skeleton" style={{ height: 180 }} />}
          {!list.loading && list.error && (
            <div style={{ padding: 18 }}>
              <ErrorState title="Konverzace" message={list.error} onRetry={() => void list.reload()} />
            </div>
          )}
          {list.data && list.data.conversations.length === 0 && (
            <Empty>Zatím žádné konverzace pro zvolené filtry.</Empty>
          )}

          <div className="wa-list">
            {(list.data?.conversations ?? []).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`wa-item${item.id === selectedId ? " active" : ""}`}
                onClick={() => setSelectedId(item.id)}
              >
                <span className="wa-avatar">
                  {(item.contact_name ?? item.contact_phone).slice(0, 1).toUpperCase()}
                </span>
                <span className="wa-item-main">
                  <span className="wa-item-top">
                    <strong>{item.contact_name ?? item.contact_phone}</strong>
                    <time>{dateTimeCz(item.last_message_at)}</time>
                  </span>
                  <span className="wa-item-preview">
                    {item.last_message?.body ?? "Bez zpráv"}
                  </span>
                  <span className="wa-item-bottom">
                    <StatusBadge status={item.status} kind="conversation" />
                    <span className="cell-sub">{item.client_name}</span>
                    {item.simulated && <span className="tag-origin">Simulováno</span>}
                  </span>
                </span>
              </button>
            ))}
          </div>

          {list.data && list.data.pageCount > 1 && (
            <div className="between" style={{ padding: "12px 18px" }}>
              <span className="cell-sub">
                Strana {list.data.page} z {list.data.pageCount}
              </span>
              <div className="row" style={{ gap: 8 }}>
                <button
                  className="btn sm"
                  disabled={list.data.page <= 1}
                  onClick={() => setPage((value) => Math.max(1, value - 1))}
                >
                  Předchozí
                </button>
                <button
                  className="btn sm"
                  disabled={list.data.page >= list.data.pageCount}
                  onClick={() => setPage((value) => value + 1)}
                >
                  Další
                </button>
              </div>
            </div>
          )}
        </Card>

        <Card
          title={conversation ? (conversation.contact_name ?? conversation.contact_phone) : "Vlákno"}
          subtitle={conversation ? `${conversation.contact_phone} · ${conversation.client_name ?? ""}` : "Vyberte konverzaci."}
          actions={
            conversation ? (
              <div className="row" style={{ gap: 6 }}>
                {conversation.status === "closed" ? (
                  <button className="btn sm" onClick={() => void changeStatus("open")}>
                    <RotateCw size={14} /> Otevřít
                  </button>
                ) : (
                  <>
                    <button className="btn sm" onClick={() => void changeStatus("pending")}>
                      Čeká
                    </button>
                    <button className="btn sm" onClick={() => void changeStatus("closed")}>
                      Uzavřít
                    </button>
                  </>
                )}
              </div>
            ) : undefined
          }
          flush
        >
          {!selectedId && <Empty>Vyberte konverzaci vlevo.</Empty>}
          {selectedId && thread.loading && !thread.data && (
            <div className="skeleton" style={{ height: 220, margin: 18 }} />
          )}
          {selectedId && !thread.loading && thread.error && (
            <div style={{ padding: 18 }}>
              <ErrorState title="Vlákno" message={thread.error} onRetry={() => void thread.reload()} />
            </div>
          )}

          {conversation && (
            <>
              <div className="wa-thread">
                {(thread.data?.messages ?? []).map((message) => (
                  <div
                    key={message.id}
                    className={`wa-bubble ${message.direction === "outbound" ? "out" : "in"}${
                      message.status === "failed" ? " failed" : ""
                    }`}
                  >
                    <p>{message.body}</p>
                    <div className="wa-meta">
                      <span>{dateTimeCz(message.created_at)}</span>
                      <StatusBadge status={message.status} kind="message" />
                      {message.simulated && <span className="tag-origin">Simulováno</span>}
                    </div>
                    {message.status === "failed" && message.direction === "outbound" && (
                      <div className="wa-error">
                        <span>{message.error_message ?? "Zprávu se nepodařilo odeslat."}</span>
                        <button className="btn sm" onClick={() => void retry(message.id)}>
                          <RotateCw size={14} /> Zkusit znovu
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {conversation.status === "closed" ? (
                <div className="wa-composer closed">
                  <span>Konverzace je uzavřená. Otevřete ji tlačítkem výše.</span>
                </div>
              ) : (
                <form className="wa-composer" onSubmit={sendReply}>
                  <textarea
                    className="textarea"
                    aria-label="Text zprávy"
                    placeholder="Simulovaná odpověď…"
                    value={reply}
                    onChange={(event) => setReply(event.target.value)}
                    required
                  />
                  <div className="wa-composer-side">
                    <select
                      className="select"
                      aria-label="Scénář odpovědi"
                      value={replyScenario}
                      onChange={(event) => setReplyScenario(event.target.value)}
                    >
                      {SCENARIOS.map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                    <button className="btn primary" disabled={busy || !reply.trim()}>
                      <Send size={15} /> Odeslat
                    </button>
                  </div>
                </form>
              )}
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
