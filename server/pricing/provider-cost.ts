/**
 * Adaptéry skutečných nákladů poskytovatelů.
 *
 * Genericí kontrakt: adaptér umí z události poskytovatele vytěžit
 * skutečně účtovanou částku + měnu. Nevolá žádná API nad rámec toho,
 * co webhook už doručil – skutečné náklady z API by vyžadovaly vlastní
 * endpointy a ověření v dokumentaci daného poskytovatele (viz
 * docs/RBOARD_PROVIDER_COST_INTEGRATION.md). Když adaptér nic nenajde,
 * zůstává odhad z nákladového profilu a výsledek se tak i označuje.
 */

export type ActualCost = {
  provider: string;
  /** Částka v nativní měně poskytovatele, jako řetězec (přesnost). */
  amount: string;
  currency: string;
  externalRef: string;
};

export interface ProviderCostAdapter {
  provider: string;
  extractActualCost(message: Record<string, unknown>): ActualCost | null;
}

function positiveNumber(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return String(value);
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return value.trim();
  }
  return null;
}

/**
 * Vapi: end-of-call-report nese v těle zprávy `cost` (celková cena hovoru
 * v USD účtovaná Vapi). Bereme jen ověřitelné tvary; pole chybí-li,
 * adaptér vrací null a použije se odhad.
 */
export const vapiAdapter: ProviderCostAdapter = {
  provider: "vapi",
  extractActualCost(message) {
    const direct = positiveNumber(message.cost);
    if (direct) return { provider: "vapi", amount: direct, currency: "USD", externalRef: "" };
    const breakdown = message.costBreakdown;
    if (breakdown && typeof breakdown === "object") {
      const total = positiveNumber((breakdown as Record<string, unknown>).total);
      if (total) return { provider: "vapi", amount: total, currency: "USD", externalRef: "" };
    }
    return null;
  },
};

/** Registr adaptérů. Nový poskytovatel = nový záznam, žádná změna ingestu. */
export const providerCostAdapters: Record<string, ProviderCostAdapter> = {
  vapi: vapiAdapter,
};

export function extractActualCost(
  provider: string,
  message: Record<string, unknown>,
): ActualCost | null {
  const adapter = providerCostAdapters[provider.toLowerCase()];
  return adapter ? adapter.extractActualCost(message) : null;
}
