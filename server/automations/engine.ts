/**
 * Engine spuštění.
 *
 * Claim je jediné místo, které sahá napříč klienty (`authPool`), protože
 * vybírá práci. Samotné provedení běží v `withTenant` s rolí `client`, i když
 * by worker RLS uměl obejít. Chyba v kroku tak nemůže přečíst cizí data.
 *
 * Tři vrstvy idempotence:
 *   1. podnět  – UNIQUE (client_id, workflow_key, dedupe_key),
 *   2. spuštění – UPDATE … WHERE status = 'scheduled',
 *   3. výstup  – idempotency_key odvozený z ID spuštění.
 *
 * Downstream klíč se nikdy neodvozuje z času ani z počtu pokusů. Retry proto
 * nemůže vytvořit druhou zprávu: cílová služba vrátí existující záznam.
 */
import { authPool, one, withTenant, type QueryFn } from "../db";
import { automationAccess, outboundCallsAccess, smsAccess, whatsappAccess } from "../features";
import { SmsValidationError, sendSms } from "../sms";
import {
  OutboundCallValidationError,
  createOutboundCall,
  outboundScenarioOrDefault,
} from "../outbound-calls";
import {
  WhatsappValidationError,
  normalizeWhatsappPhone,
  startConversation,
  whatsappScenarioOrDefault,
} from "../whatsapp";
import {
  AppointmentValidationError,
  createAppointment,
  isSlotOnGrid,
  parseSlotSettings,
  type SlotSettings,
} from "../appointments";
import { createHandoff, HandoffValidationError } from "../crm-handoffs";
import {
  DEFAULT_OUTBOUND_PURPOSE,
  formatCzDateTime,
  renderTemplate,
  retryDelaySeconds,
  workflowFor,
  type WorkflowDefinition,
} from "./registry";
import { addStep } from "./steps";

/** Systémový aktér pro tenant kontext. Není to přihlášený uživatel. */
const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000000";

export type ClaimedRun = {
  id: string;
  client_id: string;
  workflow_key: string;
  trigger_type: string;
  attempts: number;
  max_attempts: number;
  subject_phone: string | null;
  contact_name: string | null;
  source_channel: string | null;
  source_id: string | null;
  context: Record<string, unknown>;
  /** Čas, na který bylo spuštění naplánované. U workflow E je to termín hovoru. */
  run_at: Date;
};

export type RunOutcome = "succeeded" | "failed" | "skipped" | "retried";

export type DrainSummary = {
  claimed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  retried: number;
};

/** Atomický claim. `now` je parametr, ne `now()` – testy nemusí spát. */
export async function claimDueRuns(limit: number, now: Date): Promise<ClaimedRun[]> {
  const { rows } = await authPool.query<ClaimedRun>(
    `WITH next AS (
       SELECT id FROM automation_runs
        WHERE status = 'scheduled' AND run_at <= $1
        ORDER BY run_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT $2
     )
     UPDATE automation_runs r
        SET status = 'running',
            started_at = coalesce(r.started_at, now()),
            attempts = r.attempts + 1,
            updated_at = now()
       FROM next
      WHERE r.id = next.id
      RETURNING r.id, r.client_id, r.workflow_key, r.trigger_type, r.attempts,
                r.max_attempts, r.subject_phone, r.contact_name,
                r.source_channel, r.source_id, r.context, r.run_at`,
    [now, limit],
  );
  return rows;
}

/**
 * Záchrana spuštění, která zůstala `running` po pádu procesu. Nezvyšuje
 * pokusy znovu – claim už je započítal. Po vyčerpání je označí `failed`,
 * aby se na ně nezapomnělo.
 */
export async function recoverStaleRuns(olderThanMinutes = 10): Promise<number> {
  const { rowCount } = await authPool.query(
    `UPDATE automation_runs
        SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'scheduled' END,
            run_at = now(),
            finished_at = CASE WHEN attempts >= max_attempts THEN now() ELSE NULL END,
            last_error = 'Proces skončil během provádění. Spuštění bylo vráceno do fronty.',
            reason = CASE WHEN attempts >= max_attempts THEN 'worker_lost' ELSE reason END,
            updated_at = now()
      WHERE status = 'running'
        AND started_at < now() - ($1 || ' minutes')::interval`,
    [String(olderThanMinutes)],
  );
  return rowCount ?? 0;
}

