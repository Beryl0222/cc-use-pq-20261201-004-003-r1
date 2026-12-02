import { Problem, conflict, missing } from "../errors.js";
import { compare, fingerprint } from "../input.js";
import { readAnnotation, type Span } from "../editing/taxonomy.js";
import type { Actor } from "../editing/workspace.js";
import { matchedRanges, prepareText } from "../language/text.js";
import type { Corpus } from "../storage/corpus.js";
import {
  aggregateClusters, allocateDeid, buildLineage, evaluateDraft, normalizedKey,
  surfaceGroups, visibleOccurrences,
  type Occurrence,
} from "./exposure.js";
import { packDeidRows, packAvailable } from "./payload.js";
import {
  newId, paginate, readClueInput, readConfirmationInput, readDeliveryCommand, readDisclosureInput,
  readHoldInput, readIncidentInput, readPartner, readPartnerStatus, readPlanRequest,
  readResolveInput, readSourceLinkInput,
  type AuditAssignment, type Clue, type ClusterView, type CoverageRow,
  type DeliveryHold, type DeliveryManifest, type DeliveryRowRecord,
  type Diagnosis, type DiagnosisSubstitute, type Disclosure, type IncidentRecord,
  type LedgerEntry, type LineageView, type Partner, type PartnerDeliveryRecord,
  type PlanPolicy, type PlanRequest, type SurfaceGroupView,
} from "./model.js";
import type { Partition } from "../publication/split.js";

export interface PlanBlock {
  code: string;
  message: string;
  details?: unknown;
}

export interface AssignmentView {
  rowId: string;
  disclosureId: string;
  itemId: string;
  sourceRevision: number;
  partition: Partition;
  intent: string;
  text: string;
  spans: Span[];
}

export interface DraftOption {
  disclosureId: string;
  itemId: string;
  status: Disclosure["status"];
  usable: boolean;
  blocks: PlanBlock[];
}

export interface PlanResult {
  fingerprint: string;
  ready: boolean;
  blocks: PlanBlock[];
  warnings: PlanBlock[];
  policy: PlanPolicy;
  partner: { id: string; name: string; status: Partner["status"] };
  assignments: AssignmentView[];
  coverage: CoverageRow[];
  counts: { train: number; holdout: number };
  exposure: { limit: number; clusters: ClusterView[] };
  lineage: LineageView[];
  surfaceGroups: SurfaceGroupView[];
  draftOptions: DraftOption[];
}

export interface PartnerSafeDeliveryView {
  id: string;
  partner: string;
  createdAt: string;
  status: PartnerDeliveryRecord["status"];
  downloadable: boolean;
  counts: { train: number; holdout: number };
  available: { train: number; holdout: number };
  heldRows: number;
}

export type DeliveryView =
  | (PartnerSafeDeliveryView & { audience: "partner" | "reader" })
  | (PartnerDeliveryRecord & { audience: "staff"; downloadable: boolean; holds: DeliveryHold[]; available: { train: number; holdout: number } });

const ALL_HISTORY_LIMIT = 100000;

export class DeidService {
  constructor(private readonly corpus: Corpus, private readonly clock: () => string) {}

  // ---------- 合作方 ----------

  createPartner(value: unknown, actor: Actor): Partner {
    const input = readPartner(value);
    if (this.corpus.partner(input.id)) {
      conflict("partner_exists", "合作方编号已存在");
    }
    const partner: Partner = {
      ...input, status: "active", suspensionReason: "", actor: actor.id, createdAt: this.clock(),
    };
    this.corpus.addPartner(partner);
    return partner;
  }

  listPartners(after: string, limit: number): { items: Partner[]; next: string | null } {
    return paginate(this.corpus.partners(after, limit + 1), limit, (partner) => partner.id);
  }

  getPartner(id: string): Partner {
    return this.corpus.partner(id) ?? missing("合作方");
  }

  setPartnerStatus(id: string, value: unknown): Partner {
    this.getPartner(id);
    const input = readPartnerStatus(value);
    this.corpus.setPartnerStatus(id, input.status, input.reason);
    return this.getPartner(id);
  }

  partnerExposure(id: string, comboLimit?: number) {
    const partner = this.getPartner(id);
    const limit = comboLimit ?? 3;
    const history = this.historyOccurrences(id);
    const clusters = aggregateClusters(history, limit);
    return {
      partner: { id: partner.id, name: partner.name, status: partner.status },
      limit,
      occurrenceCount: history.length,
      clusters,
    };
  }

  // ---------- 线索标记 ----------

  addClue(itemId: string, value: unknown, actor: Actor): Clue {
    const question = this.corpus.question(itemId) ?? missing("来件");
    const body = value as Record<string, unknown>;
    const requestedRevision = typeof body.revision === "number" ? body.revision : undefined;
    const revisionNumber = requestedRevision ?? question.latest;
    const revision = this.corpus.revision(itemId, revisionNumber) ?? missing("该来源修订");
    const input = readClueInput(value, revision.text, revision.number);
    if (this.corpus.clue(input.id)) {
      conflict("clue_exists", "线索编号已存在");
    }
    const clue: Clue = {
      ...input, itemId, actor: actor.id, createdAt: this.clock(), status: "active",
    };
    this.corpus.addClue(clue);
    return clue;
  }

