/**
 * Jednotné zpracování chyb pro JSON API.
 *
 * Express posílá do error handleru i chyby, které nejsou „programátorské“:
 * rozbitý JSON (`entity.parse.failed`) a překročený limit těla
 * (`entity.too.large`). Bez rozlišení z nich byl vždy 500, což je pro klienta
 * matoucí a pro monitoring falešný poplach.
 *
 * Pravidla:
 *   * 4xx chyby z parseru se vrací se správným stavem a bezpečnou zprávou,
 *   * ostatní 5xx se logují a ven jde jen obecná zpráva,
 *   * detail se přidává jen mimo produkci.
 */
import type { NextFunction, Request, Response } from "express";
import { env } from "./config";
import { log } from "./logger";

type HttpishError = {
  status?: number;
  statusCode?: number;
  type?: string;
  expose?: boolean;
  message?: string;
};

const PARSE_FAILED = "Neplatný formát požadavku. Očekává se JSON.";
const TOO_LARGE = "Požadavek je příliš velký.";

export function createJsonErrorHandler() {
  return (error: unknown, _req: Request, res: Response, next: NextFunction) => {
    // Hlavičky už odešly – nic rozumného už dodat nejde.
    if (res.headersSent) {
      next(error);
      return;
    }

    const err = (error ?? {}) as HttpishError;
    const status =
      typeof err.status === "number"
        ? err.status
        : typeof err.statusCode === "number"
          ? err.statusCode
          : 500;

    if (err.type === "entity.parse.failed" || status === 400) {
      res.status(400).json({ error: PARSE_FAILED });
      return;
    }
    if (err.type === "entity.too.large" || status === 413) {
      res.status(413).json({ error: TOO_LARGE });
      return;
    }
    if (status >= 400 && status < 500) {
      res.status(status).json({ error: "Požadavek nelze zpracovat." });
      return;
    }

    log.error("neošetřená chyba", {
      error: error instanceof Error ? error.message : String(error),
      path: _req.originalUrl,
    });
    res.status(500).json({
      error: "Server narazil na chybu. Zkuste to prosím znovu.",
      detail: env.isProduction ? undefined : error instanceof Error ? error.message : undefined,
    });
  };
}
