import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ArrowRight, Inbox, RefreshCw, UserPlus } from "lucide-react";
import { api, dateTimePrague, useApi } from "../api";
import { Card, Empty, ErrorState, Kpi, Modal, PageHead, Toast } from "../components/ui";

/**
 * Administrace interní CRM fronty (Fáze 2D, workflow D).
 *
 * Není to napojení na externí CRM. Fronta žije uvnitř produktu: kontakt, náš
 * souhrn, priorita, přiřazení a stav. Každá změna nese verzi, kterou uživatel
 * viděl – dva lidé tak nemohou tiše přepsat přiřazení jeden druhému.
 */

type Client = { id: string; company_name: string };

type Handoff = {
  id: string;
  contactName: string | null;
  contactPhone: string | null;
  summary: string;
  sourceChannel: string | null;
  status: string;
  assignedTo: string | null;
  priority: string;
  dataOrigin: string;
  version: number;
  createdAt: string;
  updatedAt: string;
};

const STATUS: Record<string, { label: string; tone: string }> = {
  new: { label: "Nový", tone: "warn" },
  assigned: { label: "Přiřazený", tone: "info" },
  in_progress: { label: "V řešení", tone: "ok" },
  closed: { label: "Uzavřený", tone: "neutral" },
};

const SOURCE: Record<string, string> = {
  call: "hovor",
  outbound: "odchozí hovor",
  appointment: "termín",
  manual: "ručně",
};

/** Povolené přechody musí odpovídat `server/crm-handoffs.ts`. */
const NEXT_STATUS: Record<string, string[]> = {
  new: ["assigned", "in_progress", "closed"],
  assigned: ["in_progress", "closed"],
  in_progress: ["closed"],
  closed: [],
};

function statusBadge(status: string) {
  const entry = STATUS[status] ?? { label: status, tone: "neutral" };
  return <span className={`badge ${entry.tone}`}>{entry.label}</span>;
}