  listClues(itemId: string, revision?: number): Clue[] {
    this.corpus.question(itemId) ?? missing("来件");
    return this.corpus.cluesForItem(itemId, revision);
  }

  getClue(id: string): Clue {
    return this.corpus.clue(id) ?? missing("线索");
  }

  retractClue(id: string): Clue {
    const clue = this.getClue(id);
    this.corpus.retractClue(clue.id);
    return this.getClue(id);
  }

  // ---------- 披露稿与独立复核 ----------

  createDisclosure(value: unknown, actor: Actor): Disclosure {
    const input = readDisclosureInput(value);
    const question = this.corpus.question(input.itemId) ?? missing("来件");
    const sourceRevision = input.sourceRevision ?? question.latest;
    const revision = this.corpus.revision(input.itemId, sourceRevision) ?? missing("该来源修订");
    for (const mask of input.masks) {
      const clue = this.corpus.clue(mask.clueId);
      if (!clue || clue.itemId !== input.itemId) {
        invalidMask(`遮盖处理引用的线索不存在或不属于该来件：${mask.clueId}`);
      }
      if (mask.granularity === "exact" && !input.text.includes(clue.quote)) {
        invalidMask(`声明原样保留的线索字面未出现在披露稿中：${clue.id}`);
      }
      if (mask.granularity !== "exact" && input.text.includes(clue.quote)) {
        invalidMask(`披露稿仍含已声明${mask.granularity === "general" ? "泛化" : "删除"}的线索原文：${clue.id}`);
      }
      if (mask.granularity === "general" && mask.replacement && !input.text.includes(mask.replacement)) {
        invalidMask(`泛化替换文字未出现在披露稿中：${clue.id}`);
      }
    }
    const disclosure: Disclosure = {
      id: input.id,
      itemId: input.itemId,
      sourceRevision: revision.number,
      text: input.text,
      note: input.note,
      draftActor: actor.id,
      createdAt: this.clock(),
      status: "pending",
      version: 1,
      masks: input.masks,
      confirmation: null,
    };
    if (this.corpus.disclosure(disclosure.id)) {
      conflict("disclosure_exists", "披露稿编号已存在");
    }
    this.corpus.addDisclosure(disclosure);
    return disclosure;
  }

  getDisclosure(id: string): Disclosure {
    return this.corpus.disclosure(id) ?? missing("披露稿");
  }

  confirmDisclosure(id: string, value: unknown, actor: Actor): { disclosure: Disclosure } {
    const disclosure = this.getDisclosure(id);
    const input = readConfirmationInput(value);
    if (input.version !== undefined && input.version !== disclosure.version) {
      conflict("stale_disclosure", "披露稿已有更新，请重新读取");
    }
    if (disclosure.status !== "pending") {
      conflict("review_closed", "该披露稿已经复核，不能重复提交");
    }
    if (actor.id === disclosure.draftActor) {
      throw new Problem(403, "reviewer_conflict", "披露稿起草人不能照同一稿自行复核");
    }
    const at = this.clock();
    if (input.outcome === "rejected") {
      this.corpus.saveDisclosureReview(id, "rejected", {
        outcome: "rejected", reviewer: actor.id, at, note: input.note, reason: input.reason,
      });
      return { disclosure: this.getDisclosure(id) };
    }
    const revision = this.corpus.revision(disclosure.itemId, disclosure.sourceRevision) ?? missing("该来源修订");
    const taxonomy = this.corpus.taxonomy(revision.taxonomy) ?? missing("标注规范");
    const annotation = readAnnotation(input.annotation, taxonomy, disclosure.text);
    if (annotation.outcome !== "include") {
      invalidMask("确认纳入的披露稿必须提交包含意图与新文本证据的标注");
    }
    const sourceDecision = this.corpus.decision(disclosure.itemId, disclosure.sourceRevision);
    const sourceIntent = sourceDecision?.annotation.outcome === "include"
      ? sourceDecision.annotation.intent : null;
    let sameIntent = input.sameIntent ?? (sourceIntent === null || annotation.intent === sourceIntent);
    if (input.sameIntent === true && sourceIntent !== null && annotation.intent !== sourceIntent) {
      invalidMask("复核标注意图与原始依据意图不一致，不能确认为同义保留");
    }
    if (input.sameIntent === false) {
      sameIntent = false;
    }
    this.corpus.saveDisclosureReview(id, "confirmed", {
      outcome: "confirmed",
      reviewer: actor.id,
      at,
      note: input.note,
      annotation,
      sameIntent,
      sourceIntent,
    });
    return { disclosure: this.getDisclosure(id) };
  }

  /** 供复核人对照新文本与原始依据：原证据跨度在新稿中是否仍可定位。 */
  basis(id: string) {
    const disclosure = this.getDisclosure(id);
    const question = this.corpus.question(disclosure.itemId) ?? missing("来件");
    const revision = this.corpus.revision(disclosure.itemId, disclosure.sourceRevision) ?? missing("该来源修订");
    const decision = this.corpus.decision(disclosure.itemId, disclosure.sourceRevision);
    const clues = this.corpus.cluesForItem(disclosure.itemId);
    const observations = decision?.annotation.outcome === "include"
      ? decision.annotation.spans.map((span) => projectSpan(span.start, span.end, span.quote, revision.text, disclosure.text))
      : [];
    return {
      disclosure,
      source: {
        itemId: question.id,
        revision: revision.number,
        text: revision.text,
        decision: decision ?? null,
      },
      clues,
      evidenceProjection: observations,
      maskChecks: disclosure.masks.map((mask) => {
        const clue = clues.find((item) => item.id === mask.clueId) ?? null;
        return {
          clueId: mask.clueId,
          granularity: mask.granularity,
          replacement: mask.replacement,
          clueQuote: clue?.quote ?? null,
          clueStillVisible: clue ? disclosure.text.includes(clue.quote) : null,
        };
      }),
    };
  }

