/**
 * Společné popisky a typy pro odchozí hovory.
 *
 * Portál, administrace i Activity Center musí používat stejné názvy stavů.
 * Kdyby si každá stránka vymyslela vlastní, klient by viděl „Nezvednuto“
 * a administrátor „no_answer“ za tentýž hovor.
 *
 * Tady nejsou žádná data ani oprávnění – jen slovník a formátování.
 */

export type OutboundCall = {
  id: string;
  /** Jen v administraci – portálové DTO klienta neposílá. */
  client_id?: string;
  client_name?: string;
  assistant_id: string | null;
  assistant_name?: string | null;
  recipient_phone: string;
  contact_name: string | null;
  purpose: string;
  status: string;
  outcome: string | null;
  duration_seconds: number;
  attempts: number;
  error_code: string | null;
  error_message: string | null;
  result_note: string | null;
  scheduled_for: string | null;
  simulated: boolean;
  can_cancel: boolean;
  can_retry: boolean;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  answered_at: string | null;
  ended_at: string | null;
  cancelled_at: string | null;
};

export type OutboundEvent = {
  status: string;
  note: string | null;
  actor: string;
  created_at: string;
};

/** Pořadí odpovídá životnímu cyklu, ne abecedě – filtry jsou pak čitelné. */
export const OUTBOUND_STATUS_LABELS: Record<string, string> = {
  queued: "Ve frontě",
  scheduled: "Naplánováno",
  initiated: "Zahajuje se",
  ringing: "Vyvolává",
  answered: "Zvednuto",
  completed: "Dokončeno",
  no_answer: "Nezvednuto",
  busy: "Obsazeno",
  failed: "Selhalo",
  cancelled: "Zrušeno",
};

export const OUTBOUND_STATUS_TONES: Record<string, string> = {
  queued: "warn",
  scheduled: "info",
  initiated: "info",
  ringing: "info",
  answered: "ok",
  completed: "ok",
  no_answer: "danger",
  busy: "danger",
  failed: "danger",
  cancelled: "neutral",
};

/** Stavy, ze kterých už hovor dál nepokračuje. */
const TERMINAL = ["completed", "no_answer", "busy", "failed", "cancelled"];

export function isOutboundTerminal(status: string): boolean {
  return TERMINAL.includes(status);
}

/** Scénáře simulátoru. Klient je nikdy nevybírá – jen administrátor. */
export const OUTBOUND_SCENARIOS = [
  ["completed", "Dokončený hovor", "Zvednuto, odpovězeno a ukončeno."],
  ["answered", "Zvednuto", "Hovor se zvedne a zůstane otevřený pro další krok."],
  ["no_answer", "Nezvednuto", "Příjemce nezvedá – hovor nabídne opakování."],
  ["busy", "Obsazeno", "Linka je obsazená – hovor nabídne opakování."],
  ["failed", "Selhání brány", "Bezpečná chyba naší hlasové brány."],
] as const;

/** Co udělá další krok simulace – tlačítko to má říct předem. */
export function nextOutboundStepLabel(status: string): string | null {
  switch (status) {
    case "queued":
      return "Zahájit hovor";
    case "scheduled":
      return "Zařadit do fronty";
    case "initiated":
      return "Spustit vyzvánění";
    case "ringing":
      return "Vyhodnotit vyzvánění";
    case "answered":
      return "Ukončit hovor";
    default:
      return null;
  }
}

/**
 * Našeptávač čísla pro čtení.
 *
 * Číslo ukládáme bez mezer (`+420605118447`). V tabulce je ale čitelnější
 * po trojicích. Formátování je jen kosmetika – nikdy nemění uloženou hodnotu.
 */
export function formatOutboundPhone(raw: string): string {
  const value = String(raw ?? "").trim();
  if (!value) return "—";
  const cleaned = value.replace(/[^\d+]/g, "");
  const prefix = cleaned.startsWith("+420") ? "+420" : cleaned.startsWith("+") ? "+" : "";
  const rest = prefix ? cleaned.slice(prefix.length) : cleaned;
  if (!/^\d{6,}$/.test(rest)) return value;
  const groups = rest.match(/.{1,3}/g) ?? [rest];
  return `${prefix} ${groups.join(" ")}`.trim();
}

/** Datum a čas do hodnoty `datetime-local` v místním pásmu. */
export function localDateTimeValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}