/** Provede jedno spuštění v tenant kontextu a vrátí, jak skončilo. */
export async function executeRun(q: QueryFn, run: ClaimedRun): Promise<RunOutcome> {
  const workflow = workflowFor(run.workflow_key);
  if (!workflow || !workflow.ready) {
    return skip(q, run, "workflow_not_supported", "Toto workflow zatím není v této etapě spustitelné.");
  }

  const config = await one<RunConfig>(
    q,
    `SELECT enabled, delay_seconds, template, assistant_id, conditions, settings
       FROM client_automations
      WHERE client_id = $1 AND workflow_key = $2`,
    [run.client_id, run.workflow_key],
  );
  if (!config || !config.enabled) {
    return skip(q, run, "workflow_disabled", "Workflow bylo vypnuto před provedením.");
  }

  const access = await automationAccess(q, run.client_id, workflow.key);
  if (access !== "simulation") {
    // `live` v 2D neexistuje; kdyby se příznak někdy přepnul, nesmíme
    // simulaci vydávat za provoz ani naopak.
    return skip(
      q,
      run,
      access === "live" ? "live_not_supported" : "feature_disabled",
      access === "live"
        ? "Workflow je označené jako provozní, ale tato etapa umí jen simulaci."
        : "Funkce byla vypnuta nebo klient přišel o přístup.",
    );
  }

  const sourceOk = await sourceStillExists(q, run);
  if (!sourceOk) {
    return skip(q, run, "source_gone", "Zdrojová interakce už neexistuje.");
  }

  // Akce se vybírá z registru, ne z dat v databázi. Workflow, které v této
  // etapě nemá hotovou akci, skončí `skipped` – nikdy tichým úspěchem.
  switch (workflow.action) {
    case "sms":
      return executeSmsAction(q, run, workflow, config);
    case "whatsapp":
      return executeWhatsappAction(q, run, workflow, config);
    case "outbound_call":
      return executeOutboundAction(q, run, workflow, config);
    case "appointment":
      return executeAppointmentAction(q, run, workflow, config);
    case "crm_handoff":
      return executeHandoffAction(q, run, workflow, config);
    default:
      return skip(q, run, "workflow_not_supported", "Tento typ akce tato etapa neprovádí.");
  }
}

type RunConfig = {
  enabled: boolean;
  delay_seconds: number;
  template: string | null;
  assistant_id: string | null;
  conditions: Record<string, unknown>;
  settings: Record<string, unknown>;
};

/**
 * Workflow A – simulovaná SMS.
 *
 * Celá zpráva i její idempotence patří `server/sms.ts`. Engine jen rozhoduje,
 * jestli se smí poslat, a zapisuje kroky. Kdyby si tu engine vedl vlastní
 * odesílání, vznikla by druhá pravda o tom, co je odeslaná zpráva.
 */
async function executeSmsAction(
  q: QueryFn,
  run: ClaimedRun,
  workflow: WorkflowDefinition,
  config: RunConfig,
): Promise<RunOutcome> {
  const channel = await smsAccess(q, run.client_id);
  if (channel !== "simulation") {
    return skip(q, run, "channel_unavailable", "SMS kanál není dostupný v simulačním režimu.");
  }

  const template = config.template?.trim() || workflow.defaultTemplate || "";
  if (!template) {
    return skip(q, run, "template_missing", "Workflow nemá šablonu zprávy.");
  }
  if (!run.subject_phone) {
    return skip(q, run, "missing_recipient", "Kontakt nemá telefonní číslo.");
  }

  const sender = await senderPhone(q, run.client_id, config.assistant_id);
  if (!sender) {
    return skip(q, run, "missing_sender", "Klient nemá telefonní číslo pro odeslání SMS.");
  }

  await addStep(q, {
    runId: run.id,
    clientId: run.client_id,
    kind: "condition",
    detail: "SMS kanál je dostupný v simulaci a kontakt má číslo.",
  });

  const contextDate = parseContextDate(run.context.started_at);
  const body = renderTemplate(template, {
    contactName: run.contact_name,
    when: contextDate,
  });

  try {
    const result = await sendSms(q, {
      clientId: run.client_id,
      assistantId: config.assistant_id,
      from: sender,
      to: run.subject_phone,
      body,
      idempotencyKey: `auto:${run.id}:sms`,
      simulated: true,
      dataOrigin: "mock",
      actor: "system",
    });

    if (result.kind === "invalid") {
      return fail(q, run, "invalid_input", "SMS nešlo vytvořit: kontakt nebo text nejsou platné.");
    }
    if (result.kind === "not_configured") {
      return fail(q, run, "not_configured", "Simulátor SMS není k dispozici.");
    }

    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "action",
      detail: result.duplicate
        ? "SMS už existovala – použita původní zpráva (idempotence)."
        : "Vytvořena simulační SMS.",
      outputKind: "sms",
      outputId: result.message.id,
    });

    if (result.message.status === "failed") {
      // Zpráva vznikla, ale simulátor ji označil jako selhanou. Opakováním
      // by nevznikla nová (stejný idempotency klíč), takže běh končí.
      await addStep(q, {
        runId: run.id,
        clientId: run.client_id,
        kind: "error",
        status: "failed",
        detail: "Simulátor SMS vrátil selhání. Zpráva zůstává v historii SMS.",
      });
      await setTerminal(q, run, "failed", "provider_failed");
      await notifyFailure(q, run, "Simulovaná SMS skončila chybou.");
      return "failed";
    }

    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "result",
      detail: result.duplicate
        ? "Zpráva už byla vytvořena dříve; druhá nevznikla."
        : "SMS vytvořena v simulaci a zapsána do Activity Center.",
    });
    await finish(q, run, "succeeded", null);
    return "succeeded";
  } catch (error) {
    // Neplatné číslo nebo text se opakováním nespraví – je to vada vstupu,
    // ne dočasná chyba. Ušetříme tři pokusy a rovnou to pojmenujeme.
    if (error instanceof SmsValidationError) {
      return fail(q, run, "invalid_input", "SMS nešlo vytvořit: kontakt nebo text nejsou platné.");
    }
    return handleFailure(q, run, error);
  }
}