  listDisclosuresForItem(itemId: string): Disclosure[] {
    this.corpus.question(itemId) ?? missing("来件");
    return this.corpus.disclosuresForItem(itemId);
  }

  // ---------- 同源链接 ----------

  addSourceLink(value: unknown, actor: Actor) {
    const input = readSourceLinkInput(value);
    this.corpus.question(input.left) ?? missing("来件");
    this.corpus.question(input.right) ?? missing("来件");
    const [left, right] = [input.left, input.right].sort(compare) as [string, string];
    const link = { ...input, left, right, actor: actor.id, at: this.clock() };
    try {
      this.corpus.addSourceLink(link);
    } catch (error) {
      if (isUniqueViolation(error)) {
        conflict("source_link_exists", "这两笔来件的同源链接已经登记");
      }
      throw error;
    }
    return link;
  }

  listSourceLinks(item?: string) {
    const links = this.corpus.sourceLinks();
    return item ? links.filter((link) => link.left === item || link.right === item) : links;
  }

  // ---------- 累计历史与计划 ----------

  private historyOccurrences(partnerId: string): Occurrence[] {
    const occurrences: Occurrence[] = [];
    for (const delivery of this.corpus.deliveriesForPartner(partnerId, "", ALL_HISTORY_LIMIT)) {
      for (const row of this.corpus.deliveryRows(delivery.id)) {
        const clues = this.corpus.cluesForItem(row.item);
        occurrences.push(...visibleOccurrences(row.document.text, clues, "history", {
          delivery: delivery.id, rowKey: row.rowKey, disclosureId: row.disclosure,
        }));
      }
    }
    return occurrences;
  }

  private historyItemSet(partnerId: string): Set<string> {
    const items = new Set<string>();
    for (const delivery of this.corpus.deliveriesForPartner(partnerId, "", ALL_HISTORY_LIMIT)) {
      for (const row of this.corpus.deliveryRows(delivery.id)) {
        items.add(row.item);
      }
    }
    return items;
  }

  plan(value: unknown): PlanResult {
    return this.buildPlan(readPlanRequest(value));
  }

