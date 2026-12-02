import { randomUUID } from "node:crypto";
import { invalid } from "../errors.js";
import { choice, fields, id, integer, labelText, list, string, unique } from "../input.js";
import { canonicalRange, prepareText } from "../language/text.js";
import type { Span } from "../editing/taxonomy.js";
import type { Partition } from "../publication/split.js";

export const clueKinds = ["name", "contact", "quasi"] as const;
export type ClueKind = (typeof clueKinds)[number];

export const referents = ["visitor", "relayed_visitor", "venue", "exhibit", "organization"] as const;
export type Referent = (typeof referents)[number];

export const clueStatuses = ["active", "retracted"] as const;
export type ClueStatus = (typeof clueStatuses)[number];

export const granularities = ["exact", "general", "removed"] as const;
export type Granularity = (typeof granularities)[number];

export const disclosureStatuses = ["pending", "confirmed", "rejected"] as const;
export type DisclosureStatus = (typeof disclosureStatuses)[number];

export const incidentKinds = ["missed_redaction", "shared_source", "cumulative_exposure", "other"] as const;
export type IncidentKind = (typeof incidentKinds)[number];
export const incidentStatuses = ["open", "diagnosed", "remediated", "closed"] as const;
export type IncidentStatus = (typeof incidentStatuses)[number];

export interface Partner {
  id: string;
  name: string;
  note: string;
  status: "active" | "suspended";
  suspensionReason: string;
  actor: string;
  createdAt: string;
}

export interface Clue {
  id: string;
  itemId: string;
  revision: number;
  kind: ClueKind;
  referent: Referent;
  /** 馆内合成身份簇编号：同一访客/合作方线索的跨来件关联，绝不进入合作方交付物。 */
  cluster: string;
  weight: number;
  facets: string[];
  start: number;
  end: number;
  quote: string;
  note: string;
  actor: string;
  createdAt: string;
  status: ClueStatus;
}

export interface Mask {
  clueId: string;
  granularity: Granularity;
  replacement: string | null;
}

export type DisclosureConfirmation =
  | {
      outcome: "confirmed";
      reviewer: string;
      at: string;
      note: string;
      annotation: import("../editing/taxonomy.js").Annotation & { outcome: "include" };
      sameIntent: boolean;
      sourceIntent: string | null;
    }
  | {
      outcome: "rejected";
      reviewer: string;
      at: string;
      note: string;
      reason: "lost_intent" | "mask_failure" | "evidence_unverifiable" | "other";
    };

export interface Disclosure {
  id: string;
  itemId: string;
  sourceRevision: number;
  text: string;
  note: string;
  draftActor: string;
  createdAt: string;
  status: DisclosureStatus;
  version: number;
  masks: Mask[];
  confirmation: DisclosureConfirmation | null;
}

export interface SourceLink {
  left: string;
  right: string;
  reason: string;
  note: string;
  actor: string;
  at: string;
}

export interface DeidPayloadRow {
  rowId: string;
  text: string;
  intent: string;
  spans: Span[];
  partition: Partition;
}

export interface CoverageRow {
  intent: string;
  rows: { train: number; holdout: number };
  components: { train: number; holdout: number };
}

export interface DeliveryManifest {
  format: 2;
  engine: string;
  partner: string;
  policy: PlanPolicy;
  fingerprint: string;
  assignments: AuditAssignment[];
  coverage: CoverageRow[];
  counts: { train: number; holdout: number };
  exports: Record<Partition, { sha256: string; bytes: number }>;
  surfaceGroups: SurfaceGroupView[];
  exposure: {
    limit: number;
    clusters: ClusterView[];
  };
  lineage: LineageView[];
  remediationOf: string | null;
}

export interface AuditAssignment {
  rowId: string;
  disclosureId: string;
  itemId: string;
  sourceRevision: number;
  partition: Partition;
  intent: string;
  text: string;
}

export interface SurfaceGroupView {
  key: string;
  disclosureIds: string[];
  itemIds: string[];
  intents: string[];
  representative: string;
  conflicting: boolean;
}

export interface ClusterView {
  cluster: string;
  score: number;
  limit: number;
  exposed: boolean;
  clueIds: string[];
  literals: string[];
  facets: string[];
  batchClueIds: string[];
}