/**
 * Workflow B – simulovaná WhatsApp zpráva.
 *
 * Zpráva patří do konverzace s kontaktem, proto se používá `startConversation`
 * z `server/whatsapp.ts`: založí (nebo otevře) vlákno a odešle přes simulátor.
 * Activity Center zobrazuje jedno vlákno na kontakt – automatizace do něj
 * nesmí přidat druhý záznam, jen zprávu.
 *
 * Do provozního vlákna se záměrně neposílá nic: kdyby konverzace vznikla
 * z reálných dat, simulovaná zpráva by se v ní tvářila jako skutečná.
 */
async function executeWhatsappAction(
  q: QueryFn,
  run: ClaimedRun,
  workflow: WorkflowDefinition,
  config: RunConfig,
): Promise<RunOutcome> {
  const channel = await whatsappAccess(q, run.client_id);
  if (channel !== "simulation") {
    return skip(
      q,
      run,
      "channel_unavailable",
      channel === "live"
        ? "WhatsApp je u klienta v provozním režimu a tato etapa umí jen simulaci."
        : "WhatsApp kanál není dostupný v simulačním režimu.",
    );
  }

  const template = config.template?.trim() || workflow.defaultTemplate || "";
  if (!template) {
    return skip(q, run, "template_missing", "Workflow nemá šablonu zprávy.");
  }
  if (!run.subject_phone) {
    return skip(q, run, "missing_recipient", "Kontakt nemá telefonní číslo.");
  }

  const sender = await senderPhone(q, run.client_id, config.assistant_id);
  if (!sender) {
    return skip(q, run, "missing_sender", "Klient nemá telefonní číslo pro WhatsApp.");
  }

  let phone: string;
  try {
    phone = normalizeWhatsappPhone(run.subject_phone);
  } catch {
    return skip(q, run, "invalid_recipient", "Telefonní číslo kontaktu není pro WhatsApp platné.");
  }

  // Existující vlákno smí být jen simulační. Produkční vlákno by smícháním
  // s mock zprávou lhalo o tom, co se skutečně stalo.
  const existing = await one<{ data_origin: string }>(
    q,
    `SELECT data_origin FROM whatsapp_conversations WHERE client_id = $1 AND contact_phone = $2`,
    [run.client_id, phone],
  );
  if (existing && existing.data_origin !== "mock") {
    return skip(
      q,
      run,
      "conversation_not_simulated",
      "Kontakt má provozní WhatsApp vlákno; simulace do něj nezasahuje.",
    );
  }

  await addStep(q, {
    runId: run.id,
    clientId: run.client_id,
    kind: "condition",
    detail: "WhatsApp kanál je dostupný v simulaci, kontakt má číslo a vlákno je simulační.",
  });

  const contextDate = parseContextDate(run.context.started_at);
  const body = renderTemplate(template, {
    contactName: run.contact_name,
    when: contextDate,
  });
  const scenario = whatsappScenarioOrDefault(run.context.scenario);

  try {
    const result = await startConversation(q, {
      clientId: run.client_id,
      assistantId: config.assistant_id,
      contactPhone: phone,
      contactName: run.contact_name,
      body,
      idempotencyKey: `auto:${run.id}:wa`,
      scenario,
      simulated: true,
      actor: "system",
      dataOrigin: "mock",
    });

    if (result.kind === "invalid") {
      return fail(q, run, "invalid_input", "WhatsApp zprávu nešlo vytvořit: kontakt nebo text nejsou platné.");
    }
    if (result.kind === "not_configured") {
      return fail(q, run, "not_configured", "Simulátor WhatsApp není k dispozici.");
    }

    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "action",
      detail: result.duplicate
        ? "WhatsApp zpráva už existovala – použita původní (idempotence)."
        : "Vytvořena simulační WhatsApp zpráva.",
      outputKind: "whatsapp",
      outputId: result.message.id,
    });

    if (result.message.status === "failed") {
      await addStep(q, {
        runId: run.id,
        clientId: run.client_id,
        kind: "error",
        status: "failed",
        detail: "Simulátor WhatsApp vrátil selhání. Zpráva zůstává v historii vlákna.",
      });
      await setTerminal(q, run, "failed", "provider_failed");
      await notifyFailure(q, run, "Simulovaná WhatsApp zpráva skončila chybou.");
      return "failed";
    }

    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "result",
      detail: result.duplicate
        ? "Zpráva už byla vytvořena dříve; druhá nevznikla."
        : result.message.status === "queued"
          ? "Zpráva čeká v simulaci na potvrzení; vlákno je v Activity Center."
          : "WhatsApp zpráva vytvořena v simulaci a zapsána do Activity Center.",
    });
    await finish(q, run, "succeeded", null);
    return "succeeded";
  } catch (error) {
    if (error instanceof WhatsappValidationError) {
      return fail(q, run, "invalid_input", "WhatsApp zprávu nešlo vytvořit: kontakt nebo text nejsou platné.");
    }
    return handleFailure(q, run, error);
  }
}