  private buildPlan(req: PlanRequest): PlanResult {
    const partner = this.corpus.partner(req.partner) ?? missing("合作方");
    const blocks: PlanBlock[] = [];
    const warnings: PlanBlock[] = [];
    if (partner.status === "suspended") {
      blocks.push({ code: "partner_suspended", message: "合作方已暂停，不能办理新的交付批次" });
    }

    const chosen = req.assignments.map((input) => ({
      input,
      disclosure: this.corpus.disclosure(input.disclosureId) ?? missing("披露稿"),
    }));

    for (const { disclosure } of chosen) {
      if (disclosure.status !== "confirmed" || disclosure.confirmation?.outcome !== "confirmed") {
        blocks.push({
          code: "disclosure_unconfirmed",
          message: "选用的披露稿尚未经另一位有权限者复核确认",
          details: { disclosureId: disclosure.id, itemId: disclosure.itemId, status: disclosure.status },
        });
      }
    }

    const clueCache = new Map<string, Clue[]>();
    const cluesOf = (itemId: string): Clue[] => {
      let cached = clueCache.get(itemId);
      if (!cached) {
        cached = this.corpus.cluesForItem(itemId);
        clueCache.set(itemId, cached);
      }
      return cached;
    };

    const history = this.historyOccurrences(partner.id);
    const historyItems = this.historyItemSet(partner.id);

    const selectedChecks = chosen.map(({ disclosure }) => {
      const clues = cluesOf(disclosure.itemId);
      const occurrences = visibleOccurrences(disclosure.text, clues, "batch", { disclosureId: disclosure.id });
      return { disclosure, clues, occurrences };
    });
    const selectedOccurrences = selectedChecks.flatMap((entry) => entry.occurrences);
    const jointClusters = aggregateClusters([...history, ...selectedOccurrences], req.comboLimit);

    // 逐稿在“历史 + 同批其他用稿”上下文中的可行性。
    chosen.forEach(({ input, disclosure }, index) => {
      const own = selectedChecks[index]!;
      const context = [...history, ...selectedOccurrences.filter((occ) => occ.disclosureId !== disclosure.id)];
      const check = evaluateDraft(disclosure.text, own.clues, context, req.comboLimit, { disclosureId: disclosure.id });
      for (const block of check.blocks) {
        blocks.push({ code: block.code, message: block.message, details: block.details });
      }
      void input;
    });

    // 同源谱系（含 family、登记链接、规整相同与近重）。
    const itemIds = [...new Set([...chosen.map((entry) => entry.disclosure.itemId), ...historyItems])];
    const forms = itemIds.flatMap((itemId) => {
      const question = this.corpus.question(itemId);
      if (!question) {
        return [];
      }
      const revision = this.corpus.revision(itemId, question.latest);
      if (!revision) {
        return [];
      }
      return [{ itemId, revision: revision.number, text: revision.text, family: question.family }];
    });
    const lineage = buildLineage(forms, this.corpus.sourceLinks());
    const lineageViews: LineageView[] = [];
    const rootToItems = new Map<string, string[]>();
    for (const form of forms) {
      const root = lineage.roots.get(form.itemId)!;
      const list = rootToItems.get(root) ?? [];
      list.push(form.itemId);
      rootToItems.set(root, list);
    }
    for (const [root, items] of rootToItems) {
      const reasons = [...new Set(lineage.edges
        .filter((edge) => lineage.roots.get(edge.left) === root || lineage.roots.get(edge.right) === root)
        .map((edge) => edge.reason))].sort(compare);
      lineageViews.push({
        root, items: items.sort(compare), reasons,
        forcedTrain: items.some((item) => historyItems.has(item)),
      });
    }
    lineageViews.sort((a, b) => compare(a.root, b.root));

    const intentIds = [...new Set(chosen
      .map(({ disclosure }) => disclosure.confirmation)
      .filter((review): review is Extract<Disclosure["confirmation"], { outcome: "confirmed" }> =>
        review?.outcome === "confirmed")
      .map((review) => review.annotation.intent))].sort(compare);

    const bucketInputs = chosen.map(({ input, disclosure }) => {
      const confirmed = disclosure.confirmation?.outcome === "confirmed" ? disclosure.confirmation : null;
      return {
        key: `assign:${disclosure.id}`,
        disclosureId: disclosure.id,
        itemId: disclosure.itemId,
        intent: confirmed ? confirmed.annotation.intent : "__unconfirmed__",
        textKey: normalizedKey(disclosure.text),
        ...(input.partition ? { explicit: input.partition as Partition } : {}),
      };
    });
    const split = allocateDeid(bucketInputs, lineage.roots, historyItems, req, intentIds);
    for (const block of split.blocks) {
      blocks.push({ code: block.code, message: block.message, details: block.details });
    }
    for (const intent of split.deficient) {
      blocks.push({
        code: "intent_coverage",
        message: `意图 ${intent} 在训练与独立核验两侧的独立来源覆盖不足 ${req.minPerIntent}`,
        details: { intent, minPerIntent: req.minPerIntent },
      });
    }

    const assignments: AssignmentView[] = chosen.map(({ input, disclosure }) => {
      const confirmed = disclosure.confirmation?.outcome === "confirmed" ? disclosure.confirmation : null;
      const partition = split.partitionByDisclosure.get(disclosure.id) ?? input.partition ?? "train";
      return {
        rowId: "",
        disclosureId: disclosure.id,
        itemId: disclosure.itemId,
        sourceRevision: disclosure.sourceRevision,
        partition,
        intent: confirmed ? confirmed.annotation.intent : "__unconfirmed__",
        text: disclosure.text,
        spans: confirmed ? confirmed.annotation.spans : [],
      };
    }).sort((a, b) => compare(a.disclosureId, b.disclosureId));
    assignments.forEach((assignment, index) => {
      assignment.rowId = `r${index + 1}`;
    });

    const surface = surfaceGroups(assignments.map((assignment) => ({
      disclosureId: assignment.disclosureId,
      itemId: assignment.itemId,
      intent: assignment.intent,
      textKey: normalizedKey(assignment.text),
    })));
    for (const group of surface) {
      if (group.conflicting) {
        blocks.push({
          code: "conflicting_surface",
          message: "两条不同来源的披露稿改成了相同字面，但复核意图不一致",
          details: group,
        });
      } else {
        warnings.push({
          code: "surface_collision",
          message: "不同来源的披露稿字面相同，已并入同一不可拆分分组且覆盖只按独立谱系计",
          details: group,
        });
      }
    }

    // 每个入选来件的全部已复核稿的可行性矩阵，供发行员在两种稿之间取舍。
    const draftOptions: DraftOption[] = [];
    const chosenItemIds = [...new Set(chosen.map((entry) => entry.disclosure.itemId))].sort(compare);
    for (const itemId of chosenItemIds) {
      const otherContext = [...history, ...selectedOccurrences.filter((occ) => occ.itemId !== itemId)];
      for (const candidate of this.corpus.disclosuresForItem(itemId)) {
        const check = evaluateDraft(candidate.text, cluesOf(itemId), otherContext, req.comboLimit,
          { disclosureId: candidate.id });
        const optionBlocks: PlanBlock[] = candidate.status === "confirmed"
          ? check.blocks.map((block) => ({ code: block.code, message: block.message, details: block.details }))
          : [{
              code: "disclosure_unconfirmed",
              message: "该稿尚未复核确认",
              details: { disclosureId: candidate.id, status: candidate.status },
            }];
        draftOptions.push({
          disclosureId: candidate.id,
          itemId,
          status: candidate.status,
          usable: candidate.status === "confirmed" && check.usable,
          blocks: optionBlocks,
        });
      }
    }
    draftOptions.sort((a, b) => compare(a.itemId, b.itemId) || compare(a.disclosureId, b.disclosureId));

    const result: PlanResult = {
      fingerprint: "",
      ready: blocks.length === 0,
      blocks,
      warnings,
      policy: {
        seed: req.seed, holdoutPercent: req.holdoutPercent,
        minPerIntent: req.minPerIntent, comboLimit: req.comboLimit,
      },
      partner: { id: partner.id, name: partner.name, status: partner.status },
      assignments,
      coverage: split.coverage,
      counts: {
        train: assignments.filter((item) => item.partition === "train").length,
        holdout: assignments.filter((item) => item.partition === "holdout").length,
      },
      exposure: { limit: req.comboLimit, clusters: jointClusters },
      lineage: lineageViews,
      surfaceGroups: surface,
      draftOptions,
    };
    result.fingerprint = fingerprint({
      partner: req.partner,
      policy: result.policy,
      assignments: assignments.map((item) => ({
        rowId: item.rowId, disclosureId: item.disclosureId, partition: item.partition,
        intent: item.intent, text: item.text, spans: item.spans,
      })),
      blocks,
      warnings,
      coverage: result.coverage,
      lineage: lineageViews,
      surfaceGroups: surface,
      exposureClusters: jointClusters,
    });
    return result;
  }

