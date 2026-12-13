/**
 * Registry workflowů Fáze 2D.
 *
 * Workflow nejsou data v databázi, ale kód. Pět klíčů v `premium_features`
 * říká, co je klientovi povolené; tenhle soubor říká, co engine umí provést.
 * Definice proto nesmí obsahovat nic, co se dá nakonfigurovat omylem – žádný
 * DSL, žádné skripty, žádné uživatelské SQL. Šablona je jen text s pevně
 * známými placeholdery.
 *
 * `ready` je jediné místo, které rozhoduje, zda se workflow smí skenovat
 * a provádět. Během Fáze 2D se postupně zapínalo: A ve Stage 2, B a E ve
 * Stage 3, C a D ve Stage 4. Od Stage 4 je `ready = true` u všech pěti.
 * Když je `ready = false`, konfigurace může existovat, ale engine ji
 * neprovede a scan pro ni nic nezakládá. `ready` není `operational` – celá
 * Fáze 2D zůstává jen v simulaci.
 */
import { FEATURES, type FeatureKey } from "../features";

export type TriggerType =
  | "call.missed"
  | "call.completed"
  | "outbound.no_answer"
  | "appointment.confirmed"
  | "manual";

export type SourceChannel = "call" | "outbound" | "appointment" | "manual";

export type ActionKind = "sms" | "whatsapp" | "outbound_call" | "appointment" | "crm_handoff";

export type WorkflowDefinition = {
  key: FeatureKey;
  label: string;
  /** Jedna věta pro administraci. Nikdy neslibuje víc, než kód umí. */
  description: string;
  triggerTypes: TriggerType[];
  sourceChannel: SourceChannel;
  action: ActionKind;
  /** Smí se v této etapě skenovat a provádět? */
  ready: boolean;
  /** Šablona je povinná u zpráv; u termínů a handoffu ne. */
  requiresTemplate: boolean;
  defaultDelaySeconds: number;
  defaultMaxAttempts: number;
  defaultTemplate: string | null;
  /** Volitelný výchozí účel u workflow, které neposílají zprávu (E). */
  defaultPurpose?: string | null;
};

/**
 * Výchozí šablona workflow A. Placeholdery jsou jen `{jmeno}`, `{firma}`
 * a `{cas}`; neznámý se nahradí prázdným řetězcem, nikdy se nevyhodnocuje.
 */
export const DEFAULT_SMS_TEMPLATE =
  "Dobrý den, ozýváme se k vašemu hovoru. Zavolejte nám prosím zpět.";

/**
 * Výchozí text WhatsApp zprávy. Drží se krátký a bez místa pro citlivá data –
 * do zprávy jde jen jméno, firma a čas, nikdy obsah hovoru.
 */
export const DEFAULT_WHATSAPP_TEMPLATE =
  "Dobrý den, děkujeme za váš hovor. Pokud potřebujete cokoli doplnit, napište nám sem.";

/** Výchozí účel naplánovaného hovoru, když ho administrátor neuvede. */
export const DEFAULT_OUTBOUND_PURPOSE = "Připomínka na základě automatizace.";

/** Výchozí text potvrzení termínu. Placeholdery jsou stejné jako u SMS. */
export const DEFAULT_APPOINTMENT_MESSAGE =
  "Dobrý den {jmeno}, potvrzujeme váš termín {cas}. Těšíme se.";

