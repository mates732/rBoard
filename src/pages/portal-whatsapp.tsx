import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCheck,
  MessageCircle,
  Plus,
  RotateCw,
  Send,
  X,
} from "lucide-react";
import { api, dateTimeCz, idempotencyKey, useApi } from "../api";
import { Card, Empty, ErrorState, PageHead, Toast } from "../components/ui";

/**
 * WhatsApp v klientském portálu.
 *
 * Backend rozhoduje, jestli klient vidí `live` (produkční brána), nebo
 * `simulation` (demo účet v neprodukčním prostředí). Simulace je vždy
 * viditelně označená – nikdy se nevydává za reálné odeslání.
 *
 * Portál nikdy nedostane interní náklady, konfiguraci poskytovatele, ID zpráv
 * u poskytovatele ani surové chybové texty. Chybová věta je naše
 * (viz `server/whatsapp.ts`).
 */

type Conversation = {
  id: string;
  contact_phone: string;
  contact_name: string | null;
  business_phone: string;
  status: "open" | "pending" | "closed" | string;
  unread_count: number;
  simulated: boolean;
  last_message_at: string;
  last_message: {
    body: string;
    direction: string;
    status: string;
    created_at: string;
  } | null;
};

type Message = {
  id: string;
  conversation_id: string;
  direction: "inbound" | "outbound" | string;
  body: string;
  status: string;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  simulated: boolean;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
};

type ListResponse = {
  conversations: Conversation[];
  total: number;
  page: number;
  limit: number;
  pageCount: number;
  mode: "live" | "simulation";
  filters: { status: string | null; q: string };
};