  // ---------- 正式交付 ----------

  issue(value: unknown, actor: Actor): DeliveryView {
    const command = readDeliveryCommand(value);
    if (this.corpus.delivery(command.id)) {
      conflict("delivery_exists", "交付批次编号已存在");
    }
    if (command.incidentId && !this.corpus.incident(command.incidentId)) {
      missing("馆务事件");
    }
    const plan = this.buildPlan(command.plan);
    if (plan.fingerprint !== command.fingerprint) {
      conflict("stale_plan", "预检后累计信息或用稿已变化，请重新预检", { fingerprint: plan.fingerprint });
    }
    if (plan.blocks.length > 0) {
      conflict("delivery_blocked", "去标识交付预检未通过", plan.blocks);
    }
    const partner = this.getPartner(command.plan.partner);
    if (partner.status === "suspended") {
      conflict("partner_suspended", "合作方已暂停，不能交付");
    }

    const at = this.clock();
    const payloadRows: DeliveryRowRecord["document"][] = plan.assignments.map((assignment) => ({
      rowId: assignment.rowId,
      text: assignment.text,
      intent: assignment.intent,
      spans: assignment.spans,
      partition: assignment.partition,
    }));
    const receipts = {
      train: packDeidRows(payloadRows.filter((row) => row.partition === "train")),
      holdout: packDeidRows(payloadRows.filter((row) => row.partition === "holdout")),
    };
    const auditAssignments: AuditAssignment[] = plan.assignments.map((assignment) => ({
      rowId: assignment.rowId,
      disclosureId: assignment.disclosureId,
      itemId: assignment.itemId,
      sourceRevision: assignment.sourceRevision,
      partition: assignment.partition,
      intent: assignment.intent,
      text: assignment.text,
    }));
    const manifest: DeliveryManifest = {
      format: 2,
      engine: "deid-exposure-v1",
      partner: partner.id,
      policy: plan.policy,
      fingerprint: plan.fingerprint,
      assignments: auditAssignments,
      coverage: plan.coverage,
      counts: plan.counts,
      exports: {
        train: receipts.train.receipt,
        holdout: receipts.holdout.receipt,
      },
      surfaceGroups: plan.surfaceGroups,
      exposure: plan.exposure,
      lineage: plan.lineage,
      remediationOf: command.incidentId,
    };
    const record: PartnerDeliveryRecord = {
      id: command.id,
      partner: partner.id,
      planFingerprint: plan.fingerprint,
      actor: actor.id,
      createdAt: at,
      status: "issued",
      reason: command.reason,
      incidentId: command.incidentId,
      manifest,
    };
    const rowRecords: DeliveryRowRecord[] = plan.assignments.map((assignment, index) => ({
      delivery: command.id,
      rowKey: assignment.rowId,
      item: assignment.itemId,
      disclosure: assignment.disclosureId,
      partition: assignment.partition,
      document: payloadRows[index]!,
    }));
    const ledger: LedgerEntry[] = [];
    for (const assignment of plan.assignments) {
      const clues = this.corpus.cluesForItem(assignment.itemId);
      const occurrences = visibleOccurrences(assignment.text, clues, "batch", {
        delivery: command.id, rowKey: assignment.rowId, disclosureId: assignment.disclosureId,
      });
      for (const occurrence of occurrences) {
        ledger.push({
          partner: partner.id,
          delivery: command.id,
          rowKey: assignment.rowId,
          item: assignment.itemId,
          disclosure: assignment.disclosureId,
          clue: occurrence.clueId,
          cluster: this.corpus.clue(occurrence.clueId)?.cluster ?? "",
          facet: occurrence.facets.join("|"),
          weight: occurrence.weight,
          literal: occurrence.literal,
          at,
        });
      }
    }
    this.corpus.addDelivery(record, rowRecords, ledger);
    return this.deliveryView(command.id, actor);
  }