export const WORKFLOWS: WorkflowDefinition[] = [
  {
    key: FEATURES.smsFollowups,
    label: "SMS po nedovolaném hovoru",
    description:
      "Když příchozí hovor zůstane nedovolaný nebo odchozí hovor skončí bez odpovědi, po prodlevě odešle jednu simulační SMS.",
    triggerTypes: ["call.missed", "outbound.no_answer"],
    sourceChannel: "call",
    action: "sms",
    // Stage 2 – jediné workflow, které je v této etapě spustitelné.
    ready: true,
    requiresTemplate: true,
    defaultDelaySeconds: 1800,
    defaultMaxAttempts: 3,
    defaultTemplate: DEFAULT_SMS_TEMPLATE,
  },
  {
    key: FEATURES.whatsappFollowups,
    label: "WhatsApp follow-up",
    description:
      "Po proběhlém hovoru nebo na ruční podnět pošle jednu simulační WhatsApp zprávu přes stávající vlákno.",
    triggerTypes: ["call.completed", "manual"],
    sourceChannel: "call",
    action: "whatsapp",
    // Stage 3 – obě zbývající workflow této etapy.
    ready: true,
    requiresTemplate: true,
    defaultDelaySeconds: 0,
    defaultMaxAttempts: 3,
    defaultTemplate: DEFAULT_WHATSAPP_TEMPLATE,
  },
  {
    key: FEATURES.appointmentBooking,
    label: "Rezervace termínů",
    description:
      "Interní kalendář: rezervace, potvrzení, zrušení a přesun termínu. Žádný externí kalendář.",
    // C se spouští jen ručně. Automatické zakládání termínu z hovoru by
    // znamenalo vymyslet nový trigger; to 2D nedělá.
    triggerTypes: ["manual"],
    sourceChannel: "manual",
    action: "appointment",
    ready: true,
    requiresTemplate: false,
    defaultDelaySeconds: 0,
    defaultMaxAttempts: 3,
    defaultTemplate: null,
  },
  {
    key: FEATURES.scheduledCalls,
    label: "Naplánovaný odchozí hovor",
    description:
      "Vytvoří simulovaný odchozí hovor s termínem, například připomínku. Skutečný hovor nevzniká.",
    triggerTypes: ["manual", "appointment.confirmed"],
    sourceChannel: "manual",
    action: "outbound_call",
    ready: true,
    requiresTemplate: false,
    defaultDelaySeconds: 3600,
    defaultMaxAttempts: 3,
    defaultTemplate: null,
    defaultPurpose: DEFAULT_OUTBOUND_PURPOSE,
  },
  {
    key: FEATURES.crmHandoffs,
    label: "Interní CRM handoff",
    description:
      "Předá kontakt a shrnutí interakce do interní fronty s přiřazením a stavem. Žádné externí CRM.",
    triggerTypes: ["manual", "call.completed", "appointment.confirmed"],
    sourceChannel: "manual",
    action: "crm_handoff",
    ready: true,
    requiresTemplate: false,
    defaultDelaySeconds: 0,
    defaultMaxAttempts: 3,
    defaultTemplate: null,
  },
];

const BY_KEY = new Map<string, WorkflowDefinition>(WORKFLOWS.map((wf) => [wf.key, wf]));

export function workflowFor(key: string): WorkflowDefinition | null {
  return BY_KEY.get(key) ?? null;
}

/** Workflow, která tato etapa opravdu umí. Scan i engine se ptají jen sem. */
export function readyWorkflows(): WorkflowDefinition[] {
  return WORKFLOWS.filter((wf) => wf.ready);
}

/** Follow-up workflow – pravidlo „jeden follow-up na interakci“ mezi A a B. */
export const FOLLOWUP_WORKFLOW_KEYS: string[] = [
  FEATURES.smsFollowups,
  FEATURES.whatsappFollowups,
];

export function isAutomationKey(key: string): boolean {
  return BY_KEY.has(key);
}

/**
 * Nahradí známé placeholdery. Nikdy neskládá SQL a nikdy nevyhodnocuje kód.
 * Neznámý nebo chybějící údaj se nahradí prázdným řetězcem a přebytečné
 * mezery se srovnají, aby z „Dobrý den, ,“ nebyla viditelná vada.
 */
export function renderTemplate(
  template: string,
  context: { contactName?: string | null; companyName?: string | null; when?: Date | null },
): string {
  const values: Record<string, string> = {
    jmeno: context.contactName?.trim() ?? "",
    firma: context.companyName?.trim() ?? "",
    cas: context.when ? formatCzDateTime(context.when) : "",
  };
  return (
    template
      .replace(/\{(jmeno|firma|cas)\}/gi, (_match, name: string) => values[name.toLowerCase()] ?? "")
      // Neznámý placeholder se nesmí dostat k zákazníkovi jako „{neznámé}“.
      // Odstraňuje se až po známých, aby se nepřepsaly dřív, než se dosadí.
      .replace(/\{[^{}]{1,40}\}/g, "")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\s+([,.;!?])/g, "$1")
      .trim()
  );
}

/** Formátování pro text zprávy i historii; časovou zónu držíme pevně. */
export function formatCzDateTime(date: Date): string {
  return new Intl.DateTimeFormat("cs-CZ", {
    day: "numeric",
    month: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Prague",
  }).format(date);
}

/** Backoff podle `queue.ts`: 30 s, 2 min, 8 min, 32 min… */
export function retryDelaySeconds(attempt: number): number {
  return 30 * Math.pow(4, Math.max(0, attempt - 1));
}
