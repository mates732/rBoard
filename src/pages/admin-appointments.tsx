import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CalendarCheck, CalendarPlus, Check, Clock, RefreshCw, X } from "lucide-react";
import { api, datePrague, dateTimePrague, timePrague, useApi } from "../api";
import { Card, Empty, ErrorState, Kpi, Modal, PageHead, Toast } from "../components/ui";

/**
 * Administrace rezervací (Fáze 2D, workflow C).
 *
 * Interní jednomístný kalendář. Žádný externí kalendář, žádná synchronizace.
 * Volné termíny se počítají z otevírací doby v konfiguraci workflow a z
 * aktivních rezervací; obrazovka nic neukládá do vlastní tabulky obsazenosti.
 */

type Client = { id: string; company_name: string; phone: string | null };

type SlotSettings = {
  slot_minutes: number;
  horizon_days: number;
  min_lead_minutes: number;
  services: string[];
  notify_channel: string;
};

type SlotsPayload = { settings: SlotSettings; configured: boolean; slots: string[] };

type Appointment = {
  id: string;
  clientId: string;
  contactName: string | null;
  contactPhone: string;
  service: string;
  startsAt: string;
  endsAt: string;
  status: string;
  source: string;
  notes: string | null;
  cancelReason: string | null;
  dataOrigin: string;
  createdAt: string;
  updatedAt: string;
};

const STATUS: Record<string, { label: string; tone: string }> = {
  requested: { label: "Žádost", tone: "warn" },
  confirmed: { label: "Potvrzený", tone: "ok" },
  cancelled: { label: "Zrušený", tone: "neutral" },
  completed: { label: "Dokončený", tone: "info" },
  no_show: { label: "Nedorazil", tone: "danger" },
};

const SOURCE: Record<string, string> = {
  automation: "automat",
  portal: "portál",
  admin: "ručně",
};

const NOTIFY: Record<string, string> = {
  none: "bez notifikace",
  sms: "SMS (simulace)",
  whatsapp: "WhatsApp (simulace)",
};

function statusBadge(status: string) {
  const entry = STATUS[status] ?? { label: status, tone: "neutral" };
  return <span className={`badge ${entry.tone}`}>{entry.label}</span>;
}

