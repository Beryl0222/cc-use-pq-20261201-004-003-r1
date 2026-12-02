import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { localRequest } from "../src/api/client.js";
import { createCorpusServer } from "../src/api/server.js";
import type { Annotation, Span } from "../src/editing/taxonomy.js";

export const deidTaxonomy = {
  id: "deid-science",
  name: "合成来信去标识规范",
  intents: [
    {
      id: "reschedule",
      name: "改约询问",
      description: "询问团体预约能否修改时间或范围",
      required: ["requested"],
      permitted: ["subject", "requested", "qualifier"],
    },
    {
      id: "group-visit",
      name: "团体入区",
      description: "询问随团进入公共区的安排",
      required: ["requested"],
      permitted: ["subject", "requested", "qualifier"],
    },
    {
      id: "measure",
      name: "展陈测量",
      description: "询问展品或样品的数值",
      required: ["requested"],
      permitted: ["subject", "requested", "qualifier"],
    },
  ],
} as const;

export const deidAccounts = {
  editor: { id: "deid-editor", role: "editor", key: randomUUID() },
  reviewer: { id: "deid-reviewer", role: "reviewer", key: randomUUID() },
  reviewer2: { id: "deid-reviewer-2", role: "reviewer", key: randomUUID() },
  publisher: { id: "deid-publisher", role: "publisher", key: randomUUID() },
  reader: { id: "deid-reader", role: "reader", key: randomUUID() },
  coA: { id: "co-a", role: "partner", key: randomUUID() },
  coB: { id: "co-b", role: "partner", key: randomUUID() },
  coC: { id: "co-c", role: "partner", key: randomUUID() },
  coD: { id: "co-d", role: "partner", key: randomUUID() },
  coE: { id: "co-e", role: "partner", key: randomUUID() },
  coF: { id: "co-f", role: "partner", key: randomUUID() },
  coG: { id: "co-g", role: "partner", key: randomUUID() },
  coH: { id: "co-h", role: "partner", key: randomUUID() },
} as const;

export type DeidWho = keyof typeof deidAccounts;

export function spanOf(text: string, quote: string, kind: Span["kind"] = "requested"): Span {
  const start = text.indexOf(quote);
  assert.ok(start >= 0, `文本中找不到片段：${quote}`);
  return { kind, start, end: start + quote.length, quote };
}

export function includeAnnotation(intent: string, text: string, quotes: { quote: string; kind?: Span["kind"] }[]): Annotation {
  return {
    outcome: "include",
    intent,
    spans: quotes.map((item) => spanOf(text, item.quote, item.kind ?? "requested")),
  };
}

export interface NdjsonRow {
  rowId: string;
  text: string;
  intent: string;
  spans: Span[];
  partition: "train" | "holdout";
  [key: string]: unknown;
}