/**
 * Workflow E – naplánovaný simulovaný odchozí hovor.
 *
 * Engine nevytváří hovor sám: volá `createOutboundCall`, který drží validaci,
 * idempotenci i simulátor. Termín hovoru je čas, na který bylo spuštění
 * naplánované – proto se do něj nic nedopočítává.
 */
async function executeOutboundAction(
  q: QueryFn,
  run: ClaimedRun,
  workflow: WorkflowDefinition,
  config: RunConfig,
): Promise<RunOutcome> {
  const channel = await outboundCallsAccess(q, run.client_id);
  if (channel !== "simulation") {
    return skip(
      q,
      run,
      "channel_unavailable",
      channel === "live"
        ? "Odchozí hovory jsou u klienta v provozním režimu a tato etapa umí jen simulaci."
        : "Odchozí hovory nejsou dostupné v simulačním režimu.",
    );
  }

  if (!run.subject_phone) {
    return skip(q, run, "missing_recipient", "Kontakt nemá telefonní číslo.");
  }

  // Asistent se ověřuje znovu při provedení, ne jen při uložení konfigurace.
  // Mezitím mohl být smazán nebo přeřazen jinam.
  if (config.assistant_id) {
    const assistant = await one(
      q,
      `SELECT 1 FROM assistants WHERE id = $1 AND client_id = $2`,
      [config.assistant_id, run.client_id],
    );
    if (!assistant) {
      return skip(q, run, "assistant_missing", "Asistent workflow už u klienta neexistuje.");
    }
  }

  const purpose =
    typeof run.context.purpose === "string" && run.context.purpose.trim()
      ? run.context.purpose.trim().slice(0, 500)
      : workflow.defaultPurpose || DEFAULT_OUTBOUND_PURPOSE;

  await addStep(q, {
    runId: run.id,
    clientId: run.client_id,
    kind: "condition",
    detail: "Kanál odchozích hovorů je dostupný v simulaci a kontakt má číslo.",
  });

  const scenario = outboundScenarioOrDefault(run.context.scenario);

  // Termín hovoru *je* `run_at` spuštění – v okamžiku provedení už nastal,
  // takže požadavek vzniká jako zařazený do fronty (`queued`). Předávat
  // `scheduledFor` by znamenalo posílat minulé datum, které služba správně
  // odmítne; plánování drží engine, ne druhá vrstva.
  const plannedFor = run.run_at ?? null;

  try {
    const result = await createOutboundCall(q, {
      clientId: run.client_id,
      assistantId: config.assistant_id,
      recipientPhone: run.subject_phone,
      contactName: run.contact_name,
      purpose,
      scenario,
      idempotencyKey: `auto:${run.id}:outbound`,
      simulated: true,
      actor: "system",
    });

    if (result.kind === "invalid") {
      return fail(q, run, "invalid_input", "Odchozí hovor nešlo vytvořit: kontakt nebo účel nejsou platné.");
    }
    if (result.kind === "not_configured") {
      return fail(q, run, "not_configured", "Simulátor odchozích hovorů není k dispozici.");
    }

    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "action",
      detail: result.duplicate
        ? "Požadavek na hovor už existoval – použit původní (idempotence)."
        : "Vytvořen simulační požadavek na odchozí hovor.",
      outputKind: "outbound_call",
      outputId: result.call.id,
    });

    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "result",
      detail: result.duplicate
        ? "Hovor už byl vytvořen dříve; druhý nevznikl."
        : plannedFor
          ? `Hovor zařazen v simulaci s termínem ${formatCzDateTime(plannedFor)} a zapsán do Activity Center. Skutečné volání neproběhne.`
          : "Hovor zařazen v simulaci a zapsán do Activity Center. Skutečné volání neproběhne.",
    });
    await finish(q, run, "succeeded", null);
    return "succeeded";
  } catch (error) {
    if (error instanceof OutboundCallValidationError) {
      return fail(q, run, "invalid_input", "Odchozí hovor nešlo vytvořit: kontakt nebo účel nejsou platné.");
    }
    return handleFailure(q, run, error);
  }
}

