import { useEffect, useMemo, useState } from "react";
import { CalendarPlus, Check, Clock, RefreshCw, X } from "lucide-react";
import { api, datePrague, dateTimePrague, idempotencyKey, timePrague, useApi } from "../api";
import { Card, Empty, ErrorState, Kpi, Modal, PageHead, Toast } from "../components/ui";

/**
 * Klientský portál – rezervace termínů (Fáze 2D, workflow C).
 *
 * Klient vidí jen svoje termíny a jen volné sloty, které odpovídají otevírací
 * době jeho poskytovatele. `client_id` bere server ze session; portál ho nikdy
 * neposílá v těle požadavku.
 */

type SlotSettings = { slotMinutes: number; services: string[] };

type SlotsPayload = {
  configured: boolean;
  slotMinutes: number;
  services: string[];
  slots: string[];
};

type Appointment = {
  id: string;
  contactName: string | null;
  service: string;
  startsAt: string;
  endsAt: string;
  status: string;
  source: string;
  notes: string | null;
  cancelReason: string | null;
  createdAt: string;
};

const STATUS: Record<string, { label: string; tone: string }> = {
  requested: { label: "Čeká na potvrzení", tone: "warn" },
  confirmed: { label: "Potvrzený", tone: "ok" },
  cancelled: { label: "Zrušený", tone: "neutral" },
  completed: { label: "Dokončený", tone: "info" },
  no_show: { label: "Nedorazil", tone: "danger" },
};

function statusBadge(status: string) {
  const entry = STATUS[status] ?? { label: status, tone: "neutral" };
  return <span className={`badge ${entry.tone}`}>{entry.label}</span>;
}

