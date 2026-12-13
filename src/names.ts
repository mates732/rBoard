/**
 * Oslovení a názvy firem.
 *
 * `contact_name` je volný text, který do systému zadává administrátor – běžně
 * i s tituly („MUDr. Lucie Horáková“). Naivní `split(" ")[0]` proto vrátí
 * titul, ne jméno, a portál osloví klienta „Dobrý den, MUDr.“.
 *
 * Tady se tituly přeskočí a bere se první skutečné křestní jméno. Když jméno
 * chybí nebo obsahuje jen tituly, vrací se `null` a volající použije obecné
 * oslovení – nikdy se nesmí vypsat prázdná čárka.
 */

/** Tituly, které se mohou objevit před jménem. Porovnává se bez tečky, malými písmeny. */
const ACADEMIC_TITLES = new Set([
  "bc",
  "bca",
  "mgr",
  "mga",
  "mudr",
  "mddr",
  "judr",
  "phdr",
  "rndr",
  "mvdr",
  "ing",
  "ing.arch",
  "ph.d",
  "phd",
  "dis",
  "mba",
  "msc",
  "bsc",
  "prof",
  "doc",
  "dr",
  // Spojka ve složených titulech: „Mgr. et Mgr. Petra Malá“.
  "et",
]);

function normalizeToken(token: string) {
  return token.replace(/\.+$/, "").toLowerCase();
}

function isTitle(token: string) {
  const normalized = normalizeToken(token);
  if (ACADEMIC_TITLES.has(normalized)) return true;
  // Tituly psané za jménem („…, Ph.D.“, „…, MBA“) i s čárkou.
  return ACADEMIC_TITLES.has(normalized.replace(/,$/, ""));
}

/**
 * Křestní jméno bez titulů. `null` = nedá se bezpečně určit.
 *
 * `MUDr. Lucie Horáková` → `Lucie`; `Ing. Jan Novák, MBA` → `Jan`;
 * `Novák` → `Novák` (jediné slovo bereme jako jméno); `MUDr.` → `null`.
 */
export function firstName(contactName: string | null | undefined): string | null {
  const parts = (contactName ?? "")
    .split(/\s+/)
    .map((part) => part.replace(/^,+|,+$/g, ""))
    .filter(Boolean)
    .filter((part) => !isTitle(part));
  return parts[0] ?? null;
}

/**
 * Název firmy jako věta.
 *
 * Právní forma často končí tečkou („DentalCare Praha s.r.o.“), takže slepé
 * přidání tečky vyrobí „… s.r.o..“. Přidá se jen tehdy, když věta ještě
 * tečkou (nebo jiným koncovým interpunkčním znaménkem) nekončí.
 */
export function sentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  return /[.!?:]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