/**
 * Workflow C – rezervace termínu.
 *
 * Termín vzniká v `server/appointments.ts`, ne tady: služba drží validaci
 * kontaktu, idempotenci i kolizi slotu. Engine jen ověří, že čas leží na
 * mřížce otevírací doby, a případnou notifikaci pošle stávajícím kanálem.
 * Termín sám není kanálová interakce, takže do Activity Center nepřidává řádek.
 */
async function executeAppointmentAction(
  q: QueryFn,
  run: ClaimedRun,
  _workflow: WorkflowDefinition,
  config: RunConfig,
): Promise<RunOutcome> {
  const settings = parseSlotSettings(config.settings);
  if (!run.subject_phone) {
    return skip(q, run, "missing_recipient", "Kontakt nemá telefonní číslo.");
  }

  // Čas termínu je v kontextu spuštění. `run_at` je jen záloha pro starší
  // řádky. Ověřuje se mřížka otevírací doby; minimální předstih se kontroloval
  // při zakládání podnětu, v okamžiku provedení už by nutně neplatil.
  const startsAt = parseContextDate(run.context.starts_at) ?? run.run_at;
  if (!isSlotOnGrid(settings, startsAt)) {
    return skip(
      q,
      run,
      "slot_unavailable",
      "Zvolený čas není v otevírací době.",
    );
  }

  // Notifikace je součást dohody: když je nakonfigurovaná a kanál chybí,
  // termín se vůbec nezaloží. Nechceme potvrzený termín bez potvrzení.
  let sender: string | null = null;
  if (settings.notify_channel === "sms") {
    if ((await smsAccess(q, run.client_id)) !== "simulation") {
      return skip(q, run, "channel_unavailable", "SMS kanál pro potvrzení není dostupný v simulaci.");
    }
    sender = await senderPhone(q, run.client_id, config.assistant_id);
    if (!sender) return skip(q, run, "missing_sender", "Klient nemá číslo pro odeslání potvrzení.");
  }
  if (settings.notify_channel === "whatsapp") {
    if ((await whatsappAccess(q, run.client_id)) !== "simulation") {
      return skip(q, run, "channel_unavailable", "WhatsApp kanál pro potvrzení není dostupný v simulaci.");
    }
    sender = await senderPhone(q, run.client_id, config.assistant_id);
    if (!sender) return skip(q, run, "missing_sender", "Klient nemá číslo pro odeslání potvrzení.");
  }

  const service =
    typeof run.context.service === "string" && run.context.service.trim()
      ? run.context.service.trim().slice(0, 120)
      : settings.services[0];
  const notes =
    typeof run.context.notes === "string" && run.context.notes.trim()
      ? run.context.notes.trim().slice(0, 2000)
      : null;

  await addStep(q, {
    runId: run.id,
    clientId: run.client_id,
    kind: "condition",
    detail: `Čas ${formatCzDateTime(startsAt)} leží v otevírací době.`,
  });

  try {
    const result = await createAppointment(q, {
      clientId: run.client_id,
      assistantId: config.assistant_id,
      contactName: run.contact_name,
      contactPhone: run.subject_phone,
      service,
      startsAt,
      durationMinutes: settings.slot_minutes,
      source: "automation",
      notes,
      idempotencyKey: `auto:${run.id}:appointment`,
      dataOrigin: "mock",
      actor: "system",
      settings,
    });

    if (result.kind === "slot_taken") {
      // Cizí termín se nepřepisuje. Je to očekávaný stav, ne chyba vstupu.
      return skip(q, run, "slot_taken", "Termín už je obsazený; simulace ho nepřepsala.");
    }
    if (result.kind === "invalid") {
      return fail(q, run, "invalid_input", "Termín nešlo založit: kontakt, služba nebo čas nejsou platné.");
    }

    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "action",
      detail: result.kind === "duplicate"
        ? "Termín už existoval – použit původní (idempotence)."
        : "Vytvořen termín v interním kalendáři.",
      outputKind: "appointment",
      outputId: result.appointment.id,
    });

    if (settings.notify_channel !== "none") {
      const body = renderTemplate(
        typeof run.context.message === "string" && run.context.message.trim()
          ? run.context.message
          : "Dobrý den {jmeno}, potvrzujeme váš termín {cas}. Těšíme se.",
        { contactName: run.contact_name, when: result.appointment.starts_at },
      );
      const notification = await sendAppointmentNotification(q, run, settings, sender!, body);
      if (notification === "failed") {
        return failedAfterOutput(q, run, "Simulovaná notifikace termínu skončila chybou.");
      }
    }

    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "result",
      detail:
        result.kind === "duplicate"
          ? "Termín už byl založen dříve; druhý nevznikl."
          : `Termín ${formatCzDateTime(result.appointment.starts_at)} založen v simulaci.`,
    });
    await finish(q, run, "succeeded", null);
    return "succeeded";
  } catch (error) {
    if (error instanceof AppointmentValidationError) {
      return fail(q, run, "invalid_input", "Termín nešlo založit: kontakt, služba nebo čas nejsou platné.");
    }
    return handleFailure(q, run, error);
  }
}

