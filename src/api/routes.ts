import { invalid, missing, Problem } from "../errors.js";
import { choice, fields, id, integer } from "../input.js";
import { queueOptions, type Actor, type Workspace } from "../editing/workspace.js";
import type { Editions } from "../publication/editions.js";
import type { DeidService } from "../deid/service.js";

type Role = Actor["role"];
type Query = Record<string, string>;
interface Route {
  roles: readonly Role[];
  status?: number;
  mode?: "write" | "preview";
  jsonLines?: boolean;
  execute: (actor: Actor, body: unknown) => unknown;
}

const editors = ["editor"] as const;
const publishers = ["publisher"] as const;
const reviewers = ["reviewer", "adjudicator"] as const;
const itemReaders = ["editor", "reviewer", "adjudicator", "publisher"] as const;
const editionReaders = ["publisher", "reader"] as const;
const deidStaff = ["editor", "reviewer", "adjudicator", "publisher"] as const;
const deliveryReaders = ["publisher", "partner", "reader"] as const;

function noQuery(query: Query): void {
  fields(query, []);
}

function numeric(input: string | undefined, label: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (input === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(input)) {
    invalid(`${label}须为整数`);
  }
  return integer(Number(input), label, min, max);
}

function pageQuery(query: Query): { after: string; limit: number } {
  fields(query, [], ["after", "limit"]);
  const after = query.after ?? "";
  if (after) {
    id(after, "分页位置");
  }
  let limit = 25;
  if (query.limit !== undefined) {
    if (!/^\d+$/.test(query.limit)) {
      invalid("每页数量须为整数");
    }
    limit = integer(Number(query.limit), "每页数量", 1, 100);
  }
  return { after, limit };
}

const idSegment = "[a-z][a-z0-9_-]{0,47}";

export class Routes {
  constructor(
    private readonly workspace: Workspace,
    private readonly editions: Editions,
    private readonly deid: DeidService,
  ) {}

  match(method: string, path: string, query: Query): Route {
    const routes = this.at(path, query);
    const route = routes[method];
    if (!Object.hasOwn(routes, method) || !route) {
      throw new Problem(405, "method_not_allowed", "该路径不支持此 HTTP 方法", Object.keys(routes));
    }
    return route;
  }