type ThreadResponse = {
  conversation: Conversation;
  messages: Message[];
  events: { message_id: string; status: string; note: string | null; created_at: string }[];
  mode: "live" | "simulation";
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

function Badge({
  label,
  tone,
}: {
  label: string;
  tone: string;
}) {
  return (
    <span className={`badge ${tone}`}>
      <span className="badge-dot" />
      {label}
    </span>
  );
}

function ConversationBadge({ status }: { status: string }) {
  return (
    <Badge
      label={CONVERSATION_LABELS[status] ?? status}
      tone={CONVERSATION_TONES[status] ?? "neutral"}
    />
  );
}

function MessageBadge({ status }: { status: string }) {
  return (
    <Badge label={MESSAGE_LABELS[status] ?? status} tone={MESSAGE_TONES[status] ?? "neutral"} />
  );
}

function Ticks({ status }: { status: string }) {
  if (status === "read") return <CheckCheck size={14} aria-label="Přečteno" />;
  if (status === "delivered") return <CheckCheck size={14} aria-label="Doručeno" />;
  if (status === "sent") return <Check size={14} aria-label="Odesláno" />;
  if (status === "queued") return <RotateCw size={13} aria-label="Zařazeno" />;
  return null;
}

export function PortalWhatsapp() {
  const [params, setParams] = useSearchParams();
  const selectedId = params.get("conversation") ?? "";
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");

  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [newPhone, setNewPhone] = useState("");
  const [newName, setNewName] = useState("");
  const [newText, setNewText] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);

  const listPath = useMemo(() => {
    const query = new URLSearchParams();
    if (status) query.set("status", status);
    if (appliedSearch) query.set("q", appliedSearch);
    query.set("page", String(page));
    return `/portal/whatsapp/conversations?${query.toString()}`;
  }, [status, appliedSearch, page]);

  const list = useApi<ListResponse>(listPath);
  const thread = useApi<ThreadResponse>(
    selectedId ? `/portal/whatsapp/conversations/${selectedId}` : null,
  );
  const simulated = list.data?.mode === "simulation" || thread.data?.mode === "simulation";

  /** Po otevření vlákna vynuluje nepřečtené. Jednou na konverzaci. */
  const readIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    const conversation = thread.data?.conversation;
    if (!conversation || conversation.unread_count === 0) return;
    if (readIds.current.has(conversation.id)) return;
    readIds.current.add(conversation.id);
    void api(`/portal/whatsapp/conversations/${conversation.id}/read`, { method: "POST" })
      .then(() => {
        void list.reload();
        void thread.reload();
      })
      .catch(() => {
        // Označení za přečtené není kritické; zprávy zůstanou dostupné.
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread.data?.conversation.id, thread.data?.conversation.unread_count]);

  function select(id: string) {
    const next = new URLSearchParams(params);
    if (id) next.set("conversation", id);
    else next.delete("conversation");
    setParams(next, { replace: true });
    setText("");
    setFormError(null);
  }

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedId) return;
    setFormError(null);
    setSending(true);
    try {
      const result = await api<{ message: Message; duplicate: boolean }>(
        `/portal/whatsapp/conversations/${selectedId}/messages`,
        {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey() },
          body: JSON.stringify({ body: text }),
        },
      );
      setToast(
        result.message.status === "failed"
          ? (result.message.error_message ?? "Zprávu se nepodařilo odeslat.")
          : simulated
            ? "Simulovaná zpráva vytvořena."
            : "Zpráva odeslána.",
      );
      setText("");
      await Promise.all([thread.reload(), list.reload()]);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Zprávu se nepodařilo odeslat.");
    } finally {
      setSending(false);
    }
  }

  async function retry(id: string) {
    setBusyId(id);
    try {
      await api(`/portal/whatsapp/messages/${id}/retry`, { method: "POST" });
      setToast("Zpráva znovu odeslána.");
      await Promise.all([thread.reload(), list.reload()]);
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Opakování se nepodařilo.");
    } finally {
      setBusyId(null);
    }
  }

  async function setConversationStatus(next: "open" | "pending" | "closed") {
    if (!selectedId) return;
    setBusyId("status");
    try {
      await api(`/portal/whatsapp/conversations/${selectedId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: next }),
      });
      setToast(
        next === "closed"
          ? "Konverzace uzavřena."
          : next === "pending"
            ? "Konverzace označena jako čekající."
            : "Konverzace znovu otevřena.",
      );
      await Promise.all([thread.reload(), list.reload()]);
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Stav se nepodařilo změnit.");
    } finally {
      setBusyId(null);
    }
  }

  async function createConversation(event: React.FormEvent) {
    event.preventDefault();
    setFormError(null);
    setCreatingBusy(true);
    try {
      const result = await api<{ conversation: Conversation; message: Message; duplicate: boolean }>(
        "/portal/whatsapp/conversations",
        {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey() },
          body: JSON.stringify({
            contactPhone: newPhone,
            contactName: newName,
            body: newText,
          }),
        },
      );
      setToast(
        result.message.status === "failed"
          ? (result.message.error_message ?? "Zprávu se nepodařilo odeslat.")
          : simulated
            ? "Simulovaná konverzace založena."
            : "Konverzace založena.",
      );
      setCreating(false);
      setNewPhone("");
      setNewName("");
      setNewText("");
      await list.reload();
      select(result.conversation.id);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Konverzaci se nepodařilo založit.");
    } finally {
      setCreatingBusy(false);
    }
  }

  const conversation = thread.data?.conversation ?? null;
  const messages = thread.data?.messages ?? [];
  const closed = conversation?.status === "closed";

  return (
    <div className="stack" style={{ gap: 18 }}>
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="WhatsApp"
        lead="Konverzace s vašimi zákazníky. Historie zpráv, doručení a stav vlákna."
        actions={
          <button className="btn" onClick={() => setCreating((value) => !value)}>
            {creating ? <X size={15} /> : <Plus size={15} />}
            {creating ? "Zavřít" : "Nová konverzace"}
          </button>
        }
      />

      {simulated && (
        <div className="alert warn" role="status">
          <AlertTriangle size={15} />
          <div className="alert-body">
            <strong>Simulační režim.</strong> Tato ukázková databáze nemá zapojenou
            produkční WhatsApp bránu. Zprávy se nikam neodesílají a jsou označené jako
            „Simulováno“.
          </div>
        </div>
      )}

      {creating && (
        <Card title="Nová konverzace">
          <form className="form-grid" onSubmit={createConversation}>
            <div className="field">
              <label htmlFor="wa-new-phone">Telefon kontaktu</label>
              <input
                id="wa-new-phone"
                className="input"
                inputMode="tel"
                placeholder="+420 777 123 456"
                value={newPhone}
                onChange={(event) => setNewPhone(event.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="wa-new-name">Jméno kontaktu</label>
              <input
                id="wa-new-name"
                className="input"
                placeholder="Nepovinné"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
              />
            </div>
            <div className="field" style={{ gridColumn: "1 / -1" }}>
              <label htmlFor="wa-new-text">První zpráva</label>
              <textarea
                id="wa-new-text"
                className="textarea"
                value={newText}
                onChange={(event) => setNewText(event.target.value)}
                required
              />
            </div>
            <div className="row" style={{ gridColumn: "1 / -1", justifyContent: "flex-end" }}>
              <button className="btn primary" disabled={creatingBusy}>
                <Send size={15} /> {creatingBusy ? "Odesílám…" : "Odeslat"}
              </button>
            </div>
          </form>
          {formError && <p className="alert danger" style={{ marginTop: 12 }}>{formError}</p>}
        </Card>
      )}

      <div className="wa-layout">
        <Card
          title="Konverzace"
          subtitle={
            list.data
              ? `${list.data.total} ${list.data.total === 1 ? "vlákno" : list.data.total < 5 ? "vlákna" : "vláken"}`
              : undefined
          }
          flush
        >
          <div className="wa-filters">
            <select
              className="select"
              aria-label="Filtr stavu konverzace"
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
            <Empty>
              {status || appliedSearch
                ? "Pro zvolené filtry se nic nenašlo."
                : "Zatím žádné konverzace. Založte první tlačítkem výše."}
            </Empty>
          )}

          <div className="wa-list">
            {(list.data?.conversations ?? []).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`wa-item${item.id === selectedId ? " active" : ""}`}
                onClick={() => select(item.id)}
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
                    {item.last_message?.direction === "outbound" ? "Vy: " : ""}
                    {item.last_message?.body ?? "Bez zpráv"}
                  </span>
                  <span className="wa-item-bottom">
                    <ConversationBadge status={item.status} />
                    {item.unread_count > 0 && (
                      <span className="wa-unread">{item.unread_count}</span>
                    )}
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
          subtitle={
            conversation
              ? `${conversation.contact_phone} · na číslo ${conversation.business_phone}`
              : "Vyberte konverzaci v seznamu."
          }
          actions={
            conversation ? (
              <div className="row" style={{ gap: 6 }}>
                {closed ? (
                  <button
                    className="btn sm"
                    disabled={busyId === "status"}
                    onClick={() => void setConversationStatus("open")}
                  >
                    <RotateCw size={14} /> Otevřít
                  </button>
                ) : (
                  <>
                    <button
                      className="btn sm"
                      disabled={busyId === "status"}
                      onClick={() => void setConversationStatus("pending")}
                    >
                      Čeká
                    </button>
                    <button
                      className="btn sm"
                      disabled={busyId === "status"}
                      onClick={() => void setConversationStatus("closed")}
                    >
                      Uzavřít
                    </button>
                  </>
                )}
              </div>
            ) : undefined
          }
          flush
        >
          {!selectedId && (
            <Empty>Vyberte konverzaci vlevo, nebo založte novou.</Empty>
          )}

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
                {messages.length === 0 && <Empty>Zatím žádné zprávy.</Empty>}
                {messages.map((message) => (
                  <div
                    key={message.id}
                    className={`wa-bubble ${message.direction === "outbound" ? "out" : "in"}${
                      message.status === "failed" ? " failed" : ""
                    }`}
                  >
                    <p>{message.body}</p>
                    <div className="wa-meta">
                      <span>{dateTimeCz(message.created_at)}</span>
                      {message.direction === "outbound" && (
                        <span className="row" style={{ gap: 4 }}>
                          {MESSAGE_LABELS[message.status] ?? message.status}
                          <Ticks status={message.status} />
                        </span>
                      )}
                      {message.direction === "inbound" && <MessageBadge status={message.status} />}
                      {message.simulated && <span className="tag-origin">Simulováno</span>}
                    </div>
                    {message.status === "failed" && message.direction === "outbound" && (
                      <div className="wa-error">
                        <span>{message.error_message ?? "Zprávu se nepodařilo odeslat."}</span>
                        <button
                          className="btn sm"
                          disabled={busyId === message.id}
                          onClick={() => void retry(message.id)}
                        >
                          <RotateCw size={14} /> Zkusit znovu
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {closed ? (
                <div className="wa-composer closed">
                  <span>Konverzace je uzavřená. Otevřete ji tlačítkem výše.</span>
                </div>
              ) : (
                <form className="wa-composer" onSubmit={send}>
                  <textarea
                    className="textarea"
                    aria-label="Text zprávy"
                    placeholder="Napište zprávu…"
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    required
                  />
                  <button className="btn primary" disabled={sending || !text.trim()}>
                    <Send size={15} /> {sending ? "Odesílám…" : "Odeslat"}
                  </button>
                </form>
              )}
              {formError && (
                <p className="alert danger" style={{ margin: "0 18px 16px" }}>{formError}</p>
              )}
            </>
          )}
        </Card>
      </div>

      <p className="cell-sub">
        <ArrowLeft size={12} /> Historie se řadí od nejstarší zprávy. Simulované zprávy
        nikdy neopustí rBoard.
      </p>
    </div>
  );
}
