/**
 * Chybové stavy JSON API.
 *
 * Regrese k nálezu z auditu: rozbitý JSON a tělo nad limit vracely 500.
 * Test používá stejný handler jako produkční server (`server/http-errors.ts`),
 * takže ověřuje skutečné chování, ne kopii.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createJsonErrorHandler } from "../server/http-errors";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.post("/echo", (req, res) => {
    res.json({ ok: true, body: req.body });
  });
  app.use(createJsonErrorHandler());
  server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("chybové stavy", () => {
  test("rozbitý JSON → 400", async () => {
    const response = await fetch(`${baseUrl}/echo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("Neplatný formát");
  });

  test("tělo nad limit → 413", async () => {
    const response = await fetch(`${baseUrl}/echo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "x".repeat(6 * 1024 * 1024) }),
    });
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("příliš velký");
  });

  test("platný JSON projde", async () => {
    const response = await fetch(`${baseUrl}/echo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "ok" }),
    });
    expect(response.status).toBe(200);
  });
});