/** Jedna simulační zpráva k termínu. Nikdy druhá – klíč drží idempotence. */
async function sendAppointmentNotification(
  q: QueryFn,
  run: ClaimedRun,
  settings: SlotSettings,
  sender: string,
  body: string,
): Promise<"sent" | "failed"> {
  if (settings.notify_channel === "sms") {
    const result = await sendSms(q, {
      clientId: run.client_id,
      assistantId: null,
      from: sender,
      to: run.subject_phone!,
      body,
      idempotencyKey: `auto:${run.id}:notify`,
      simulated: true,
      dataOrigin: "mock",
      actor: "system",
    });
    if (result.kind !== "sent") return "failed";
    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "action",
      detail: result.duplicate
        ? "Potvrzení už existovalo – použita původní zpráva."
        : "Vytvořena simulační SMS s potvrzením termínu.",
      outputKind: "sms",
      outputId: result.message.id,
    });
    return result.message.status === "failed" ? "failed" : "sent";
  }

  const result = await startConversation(q, {
    clientId: run.client_id,
    assistantId: null,
    contactPhone: run.subject_phone!,
    contactName: run.contact_name,
    body,
    idempotencyKey: `auto:${run.id}:notify`,
    scenario: whatsappScenarioOrDefault(null),
    simulated: true,
    actor: "system",
    dataOrigin: "mock",
  });
  if (result.kind !== "ok") return "failed";
  await addStep(q, {
    runId: run.id,
    clientId: run.client_id,
    kind: "action",
    detail: result.duplicate
      ? "Potvrzení už existovalo – použita původní zpráva."
      : "Vytvořena simulační WhatsApp zpráva s potvrzením termínu.",
    outputKind: "whatsapp",
    outputId: result.message.id,
  });
  return result.message.status === "failed" ? "failed" : "sent";
}

/**
 * Workflow D – interní CRM handoff.
 *
 * Shrnutí skládá engine z metadat (kontakt, zdroj, čas). Nikdy nebere přepis
 * hovoru ani odpověď poskytovatele. Vzniká právě jeden handoff na spuštění.
 */
async function executeHandoffAction(
  q: QueryFn,
  run: ClaimedRun,
  _workflow: WorkflowDefinition,
  config: RunConfig,
): Promise<RunOutcome> {
  const onlyHigh = config.conditions?.only_high_priority === true;
  const summaryFromContext =
    typeof run.context.summary === "string" && run.context.summary.trim()
      ? run.context.summary.trim().slice(0, 2000)
      : null;
  const summary =
    summaryFromContext ??
    `Předání z ${sourceLabel(run.source_channel)}: ${run.contact_name ?? run.subject_phone ?? "kontakt bez jména"}.`;

  const queue =
    typeof config.settings.queue === "string" && config.settings.queue.trim()
      ? config.settings.queue.trim().slice(0, 120)
      : null;
  const sourceChannel =
    run.source_channel === "call" || run.source_channel === "outbound" || run.source_channel === "appointment"
      ? run.source_channel
      : "manual";

  await addStep(q, {
    runId: run.id,
    clientId: run.client_id,
    kind: "condition",
    detail: onlyHigh
      ? "Workflow bere jen interakce s vysokou prioritou."
      : "Interní fronta je dostupná; žádné externí CRM se nevolá.",
  });

  try {
    const result = await createHandoff(q, {
      clientId: run.client_id,
      contactName: run.contact_name,
      contactPhone: run.subject_phone,
      summary,
      sourceChannel,
      sourceId: run.source_id,
      priority: onlyHigh || run.context.priority === "high" ? "high" : "normal",
      assignedTo: queue,
      idempotencyKey: `auto:${run.id}:handoff`,
      dataOrigin: "mock",
      actor: "system",
    });

    if (result.kind === "invalid") {
      return fail(q, run, "invalid_input", "Handoff nešlo založit: kontakt nebo souhrn nejsou platné.");
    }

    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "action",
      detail: result.kind === "duplicate"
        ? "Handoff už existoval – použit původní (idempotence)."
        : "Vytvořen interní CRM handoff.",
      outputKind: "crm_handoff",
      outputId: result.handoff.id,
    });
    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "result",
      detail: result.kind === "duplicate"
        ? "Handoff už byl založen dříve; druhý nevznikl."
        : "Handoff je v interní frontě. Žádné externí CRM nebylo kontaktováno.",
    });
    await finish(q, run, "succeeded", null);
    return "succeeded";
  } catch (error) {
    if (error instanceof HandoffValidationError) {
      return fail(q, run, "invalid_input", "Handoff nešlo založit: kontakt nebo souhrn nejsou platné.");
    }
    return handleFailure(q, run, error);
  }
}