export interface LineageView {
  root: string;
  items: string[];
  reasons: string[];
  forcedTrain: boolean;
}

export interface PartnerDeliveryRecord {
  id: string;
  partner: string;
  planFingerprint: string;
  actor: string;
  createdAt: string;
  status: "issued" | "withheld";
  reason: string;
  incidentId: string | null;
  manifest: DeliveryManifest;
}

export interface DeliveryRowRecord {
  delivery: string;
  rowKey: string;
  item: string;
  disclosure: string;
  partition: Partition;
  document: DeidPayloadRow;
}

export interface DeliveryHold {
  id: string;
  delivery: string;
  rowKey: string | null;
  incident: string | null;
  reason: string;
  actor: string;
  at: string;
}

export interface DiagnosisSubstitute {
  itemId: string;
  disclosureId: string;
  intent: string;
}

export interface Diagnosis {
  rootCause: "recipient_history" | "insufficient_evidence" | "shared_source";
  summary: string;
  partner: string | null;
  items: string[];
  leaked: { delivery: string | null; rowKey: string | null; clueId: string; quote: string }[];
  substitutes: DiagnosisSubstitute[];
  blockedDrafts: { itemId: string; disclosureId: string; blocks: { code: string; message: string; details?: unknown }[] }[];
  at: string;
}

export interface IncidentRecord {
  id: string;
  kind: IncidentKind;
  status: IncidentStatus;
  target: Record<string, unknown>;
  note: string;
  actor: string;
  at: string;
  diagnosis: Diagnosis | null;
  resolution: { status: "remediated" | "closed"; note: string; actor: string; at: string } | null;
}

export interface LedgerEntry {
  partner: string;
  delivery: string;
  rowKey: string;
  item: string;
  disclosure: string;
  clue: string;
  cluster: string;
  facet: string;
  weight: number;
  literal: string;
  at: string;
}

export interface PlanPolicy {
  seed: string;
  holdoutPercent: number;
  minPerIntent: number;
  comboLimit: number;
}

export interface PlanAssignmentInput {
  disclosureId: string;
  partition?: Partition;
}

export interface PlanRequest extends PlanPolicy {
  partner: string;
  assignments: PlanAssignmentInput[];
}

export function newId(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export function paginate<T>(values: readonly T[], limit: number, cursor: (value: T) => string) {
  const items = values.slice(0, limit);
  return { items, next: values.length > limit ? cursor(items.at(-1)!) : null };
}

export function readPartner(value: unknown): Omit<Partner, "status" | "suspensionReason" | "actor" | "createdAt"> {
  const data = fields(value, ["id", "name"], ["note"]);
  return {
    id: id(data.id, "合作方编号"),
    name: labelText(data.name, "合作方名称", 120),
    note: data.note === undefined ? "" : labelText(data.note, "合作方说明", 300),
  };
}

export function readClueInput(value: unknown, rawText: string, defaultRevision: number) {
  const data = fields(value, ["kind", "referent", "start", "end", "quote"],
    ["id", "revision", "cluster", "weight", "facets", "note"]);
  const kind = choice(data.kind, "线索类别", clueKinds);
  const referent = choice(data.referent, "线索指向", referents);
  const prepared = prepareText(rawText);
  const start = integer(data.start, "线索起点", 0, rawText.length);
  const end = integer(data.end, "线索终点", 0, rawText.length);
  const quote = string(data.quote, "线索原文", 400);
  if (rawText.slice(start, end) !== quote) {
    invalid("线索引用与来件原文不一致", { start, end });
  }
  const range = canonicalRange(prepared, { start, end });
  const canonicalQuote = rawText.slice(range.start, range.end);
  let cluster = "";
  if (data.cluster !== undefined) {
    cluster = string(data.cluster, "身份簇编号", 64);
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(cluster)) {
      invalid("身份簇编号须以小写字母或数字开头，仅含小写字母、数字、横线或下划线");
    }
  }
  const defaultWeight = kind === "quasi" ? 1 : 3;
  const weight = data.weight === undefined ? defaultWeight : integer(data.weight, "线索权重", 1, 5);
  const facets = data.facets === undefined ? [] : list(data.facets, "线索面", 0, 12).map((part) => {
    const facet = labelText(part, "线索面", 40);
    if (!/^[\p{L}\p{N}:_ -]+$/u.test(facet)) {
      invalid("线索面只能包含文字、数字、冒号、横线、下划线或空格");
    }
    return facet;
  });
  unique(facets, "线索面");
  const note = data.note === undefined ? "" : labelText(data.note, "线索说明", 500);
  const revision = data.revision === undefined ? defaultRevision : integer(data.revision, "来源修订号", 1);
  const clueId = data.id === undefined ? newId("clue") : id(data.id, "线索编号");
  return {
    id: clueId, revision, kind, referent, cluster, weight, facets,
    start: range.start, end: range.end, quote: canonicalQuote, note,
  };
}

