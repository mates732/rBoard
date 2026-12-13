import { Check, Clock3, PhoneOff, X } from "lucide-react";
import { dateTimeCz } from "../api";
import {
  OUTBOUND_STATUS_LABELS,
  OUTBOUND_STATUS_TONES,
  type OutboundEvent,
} from "../outbound";

/**
 * Odznak stavu odchozího hovoru.
 *
 * Používá se v portálu, v administraci i v Activity Center, aby jeden stav
 * neměl na každé obrazovce jinou barvu.
 */
export function OutboundStatusBadge({ status }: { status: string }) {
  return (
    <span className={`badge ${OUTBOUND_STATUS_TONES[status] ?? "neutral"}`}>
      <span className="badge-dot" />
      {OUTBOUND_STATUS_LABELS[status] ?? status}
    </span>
  );
}

/** Výrazný, ale malý štítek. Simulace se nesmí schovat do šedého textu. */
export function SimulatedTag({ label = "Simulováno" }: { label?: string }) {
  return <span className="oc-sim">{label}</span>;
}

function EventIcon({ status }: { status: string }) {
  if (status === "completed" || status === "answered") return <Check />;
  if (status === "failed" || status === "no_answer" || status === "busy") return <PhoneOff />;
  if (status === "cancelled") return <X />;
  return <Clock3 />;
}

/**
 * Historie stavů hovoru.
 *
 * Události přicházejí seřazené od nejstarší; čas i poznámka jsou data
 * ze serveru. Nic nedopočítáváme – když poznámka chybí, řádek ji nevymyslí.
 */
export function OutboundTimeline({ events }: { events: OutboundEvent[] }) {
  if (events.length === 0) {
    return <p className="cell-sub" style={{ margin: 0 }}>Zatím žádná událost.</p>;
  }
  return (
    <ol className="oc-timeline">
      {events.map((event, index) => (
        <li key={`${event.status}-${event.created_at}-${index}`} className="oc-event">
          <span className={`oc-dot ${OUTBOUND_STATUS_TONES[event.status] ?? "neutral"}`}>
            <EventIcon status={event.status} />
          </span>
          <div className="oc-event-body">
            <div className="oc-event-top">
              <strong>{OUTBOUND_STATUS_LABELS[event.status] ?? event.status}</strong>
              <time>{dateTimeCz(event.created_at)}</time>
            </div>
            {event.note && <p>{event.note}</p>}
            <div className="cell-sub">
              {event.actor === "admin"
                ? "Administrátor"
                : event.actor === "client"
                  ? "Klient"
                  : "Systém"}
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}