  listDeliveriesForPartner(partnerId: string, after: string, limit: number, actor: Actor) {
    const partner = this.getPartner(partnerId);
    if (actor.role === "partner" && actor.id !== partner.id) {
      throw new Problem(403, "forbidden", "只能查询本合作方自己的交付");
    }
    const records = this.corpus.deliveriesForPartner(partnerId, after, limit + 1);
    const page = paginate(records, limit, (record) => record.id);
    if (actor.role === "partner" || actor.role === "reader") {
      return { items: page.items.map((record) => this.safeView(record)), next: page.next };
    }
    return { items: page.items.map((record) => this.staffView(record)), next: page.next };
  }

  deliveryView(id: string, actor: Actor): DeliveryView {
    const record = this.corpus.delivery(id) ?? missing("交付批次");
    if (actor.role === "partner" && actor.id !== record.partner) {
      throw new Problem(403, "forbidden", "只能查看本合作方自己的交付");
    }
    if (actor.role === "partner" || actor.role === "reader") {
      return { ...this.safeView(record), audience: actor.role };
    }
    return this.staffView(record);
  }

  private safeView(record: PartnerDeliveryRecord): PartnerSafeDeliveryView {
    const holds = this.corpus.holdsForDelivery(record.id);
    const heldKeys = new Set(holds.filter((hold) => hold.rowKey).map((hold) => hold.rowKey));
    const wholeHold = holds.some((hold) => hold.rowKey === null) || record.status === "withheld";
    const rows = this.corpus.deliveryRows(record.id);
    const available = (partition: Partition) => rows.filter((row) =>
      row.partition === partition && !heldKeys.has(row.rowKey)).length;
    return {
      id: record.id,
      partner: record.partner,
      createdAt: record.createdAt,
      status: record.status,
      downloadable: !wholeHold,
      counts: record.manifest.counts,
      available: { train: available("train"), holdout: available("holdout") },
      heldRows: heldKeys.size,
    };
  }

  private staffView(record: PartnerDeliveryRecord) {
    const holds = this.corpus.holdsForDelivery(record.id);
    const heldKeys = new Set(holds.filter((hold) => hold.rowKey).map((hold) => hold.rowKey));
    const wholeHold = holds.some((hold) => hold.rowKey === null) || record.status === "withheld";
    const rows = this.corpus.deliveryRows(record.id);
    const available = (partition: Partition) => rows.filter((row) =>
      row.partition === partition && !heldKeys.has(row.rowKey)).length;
    return {
      ...record,
      audience: "staff" as const,
      downloadable: !wholeHold,
      holds,
      available: { train: available("train"), holdout: available("holdout") },
    };
  }

  exportRows(id: string, partition: Partition, actor: Actor): string {
    const record = this.corpus.delivery(id) ?? missing("交付批次");
    if (actor.role === "partner" && actor.id !== record.partner) {
      throw new Problem(403, "forbidden", "只能下载本合作方自己的交付文件");
    }
    const partner = this.getPartner(record.partner);
    if (partner.status === "suspended") {
      conflict("partner_suspended", "合作方已暂停，交付文件停止提供");
    }
    const holds = this.corpus.holdsForDelivery(id);
    if (record.status === "withheld" || holds.some((hold) => hold.rowKey === null)) {
      conflict("delivery_withheld", "该批交付已被馆方停止领取");
    }
    const heldKeys = new Set(holds.map((hold) => hold.rowKey).filter((key): key is string => key !== null));
    const rows = this.corpus.deliveryRows(id)
      .filter((row) => row.partition === partition && !heldKeys.has(row.rowKey))
      .map((row) => row.document);
    return packAvailable(rows);
  }

  addHold(id: string, value: unknown, actor: Actor): { hold?: DeliveryHold; holds: DeliveryHold[]; delivery: DeliveryView } {
    this.corpus.delivery(id) ?? missing("交付批次");
    const input = readHoldInput(value);
    const at = this.clock();
    if (input.scope === "delivery") {
      const hold: DeliveryHold = {
        id: newId("hold"), delivery: id, rowKey: null, incident: null,
        reason: input.reason, actor: actor.id, at,
      };
      this.corpus.addHold(hold);
      this.corpus.withholdDelivery(id);
      return { hold, holds: this.corpus.holdsForDelivery(id), delivery: this.deliveryView(id, actor) };
    }
    const existing = new Set(this.corpus.deliveryRows(id).map((row) => row.rowKey));
    const unknown = input.rowKeys.filter((rowKey) => !existing.has(rowKey));
    if (unknown.length > 0) {
      throw new Problem(422, "invalid_input", "部分行编号不属于该交付批次", { unknown });
    }
    const created: DeliveryHold[] = [];
    for (const rowKey of input.rowKeys) {
      const hold: DeliveryHold = {
        id: newId("hold"), delivery: id, rowKey, incident: null,
        reason: input.reason, actor: actor.id, at,
      };
      this.corpus.addHold(hold);
      created.push(hold);
    }
    return { holds: this.corpus.holdsForDelivery(id), delivery: this.deliveryView(id, actor) };
  }

  /** 兼容既有撤回用语：整批停止领取。 */
  withdrawDelivery(id: string, value: unknown, actor: Actor) {
    return this.addHold(id, { ...(value as object), scope: "delivery" }, actor);
  }

  // ---------- 馆务事件与诊断 ----------