export function AdminCrm() {
  const [params, setParams] = useSearchParams();
  const clients = useApi<{ clients: Client[] }>("/admin/clients");
  const clientId = params.get("clientId") ?? clients.data?.clients[0]?.id ?? "";

  const queue = useApi<{ handoffs: Handoff[] }>(
    clientId ? `/admin/crm/handoffs?clientId=${clientId}` : null,
  );

  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<Handoff | null>(null);
  const [status, setStatus] = useState("");
  const [assignedTo, setAssignedTo] = useState("");
  const [priority, setPriority] = useState("normal");
  const [summary, setSummary] = useState("");
  const [contactName, setContactName] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [newPriority, setNewPriority] = useState("normal");
  const [newQueue, setNewQueue] = useState("");

  const rows = queue.data?.handoffs ?? [];
  const counts = useMemo(
    () => ({
      new: rows.filter((row) => row.status === "new").length,
      assigned: rows.filter((row) => row.status === "assigned").length,
      in_progress: rows.filter((row) => row.status === "in_progress").length,
      closed: rows.filter((row) => row.status === "closed").length,
    }),
    [rows],
  );

  useEffect(() => {
    setEditing(null);
    setSummary("");
    setContactName("");
    setContactPhone("");
    setNewQueue("");
  }, [clientId]);

  function openEdit(row: Handoff) {
    setEditing(row);
    setStatus(row.status);
    setAssignedTo(row.assignedTo ?? "");
    setPriority(row.priority);
  }

  async function save() {
    if (!editing) return;
    setBusy(editing.id);
    try {
      await api(`/admin/crm/handoffs/${editing.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          clientId,
          version: editing.version,
          status,
          assignedTo: assignedTo.trim() || null,
          priority,
        }),
      });
      setToast("Handoff upraven.");
      setEditing(null);
      queue.reload();
    } catch (error) {
      setToast(
        error instanceof Error
          ? error.message
          : "Handoff se nepodařilo upravit. Obnovte frontu a zkuste to znovu.",
      );
      // 409 znamená, že řádek mezitím změnil někdo jiný. Načteme aktuální verzi.
      queue.reload();
    } finally {
      setBusy(null);
    }
  }

  async function close(row: Handoff) {
    setBusy(row.id);
    try {
      await api(`/admin/crm/handoffs/${row.id}`, {
        method: "PATCH",
        body: JSON.stringify({ clientId, version: row.version, status: "closed" }),
      });
      setToast("Handoff uzavřen.");
      queue.reload();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Uzavření se nepodařilo.");
      queue.reload();
    } finally {
      setBusy(null);
    }
  }

  async function create(event: React.FormEvent) {
    event.preventDefault();
    setBusy("create");
    try {
      await api("/admin/crm/handoffs", {
        method: "POST",
        body: JSON.stringify({
          clientId,
          summary: summary.trim(),
          contactName: contactName.trim() || undefined,
          contactPhone: contactPhone.trim() || undefined,
          priority: newPriority,
          assignedTo: newQueue.trim() || undefined,
        }),
      });
      setToast("Ruční handoff zařazen do fronty.");
      setSummary("");
      setContactName("");
      setContactPhone("");
      setNewQueue("");
      queue.reload();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Handoff se nepodařilo založit.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="stack">
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="CRM fronta"
        lead="Interní fronta předání. Žádné externí CRM, žádné odesílání kontaktů – jen náš souhrn, přiřazení a stav."
        actions={
          <button className="btn" onClick={() => queue.reload()} disabled={!clientId}>
            <RefreshCw /> Obnovit
          </button>
        }
      />

      <div className="row wrap" style={{ gap: 10 }}>
        <label className="field" style={{ minWidth: 280 }}>
          <span>Klient</span>
          <select
            value={clientId}
            onChange={(event) => {
              const next = new URLSearchParams(params);
              next.set("clientId", event.target.value);
              setParams(next);
            }}
          >
            {(clients.data?.clients ?? []).map((row) => (
              <option key={row.id} value={row.id}>
                {row.company_name}
              </option>
            ))}
          </select>
        </label>
        <span className="badge mock">jen simulace</span>
        <span className="badge neutral">historie je append-only</span>
      </div>

      {!clientId && <Empty>Nejdřív vyberte klienta.</Empty>}
      {clients.error && (
        <ErrorState title="Klienty se nepodařilo načíst" message={clients.error} onRetry={clients.reload} />
      )}
      {queue.loading && <div className="skeleton" style={{ height: 180 }} />}
      {queue.error && (
        <ErrorState title="Frontu se nepodařilo načíst" message={queue.error} onRetry={queue.reload} />
      )}

      {queue.data && (
        <>
          <div className="grid grid-4">
            <Kpi label="Nové" value={counts.new} foot={<span>čekají na přiřazení</span>} />
            <Kpi label="Přiřazené" value={counts.assigned} foot={<span>mají řešitele</span>} />
            <Kpi label="V řešení" value={counts.in_progress} foot={<span>rozpracované</span>} />
            <Kpi label="Uzavřené" value={counts.closed} foot={<span>bez další akce</span>} />
          </div>

          <div className="grid grid-main">
            <Card
              title="Fronta"
              subtitle="Seřazeno podle priority a času vzniku. Klient vidí jen souhrn a stav, nikdy přiřazení."
              flush
            >
              {rows.length === 0 ? (
                <div style={{ padding: 20 }}>
                  <Empty>
                    Fronta je prázdná. Handoff vznikne ručně vpravo nebo z workflow D po hovoru či
                    potvrzeném termínu.
                  </Empty>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="table crm-queue">
                    <thead>
                      <tr>
                        <th>Kontakt a souhrn</th>
                        <th>Stav</th>
                        <th>Priorita</th>
                        <th>Přiřazeno</th>
                        <th aria-label="Akce" />
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => (
                        <tr key={row.id}>
                          <td className="crm-main" style={{ maxWidth: 360 }}>
                            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                              <strong>{row.contactName ?? row.contactPhone ?? "Kontakt bez jména"}</strong>
                              {row.contactPhone && row.contactName && (
                                <span className="hint">{row.contactPhone}</span>
                              )}
                            </div>
                            <div className="handoff-summary">{row.summary}</div>
                            <div className="hint">
                              {SOURCE[row.sourceChannel ?? "manual"] ?? "ručně"} ·{" "}
                              {dateTimePrague(row.createdAt)}
                            </div>
                          </td>
                          <td className="crm-meta" data-label="Stav">{statusBadge(row.status)}</td>
                          <td className="crm-meta" data-label="Priorita">
                            <span className={`badge ${row.priority === "high" ? "danger" : "neutral"}`}>
                              {row.priority === "high" ? "vysoká" : "normální"}
                            </span>
                          </td>
                          <td className="crm-meta" data-label="Přiřazeno">
                            {row.assignedTo ?? <span className="hint">nepřiřazeno</span>}
                          </td>
                          <td className="crm-actions-cell">
                            <div className="crm-actions">
                              {NEXT_STATUS[row.status]?.length > 0 && (
                                <>
                                  <button
                                    className="btn sm"
                                    disabled={busy !== null}
                                    onClick={() => openEdit(row)}
                                  >
                                    <UserPlus /> Upravit
                                  </button>
                                  {row.status !== "closed" && (
                                    <button
                                      className="btn sm danger"
                                      disabled={busy !== null}
                                      onClick={() => void close(row)}
                                    >
                                      <ArrowRight /> Uzavřít
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>

            <Card
              title="Ruční podnět"
              subtitle="Pro ukázku a telefonáty mimo automatizaci. Nikam se neodesílá."
            >
              <form className="stack" style={{ gap: 12 }} onSubmit={create}>
                <label className="field">
                  <span>Souhrn</span>
                  <textarea
                    className="textarea"
                    required
                    minLength={3}
                    maxLength={2000}
                    value={summary}
                    onChange={(event) => setSummary(event.target.value)}
                    placeholder="Co je potřeba předat a co má kolega udělat"
                  />
                  <span className="hint">Nikdy sem nepatří přepis hovoru ani citlivé údaje.</span>
                </label>
                <div className="form-grid">
                  <label className="field">
                    <span>Jméno</span>
                    <input
                      value={contactName}
                      maxLength={120}
                      onChange={(event) => setContactName(event.target.value)}
                      placeholder="Jan Novák"
                    />
                  </label>
                  <label className="field">
                    <span>Telefon</span>
                    <input
                      value={contactPhone}
                      maxLength={20}
                      onChange={(event) => setContactPhone(event.target.value)}
                      placeholder="+420 777 111 222"
                    />
                  </label>
                </div>
                <div className="form-grid">
                  <label className="field">
                    <span>Priorita</span>
                    <select value={newPriority} onChange={(event) => setNewPriority(event.target.value)}>
                      <option value="normal">normální</option>
                      <option value="high">vysoká</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>Fronta / řešitel</span>
                    <input
                      value={newQueue}
                      maxLength={120}
                      onChange={(event) => setNewQueue(event.target.value)}
                      placeholder="Recepce"
                    />
                  </label>
                </div>
                <div className="row" style={{ justifyContent: "flex-end" }}>
                  <button
                    type="submit"
                    className="btn primary"
                    disabled={summary.trim().length < 3 || busy !== null}
                  >
                    <Inbox /> Zařadit do fronty
                  </button>
                </div>
              </form>
            </Card>
          </div>
        </>
      )}

      {editing && (
        <Modal
          title="Upravit handoff"
          onClose={() => setEditing(null)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setEditing(null)}>
                Zavřít
              </button>
              <button className="btn primary" disabled={busy !== null} onClick={() => void save()}>
                Uložit změnu
              </button>
            </>
          }
        >
          <p className="hint" style={{ marginTop: 0 }}>
            {editing.contactName ?? editing.contactPhone ?? "Kontakt bez jména"} · verze{" "}
            {editing.version}. Pokud frontu mezitím změnil někdo jiný, uložení se odmítne a nic se
            nepřepíše.
          </p>
          <div className="stack" style={{ gap: 12 }}>
            <label className="field">
              <span>Stav</span>
              <select value={status} onChange={(event) => setStatus(event.target.value)}>
                <option value={editing.status}>
                  {STATUS[editing.status]?.label ?? editing.status} (beze změny)
                </option>
                {(NEXT_STATUS[editing.status] ?? []).map((next) => (
                  <option key={next} value={next}>
                    {STATUS[next]?.label ?? next}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Přiřazeno</span>
              <input
                value={assignedTo}
                maxLength={120}
                onChange={(event) => setAssignedTo(event.target.value)}
                placeholder="Jméno nebo fronta, např. Recepce"
              />
              <span className="hint">Přiřazení je interní. Klient ho nikdy neuvidí.</span>
            </label>
            <label className="field">
              <span>Priorita</span>
              <select value={priority} onChange={(event) => setPriority(event.target.value)}>
                <option value="normal">normální</option>
                <option value="high">vysoká</option>
              </select>
            </label>
          </div>
        </Modal>
      )}
    </div>
  );
}