export function PortalAppointments() {
  const slots = useApi<SlotsPayload>("/portal/appointments/slots");
  const appointments = useApi<{ appointments: Appointment[] }>("/portal/appointments");

  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [selectedDay, setSelectedDay] = useState("");
  const [selectedSlot, setSelectedSlot] = useState("");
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
    if (groups.length && !groups.some(([key]) => key === selectedDay)) {
      setSelectedDay(groups[0][0]);
      setSelectedSlot("");
    }
  }, [groups, selectedDay]);

  useEffect(() => {
    const services = slots.data?.services ?? [];
    if (services.length && !services.includes(service)) setService(services[0]);
  }, [slots.data, service]);

  const daySlots = groups.find(([key]) => key === selectedDay)?.[1] ?? [];
  const rescheduleDaySlots = groups.find(([key]) => key === rescheduleDay)?.[1] ?? [];
  const rows = appointments.data?.appointments ?? [];
  const active = rows.filter((row) => row.status === "requested" || row.status === "confirmed");
  const requested = rows.filter((row) => row.status === "requested");
  const confirmed = rows.filter((row) => row.status === "confirmed");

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
      await api("/portal/appointments", {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey() },
        body: JSON.stringify({
          startsAt: selectedSlot,
          service: service || undefined,
          notes: notes.trim() || undefined,
        }),
      });
      setToast(`Žádost o termín ${dateTimePrague(selectedSlot)} odeslána.`);
      setNotes("");
      setSelectedSlot("");
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Termín se nepodařilo rezervovat.");
    } finally {
      setBusy(null);
    }
  }

  async function cancel(row: Appointment) {
    setBusy(row.id);
    try {
      await api(`/portal/appointments/${row.id}/cancel`, { method: "POST", body: JSON.stringify({}) });
      setToast("Termín zrušen.");
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Termín se nepodařilo zrušit.");
    } finally {
      setBusy(null);
    }
  }

  async function confirmReschedule() {
    if (!reschedule || !rescheduleSlot) return;
    setBusy(reschedule.id);
    try {
      await api(`/portal/appointments/${reschedule.id}/reschedule`, {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey() },
        body: JSON.stringify({ startsAt: rescheduleSlot }),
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

  const settings: SlotSettings | null = slots.data
    ? { slotMinutes: slots.data.slotMinutes, services: slots.data.services }
    : null;

  return (
    <div className="stack">
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="Rezervace"
        lead="Vyberte volný čas z otevírací doby. Termín se uloží v tomto demu; žádný externí kalendář se nevolá."
        actions={
          <button className="btn" onClick={() => void refresh()}>
            <RefreshCw /> Obnovit
          </button>
        }
      />

      {slots.loading && <div className="skeleton" style={{ height: 180 }} />}
      {slots.error && (
        <ErrorState title="Termíny se nepodařilo načíst" message={slots.error} onRetry={slots.reload} />
      )}
      {appointments.error && (
        <ErrorState
          title="Moje termíny se nepodařilo načíst"
          message={appointments.error}
          onRetry={appointments.reload}
        />
      )}

      {slots.data && (
        <>
          <div className="grid grid-3">
            <Kpi label="Aktivní" value={active.length} foot={<span>žádost i potvrzení</span>} />
            <Kpi label="Čeká na potvrzení" value={requested.length} foot={<span>ozve se recepce</span>} />
            <Kpi label="Potvrzené" value={confirmed.length} foot={<span>drží váš čas</span>} />
          </div>

          <div className="grid grid-main">
            <Card
              title="Volné termíny"
              subtitle={settings ? `Slot ${settings.slotMinutes} min · pražský čas` : undefined}
            >
              {!slots.data.configured ? (
                <Empty>
                  Rezervace ještě nejsou nastavené. Napište recepci a domluvte termín individuálně.
                </Empty>
              ) : groups.length === 0 ? (
                <Empty>V nejbližších dnech nejsou volné termíny. Zkuste to později.</Empty>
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
                        aria-pressed={slot === selectedSlot}
                        onClick={() => setSelectedSlot(slot)}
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

            <Card title="Žádost o termín" subtitle="Recepce termín potvrdí. Dokud není potvrzený, nic vám neblokuje jiný čas.">
              <form className="stack" style={{ gap: 12 }} onSubmit={create}>
                <label className="field">
                  <span>Služba</span>
                  <select
                    value={service}
                    onChange={(event) => setService(event.target.value)}
                    disabled={!slots.data.configured}
                  >
                    {(slots.data.services ?? []).map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Poznámka</span>
                  <textarea
                    className="textarea"
                    value={notes}
                    maxLength={2000}
                    onChange={(event) => setNotes(event.target.value)}
                    placeholder="Co potřebujete probrat"
                  />
                </label>
                <div className="row" style={{ justifyContent: "space-between", gap: 10 }}>
                  <span className="hint">{selectedSlot ? dateTimePrague(selectedSlot) : "Vyberte čas vlevo"}</span>
                  <button
                    type="submit"
                    className="btn primary"
                    disabled={!selectedSlot || busy !== null || !slots.data.configured}
                  >
                    <CalendarPlus /> Odeslat žádost
                  </button>
                </div>
              </form>
            </Card>
          </div>

          <Card title="Moje termíny" subtitle="Aktivní drží čas; zrušené zůstávají v historii" flush>
            {rows.length === 0 ? (
              <div style={{ padding: 20 }}>
                <Empty>Zatím žádné termíny.</Empty>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Termín</th>
                      <th>Služba</th>
                      <th>Stav</th>
                      <th aria-label="Akce" />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id}>
                        <td style={{ whiteSpace: "nowrap" }}>
                          <strong>{dateTimePrague(row.startsAt)}</strong>
                          <div className="hint">do {timePrague(row.endsAt)}</div>
                        </td>
                        <td>{row.service}</td>
                        <td>
                          {statusBadge(row.status)}
                          {row.cancelReason && <div className="hint">{row.cancelReason}</div>}
                        </td>
                        <td>
                          <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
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
                                  onClick={() => void cancel(row)}
                                >
                                  <X /> Zrušit
                                </button>
                              </>
                            )}
                            {row.status === "confirmed" && (
                              <span className="badge ok" title="Potvrzeno recepcí">
                                <Check /> potvrzeno
                              </span>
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
                <Check /> Potvrdit přesun
              </button>
            </>
          }
        >
          <p className="hint" style={{ marginTop: 0 }}>
            Původní termín {dateTimePrague(reschedule.startsAt)} se zruší. Nový čas zůstane ve stavu
            žádosti, dokud ho recepce nepotvrdí.
          </p>
          <div className="day-tabs" role="tablist" aria-label="Dny pro přesun">
            {groups.map(([key, list]) => (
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