export function AdminAppointments() {
  const [params, setParams] = useSearchParams();
  const clients = useApi<{ clients: Client[] }>("/admin/clients");
  const clientId = params.get("clientId") ?? clients.data?.clients[0]?.id ?? "";
  const slots = useApi<SlotsPayload>(
    clientId ? `/admin/appointments/slots?clientId=${clientId}` : null,
  );
  const appointments = useApi<{ appointments: Appointment[] }>(
    clientId ? `/admin/appointments?clientId=${clientId}` : null,
  );

  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [selectedDay, setSelectedDay] = useState("");
  const [selectedSlot, setSelectedSlot] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [service, setService] = useState("");
  const [notes, setNotes] = useState("");
  const [reschedule, setReschedule] = useState<Appointment | null>(null);
  const [rescheduleDay, setRescheduleDay] = useState("");
  const [rescheduleSlot, setRescheduleSlot] = useState("");

  const groups = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const slot of slots.data?.slots ?? []) {
      const key = new Date(slot).toLocaleDateString("en-CA", { timeZone: "Europe/Prague" });
      const list = map.get(key) ?? [];
      list.push(slot);
      map.set(key, list);
    }
    return [...map.entries()];
  }, [slots.data]);

  useEffect(() => {
    // Po přepnutí klienta se nesmí přenést vybraný slot ani rozepsaný kontakt.
    setSelectedSlot("");
    setSelectedDay("");
    setName("");
    setPhone("");
    setNotes("");
    setReschedule(null);
  }, [clientId]);

  useEffect(() => {
    if (groups.length && !groups.some(([key]) => key === selectedDay)) {
      setSelectedDay(groups[0][0]);
      setSelectedSlot("");
    }
  }, [groups, selectedDay]);

  useEffect(() => {
    const services = slots.data?.settings.services ?? [];
    if (services.length && !services.includes(service)) setService(services[0]);
  }, [slots.data, service]);

  const daySlots = groups.find(([key]) => key === selectedDay)?.[1] ?? [];
  const rescheduleGroups = groups;
  const rescheduleDaySlots = rescheduleGroups.find(([key]) => key === rescheduleDay)?.[1] ?? [];
  const rows = appointments.data?.appointments ?? [];
  const active = rows.filter((row) => row.status === "requested" || row.status === "confirmed");
  const requested = rows.filter((row) => row.status === "requested");
  const confirmed = rows.filter((row) => row.status === "confirmed");
  const cancelled = rows.filter((row) => row.status === "cancelled");

  async function refresh() {
    slots.reload();
    appointments.reload();
  }

  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedSlot) {
      setToast("Nejdřív vyberte volný čas.");
      return;
    }
    setBusy("create");
    try {
      await api("/admin/appointments", {
        method: "POST",
        body: JSON.stringify({
          clientId,
          contactPhone: phone.trim(),
          contactName: name.trim() || undefined,
          service: service || undefined,
          startsAt: selectedSlot,
          notes: notes.trim() || undefined,
        }),
      });
      setToast(`Termín ${dateTimePrague(selectedSlot)} založen v simulaci.`);
      setName("");
      setPhone("");
      setNotes("");
      setSelectedSlot("");
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Termín se nepodařilo založit.");
    } finally {
      setBusy(null);
    }
  }

  async function act(id: string, action: "confirm" | "cancel", reason?: string) {
    setBusy(id);
    try {
      await api(`/admin/appointments/${id}/${action}`, {
        method: "POST",
        body: JSON.stringify({ clientId, ...(reason ? { reason } : {}) }),
      });
      setToast(action === "confirm" ? "Termín potvrzen." : "Termín zrušen.");
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Změna se nepodařila.");
    } finally {
      setBusy(null);
    }
  }

  async function confirmReschedule() {
    if (!reschedule || !rescheduleSlot) return;
    setBusy(reschedule.id);
    try {
      await api(`/admin/appointments/${reschedule.id}/reschedule`, {
        method: "POST",
        body: JSON.stringify({ clientId, startsAt: rescheduleSlot }),
      });
      setToast(`Termín přesunut na ${dateTimePrague(rescheduleSlot)}.`);
      setReschedule(null);
      setRescheduleSlot("");
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Přesun se nepodařil.");
    } finally {
      setBusy(null);
    }
  }

  function openReschedule(row: Appointment) {
    setReschedule(row);
    setRescheduleDay(groups[0]?.[0] ?? "");
    setRescheduleSlot("");
  }

  return (
    <div className="stack">
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="Rezervace"
        lead="Interní kalendář v simulaci. Volné termíny se počítají z otevírací doby a aktivních rezervací; žádný externí kalendář se nevolá."
        actions={
          <button className="btn" onClick={() => void refresh()} disabled={!clientId}>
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
        {slots.data && (
          <span className="badge neutral">
            slot {slots.data.settings.slot_minutes} min · {NOTIFY[slots.data.settings.notify_channel]}
          </span>
        )}
      </div>

      {!clientId && <Empty>Nejdřív vyberte klienta.</Empty>}
      {clients.error && (
        <ErrorState
          title="Klienty se nepodařilo načíst"
          message={clients.error}
          onRetry={clients.reload}
        />
      )}
      {slots.loading && <div className="skeleton" style={{ height: 180 }} />}
      {slots.error && (
        <ErrorState title="Termíny se nepodařilo načíst" message={slots.error} onRetry={slots.reload} />
      )}
      {appointments.error && (
        <ErrorState
          title="Rezervace se nepodařilo načíst"
          message={appointments.error}
          onRetry={appointments.reload}
        />
      )}

      {slots.data && (
        <>
          <div className="grid grid-4">
            <Kpi label="Aktivní" value={active.length} foot={<span>žádost i potvrzení</span>} />
            <Kpi label="Čeká na potvrzení" value={requested.length} foot={<span>lze potvrdit</span>} />
            <Kpi label="Potvrzené" value={confirmed.length} foot={<span>drží slot</span>} />
            <Kpi label="Zrušené" value={cancelled.length} foot={<span>slot uvolněn</span>} />
          </div>

          <div className="grid grid-main">
            <Card
              title="Volné termíny"
              subtitle={
                slots.data.configured
                  ? `Otevírací doba v Europe/Prague, horizont ${slots.data.settings.horizon_days} dní`
                  : "Workflow rezervací zatím není zapnuté"
              }
            >
              {!slots.data.configured ? (
                <Empty>
                  Zapněte workflow <strong>Rezervace termínů</strong> v{" "}
                  <Link to={`/admin/automatizace?clientId=${clientId}`}>Automatizacích</Link>. Do té
                  doby se žádné termíny nenabízejí.
                </Empty>
              ) : groups.length === 0 ? (
                <Empty>V horizontu nejsou volné termíny. Zkontrolujte otevírací dobu a aktivní rezervace.</Empty>
              ) : (
                <>
                  <div className="day-tabs" role="tablist" aria-label="Dny s volnými termíny">
                    {groups.map(([key, list]) => (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={key === selectedDay}
                        className={`day-tab ${key === selectedDay ? "active" : ""}`}
                        onClick={() => {
                          setSelectedDay(key);
                          setSelectedSlot("");
                        }}
                      >
                        {datePrague(list[0])}
                        <span>{list.length}</span>
                      </button>
                    ))}
                  </div>
                  <div className="chip-row" style={{ marginTop: 14 }}>
                    {daySlots.map((slot) => (
                      <button
                        key={slot}
                        type="button"
                        className={`chip ${slot === selectedSlot ? "selected" : ""}`}
                        onClick={() => setSelectedSlot(slot)}
                        aria-pressed={slot === selectedSlot}
                      >
                        {timePrague(slot)}
                      </button>
                    ))}
                  </div>
                  <p className="hint" style={{ marginTop: 12 }}>
                    Vybraný čas: <strong>{selectedSlot ? dateTimePrague(selectedSlot) : "—"}</strong>
                  </p>
                </>
              )}
            </Card>

            <Card title="Nová rezervace" subtitle="Založí termín v interním kalendáři. Žádná zpráva se neodešle.">
              <form className="stack" style={{ gap: 12 }} onSubmit={create}>
                <div className="form-grid">
                  <label className="field">
                    <span>Jméno</span>
                    <input
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      maxLength={120}
                      placeholder="Jan Novák"
                    />
                  </label>
                  <label className="field">
                    <span>Telefon</span>
                    <input
                      value={phone}
                      onChange={(event) => setPhone(event.target.value)}
                      required
                      minLength={6}
                      maxLength={20}
                      placeholder="+420 777 111 222"
                    />
                  </label>
                </div>
                <label className="field">
                  <span>Služba</span>
                  <select value={service} onChange={(event) => setService(event.target.value)}>
                    {(slots.data?.settings.services ?? []).map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Poznámka (neveřejná)</span>
                  <textarea
                    className="textarea"
                    value={notes}
                    maxLength={2000}
                    onChange={(event) => setNotes(event.target.value)}
                    placeholder="Co má recepce vědět"
                  />
                </label>
                <div className="row" style={{ justifyContent: "space-between", gap: 10 }}>
                  <span className="hint">
                    {selectedSlot ? dateTimePrague(selectedSlot) : "Vyberte čas vlevo"}
                  </span>
                  <button
                    type="submit"
                    className="btn primary"
                    disabled={!selectedSlot || !phone.trim() || busy !== null}
                  >
                    <CalendarPlus /> Založit termín
                  </button>
                </div>
              </form>
              {!slots.data.configured && (
                <p className="hint" style={{ marginTop: 10 }}>
                  Formulář se odemkne po zapnutí workflow. Termín bez otevírací doby by neměl ověřitelný slot.
                </p>
              )}
            </Card>
          </div>

          <Card
            title="Termíny"
            subtitle={`${rows.length} záznamů · simulace, žádný externí kalendář`}
            flush
          >
            {rows.length === 0 ? (
              <div style={{ padding: 20 }}>
                <Empty>Zatím žádné termíny. Založte první vlevo.</Empty>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Termín</th>
                      <th>Kontakt</th>
                      <th>Služba</th>
                      <th>Stav</th>
                      <th>Zdroj</th>
                      <th aria-label="Akce" />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id}>
                        <td style={{ whiteSpace: "nowrap" }}>
                          <strong>{dateTimePrague(row.startsAt)}</strong>
                          <div className="hint">
                            {datePrague(row.startsAt)} · do {timePrague(row.endsAt)}
                          </div>
                        </td>
                        <td>
                          <div>{row.contactName ?? "—"}</div>
                          <div className="hint">{row.contactPhone}</div>
                        </td>
                        <td>{row.service}</td>
                        <td>
                          {statusBadge(row.status)}
                          {row.cancelReason && <div className="hint">{row.cancelReason}</div>}
                        </td>
                        <td>
                          <span className="badge neutral">{SOURCE[row.source] ?? row.source}</span>
                        </td>
                        <td>
                          <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
                            {row.status === "requested" && (
                              <button
                                className="btn sm"
                                disabled={busy !== null}
                                onClick={() => void act(row.id, "confirm")}
                              >
                                <Check /> Potvrdit
                              </button>
                            )}
                            {(row.status === "requested" || row.status === "confirmed") && (
                              <>
                                <button
                                  className="btn sm"
                                  disabled={busy !== null}
                                  onClick={() => openReschedule(row)}
                                >
                                  <Clock /> Přesunout
                                </button>
                                <button
                                  className="btn sm danger"
                                  disabled={busy !== null}
                                  onClick={() => void act(row.id, "cancel", "Zrušeno v administraci")}
                                >
                                  <X /> Zrušit
                                </button>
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
        </>
      )}

      {reschedule && (
        <Modal
          title="Přesun termínu"
          onClose={() => setReschedule(null)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setReschedule(null)}>
                Zavřít
              </button>
              <button
                className="btn primary"
                disabled={!rescheduleSlot || busy !== null}
                onClick={() => void confirmReschedule()}
              >
                <CalendarCheck /> Přesunout
              </button>
            </>
          }
        >
          <p className="hint" style={{ marginTop: 0 }}>
            Původní termín {dateTimePrague(reschedule.startsAt)} se zruší s důvodem „přesunuto“ a
            zůstane v historii. Nový termín na něj odkáže. Kontakt i služba zůstávají.
          </p>
          <div className="day-tabs" role="tablist" aria-label="Dny pro přesun">
            {rescheduleGroups.map(([key, list]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={key === rescheduleDay}
                className={`day-tab ${key === rescheduleDay ? "active" : ""}`}
                onClick={() => {
                  setRescheduleDay(key);
                  setRescheduleSlot("");
                }}
              >
                {datePrague(list[0])}
                <span>{list.length}</span>
              </button>
            ))}
          </div>
          <div className="chip-row" style={{ marginTop: 14 }}>
            {rescheduleDaySlots.map((slot) => (
              <button
                key={slot}
                type="button"
                className={`chip ${slot === rescheduleSlot ? "selected" : ""}`}
                aria-pressed={slot === rescheduleSlot}
                onClick={() => setRescheduleSlot(slot)}
              >
                {timePrague(slot)}
              </button>
            ))}
          </div>
        </Modal>
      )}
    </div>
  );
}