  createIncident(value: unknown, actor: Actor): IncidentRecord {
    const input = readIncidentInput(value);
    const id = input.id ?? newId("inc");
    if (this.corpus.incident(id)) {
      conflict("incident_exists", "事件编号已存在");
    }
    const target = input.target;
    const at = this.clock();
    const holds: DeliveryHold[] = [];
    const linkPairs: [string, string][] = [];

    if (input.kind === "missed_redaction") {
      const deliveryId = stringTarget(target.deliveryId);
      const rowKey = stringTarget(target.rowKey);
      const disclosureId = stringTarget(target.disclosureId);
      if (deliveryId) {
        const delivery = this.corpus.delivery(deliveryId) ?? missing("交付批次");
        if (rowKey) {
          const belongs = this.corpus.deliveryRows(deliveryId).some((row) => row.rowKey === rowKey);
          if (!belongs) {
            throw new Problem(422, "invalid_input", "事件指向的行不属于该交付", { rowKey });
          }
          holds.push(this.makeHold(deliveryId, rowKey, id, input.note || "发现漏遮盖", actor.id, at));
        } else if (disclosureId) {
          for (const row of this.corpus.deliveryRows(deliveryId).filter((row) => row.disclosure === disclosureId)) {
            holds.push(this.makeHold(deliveryId, row.rowKey, id, input.note || "发现漏遮盖", actor.id, at));
          }
        } else {
          holds.push(this.makeHold(deliveryId, null, id, input.note || "发现漏遮盖，停止整批领取", actor.id, at));
          this.corpus.withholdDelivery(deliveryId);
        }
        void delivery;
      } else if (disclosureId) {
        for (const row of this.corpus.deliveryRowsByDisclosure(disclosureId)) {
          holds.push(this.makeHold(row.delivery, row.rowKey, id, input.note || "发现漏遮盖", actor.id, at));
        }
      }
    }

    if (input.kind === "shared_source") {
      const left = stringTarget(target.left);
      const right = stringTarget(target.right);
      const items = Array.isArray(target.items)
        ? target.items.map((item) => String(item)).filter((item) => /^[a-z][a-z0-9_-]{0,47}$/.test(item))
        : [];
      const pairs: [string, string][] = [];
      if (left && right) {
        pairs.push([left, right]);
      }
      for (const item of items) {
        if (left && item !== left) {
          pairs.push([left, item]);
        }
      }
      for (const [a, b] of pairs) {
        this.corpus.question(a) ?? missing("来件");
        this.corpus.question(b) ?? missing("来件");
        const ordered = [a, b].sort(compare) as [string, string];
        linkPairs.push(ordered);
        try {
          this.corpus.addSourceLink({
            left: ordered[0], right: ordered[1], reason: "discovered",
            note: input.note || "事件登记：两笔资料发现同一来源", actor: actor.id, at,
          });
        } catch (error) {
          if (!isUniqueViolation(error)) {
            throw error;
          }
        }
      }
      const affectedItems = [...new Set(linkPairs.flat())];
      for (const item of affectedItems) {
        for (const row of this.corpus.deliveryRowsByItem(item)) {
          const already = this.corpus.holdsForDelivery(row.delivery)
            .some((hold) => hold.rowKey === row.rowKey && hold.incident === id);
          if (!already) {
            holds.push(this.makeHold(row.delivery, row.rowKey, id, input.note || "同一来源关系事后确认，停止相应领取", actor.id, at));
          }
        }
      }
    }

    for (const hold of holds) {
      this.corpus.addHold(hold);
      if (hold.rowKey === null) {
        this.corpus.withholdDelivery(hold.delivery);
      }
    }

    const record: IncidentRecord = {
      id, kind: input.kind, status: "diagnosed", target, note: input.note,
      actor: actor.id, at, diagnosis: null, resolution: null,
    };
    record.diagnosis = this.diagnose(record, linkPairs.flat());
    this.corpus.addIncident(record);
    return this.corpus.incident(id)!;
  }

  private makeHold(delivery: string, rowKey: string | null, incident: string, reason: string, actor: string, at: string): DeliveryHold {
    return { id: newId("hold"), delivery, rowKey, incident, reason, actor, at };
  }

  getIncident(id: string): IncidentRecord {
    return this.corpus.incident(id) ?? missing("馆务事件");
  }

  listIncidents(after: string, limit: number): { items: IncidentRecord[]; next: string | null } {
    return paginate(this.corpus.incidents(after, limit + 1), limit, (incident) => incident.id);
  }

  resolveIncident(id: string, value: unknown, actor: Actor): IncidentRecord {
    this.getIncident(id);
    const input = readResolveInput(value);
    const resolution = { ...input, actor: actor.id, at: this.clock() };
    this.corpus.resolveIncident(id, resolution, input.status);
    return this.getIncident(id);
  }