function sourceLabel(channel: string | null): string {
  switch (channel) {
    case "call":
      return "hovoru";
    case "outbound":
      return "odchozího hovoru";
    case "appointment":
      return "termínu";
    default:
      return "ručního podnětu";
  }
}

/**
 * Výstup už vznikl, ale navazující krok selhal. Spuštění končí `failed`,
 * výstup zůstává – historii nic nemaže.
 */
async function failedAfterOutput(q: QueryFn, run: ClaimedRun, detail: string): Promise<RunOutcome> {
  await addStep(q, {
    runId: run.id,
    clientId: run.client_id,
    kind: "error",
    status: "failed",
    detail,
  });
  await setTerminal(q, run, "failed", "provider_failed");
  await notifyFailure(q, run, detail);
  return "failed";
}

/**
 * Chyba, která nevznikla z dat (databáze, neočekávaný stav). Zkusí se znovu
 * podle `max_attempts`; po vyčerpání je z toho `failed` a jedna notifikace.
 * Exportováno kvůli testům přechodů – nemá se volat z routek.
 */
export async function handleFailure(q: QueryFn, run: ClaimedRun, error: unknown): Promise<RunOutcome> {
  const safe = safeAutomationError(error);
  console.error(`[automations] spuštění ${run.id} selhalo: ${error instanceof Error ? error.message : String(error)}`);

  if (run.attempts < run.max_attempts) {
    const delay = retryDelaySeconds(run.attempts);
    await addStep(q, {
      runId: run.id,
      clientId: run.client_id,
      kind: "retry",
      status: "failed",
      detail: `Pokus ${run.attempts} z ${run.max_attempts} selhal. Další za ${humanDelay(delay)}.`,
    });
    await q(
      `UPDATE automation_runs
          SET status = 'scheduled',
              run_at = now() + ($3 || ' seconds')::interval,
              finished_at = NULL,
              last_error = $4,
              updated_at = now()
        WHERE id = $1 AND client_id = $2 AND status = 'running'`,
      [run.id, run.client_id, String(delay), safe],
    );
    return "retried";
  }

  await addStep(q, {
    runId: run.id,
    clientId: run.client_id,
    kind: "error",
    status: "failed",
    detail: "Všechny pokusy vyčerpány.",
  });
  await setTerminal(q, run, "failed", "attempts_exhausted");
  await q(
    `UPDATE automation_runs SET last_error = $3, updated_at = now()
      WHERE id = $1 AND client_id = $2`,
    [run.id, run.client_id, safe],
  );
  await notifyFailure(q, run, safe);
  return "failed";
}

/** Podmíněné přechody pro ruční akce. Vrací `null`, když stav nesedí. */
export async function cancelRun(q: QueryFn, runId: string, reason: string): Promise<{ status: string } | null> {
  const row = await one<{ client_id: string }>(
    q,
    `UPDATE automation_runs
        SET status = 'cancelled', finished_at = now(), reason = $2, updated_at = now()
      WHERE id = $1 AND status = 'scheduled'
      RETURNING client_id`,
    [runId, reason.slice(0, 200)],
  );
  if (!row) return null;
  await addStep(q, {
    runId,
    clientId: row.client_id,
    kind: "cancel",
    detail: `Spuštění zrušeno administrátorem: ${reason}`,
  });
  return { status: "cancelled" };
}

export async function retryRun(q: QueryFn, runId: string): Promise<{ client_id: string } | null> {
  const row = await one<{ client_id: string }>(
    q,
    `UPDATE automation_runs
        SET status = 'scheduled', attempts = 0, run_at = now(),
            finished_at = NULL, last_error = NULL, reason = NULL, updated_at = now()
      WHERE id = $1 AND status = 'failed'
      RETURNING client_id`,
    [runId],
  );
  if (!row) return null;
  await addStep(q, {
    runId,
    clientId: row.client_id,
    kind: "retry",
    detail: "Ruční opakování administrátorem.",
  });
  return row;
}

export async function runNow(q: QueryFn, runId: string): Promise<boolean> {
  const row = await one(
    q,
    `UPDATE automation_runs SET run_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'scheduled'
      RETURNING id`,
    [runId],
  );
  return Boolean(row);
}

async function skip(q: QueryFn, run: ClaimedRun, reason: string, detail: string): Promise<RunOutcome> {
  await addStep(q, {
    runId: run.id,
    clientId: run.client_id,
    kind: "skip",
    status: "skipped",
    detail,
  });
  await finish(q, run, "skipped", reason);
  return "skipped";
}

async function fail(q: QueryFn, run: ClaimedRun, reason: string, detail: string): Promise<RunOutcome> {
  await addStep(q, {
    runId: run.id,
    clientId: run.client_id,
    kind: "error",
    status: "failed",
    detail,
  });
  await setTerminal(q, run, "failed", reason);
  await notifyFailure(q, run, detail);
  return "failed";
}

