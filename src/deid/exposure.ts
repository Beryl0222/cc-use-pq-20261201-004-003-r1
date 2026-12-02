import { compare, fingerprint } from "../input.js";
import { prepareText } from "../language/text.js";
import { duplicateLinks, type Form } from "../language/variants.js";
import type { Partition } from "../publication/split.js";
import type {
  Clue, ClusterView, CoverageRow, PlanPolicy,
} from "./model.js";

export const ENGINE_VERSION = "deid-exposure-v1";
export const DEFAULT_COMBO_LIMIT = 3;

/**
 * 一条在某段交付字面中实际可读的线索。风险核定只认真正出现在交付文本里的
 * 线索字面；被泛化或删除的线索不产生新的身份面。
 */
export interface Occurrence {
  clueId: string;
  itemId: string;
  cluster: string;
  weight: number;
  facets: string[];
  literal: string;
  origin: "history" | "batch";
  delivery?: string;
  rowKey?: string;
  disclosureId?: string;
}

export interface ExposureBlock {
  code: "cumulative_exposure";
  message: string;
  details: ClusterView & { batchClueIds: string[] };
}

export interface DraftCheck {
  usable: boolean;
  blocks: ExposureBlock[];
  occurrences: Occurrence[];
  clusters: ClusterView[];
}

function clusterKey(clue: Clue): string {
  // 馆员未把线索挂到合成身份簇时，直接标识符各自成簇，仍按权重独立拦截。
  return clue.cluster || `single:${clue.id}`;
}

/** 扫描一段披露文本，返回其中仍然可读的身份线索（含指向访客或被挂到访客簇的实体线索）。 */
export function visibleOccurrences(
  text: string,
  clues: readonly Clue[],
  origin: Occurrence["origin"],
  meta: { delivery?: string; rowKey?: string; disclosureId?: string } = {},
): Occurrence[] {
  const result: Occurrence[] = [];
  for (const clue of clues) {
    if (clue.status !== "active") {
      continue;
    }
    const personReferent = clue.referent === "visitor" || clue.referent === "relayed_visitor";
    // 指向场馆/展品/正式团体且未被馆员挂到访客身份簇的线索属于公共实体，
    // 不作为访客再识别信号；一旦挂簇，说明馆员判断它在合用中指向同一访客。
    if (!personReferent && !clue.cluster) {
      continue;
    }
    if (!text.includes(clue.quote)) {
      continue;
    }
    result.push({
      clueId: clue.id,
      itemId: clue.itemId,
      cluster: clusterKey(clue),
      weight: clue.weight,
      facets: clue.facets,
      literal: clue.quote,
      origin,
      ...meta,
    });
  }
  return result;
}

/** 按身份簇累计去重后的线索权重与面，给出可解释的暴露报告。 */
export function aggregateClusters(occurrences: readonly Occurrence[], limit: number): ClusterView[] {
  const clusters = new Map<string, Map<string, Occurrence>>();
  for (const occurrence of occurrences) {
    let members = clusters.get(occurrence.cluster);
    if (!members) {
      members = new Map();
      clusters.set(occurrence.cluster, members);
    }
    // 同一线索在历史多份稿中重复出现只计一次事实。
    if (!members.has(occurrence.clueId)) {
      members.set(occurrence.clueId, occurrence);
    }
  }
  return [...clusters.entries()].map(([cluster, members]) => {
    const list = [...members.values()];
    const score = list.reduce((sum, item) => sum + item.weight, 0);
    const facets = [...new Set(list.flatMap((item) => item.facets))].sort(compare);
    const literals = [...new Set(list.map((item) => item.literal))].sort(compare);
    const batchClueIds = [...new Set(list.filter((item) => item.origin === "batch").map((item) => item.clueId))].sort(compare);
    return {
      cluster,
      score,
      limit,
      exposed: score >= limit,
      clueIds: list.map((item) => item.clueId).sort(compare),
      literals,
      facets,
      batchClueIds,
    };
  }).sort((left, right) => compare(left.cluster, right.cluster));
}

/**
 * 评估某一份候选稿在给定上下文中是否可用。context 通常是该合作方全部历史交付
 * 加上同批其他用稿的可见线索；候选稿自身新增的线索与上下文合并后再判定。
 * 只有候选稿自身确实向越阈身份簇贡献了线索时，才把阻断记在该稿名下。
 */