export async function deidSession() {
  const dir = await mkdtemp(join(tmpdir(), "deid-corpus-"));
  const database = join(dir, "corpus.sqlite");
  let server: Server | undefined;
  let base = "";

  async function open(): Promise<void> {
    const running = createCorpusServer({
      database,
      accounts: Object.values(deidAccounts).map((account) => ({ ...account })),
      clock: () => "2026-12-02T09:00:00.000Z",
    });
    await new Promise<void>((resolve, reject) => {
      running.once("error", reject);
      running.listen(0, "127.0.0.1", resolve);
    });
    const bound = running.address();
    assert.ok(bound && typeof bound !== "string");
    base = `http://127.0.0.1:${bound.port}`;
    server = running;
  }

  async function close(): Promise<void> {
    const running = server;
    if (running) {
      await new Promise<void>((resolve, reject) => {
        running.close((error) => (error ? reject(error) : resolve()));
        running.closeAllConnections();
      });
      server = undefined;
    }
  }

  async function raw(path: string, who: DeidWho = "editor", data?: unknown, requestKey?: string) {
    return localRequest(base, path, { data, key: deidAccounts[who].key, requestKey });
  }

  async function get<T>(path: string, who: DeidWho = "editor"): Promise<T> {
    const response = await raw(path, who);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<T>;
  }

  async function post<T>(path: string, body: unknown, who: DeidWho = "editor", status = 201): Promise<T> {
    const response = await raw(path, who, body);
    assert.equal(response.status, status, await response.clone().text());
    return response.json() as Promise<T>;
  }

  async function reject(path: string, body: unknown, status: number, code: string, who: DeidWho = "publisher") {
    const response = await raw(path, who, body);
    assert.equal(response.status, status, await response.clone().text());
    const problem = await response.json() as { error: string; message: string; details: unknown };
    assert.equal(problem.error, code, JSON.stringify(problem));
    return problem.details;
  }

  async function getError(path: string, who: DeidWho = "coA") {
    const response = await raw(path, who);
    const body = await response.json() as { error: string; details: unknown };
    return { status: response.status, ...body };
  }

  async function rows(path: string, who: DeidWho = "coA"): Promise<{ rows: NdjsonRow[]; text: string; status: number }> {
    const response = await raw(path, who);
    const text = await response.text();
    if (response.status !== 200) {
      return { rows: [], text, status: response.status };
    }
    const rows = text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as NdjsonRow);
    return { rows, text, status: response.status };
  }

  async function setupTaxonomy() {
    await post("/v1/taxonomies", deidTaxonomy, "editor", 201);
  }

  async function ingestInbox(id: string, text: string, family = id, batch = "letters-03") {
    return post("/v1/questions", {
      id, family, channel: "inbox", batch, taxonomy: deidTaxonomy.id, text, note: "本地合成来件",
    }, "editor", 201);
  }

  /** 录入并让两位审阅人给出完全一致的纳入标注，形成原始依据决定。 */
  async function agreeSource(
    id: string,
    text: string,
    intent: string,
    quotes: { quote: string; kind?: Span["kind"] }[],
    family = id,
  ) {
    await ingestInbox(id, text, family);
    const annotation = includeAnnotation(intent, text, quotes);
    await post(`/v1/questions/${id}/votes`, { version: 1, revision: 1, annotation }, "reviewer", 201);
    await post(`/v1/questions/${id}/votes`, { version: 2, revision: 1, annotation }, "reviewer2", 201);
  }

  async function addClue(id: string, clue: Record<string, unknown>, who: DeidWho = "editor") {
    return post<Record<string, unknown>>(`/v1/questions/${id}/clues`, clue, who, 201);
  }

  async function draft(body: Record<string, unknown>, who: DeidWho = "editor") {
    return post<{ id: string; status: string; text: string }>("/v1/disclosures", body, who, 201);
  }

  async function confirm(
    disclosureId: string,
    body: Record<string, unknown>,
    who: DeidWho = "reviewer",
    status = 201,
  ) {
    return post<{ disclosure: { id: string; status: string } }>(
      `/v1/disclosures/${disclosureId}/confirmations`, body, who, status,
    );
  }

  async function confirmedDraft(
    id: string,
    itemId: string,
    text: string,
    intent: string,
    quotes: { quote: string; kind?: Span["kind"] }[],
    masks: Record<string, unknown>[],
    reviewer: DeidWho = "reviewer",
    sameIntent: boolean | undefined = true,
  ) {
    const created = await draft({ id, itemId, text, note: "合成披露稿", masks });
    const annotation = includeAnnotation(intent, text, quotes);
    await confirm(id, { outcome: "confirmed", note: "照新文本与原始依据复核，意图证据可定位", annotation, sameIntent }, reviewer);
    return created;
  }

  async function plan(body: Record<string, unknown>, who: DeidWho = "publisher") {
    return post<import("../src/deid/service.js").PlanResult>("/v1/deid-plans", body, who, 200);
  }

  async function issue(body: Record<string, unknown>, who: DeidWho = "publisher", status = 201) {
    return post<Record<string, unknown>>("/v1/partner-deliveries", body, who, status);
  }

  async function dispose() {
    await close();
    await rm(dir, { recursive: true, force: true });
  }

  await open();
  return {
    dir, database,
    get base() { return base; },
    open, close, dispose, raw, get, post, reject, getError, rows,
    setupTaxonomy, ingestInbox, agreeSource, addClue, draft, confirm, confirmedDraft, plan, issue,
  };
}

export type DeidSession = Awaited<ReturnType<typeof deidSession>>;

export function planBody(partner: string, assignments: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  return { partner, assignments, seed: "deid-test-seed", holdoutPercent: 40, minPerIntent: 1, comboLimit: 3, ...extra };
}

export function issueBody(id: string, plan: { fingerprint: string }, body: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { id, fingerprint: plan.fingerprint, ...body, ...extra };
}