function readMask(value: unknown): Mask {
  const data = fields(value, ["clueId", "granularity"], ["replacement"]);
  const granularity = choice(data.granularity, "遮盖粒度", granularities);
  let replacement: string | null = null;
  if (data.replacement !== undefined) {
    replacement = labelText(data.replacement, "替换文字", 80);
  }
  if (granularity === "general" && (!replacement || !replacement.trim())) {
    invalid("泛化遮盖必须给出替换通称");
  }
  return { clueId: id(data.clueId, "线索编号"), granularity, replacement };
}

export function readDisclosureInput(value: unknown): {
  id: string; itemId: string; sourceRevision?: number; text: string; note: string; masks: Mask[];
} {
  const data = fields(value, ["itemId", "text"], ["id", "sourceRevision", "note", "masks"]);
  const itemId = id(data.itemId, "来件编号");
  const text = prepareText(data.text).raw;
  const note = data.note === undefined ? "" : labelText(data.note, "披露稿说明", 300);
  const masks = data.masks === undefined ? [] : list(data.masks, "遮盖处理", 0, 24).map(readMask);
  unique(masks.map((mask) => mask.clueId), "同一披露稿中的线索");
  const sourceRevision = data.sourceRevision === undefined
    ? undefined
    : integer(data.sourceRevision, "来源修订号", 1);
  const idValue = data.id === undefined ? newId("d") : id(data.id, "披露稿编号");
  return { id: idValue, itemId, sourceRevision, text, note, masks };
}

export type ConfirmationInput =
  | { outcome: "confirmed"; version?: number; annotation: unknown; note: string; sameIntent?: boolean }
  | { outcome: "rejected"; version?: number; reason: "lost_intent" | "mask_failure" | "evidence_unverifiable" | "other"; note: string };

export function readConfirmationInput(value: unknown): ConfirmationInput {
  const data = fields(value, ["outcome"], ["version", "annotation", "note", "reason", "sameIntent"]);
  const outcome = choice(data.outcome, "复核结论", ["confirmed", "rejected"] as const);
  const version = data.version === undefined ? undefined : integer(data.version, "披露稿版本", 1);
  const note = data.note === undefined ? "" : labelText(data.note, "复核说明", 500);
  if (outcome === "rejected") {
    if (data.reason === undefined) {
      invalid("驳回复核须给出原因");
    }
    const reason = choice(data.reason, "驳回原因",
      ["lost_intent", "mask_failure", "evidence_unverifiable", "other"] as const);
    return { outcome, version, reason, note };
  }
  if (data.annotation === undefined) {
    invalid("确认复核须提交新文本上的意图标注");
  }
  if (typeof data.sameIntent !== "undefined" && typeof data.sameIntent !== "boolean") {
    invalid("同义保留标记须为布尔值");
  }
  return { outcome, version, annotation: data.annotation, note, sameIntent: data.sameIntent };
}

export function readPlanRequest(value: unknown, envelope = false): PlanRequest {
  const optional = ["seed", "holdoutPercent", "minPerIntent", "comboLimit"];
  const data = fields(value, ["partner", "assignments"],
    envelope ? [...optional, "id", "fingerprint", "incidentId", "reason"] : optional);
  const partner = id(data.partner, "合作方编号");
  const rawAssignments = list(data.assignments, "用稿选择", 1, 100);
  const assignments: PlanAssignmentInput[] = rawAssignments.map((part) => {
    const item = fields(part, ["disclosureId"], ["partition"]);
    return {
      disclosureId: id(item.disclosureId, "披露稿编号"),
      ...(item.partition === undefined ? {} : {
        partition: choice(item.partition, "分区", ["train", "holdout"] as const),
      }),
    };
  });
  unique(assignments.map((assignment) => assignment.disclosureId), "同一批中的披露稿");
  return {
    partner,
    assignments,
    seed: data.seed === undefined ? "deid-v1" : id(data.seed, "分组种子"),
    holdoutPercent: data.holdoutPercent === undefined
      ? 40 : integer(data.holdoutPercent, "留出比例", 10, 50),
    minPerIntent: data.minPerIntent === undefined
      ? 1 : integer(data.minPerIntent, "每侧每类最少覆盖", 0, 20),
    comboLimit: data.comboLimit === undefined
      ? 3 : integer(data.comboLimit, "组合识别阈值", 2, 8),
  };
}