export function evaluateDraft(
  text: string,
  clues: readonly Clue[],
  context: readonly Occurrence[],
  limit: number,
  meta: { disclosureId?: string } = {},
): DraftCheck {
  const mine = visibleOccurrences(text, clues, "batch", { disclosureId: meta.disclosureId });
  const mineIds = new Set(mine.map((item) => item.clueId));
  const clusters = aggregateClusters([...context, ...mine], limit);
  const blocks = clusters
    .filter((view) => view.exposed && view.clueIds.some((clueId) => mineIds.has(clueId)))
    .map((view) => {
      const own = [...new Set(mine.filter((item) => item.cluster === view.cluster).map((item) => item.clueId))]
        .sort(compare);
      return {
        code: "cumulative_exposure" as const,
        message: `合作方累计可见线索在身份簇 ${view.cluster} 上达到组合识别阈值（${view.score}/${view.limit}）`,
        details: { ...view, batchClueIds: own },
      };
    });
  return { usable: blocks.length === 0, blocks, occurrences: mine, clusters };
}

export class UnionFind {
  private readonly parent = new Map<string, string>();

  constructor(ids: readonly string[] = []) {
    for (const id of ids) {
      this.parent.set(id, id);
    }
  }

  add(id: string): void {
    if (!this.parent.has(id)) {
      this.parent.set(id, id);
    }
  }

  root(id: string): string {
    let current = id;
    while (this.parent.get(current) !== current) {
      current = this.parent.get(current)!;
    }
    let next = id;
    while (next !== current) {
      const parent = this.parent.get(next)!;
      this.parent.set(next, current);
      next = parent;
    }
    return current;
  }

  join(left: string, right: string): void {
    this.add(left);
    this.add(right);
    const a = this.root(left);
    const b = this.root(right);
    if (a === b) {
      return;
    }
    if (compare(a, b) < 0) {
      this.parent.set(b, a);
    } else {
      this.parent.set(a, b);
    }
  }
}

export interface LineageForm extends Form {
  family: string;
}

export interface LineageEdge {
  left: string;
  right: string;
  reason: "family" | "link" | "canonical" | "near";
}

/**
 * 计算来件同源谱系：显式 family、馆方登记的同源链接、规整文本相同与近重信号
 * 都会把来件并入同一谱系。保守地多连，保证同源稿不会被当作独立样本拆开。
 */
export function buildLineage(
  forms: readonly LineageForm[],
  links: readonly { left: string; right: string; reason?: string }[],
): { roots: Map<string, string>; edges: LineageEdge[] } {
  const uf = new UnionFind(forms.map((form) => form.itemId));
  const edges: LineageEdge[] = [];
  const families = new Map<string, string>();
  for (const form of [...forms].sort((a, b) => compare(a.itemId, b.itemId))) {
    const first = families.get(form.family);
    if (first) {
      edges.push({ left: first, right: form.itemId, reason: "family" });
      uf.join(first, form.itemId);
    } else {
      families.set(form.family, form.itemId);
    }
  }
  for (const link of links) {
    uf.add(link.left);
    uf.add(link.right);
    edges.push({ left: link.left, right: link.right, reason: "link" });
    uf.join(link.left, link.right);
  }
  for (const duplicate of duplicateLinks(forms)) {
    const reason = duplicate.signal.kind === "canonical" ? "canonical" : "near";
    edges.push({ left: duplicate.left.itemId, right: duplicate.right.itemId, reason });
    uf.join(duplicate.left.itemId, duplicate.right.itemId);
  }
  const roots = new Map<string, string>();
  for (const form of forms) {
    roots.set(form.itemId, uf.root(form.itemId));
  }
  return { roots, edges };
}

export function normalizedKey(text: string): string {
  return prepareText(text).tokens.join("");
}

export interface BucketAssignment {
  key: string;
  disclosureId: string;
  itemId: string;
  intent: string;
  textKey: string;
  explicit?: Partition;
}

export interface SplitBucket {
  key: string;
  assignmentIndexes: number[];
  partitions: Partition[];
  forcedTrain: boolean;
  counts: Map<string, number>;
}

export interface SplitResult {
  partitionByDisclosure: Map<string, Partition>;
  buckets: SplitBucket[];
  blocks: { code: string; message: string; details?: unknown }[];
  coverage: CoverageRow[];
  deficient: string[];
}