async function finish(q: QueryFn, run: ClaimedRun, status: "succeeded" | "skipped", reason: string | null) {
  await q(
    `UPDATE automation_runs
        SET status = $3, finished_at = now(), reason = $4, last_error = NULL, updated_at = now()
      WHERE id = $1 AND client_id = $2 AND status = 'running'`,
    [run.id, run.client_id, status, reason],
  );
}

async function setTerminal(q: QueryFn, run: ClaimedRun, status: "failed", reason: string) {
  await q(
    `UPDATE automation_runs
        SET status = $3, finished_at = now(), reason = $4, updated_at = now()
      WHERE id = $1 AND client_id = $2 AND status = 'running'`,
    [run.id, run.client_id, status, reason],
  );
}

/**
 * Jedna admin notifikace na spuštění, ne na pokus. Simulace se označí
 * `data_origin = 'mock'`, aby se nedala splést s provozní událostí.
 */
async function notifyFailure(q: QueryFn, run: ClaimedRun, detail: string) {
  await q(
    `INSERT INTO notifications (audience, client_id, type, severity, title, body, link, data_origin)
     VALUES ('admin', $1, 'automation', 'warning', 'Automatizace selhala', $2, $3, 'mock')`,
    [run.client_id, detail.slice(0, 500), `/admin/automatizace?run=${run.id}`],
  );
}

async function sourceStillExists(q: QueryFn, run: ClaimedRun): Promise<boolean> {
  if (!run.source_id || !run.source_channel) return true;
  if (run.source_channel === "call") {
    return Boolean(await one(q, `SELECT 1 FROM calls WHERE id = $1 AND client_id = $2`, [run.source_id, run.client_id]));
  }
  if (run.source_channel === "outbound") {
    return Boolean(
      await one(q, `SELECT 1 FROM outbound_calls WHERE id = $1 AND client_id = $2`, [run.source_id, run.client_id]),
    );
  }
  if (run.source_channel === "appointment") {
    return Boolean(
      await one(q, `SELECT 1 FROM appointments WHERE id = $1 AND client_id = $2`, [run.source_id, run.client_id]),
    );
  }
  return true;
}

async function senderPhone(q: QueryFn, clientId: string, assistantId: string | null): Promise<string | null> {
  if (assistantId) {
    const row = await one<{ phone_number: string | null }>(
      q,
      `SELECT phone_number FROM assistants WHERE id = $1 AND client_id = $2`,
      [assistantId, clientId],
    );
    if (row?.phone_number?.trim()) return row.phone_number.trim();
  }
  const row = await one<{ phone: string | null }>(q, `SELECT phone FROM clients WHERE id = $1`, [clientId]);
  return row?.phone?.trim() || null;
}

function parseContextDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Naše bezpečná věta. Surová chyba zůstává jen v logu, nikdy v datech. */
export function safeAutomationError(error: unknown): string {
  if (error instanceof Error && /timeout|ECONN|connection/i.test(error.message)) {
    return "Dočasná chyba připojení. Engine to zkusí znovu.";
  }
  return "Krok se nepodařilo dokončit. Podrobnost je v logu serveru.";
}

function humanDelay(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  return `${Math.round(seconds / 60)} min`;
}

/**
 * Provede dávku naplánovaných spuštění. Volá ho worker i vývojový ticker.
 * Každé spuštění má vlastní tenant transakci; jedna chyba nezastaví ostatní.
 */
export async function drainAutomations(options: { limit?: number; now?: Date } = {}): Promise<DrainSummary> {
  const summary: DrainSummary = { claimed: 0, succeeded: 0, failed: 0, skipped: 0, retried: 0 };
  await recoverStaleRuns().catch(() => 0);

  const runs = await claimDueRuns(options.limit ?? 10, options.now ?? new Date());
  summary.claimed = runs.length;

  for (const run of runs) {
    try {
      const outcome = await withTenant(
        { userId: SYSTEM_USER_ID, role: "client", clientId: run.client_id },
        (q) => executeRun(q, run),
      );
      summary[outcome] += 1;
    } catch (error) {
      // Transakce se rollbackla, spuštění zůstalo `running`. Vrátí ho až
      // recoverStaleRuns, aby se nezacyklilo na jedné vadné řádce.
      console.error(
        `[automations] transakce spuštění ${run.id} selhala: ${error instanceof Error ? error.message : String(error)}`,
      );
      summary.failed += 1;
    }
  }
  return summary;
}

/** Malý přehled pro administraci a health stránku. */
export async function automationQueueStats(): Promise<Record<string, number>> {
  const { rows } = await authPool.query<{ status: string; count: number }>(
    `SELECT status, count(*)::int AS count FROM automation_runs GROUP BY status`,
  );
  return Object.fromEntries(rows.map((row) => [row.status, row.count]));
}

/**
 * Doplní lidský popis plánovaného času pro administraci. Drží se stejného
 * formátu jako kroky, aby čas v seznamu a v ose vypadal stejně.
 */
export function describeRunAt(date: Date): string {
  return formatCzDateTime(date);
}