export function readDeliveryCommand(value: unknown): {
  id: string; fingerprint: string; incidentId: string | null; reason: string; plan: PlanRequest;
} {
  const data = fields(value, ["id", "fingerprint"], ["incidentId", "reason", "partner", "assignments",
    "seed", "holdoutPercent", "minPerIntent", "comboLimit"]);
  const plan = readPlanRequest(value, true);
  const incidentId = data.incidentId === undefined ? null : id(data.incidentId, "事件编号");
  const reason = data.reason === undefined ? "" : labelText(data.reason, "续办理由", 300);
  return { id: id(data.id, "交付批次编号"), fingerprint: string(data.fingerprint, "预检摘要", 64), incidentId, reason, plan };
}

export function readIncidentInput(value: unknown): {
  id?: string; kind: IncidentKind; target: Record<string, unknown>; note: string;
} {
  const data = fields(value, ["kind", "target"], ["id", "note"]);
  const kind = choice(data.kind, "事件类型", incidentKinds);
  if (data.target === null || typeof data.target !== "object" || Array.isArray(data.target)) {
    invalid("事件目标须为 JSON 对象");
  }
  const note = data.note === undefined ? "" : labelText(data.note, "事件说明", 500);
  const idValue = data.id === undefined ? undefined : id(data.id, "事件编号");
  return { id: idValue, kind, target: data.target as Record<string, unknown>, note };
}

export function readHoldInput(value: unknown): {
  reason: string; scope: "delivery" | "rows"; rowKeys: string[];
} {
  const data = fields(value, ["reason"], ["scope", "rowKeys"]);
  const reason = labelText(data.reason, "停止理由", 500);
  let scope: "delivery" | "rows";
  if (data.scope === undefined) {
    scope = data.rowKeys === undefined ? "delivery" : "rows";
  } else {
    scope = choice(data.scope, "停止范围", ["delivery", "rows"] as const);
  }
  const rowKeys = data.rowKeys === undefined ? [] : list(data.rowKeys, "行编号", 1, 100)
    .map((part) => string(part, "交付行编号", 64));
  unique(rowKeys, "交付行编号");
  if (scope === "rows" && rowKeys.length === 0) {
    invalid("逐行停止须给出至少一个行编号");
  }
  return { reason, scope, rowKeys };
}

export function readPartnerStatus(value: unknown): { status: "active" | "suspended"; reason: string } {
  const data = fields(value, ["status"], ["reason"]);
  const status = choice(data.status, "合作方状态", ["active", "suspended"] as const);
  const reason = data.reason === undefined ? "" : labelText(data.reason, "状态变更理由", 300);
  return { status, reason };
}

export function readResolveInput(value: unknown): { status: "remediated" | "closed"; note: string } {
  const data = fields(value, ["status", "note"]);
  return {
    status: choice(data.status, "事件结论", ["remediated", "closed"] as const),
    note: labelText(data.note, "处理说明", 500),
  };
}

export function readSourceLinkInput(value: unknown): {
  left: string; right: string; reason: string; note: string;
} {
  const data = fields(value, ["left", "right"], ["reason", "note"]);
  const left = id(data.left, "来件编号");
  const right = id(data.right, "来件编号");
  if (left === right) {
    invalid("同源链接须连接两笔不同来件");
  }
  const reason = data.reason === undefined
    ? "discovered" : choice(data.reason, "同源依据", ["family", "declared", "discovered"] as const);
  const note = data.note === undefined ? "" : labelText(data.note, "同源说明", 300);
  return { left, right, reason, note };
}