function objective(counts: readonly number[], totals: readonly number[], policy: PlanPolicy): number {
  let deficit = 0;
  let deviation = 0;
  let holdout = 0;
  let all = 0;
  for (const [index, total] of totals.entries()) {
    const held = counts[index]!;
    holdout += held;
    all += total;
    deficit += Math.max(0, policy.minPerIntent - held) + Math.max(0, policy.minPerIntent - total + held);
    deviation += Math.abs(100 * held - policy.holdoutPercent * total) / Math.max(1, total);
  }
  const totalDeviation = Math.abs(100 * holdout - policy.holdoutPercent * all) / Math.max(1, all);
  return deficit * 1000 + deviation + totalDeviation;
}

/**
 * 把一批用稿按“同源谱系 + 同面文本”结成不可拆分的桶，再分配 train/holdout。
 * 合作方历史上已领过的来源谱系强制留在 train，不能借新字面恢复独立核验资格。
 */
export function allocateDeid(
  assignments: readonly BucketAssignment[],
  rootOfItem: ReadonlyMap<string, string>,
  historyItems: ReadonlySet<string>,
  policy: PlanPolicy,
  intentIds: readonly string[],
): SplitResult {
  const blocks: SplitResult["blocks"] = [];
  const uf = new UnionFind(assignments.map((assignment) => assignment.key));
  assignments.forEach((assignment) => {
    const root = rootOfItem.get(assignment.itemId) ?? `item:${assignment.itemId}`;
    uf.add(`lineage:${root}`);
    uf.join(assignment.key, `lineage:${root}`);
    uf.add(`surface:${assignment.textKey}`);
    uf.join(assignment.key, `surface:${assignment.textKey}`);
  });
  const bucketMap = new Map<string, SplitBucket>();
  assignments.forEach((assignment, index) => {
    const bucketKey = uf.root(assignment.key);
    let bucket = bucketMap.get(bucketKey);
    if (!bucket) {
      bucket = {
        key: bucketKey,
        assignmentIndexes: [],
        partitions: [],
        forcedTrain: false,
        counts: new Map(),
      };
      bucketMap.set(bucketKey, bucket);
    }
    bucket.assignmentIndexes.push(index);
    if (assignment.explicit) {
      bucket.partitions.push(assignment.explicit);
    }
    if (historyItems.has(assignment.itemId)
      || bucket.assignmentIndexes.some((other) => historyItems.has(assignments[other]!.itemId))) {
      bucket.forcedTrain = true;
    }
    bucket.counts.set(assignment.intent, (bucket.counts.get(assignment.intent) ?? 0) + 1);
  });

  const buckets = [...bucketMap.values()].sort((a, b) => compare(a.key, b.key));
  const partitionByDisclosure = new Map<string, Partition>();
  const fixedHoldout = new Set<string>();

  for (const bucket of buckets) {
    const ids = bucket.assignmentIndexes.map((index) => assignments[index]!.disclosureId);
    const explicit = [...new Set(bucket.partitions)];
    if (explicit.length > 1) {
      blocks.push({
        code: "split_conflict",
        message: "同一来源谱系或相同字面的披露稿被指定到不同分区",
        details: { bucket: bucket.key, disclosureIds: ids, partitions: explicit },
      });
      continue;
    }
    if (explicit[0] === "holdout" && bucket.forcedTrain) {
      blocks.push({
        code: "history_lineage",
        message: "该来源已由本合作方在既往批次领取，不能作为新的独立核验样本",
        details: { bucket: bucket.key, disclosureIds: ids },
      });
      continue;
    }
    const partition: Partition | null = explicit[0] ?? (bucket.forcedTrain ? "train" : null);
    if (partition) {
      for (const index of bucket.assignmentIndexes) {
        partitionByDisclosure.set(assignments[index]!.disclosureId, partition);
      }
      if (partition === "holdout") {
        fixedHoldout.add(bucket.key);
      }
    }
  }

  const countsOf = (bucket: SplitBucket) => intentIds.map((intent) => bucket.counts.get(intent) ?? 0);
  const totals = intentIds.map((intent) =>
    buckets.reduce((sum, bucket) => sum + (bucket.counts.get(intent) ?? 0), 0));
  const current = intentIds.map((_, intentIndex) =>
    buckets.filter((bucket) => fixedHoldout.has(bucket.key))
      .reduce((sum, bucket) => sum + (bucket.counts.get(intentIds[intentIndex]!) ?? 0), 0));

  // 对未显式指定且未被历史强制的桶做确定性贪心分配。
  const free = buckets.filter((bucket) =>
    !bucket.partitions.length && !bucket.forcedTrain
    && !partitionByDisclosure.has(assignments[bucket.assignmentIndexes[0]!]!.disclosureId));
  const ordered = [...free].sort((a, b) =>
    compare(fingerprint([policy.seed, a.key]), fingerprint([policy.seed, b.key])));
  for (const bucket of ordered) {
    const bucketCounts = countsOf(bucket);
    const next = current.map((value, index) => value + bucketCounts[index]!);
    if (objective(next, totals, policy) < objective(current, totals, policy)) {
      bucket.assignmentIndexes.forEach((index) => {
        partitionByDisclosure.set(assignments[index]!.disclosureId, "holdout");
      });
      bucketCounts.forEach((count, index) => {
        current[index]! += count;
      });
    } else {
      bucket.assignmentIndexes.forEach((index) => {
        partitionByDisclosure.set(assignments[index]!.disclosureId, "train");
      });
    }
  }

  const coverage: CoverageRow[] = intentIds.map((intent) => {
    const trainBuckets = buckets.filter((bucket) =>
      bucket.counts.has(intent)
      && bucket.assignmentIndexes.some((index) =>
        partitionByDisclosure.get(assignments[index]!.disclosureId) === "train"));
    const holdoutBuckets = buckets.filter((bucket) =>
      bucket.counts.has(intent)
      && bucket.assignmentIndexes.some((index) =>
        partitionByDisclosure.get(assignments[index]!.disclosureId) === "holdout"));
    const trainRows = buckets.filter((bucket) =>
      bucket.assignmentIndexes.some((index) =>
        assignments[index]!.intent === intent
        && partitionByDisclosure.get(assignments[index]!.disclosureId) === "train")
    ).reduce((sum, bucket) =>
      sum + bucket.assignmentIndexes.filter((index) => assignments[index]!.intent === intent).length, 0);
    const holdoutRows = buckets.filter((bucket) =>
      bucket.assignmentIndexes.some((index) =>
        assignments[index]!.intent === intent
        && partitionByDisclosure.get(assignments[index]!.disclosureId) === "holdout")
    ).reduce((sum, bucket) =>
      sum + bucket.assignmentIndexes.filter((index) => assignments[index]!.intent === intent).length, 0);
    return {
      intent,
      rows: { train: trainRows, holdout: holdoutRows },
      components: { train: trainBuckets.length, holdout: holdoutBuckets.length },
    };
  });
  const deficient = coverage
    .filter((row) => row.rows.train + row.rows.holdout > 0
      && Math.min(row.components.train, row.components.holdout) < policy.minPerIntent)
    .map((row) => row.intent);
  return { partitionByDisclosure, buckets, blocks, coverage, deficient };
}

/** 同面文本分组：字面相同的不同来源稿必须并组；意图不一致时为冲突。 */
export function surfaceGroups(
  chosen: readonly { disclosureId: string; itemId: string; intent: string; textKey: string }[],
): { key: string; disclosureIds: string[]; itemIds: string[]; intents: string[]; representative: string; conflicting: boolean }[] {
  const groups = new Map<string, { disclosureId: string; itemId: string; intent: string; textKey: string }[]>();
  for (const assignment of chosen) {
    const list = groups.get(assignment.textKey) ?? [];
    list.push(assignment);
    groups.set(assignment.textKey, list);
  }
  return [...groups.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([key, list]) => {
      const sorted = [...list].sort((a, b) => compare(a.disclosureId, b.disclosureId));
      const intents = [...new Set(list.map((item) => item.intent))].sort(compare);
      return {
        key,
        disclosureIds: sorted.map((item) => item.disclosureId),
        itemIds: [...new Set(sorted.map((item) => item.itemId))].sort(compare),
        intents,
        representative: sorted[0]!.disclosureId,
        conflicting: intents.length > 1,
      };
    })
    .sort((a, b) => compare(a.key, b.key));
}