  /**
   * 事件诊断区分两种受限根因：
   * - recipient_history：本合作方已持有旧稿，累计暴露/谱系使当前用稿不可行，
   *   但仍有在同一约束下保有证据的替补稿；
   * - insufficient_evidence：所有候选稿都没有经复核确认、能在新文本中成立原意的证据。
   * shared_source 单独标识同源关系事故。
   */
  private diagnose(record: IncidentRecord, linkedItems: string[]): Diagnosis {
    const at = this.clock();
    const target = record.target;
    const partnerId = stringTarget(target.partner)
      ?? (this.partnerFromHolds(record) ?? undefined);
    const itemIds = [...new Set([
      ...linkedItems,
      ...(stringTarget(target.itemId) ? [stringTarget(target.itemId)!] : []),
      ...(Array.isArray(target.items) ? target.items.map((item) => String(item)) : []),
      ...this.itemsFromHolds(record),
    ])];

    const leaked: Diagnosis["leaked"] = [];
    for (const deliveryId of this.deliveryIdsFromTarget(target)) {
      const delivery = this.corpus.delivery(deliveryId);
      if (!delivery) {
        continue;
      }
      const rows = this.corpus.deliveryRows(deliveryId)
        .filter((row) => !stringTarget(target.rowKey) || row.rowKey === stringTarget(target.rowKey));
      for (const row of rows) {
        for (const clue of this.corpus.cluesForItem(row.item)) {
          if (clue.status === "active" && row.document.text.includes(clue.quote)) {
            leaked.push({ delivery: deliveryId, rowKey: row.rowKey, clueId: clue.id, quote: clue.quote });
          }
        }
      }
    }

    const substitutes: DiagnosisSubstitute[] = [];
    const blockedDrafts: Diagnosis["blockedDrafts"] = [];
    let hasPreservingDraft = false;

    if (partnerId) {
      const history = this.historyOccurrences(partnerId);
      for (const itemId of itemIds) {
        for (const candidate of this.corpus.disclosuresForItem(itemId)) {
          const confirmed = candidate.confirmation?.outcome === "confirmed" ? candidate.confirmation : null;
          const preserves = confirmed !== null && confirmed.sameIntent;
          if (preserves) {
            hasPreservingDraft = true;
          }
          const check = evaluateDraft(candidate.text, this.corpus.cluesForItem(itemId), history, 3,
            { disclosureId: candidate.id });
          if (preserves && check.usable) {
            substitutes.push({ itemId, disclosureId: candidate.id, intent: confirmed!.annotation.intent });
          } else if (preserves && !check.usable) {
            blockedDrafts.push({
              itemId, disclosureId: candidate.id,
              blocks: check.blocks.map((block) => ({ code: block.code, message: block.message, details: block.details })),
            });
          }
        }
      }
    }

    let rootCause: Diagnosis["rootCause"];
    let summary: string;
    if (record.kind === "shared_source" || linkedItems.length > 0) {
      rootCause = "shared_source";
      summary = "两笔资料事后确认同源，已对相应交付行停止领取；同源谱系在后续分区与累计核定中合并处理。";
    } else if (!hasPreservingDraft) {
      rootCause = "insufficient_evidence";
      summary = "所有候选披露稿均缺少经独立复核确认、且能在改写文本中定位的原意证据，不能为补数进入训练。";
    } else {
      rootCause = "recipient_history";
      summary = "限制来自该接收方已领取的旧稿所形成的累计暴露或同源谱系；存在可在同一约束下维持覆盖的替补稿。";
    }
    return {
      rootCause, summary, partner: partnerId ?? null, items: itemIds,
      leaked, substitutes, blockedDrafts, at,
    };
  }

  private partnerFromHolds(record: IncidentRecord): string | null {
    const deliveryId = this.deliveryIdsFromTarget(record.target)[0];
    return deliveryId ? this.corpus.delivery(deliveryId)?.partner ?? null : null;
  }

  private itemsFromHolds(record: IncidentRecord): string[] {
    const items: string[] = [];
    for (const deliveryId of this.deliveryIdsFromTarget(record.target)) {
      for (const row of this.corpus.deliveryRows(deliveryId)) {
        const rowKey = stringTarget(record.target.rowKey);
        if (!rowKey || row.rowKey === rowKey) {
          items.push(row.item);
        }
      }
    }
    return items;
  }

  private deliveryIdsFromTarget(target: Record<string, unknown>): string[] {
    const ids = new Set<string>();
    const deliveryId = stringTarget(target.deliveryId);
    if (deliveryId) {
      ids.add(deliveryId);
    }
    const disclosureId = stringTarget(target.disclosureId);
    if (disclosureId) {
      for (const row of this.corpus.deliveryRowsByDisclosure(disclosureId)) {
        ids.add(row.delivery);
      }
    }
    return [...ids];
  }
}

function invalidMask(message: string): never {
  throw new Problem(422, "invalid_disclosure", message);
}

function stringTarget(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE";
}

/** 安静地把原证据跨度投影到新文本；无法完整定位时返回 intact=false，供复核判断。 */
function projectSpan(start: number, end: number, quote: string, oldText: string, newText: string) {
  const oldPrepared = prepareText(oldText);
  const newPrepared = prepareText(newText);
  const tokens = oldPrepared.tokens.filter((_token: string, index: number) => {
    const range = oldPrepared.tokenRanges[index]!;
    return range.start >= start && range.end <= end;
  });
  const oldMatches = matchedRanges(oldPrepared, tokens);
  const newMatches = matchedRanges(newPrepared, tokens);
  const index = oldMatches.findIndex((range) => range.start === start && range.end === end);
  const range = index >= 0 ? newMatches[index] : undefined;
  const intact = Boolean(range && newText.slice(range.start, range.end) === quote);
  return { source: { start, end, quote }, intact, range: range ?? null };
}