  private at(path: string, query: Query): Record<string, Route> {
    const deidRoutes = this.deidRoutes(path, query);
    if (deidRoutes) {
      return deidRoutes;
    }
    switch (path) {
      case "/v1/taxonomies":
        return {
          GET: { roles: itemReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.taxonomies(queueOptions(query));
          } },
          POST: { roles: editors, mode: "write", status: 201, execute: (_, body) => {
            noQuery(query);
            return this.workspace.define(body);
          } },
        };
      case "/v1/questions":
        return {
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.ingest(body, actor);
          } },
        };
      case "/v1/review-queue":
        return {
          GET: { roles: reviewers, execute: (actor) => this.workspace.queue(queueOptions(query), actor) },
        };
      case "/v1/variant-preview":
        return {
          POST: { roles: editors, mode: "preview", execute: (_, body) => {
            noQuery(query);
            return this.workspace.variants(body);
          } },
        };
      case "/v1/release-plans":
        return {
          POST: { roles: publishers, mode: "preview", execute: (_, body) => {
            noQuery(query);
            return this.editions.preview(body);
          } },
        };
      case "/v1/releases":
        return {
          GET: { roles: editionReaders, execute: () => this.editions.list(queueOptions(query)) },
          POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.editions.issue(body, actor.id);
          } },
        };
    }
    const match = /^\/v1\/(taxonomies|questions|releases)\/([a-z][a-z0-9_-]{0,47})(?:\/([a-z-]+))?$/.exec(path);
    if (!match) {
      missing("接口");
    }
    const [, section, itemId, action] = match;
    if (section === "questions") {
      return this.question(id(itemId, "问句编号"), action, query);
    }
    if (section === "taxonomies" && !action) {
      return {
        GET: { roles: itemReaders, execute: () => {
          noQuery(query);
          return this.workspace.taxonomy(itemId!);
        } },
      };
    }
    if (section === "releases") {
      return this.release(id(itemId, "发行编号"), action, query);
    }
    missing("接口");
  }

  private question(itemId: string, action: string | undefined, query: Query): Record<string, Route> {
    switch (action) {
      case undefined:
        return {
          GET: { roles: itemReaders, execute: (actor) => {
            fields(query, [], ["revision"]);
            return this.workspace.detail(itemId, numeric(query.revision, "修订号", 1), actor);
          } },
        };
      case "revisions":
        return {
          GET: { roles: itemReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.history(itemId, numeric(query.after, "分页位置", 0) ?? 0, numeric(query.limit, "每页数量", 1, 100) ?? 25);
          } },
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.revise(itemId, body, actor);
          } },
        };
      case "issuances":
        return {
          GET: { roles: ["editor", "publisher"], execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.issuances(itemId, queueOptions(query));
          } },
        };
      case "clues":
        return {
          GET: { roles: itemReaders, execute: () => {
            fields(query, [], ["revision"]);
            return this.deid.listClues(itemId, numeric(query.revision, "线索修订号", 1));
          } },
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.deid.addClue(itemId, body, actor);
          } },
        };
      case "comparison":
        return {
          GET: { roles: ["editor", "publisher"], execute: () => {
            fields(query, ["from", "to"]);
            const from = numeric(query.from, "起始修订号", 1)!;
            const to = numeric(query.to, "最终修订号", 1)!;
            if (from >= to) {
              invalid("最终修订号须晚于起始修订号");
            }
            return this.workspace.compare(itemId, from, to);
          } },
        };
      case "votes":
        return {
          POST: { roles: ["reviewer"], mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.vote(itemId, body, actor);
          } },
        };
      case "decision":
        return {
          POST: { roles: ["adjudicator"], mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.decide(itemId, body, actor);
          } },
        };
      case "withdrawal":
        return {
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.withdraw(itemId, body, actor);
          } },
        };
      default:
        missing("接口");
    }
  }

  private release(itemId: string, action: string | undefined, query: Query): Record<string, Route> {
    if (!action) {
      return {
        GET: { roles: editionReaders, execute: () => {
          noQuery(query);
          return this.editions.detail(itemId);
        } },
      };
    }
    if (action === "rows") {
      return {
        GET: { roles: editionReaders, jsonLines: true, execute: () => {
          const data = fields(query, ["partition"]);
          return this.editions.export(itemId, choice(data.partition, "分区", ["train", "holdout"]));
        } },
      };
    }
    missing("接口");
  }

  /** 去标识交付子系统路由；返回 null 时交回既有编审/发行路由。 */
  private deidRoutes(path: string, query: Query): Record<string, Route> | null {
    const pattern = (source: string) => new RegExp(`^${source}$`).exec(path);

    if (path === "/v1/partners") {
      return {
        GET: { roles: deidStaff, execute: () => {
          const page = pageQuery(query);
          return this.deid.listPartners(page.after, page.limit);
        } },
        POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          return this.deid.createPartner(body, actor);
        } },
      };
    }
    let match = pattern(`/v1/partners/(${idSegment})`);
    if (match) {
      const partnerId = match[1]!;
      return {
        GET: { roles: deidStaff, execute: () => {
          noQuery(query);
          return this.deid.getPartner(partnerId);
        } },
      };
    }
    match = pattern(`/v1/partners/(${idSegment})/status`);
    if (match) {
      return {
        POST: { roles: publishers, mode: "write", status: 201, execute: (_, body) => {
          noQuery(query);
          return this.deid.setPartnerStatus(match![1]!, body);
        } },
      };
    }
    match = pattern(`/v1/partners/(${idSegment})/exposure`);
    if (match) {
      return {
        GET: { roles: deidStaff, execute: () => {
          fields(query, [], ["comboLimit"]);
          const limit = numeric(query.comboLimit, "组合阈值", 2, 8);
          return this.deid.partnerExposure(match![1]!, limit);
        } },
      };
    }
    match = pattern(`/v1/partners/(${idSegment})/deliveries`);
    if (match) {
      const partnerId = match[1]!;
      return {
        GET: { roles: ["publisher", "editor", "partner"], execute: (actor) => {
          const page = pageQuery(query);
          return this.deid.listDeliveriesForPartner(partnerId, page.after, page.limit, actor);
        } },
        POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          // 合作方以路径为准，防止请求体把批次挂到别的合作方名下。
          return this.deid.issue({ ...(body as Record<string, unknown>), partner: partnerId }, actor);
        } },
      };
    }
    match = pattern(`/v1/partners/(${idSegment})/deliveries/(${idSegment})/rows`);
    if (match) {
      const partnerId = match[1]!;
      const deliveryId = match[2]!;
      return {
        GET: { roles: deliveryReaders, jsonLines: true, execute: (actor) => {
          const data = fields(query, ["partition"]);
          const partition = choice(data.partition, "分区", ["train", "holdout"] as const);
          const view = this.deid.deliveryView(deliveryId, actor);
          if (view.partner !== partnerId) {
            throw new Problem(404, "not_found", "没有找到该合作方下的交付批次");
          }
          return this.deid.exportRows(deliveryId, partition, actor);
        } },
      };
    }
    match = pattern(`/v1/partners/(${idSegment})/deliveries/(${idSegment})`);
    if (match) {
      const partnerId = match[1]!;
      const deliveryId = match[2]!;
      return {
        GET: { roles: deliveryReaders, execute: (actor) => {
          noQuery(query);
          const view = this.deid.deliveryView(deliveryId, actor);
          if (view.partner !== partnerId) {
            throw new Problem(404, "not_found", "没有找到该合作方下的交付批次");
          }
          return view;
        } },
      };
    }

    if (path === "/v1/disclosures") {
      return {
        POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          return this.deid.createDisclosure(body, actor);
        } },
      };
    }
    match = pattern(`/v1/disclosures/(${idSegment})`);
    if (match) {
      const disclosureId = match[1]!;
      return {
        GET: { roles: deidStaff, execute: () => {
          noQuery(query);
          return this.deid.getDisclosure(disclosureId);
        } },
      };
    }
    match = pattern(`/v1/disclosures/(${idSegment})/(confirmations|reviews|review)`);
    if (match) {
      const disclosureId = match[1]!;
      return {
        POST: { roles: reviewers, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          return this.deid.confirmDisclosure(disclosureId, body, actor);
        } },
      };
    }
    match = pattern(`/v1/disclosures/(${idSegment})/basis`);
    if (match) {
      return {
        GET: { roles: deidStaff, execute: () => {
          noQuery(query);
          return this.deid.basis(match![1]!);
        } },
      };
    }
    match = pattern(`/v1/questions/(${idSegment})/disclosures`);
    if (match) {
      return {
        GET: { roles: deidStaff, execute: () => {
          noQuery(query);
          return this.deid.listDisclosuresForItem(match![1]!);
        } },
      };
    }

    if (path === "/v1/deid-plans" || path === "/v1/partner-plans" || path === "/v1/disclosure-plans") {
      return {
        POST: { roles: publishers, mode: "preview", execute: (_, body) => {
          noQuery(query);
          return this.deid.plan(body);
        } },
      };
    }
    if (path === "/v1/partner-deliveries" || path === "/v1/batches") {
      return {
        POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          return this.deid.issue(body, actor);
        } },
      };
    }

    match = pattern(`/v1/deliveries/(${idSegment})`);
    if (match) {
      const deliveryId = match[1]!;
      return {
        GET: { roles: deliveryReaders, execute: (actor) => {
          noQuery(query);
          return this.deid.deliveryView(deliveryId, actor);
        } },
      };
    }
    match = pattern(`/v1/batches/(${idSegment})`);
    if (match) {
      const deliveryId = match[1]!;
      return {
        GET: { roles: deliveryReaders, execute: (actor) => {
          noQuery(query);
          return this.deid.deliveryView(deliveryId, actor);
        } },
      };
    }
    match = pattern(`/v1/deliveries/(${idSegment})/rows`);
    if (match) {
      const deliveryId = match[1]!;
      return {
        GET: { roles: deliveryReaders, jsonLines: true, execute: (actor) => {
          const data = fields(query, ["partition"]);
          const partition = choice(data.partition, "分区", ["train", "holdout"] as const);
          return this.deid.exportRows(deliveryId, partition, actor);
        } },
      };
    }
    match = pattern(`/v1/batches/(${idSegment})/rows`);
    if (match) {
      const deliveryId = match[1]!;
      return {
        GET: { roles: deliveryReaders, jsonLines: true, execute: (actor) => {
          const data = fields(query, ["partition"]);
          const partition = choice(data.partition, "分区", ["train", "holdout"] as const);
          return this.deid.exportRows(deliveryId, partition, actor);
        } },
      };
    }
    match = pattern(`/v1/deliveries/(${idSegment})/holds`);
    if (match) {
      const deliveryId = match[1]!;
      return {
        POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          return this.deid.addHold(deliveryId, body, actor);
        } },
      };
    }
    match = pattern(`/v1/batches/(${idSegment})/holds`);
    if (match) {
      const deliveryId = match[1]!;
      return {
        POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          return this.deid.addHold(deliveryId, body, actor);
        } },
      };
    }
    match = pattern(`/v1/deliveries/(${idSegment})/withdrawal`);
    if (match) {
      const deliveryId = match[1]!;
      return {
        POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          return this.deid.withdrawDelivery(deliveryId, body, actor);
        } },
      };
    }

    if (path === "/v1/incidents") {
      return {
        GET: { roles: deidStaff, execute: () => {
          const page = pageQuery(query);
          return this.deid.listIncidents(page.after, page.limit);
        } },
        POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          return this.deid.createIncident(body, actor);
        } },
      };
    }
    match = pattern(`/v1/incidents/(${idSegment})`);
    if (match) {
      const incidentId = match[1]!;
      return {
        GET: { roles: deidStaff, execute: () => {
          noQuery(query);
          return this.deid.getIncident(incidentId);
        } },
      };
    }
    match = pattern(`/v1/incidents/(${idSegment})/resolve`);
    if (match) {
      const incidentId = match[1]!;
      return {
        POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          return this.deid.resolveIncident(incidentId, body, actor);
        } },
      };
    }

    if (path === "/v1/source-links") {
      return {
        GET: { roles: deidStaff, execute: () => {
          fields(query, [], ["item"]);
          return this.deid.listSourceLinks(query.item);
        } },
        POST: { roles: ["editor", "publisher"], mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          return this.deid.addSourceLink(body, actor);
        } },
      };
    }
    if (path === "/v1/clues") {
      return {
        GET: { roles: deidStaff, execute: () => {
          const data = fields(query, ["item"], ["revision"]);
          return this.deid.listClues(id(data.item, "来件编号"), numeric(query.revision, "线索修订号", 1));
        } },
        POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
          noQuery(query);
          if (body === null || typeof body !== "object" || Array.isArray(body)) {
            invalid("请求体须为 JSON 对象");
          }
          const record = body as Record<string, unknown>;
          if (typeof record.itemId !== "string") {
            invalid("缺少字段 itemId");
          }
          const clueBody = { ...record };
          delete clueBody.itemId;
          return this.deid.addClue(record.itemId, clueBody, actor);
        } },
      };
    }
    match = pattern(`/v1/clues/(${idSegment})/retract`);
    if (match) {
      const clueId = match[1]!;
      return {
        POST: { roles: editors, mode: "write", status: 201, execute: () => {
          noQuery(query);
          return this.deid.retractClue(clueId);
        } },
      };
    }
    match = pattern(`/v1/clues/(${idSegment})`);
    if (match) {
      const clueId = match[1]!;
      return {
        GET: { roles: deidStaff, execute: () => {
          noQuery(query);
          return this.deid.getClue(clueId);
        } },
      };
    }
    return null;
  }
}
