import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { deidSession, planBody, spanOf, type DeidSession } from "./deid-kit.js";
import type { PlanResult } from "../src/deid/service.js";
import { aggregateClusters, allocateDeid, normalizedKey, surfaceGroups } from "../src/deid/exposure.js";

async function partner(client: DeidSession, id: string, name: string, who: "publisher" = "publisher") {
  return client.post(`/v1/partners`, { id, name, note: "本地合成合作方" }, who, 201);
}

/**
 * 题面主线：林老师、周末唯一一团、某校简称三条单看都不确认身份的线索，
 * 在同一合作方先后领到的三份资料里累计到阈值；同一来件的两种稿只剩安全稿可用，
 * 换稿后续办，且不同合作方的累计账本互不影响。
 */
test("跨批次累计线索拦截、双稿取舍、替补续办与合作方隔离", async (t) => {
  const client = await deidSession();
  t.after(client.dispose);
  await client.setupTaxonomy();
  await partner(client, "co-a", "合作方甲");
  await partner(client, "co-b", "合作方乙");

  // 三笔合成来信，各自带一条同属合成身份簇 party-lin 的弱线索。
  await client.agreeSource("lin-1", "林老师问：这周末团体预约还能改时间吗？", "reschedule", [
    { quote: "还能改时间吗" },
  ]);
  await client.addClue("lin-1", {
    id: "c-lin", kind: "quasi", referent: "visitor", cluster: "party-lin", weight: 1,
    facets: ["称谓:林老师"], start: 0, end: 3, quote: "林老师",
    note:  "姓氏加老师称谓，单看不能确认具体访客",
  });
  await client.confirmedDraft("d-lin-keep", "lin-1",
    "林老师询问团体预约能不能改时间？", "reschedule", [{ quote: "能不能改时间" }],
    [{ clueId: "c-lin", granularity: "exact" }]);

  await client.agreeSource("lin-2", "周六唯一一团的观众来电，想确认改预约的流程。", "reschedule", [
    { quote: "改预约" },
  ]);
  await client.addClue("lin-2", {
    id: "c-slot", kind: "quasi", referent: "visitor", cluster: "party-lin", weight: 1,
    facets: ["时段:周六", "唯一性:唯一团"], start: 0, end: 6, quote: "周六唯一一团",
    note: "周末唯一一团是稀有时间+团体事实，需与其他线索合用",
  });
  await client.confirmedDraft("d-slot-keep", "lin-2",
    "周六唯一一团的观众问能不能改预约？", "reschedule", [{ quote: "能不能改预约" }],
    [{ clueId: "c-slot", granularity: "exact" }]);

  await client.agreeSource("lin-3", "实验三小的老师来信，问团体预约可以改到下周吗。", "reschedule", [
    { quote: "可以改到下周" },
  ]);
  await client.addClue("lin-3", {
    id: "c-school", kind: "quasi", referent: "organization", cluster: "party-lin", weight: 1,
    facets: ["单位:实验三小"], start: 0, end: 4, quote: "实验三小",
    note: "学校简称字面指向正式团体，但馆员判定它与其余线索合用指向同一访客",
  });
  await client.confirmedDraft("d-school-exact", "lin-3",
    "实验三小的老师问团体预约能改到下周吗？", "reschedule", [{ quote: "能改到下周" }],
    [{ clueId: "c-school", granularity: "exact" }]);
  await client.confirmedDraft("d-school-safe", "lin-3",
    "一所学校的团体问预约能改到下周吗？", "reschedule", [{ quote: "预约能改到下周" }],
    [{ clueId: "c-school", granularity: "removed" }], "reviewer2");

  // 第一批：只有林老师一条弱线索，阈值 3，可办。
  const plan1 = await client.plan(planBody("co-a", [
    { disclosureId: "d-lin-keep", partition: "train" },
  ], { minPerIntent: 0 }));
  assert.equal(plan1.ready, true, JSON.stringify(plan1.blocks));
  const batch1 = await client.issue({
    id: "batch-a1", fingerprint: plan1.fingerprint,
    ...planBody("co-a", [{ disclosureId: "d-lin-keep", partition: "train" }], { minPerIntent: 0 }),
  });
  assert.equal((batch1 as { id: string }).id, "batch-a1");
  const file1 = await client.rows("/v1/deliveries/batch-a1/rows?partition=train", "coA");
  assert.equal(file1.status, 200);
  assert.deepEqual(file1.rows.map((row) => row.rowId), ["r1"]);
  assert.match(file1.text, /林老师/);
  for (const row of file1.rows) {
    assert.deepEqual(Object.keys(row).sort(), ["intent", "partition", "rowId", "spans", "text"]);
    assert.ok(!("itemId" in row) && !("family" in row) && !("batch" in row) && !("group" in row));
    for (const span of row.spans) {
      assert.equal(row.text.slice(span.start, span.end), span.quote);
    }
  }

  // 第二批：累计 c-lin(1)+c-slot(1)=2，仍可办。
  const plan2 = await client.plan(planBody("co-a", [
    { disclosureId: "d-slot-keep", partition: "train" },
  ], { minPerIntent: 0 }));
  assert.equal(plan2.ready, true, JSON.stringify(plan2.blocks));
  await client.issue({
    id: "batch-a2", fingerprint: plan2.fingerprint,
    ...planBody("co-a", [{ disclosureId: "d-slot-keep", partition: "train" }], { minPerIntent: 0 }),
  });

  // 第三批选了仍保留学校简称的稿：累计 3 达到阈值，预检拦截并给出归因。
  const blockedPlan = await client.plan(planBody("co-a", [
    { disclosureId: "d-school-exact", partition: "train" },
  ], { minPerIntent: 0 }));
  assert.equal(blockedPlan.ready, false);
  const exposureBlock = blockedPlan.blocks.find((block) => block.code === "cumulative_exposure");
  assert.ok(exposureBlock, JSON.stringify(blockedPlan.blocks));
  const details = exposureBlock!.details as { cluster: string; score: number; limit: number; clueIds: string[] };
  assert.equal(details.cluster, "party-lin");
  assert.equal(details.score, 3);
  assert.equal(details.limit, 3);
  assert.deepEqual(details.clueIds.sort(), ["c-lin", "c-school", "c-slot"]);
  // 同来件的两种稿在矩阵里只剩安全稿可用。
  const options = blockedPlan.draftOptions.filter((option) => option.itemId === "lin-3");
  const exactOption = options.find((option) => option.disclosureId === "d-school-exact")!;
  const safeOption = options.find((option) => option.disclosureId === "d-school-safe")!;
  assert.equal(exactOption.usable, false);
  assert.ok(exactOption.blocks.some((block) => block.code === "cumulative_exposure"));
  assert.equal(safeOption.usable, true);
  assert.deepEqual(safeOption.blocks, []);

  // 用被拦截的预检指纹正式发行必须被拒。
  await client.reject("/v1/partner-deliveries", {
    id: "batch-a3-bad", fingerprint: blockedPlan.fingerprint,
    ...planBody("co-a", [{ disclosureId: "d-school-exact", partition: "train" }], { minPerIntent: 0 }),
  }, 409, "delivery_blocked", "publisher");

  // 改用安全稿重新预检并续办。
  const safePlan = await client.plan(planBody("co-a", [
    { disclosureId: "d-school-safe", partition: "train" },
  ], { minPerIntent: 0 }));
  assert.equal(safePlan.ready, true, JSON.stringify(safePlan.blocks));
  await client.issue({
    id: "batch-a3", fingerprint: safePlan.fingerprint,
    ...planBody("co-a", [{ disclosureId: "d-school-safe", partition: "train" }], { minPerIntent: 0 }),
  });
  const file3 = await client.rows("/v1/deliveries/batch-a3/rows?partition=train", "coA");
  assert.equal(file3.rows[0]?.text, "一所学校的团体问预约能改到下周吗？");
  assert.ok(!file3.text.includes("实验三小"));

  // 甲的累计暴露报告：旧稿里的两条弱线索仍在账本中，安全稿不新增。
  const exposureA = await client.get<PlanResult["exposure"] & { occurrenceCount: number }>(
    "/v1/partners/co-a/exposure", "publisher");
  const clusterA = exposureA.clusters.find((cluster) => cluster.cluster === "party-lin")!;
  assert.equal(clusterA.score, 2);
  assert.equal(clusterA.exposed, false);
  assert.deepEqual(clusterA.clueIds.sort(), ["c-lin", "c-slot"]);

  // 乙没有任何历史，同样的学校稿对乙单独可用——合作方账本彼此隔离。
  const planB = await client.plan(planBody("co-b", [
    { disclosureId: "d-school-exact", partition: "train" },
  ], { minPerIntent: 0 }));
  assert.equal(planB.ready, true, JSON.stringify(planB.blocks));
  await client.issue({
    id: "batch-b1", fingerprint: planB.fingerprint,
    ...planBody("co-b", [{ disclosureId: "d-school-exact", partition: "train" }], { minPerIntent: 0 }),
  });
  const fileB = await client.rows("/v1/deliveries/batch-b1/rows?partition=train", "coB");
  assert.ok(fileB.text.includes("实验三小"));

  // 合作方凭据只能读自己的交付；读者角色可读脱敏视图但拿不到内部审计。
  const forbidden = await client.getError("/v1/deliveries/batch-b1", "coA");
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.error, "forbidden");
  const ownView = await client.get<Record<string, unknown>>("/v1/deliveries/batch-a1", "coA");
  assert.equal(ownView.partner, "co-a");
  assert.ok(!("manifest" in ownView) && !("holds" in ownView));
  const staffView = await client.get<Record<string, unknown>>("/v1/deliveries/batch-a1", "publisher");
  assert.ok("manifest" in staffView && "holds" in staffView);

  // 角色边界：编辑不能发行，合作方不能建稿，审阅人不能建合作方。
  await client.reject("/v1/partner-deliveries", { id: "x", fingerprint: "a".repeat(64), ...planBody("co-a", [{ disclosureId: "d-lin-keep" }]) },
    403, "forbidden", "editor");
  await client.reject("/v1/disclosures", { itemId: "lin-1", text: "x", masks: [] }, 403, "forbidden", "coA");
  await client.reject("/v1/partners", { id: "co-z", name: "z" }, 403, "forbidden", "reviewer");
});

test("学校名与唯一时段在同批合用即越阈，粒度声明与线索跨度逐项校验", async (t) => {
  const client = await deidSession();
  t.after(client.dispose);
  await client.setupTaxonomy();
  await partner(client, "co-c", "合作方丙");

  await client.agreeSource("pair-a", "实验三小的团体问能改预约吗？", "reschedule", [{ quote: "能改预约" }]);
  await client.addClue("pair-a", {
    id: "c-pa", kind: "name", referent: "organization", cluster: "pair-party", weight: 2,
    start: 0, end: 4, quote: "实验三小", note: "学校简称",
  });
  await client.confirmedDraft("d-pa", "pair-a", "实验三小的团体问能改预约吗？", "reschedule",
    [{ quote: "能改预约" }], [{ clueId: "c-pa", granularity: "exact" }]);

  await client.agreeSource("pair-b", "本周日上午十点那场只有我们一个团，能改预约吗？", "reschedule",
    [{ quote: "能改预约" }]);
  await client.addClue("pair-b", {
    id: "c-pb", referent: "visitor", cluster: "pair-party", weight: 2,
    ...spanOf("本周日上午十点那场只有我们一个团，能改预约吗？", "本周日上午十点那场"),
    kind: "quasi", note: "唯一到访时段",
  });
  await client.confirmedDraft("d-pb", "pair-b", "本周日上午十点那场的团问能改预约吗？", "reschedule",
    [{ quote: "能改预约" }], [{ clueId: "c-pb", granularity: "exact" }], "reviewer2");

  const joint = await client.plan(planBody("co-c", [
    { disclosureId: "d-pa", partition: "train" },
    { disclosureId: "d-pb", partition: "train" },
  ], { minPerIntent: 0 }));
  assert.equal(joint.ready, false);
  assert.ok(joint.blocks.some((block) => block.code === "cumulative_exposure"),
    JSON.stringify(joint.blocks));
  const clusterBlock = joint.blocks.find((block) => block.code === "cumulative_exposure")!;
  assert.equal((clusterBlock.details as { score: number }).score, 4);
  await client.reject("/v1/partner-deliveries", {
    id: "batch-c-bad", fingerprint: joint.fingerprint,
    ...planBody("co-c", [
      { disclosureId: "d-pa", partition: "train" },
      { disclosureId: "d-pb", partition: "train" },
    ], { minPerIntent: 0 }),
  }, 409, "delivery_blocked");

  await client.confirmedDraft("d-pa-safe", "pair-a", "一个学校团体问能改预约吗？", "reschedule",
    [{ quote: "能改预约" }], [{ clueId: "c-pa", granularity: "removed" }]);
  await client.confirmedDraft("d-pb-safe", "pair-b", "一个周末时段的团体问能改预约吗？", "reschedule",
    [{ quote: "能改预约" }], [{ clueId: "c-pb", granularity: "removed" }], "reviewer2");
  const safe = await client.plan(planBody("co-c", [
    { disclosureId: "d-pa-safe", partition: "train" },
    { disclosureId: "d-pb-safe", partition: "train" },
  ], { minPerIntent: 0 }));
  assert.equal(safe.ready, true, JSON.stringify(safe.blocks));
  await client.issue({
    id: "batch-c-safe", fingerprint: safe.fingerprint,
    ...planBody("co-c", [
      { disclosureId: "d-pa-safe", partition: "train" },
      { disclosureId: "d-pb-safe", partition: "train" },
    ], { minPerIntent: 0 }),
  });
  const file = await client.rows("/v1/deliveries/batch-c-safe/rows?partition=train", "coC");
  assert.equal(file.rows.length, 2);
  assert.ok(!file.text.includes("实验三小") && !file.text.includes("本周日上午十点"));

  // 线索跨度与原文不一致：422。
  await client.reject("/v1/questions/pair-a/clues", {
    kind: "quasi", referent: "visitor", start: 0, end: 2, quote: "实验三",
  }, 422, "invalid_input", "editor");
  // 声明 exact 但新稿不含线索原文：422。
  await client.reject("/v1/disclosures", {
    id: "d-bad-mask", itemId: "pair-a", text: "完全不同的改写文字",
    masks: [{ clueId: "c-pa", granularity: "exact" }],
  }, 422, "invalid_disclosure", "editor");
  // general 不给替换通称：422。
  await client.reject("/v1/disclosures", {
    id: "d-bad-general", itemId: "pair-a", text: "一个团体问能改预约吗",
    masks: [{ clueId: "c-pa", granularity: "general" }],
  }, 422, "invalid_input", "editor");
  // 不存在的合作方计划：404。
  await client.getError("/v1/partners/nope/exposure", "publisher").then((view) => {
    assert.equal(view.status, 404);
    assert.equal(view.error, "not_found");
  });
});

test("周日事实依赖班级活动时不能沿用旧证据；过度抹除的稿子由复核驳回", async (t) => {
  const client = await deidSession();
  t.after(client.dispose);
  await client.setupTaxonomy();
  await partner(client, "co-d", "合作方丁");

  const original = "周日我们班有春游活动，我只能跟这个团进公共区，能把预约改到下周吗？";
  await client.agreeSource("sun", original, "reschedule", [
    { quote: "周日", kind: "qualifier" },
    { quote: "能把预约改到下周" },
  ]);
  await client.addClue("sun", {
    id: "c-sunday", kind: "quasi", referent: "visitor", cluster: "sun-party", weight: 1,
    start: 0, end: 2, quote: "周日", note: "周日时段",
  });
  await client.addClue("sun", {
    id: "c-activity", kind: "quasi", referent: "visitor", cluster: "sun-party", weight: 2,
    start: 2, end: 10, quote: "我们班有春游活动", note: "周日事实原先由班级活动支撑",
  });

  // 安全稿：保留“团体”通称与改约目标，去掉周日与班级活动。
  const genericText = "我只能跟团体进公共区，能改预约吗？";
  await client.confirmedDraft("d-sun-generic", "sun", genericText, "reschedule",
    [{ quote: "能改预约吗" }],
    [
      { clueId: "c-sunday", granularity: "removed" },
      { clueId: "c-activity", granularity: "removed" },
    ]);

  const basis = await client.get<{
    evidenceProjection: { source: { quote: string }; intact: boolean; range: unknown }[];
  }>("/v1/disclosures/d-sun-generic/basis", "reviewer");
  const sundayProjection = basis.evidenceProjection.find((item) => item.source.quote === "周日")!;
  assert.equal(sundayProjection.intact, false, "去掉活动线索后，旧周日证据不能投影到新稿");
  const requestedProjection = basis.evidenceProjection.find((item) =>
    item.source.quote === "能把预约改到下周")!;
  assert.equal(requestedProjection.intact, false);

  // 复核标注必须落在新文本上：拿旧原文片段冒充新证据被拒。
  await client.draft({ id: "d-sun-fake-span", itemId: "sun", text: genericText, masks: [] });
  await client.reject("/v1/disclosures/d-sun-fake-span/confirmations", {
    outcome: "confirmed",
    note: "试图沿用旧跨度",
    annotation: {
      outcome: "include", intent: "reschedule",
      spans: [{ kind: "qualifier", start: 0, end: 2, quote: "周日" }],
    },
  }, 422, "invalid_input", "reviewer");

  // 过度抹除稿：团体与范围都没了，复核人驳回，不得进入覆盖。
  await client.draft({ id: "d-overmasked", itemId: "sun", text: "能改吗？", masks: [] });
  await client.confirm("d-overmasked", {
    outcome: "rejected", reason: "lost_intent",
    note: "一口气抹掉团体和活动范围后，改约证据无从判断",
  }, "reviewer2", 201);
  const overPlan = await client.plan(planBody("co-d", [
    { disclosureId: "d-overmasked", partition: "train" },
  ], { minPerIntent: 0 }));
  assert.equal(overPlan.ready, false);
  assert.ok(overPlan.blocks.some((block) => block.code === "disclosure_unconfirmed"));

  // 保留周日的另一种已复核稿：周日字面在新文本中重新取得证据，不沿用旧依据。
  const keepSundayText = "周日我只能跟团体进公共区，能改预约吗？";
  await client.confirmedDraft("d-sun-keep", "sun", keepSundayText, "reschedule",
    [{ quote: "周日", kind: "qualifier" }, { quote: "能改预约吗" }],
    [
      { clueId: "c-sunday", granularity: "exact" },
      { clueId: "c-activity", granularity: "removed" },
    ], "reviewer2");
  const keepBasis = await client.get<{
    evidenceProjection: { source: { quote: string }; intact: boolean }[];
  }>("/v1/disclosures/d-sun-keep/basis", "reviewer");
  assert.equal(keepBasis.evidenceProjection.find((item) => item.source.quote === "周日")?.intact, true);

  const plan = await client.plan(planBody("co-d", [
    { disclosureId: "d-sun-generic", partition: "train" },
  ], { minPerIntent: 0 }));
  assert.equal(plan.ready, true, JSON.stringify(plan.blocks));
  await client.issue({
    id: "batch-d1", fingerprint: plan.fingerprint,
    ...planBody("co-d", [{ disclosureId: "d-sun-generic", partition: "train" }], { minPerIntent: 0 }),
  });
  const file = await client.rows("/v1/deliveries/batch-d1/rows?partition=train", "coD");
  assert.equal(file.rows[0]?.text, genericText);
  assert.ok(file.rows[0]?.spans.some((span) => span.quote === "能改预约吗"));
  assert.ok(!file.text.includes("周日") && !file.text.includes("春游"));
});

test("同源不同稿不能分进训练与核验；已领来源的新字面不能恢复独立资格；换稿可丢覆盖", async (t) => {
  const client = await deidSession();
  t.after(client.dispose);
  await client.setupTaxonomy();
  await partner(client, "co-e", "合作方戊");
  await partner(client, "co-e2", "合作方戊补");

  await client.agreeSource("split-src", "我们这个团体的预约能改时间吗？", "reschedule",
    [{ quote: "能改时间吗" }]);
  await client.confirmedDraft("d-split-a", "split-src", "团体预约能改时间吗？", "reschedule",
    [{ quote: "能改时间吗" }], []);
  await client.confirmedDraft("d-split-b", "split-src", "跟团的预约可以调整吗？", "reschedule",
    [{ quote: "可以调整吗" }], [], "reviewer2");

  // 同来源两份稿显式分到两侧：拆分冲突。
  const conflict = await client.plan(planBody("co-e", [
    { disclosureId: "d-split-a", partition: "train" },
    { disclosureId: "d-split-b", partition: "holdout" },
  ], { minPerIntent: 0 }));
  assert.ok(conflict.blocks.some((block) => block.code === "split_conflict"), JSON.stringify(conflict.blocks));
  await client.reject("/v1/partner-deliveries", {
    id: "batch-e-bad", fingerprint: conflict.fingerprint,
    ...planBody("co-e", [
      { disclosureId: "d-split-a", partition: "train" },
      { disclosureId: "d-split-b", partition: "holdout" },
    ], { minPerIntent: 0 }),
  }, 409, "delivery_blocked");

  // 不指定分区时，同源两稿被并入同一桶、落在同一侧。
  const grouped = await client.plan(planBody("co-e", [
    { disclosureId: "d-split-a" },
    { disclosureId: "d-split-b" },
  ], { minPerIntent: 0 }));
  assert.equal(grouped.ready, true, JSON.stringify(grouped.blocks));
  const partitions = grouped.assignments
    .filter((item) => item.disclosureId.startsWith("d-split"))
    .map((item) => item.partition);
  assert.equal(partitions[0], partitions[1]);

  // 先把 d-split-a 发给戊（train）。
  const first = await client.plan(planBody("co-e", [
    { disclosureId: "d-split-a", partition: "train" },
  ], { minPerIntent: 0 }));
  await client.issue({
    id: "batch-e1", fingerprint: first.fingerprint,
    ...planBody("co-e", [{ disclosureId: "d-split-a", partition: "train" }], { minPerIntent: 0 }),
  });

  // 同一来源的新稿 d-split-c 外观不同，但显式要进 holdout 仍被历史谱系拦截。
  await client.confirmedDraft("d-split-c", "split-src", "随团入场的预约时间能变更吗？", "reschedule",
    [{ quote: "能变更吗" }], []);
  const historyBlocked = await client.plan(planBody("co-e", [
    { disclosureId: "d-split-c", partition: "holdout" },
  ], { minPerIntent: 0 }));
  assert.ok(historyBlocked.blocks.some((block) => block.code === "history_lineage"),
    JSON.stringify(historyBlocked.blocks));
  await client.reject("/v1/partner-deliveries", {
    id: "batch-e2-bad", fingerprint: historyBlocked.fingerprint,
    ...planBody("co-e", [{ disclosureId: "d-split-c", partition: "holdout" }], { minPerIntent: 0 }),
  }, 409, "delivery_blocked");
  // 作为训练稿续办则允许。
  const trainPlan = await client.plan(planBody("co-e", [
    { disclosureId: "d-split-c", partition: "train" },
  ], { minPerIntent: 0 }));
  assert.equal(trainPlan.ready, true, JSON.stringify(trainPlan.blocks));
  await client.issue({
    id: "batch-e2", fingerprint: trainPlan.fingerprint,
    ...planBody("co-e", [{ disclosureId: "d-split-c", partition: "train" }], { minPerIntent: 0 }),
  });
  const file = await client.rows("/v1/deliveries/batch-e2/rows?partition=train", "coE");
  assert.ok(file.text.includes("能变更吗"));

  // 覆盖消失：原计划靠 x2 的改约稿保住 holdout 侧；换成意图漂移稿后覆盖不足。
  await client.agreeSource("cov-x1", "团体预约能改时间吗？", "reschedule", [{ quote: "能改时间吗" }]);
  await client.confirmedDraft("d-cov-x1", "cov-x1", "团体预约能改时间吗？", "reschedule",
    [{ quote: "能改时间吗" }], []);
  await client.agreeSource("cov-x2", "东门的团体预约可以改时间吗？", "reschedule",
    [{ quote: "可以改时间吗" }]);
  await client.confirmedDraft("d-cov-x2-reschedule", "cov-x2", "团体改约问能改时间吗？", "reschedule",
    [{ quote: "能改时间吗" }], []);
  const covered = await client.plan(planBody("co-e2", [
    { disclosureId: "d-cov-x1", partition: "train" },
    { disclosureId: "d-cov-x2-reschedule", partition: "holdout" },
  ], { minPerIntent: 1 }));
  assert.equal(covered.ready, true, JSON.stringify(covered.blocks));

  await client.confirmedDraft("d-cov-x2-shift", "cov-x2", "南门现在能进团体吗？", "group-visit",
    [{ quote: "能进团体吗" }], [], "reviewer2", false);
  const lost = await client.plan(planBody("co-e2", [
    { disclosureId: "d-cov-x1", partition: "train" },
    { disclosureId: "d-cov-x2-shift", partition: "holdout" },
  ], { minPerIntent: 1 }));
  assert.ok(lost.blocks.some((block) => block.code === "intent_coverage"
    && (block.details as { intent: string }).intent === "reschedule"),
    JSON.stringify(lost.blocks));
});

test("漏遮盖事件停止相应行、保留其余交付、诊断根因并用替补稿续办，旧版本留痕", async (t) => {
  const client = await deidSession();
  t.after(client.dispose);
  await client.setupTaxonomy();
  await partner(client, "co-f", "合作方己");

  await client.agreeSource("inc-good1", "团体预约可以提前几天改吗？", "reschedule",
    [{ quote: "可以提前几天改" }]);
  await client.confirmedDraft("d-g1", "inc-good1", "团体预约可以提前几天改吗？", "reschedule",
    [{ quote: "可以提前几天改" }], []);

  await client.agreeSource("inc-leak", "来电观众手机号13800001234，问团体预约能改吗？", "reschedule",
    [{ quote: "能改吗" }]);
  await client.confirmedDraft("d-leak-v1", "inc-leak",
    "一位观众留了电话13800001234，问团体预约能改吗？", "reschedule", [{ quote: "能改吗" }], []);

  await client.agreeSource("inc-hold", "团体预约的时间能改到周日吗？", "reschedule",
    [{ quote: "能改到周日" }]);
  await client.confirmedDraft("d-h1", "inc-hold", "团体预约的时间能改到周日吗？", "reschedule",
    [{ quote: "能改到周日" }], []);

  const firstPlan = await client.plan(planBody("co-f", [
    { disclosureId: "d-g1", partition: "train" },
    { disclosureId: "d-leak-v1", partition: "train" },
    { disclosureId: "d-h1", partition: "holdout" },
  ]));
  assert.equal(firstPlan.ready, true, JSON.stringify(firstPlan.blocks));
  await client.issue({
    id: "del-inc-1", fingerprint: firstPlan.fingerprint,
    ...planBody("co-f", [
      { disclosureId: "d-g1", partition: "train" },
      { disclosureId: "d-leak-v1", partition: "train" },
      { disclosureId: "d-h1", partition: "holdout" },
    ]),
  });

  // 事故前实际给出的训练文件版本与摘要。
  const originalTrain = await client.rows("/v1/deliveries/del-inc-1/rows?partition=train", "coF");
  assert.equal(originalTrain.status, 200);
  assert.ok(originalTrain.text.includes("13800001234"));
  const originalHash = createHash("sha256").update(originalTrain.text).digest("hex");
  const staffBefore = await client.get<{
    manifest: { exports: { train: { sha256: string } } };
    assignments?: unknown;
  }>("/v1/deliveries/del-inc-1", "publisher");
  assert.equal(staffBefore.manifest.exports.train.sha256, originalHash);

  // 事后补标联系方式线索（漏遮盖在交付后发现）。
  await client.addClue("inc-leak", {
    id: "c-phone", referent: "visitor", cluster: "inc-leak-party", weight: 3,
    ...spanOf("来电观众手机号13800001234，问团体预约能改吗？", "13800001234"),
    kind: "contact", note: "合成手机号",
  });
  // 准备无电话的替补稿并完成独立复核。
  await client.confirmedDraft("d-leak-safe", "inc-leak", "一位团体观众问预约能改吗？", "reschedule",
    [{ quote: "预约能改吗" }],
    [{ clueId: "c-phone", granularity: "removed" }], "reviewer2");
  // 新的独立核验来源，保证续办批次两侧覆盖。
  await client.agreeSource("inc-cont", "另一个团体问预约时段可以变更吗？", "reschedule",
    [{ quote: "可以变更吗" }]);
  await client.confirmedDraft("d-cont-h", "inc-cont", "另一个团体问预约时段可以变更吗？", "reschedule",
    [{ quote: "可以变更吗" }], []);

  const incident = await client.post<{
    id: string; status: string; diagnosis: {
      rootCause: string; leaked: { clueId: string; quote: string }[];
      substitutes: { itemId: string; disclosureId: string }[];
    };
  }>("/v1/incidents", {
    id: "inc-1", kind: "missed_redaction",
    target: { deliveryId: "del-inc-1", disclosureId: "d-leak-v1" },
    note: "合作方核对发现交付行仍含合成手机号",
  }, "publisher", 201);
  assert.equal(incident.id, "inc-1");
  assert.equal(incident.status, "diagnosed");
  assert.equal(incident.diagnosis.rootCause, "recipient_history");
  assert.ok(incident.diagnosis.leaked.some((item) => item.clueId === "c-phone"
    && item.quote === "13800001234"));
  assert.ok(incident.diagnosis.substitutes.some((item) =>
    item.itemId === "inc-leak" && item.disclosureId === "d-leak-safe"));

  // 相应行被停止，其余行继续可下载。
  const staffAfter = await client.get<{
    holds: { rowKey: string | null; incident: string | null }[];
    available: { train: number; holdout: number };
    manifest: { exports: { train: { sha256: string } } };
  }>("/v1/deliveries/del-inc-1", "publisher");
  assert.equal(staffAfter.holds.length, 1);
  assert.equal(staffAfter.holds[0]?.incident, "inc-1");
  assert.equal(staffAfter.available.train, 1);
  assert.equal(staffAfter.available.holdout, 1);
  // 当时实际给过的版本摘要保持不变。
  assert.equal(staffAfter.manifest.exports.train.sha256, originalHash);

  const trainAfter = await client.rows("/v1/deliveries/del-inc-1/rows?partition=train", "coF");
  assert.equal(trainAfter.rows.length, 1);
  assert.ok(trainAfter.text.includes("可以提前几天改"));
  assert.ok(!trainAfter.text.includes("13800001234"));
  const holdoutAfter = await client.rows("/v1/deliveries/del-inc-1/rows?partition=holdout", "coF");
  assert.equal(holdoutAfter.rows.length, 1);
  assert.ok(holdoutAfter.text.includes("能改到周日"));

  const safeView = await client.get<{ heldRows: number; available: { train: number; holdout: number }; downloadable: boolean }>(
    "/v1/deliveries/del-inc-1", "coF");
  assert.equal(safeView.heldRows, 1);
  assert.deepEqual(safeView.available, { train: 1, holdout: 1 });
  assert.equal(safeView.downloadable, true);

  // 发行员用替补稿续办，并在批次上记录事件与理由。
  const contPlan = await client.plan(planBody("co-f", [
    { disclosureId: "d-leak-safe", partition: "train" },
    { disclosureId: "d-cont-h", partition: "holdout" },
  ]));
  assert.equal(contPlan.ready, true, JSON.stringify(contPlan.blocks));
  const continuation = await client.issue({
    id: "del-inc-2", fingerprint: contPlan.fingerprint, incidentId: "inc-1",
    reason: "使用无电话替补稿维持改约覆盖",
    ...planBody("co-f", [
      { disclosureId: "d-leak-safe", partition: "train" },
      { disclosureId: "d-cont-h", partition: "holdout" },
    ]),
  });
  assert.equal((continuation as { manifest: { remediationOf: string | null } }).manifest.remediationOf, "inc-1");
  const contTrain = await client.rows("/v1/deliveries/del-inc-2/rows?partition=train", "coF");
  assert.ok(contTrain.text.includes("预约能改吗") && !contTrain.text.includes("13800001234"));
  const contHold = await client.rows("/v1/deliveries/del-inc-2/rows?partition=holdout", "coF");
  assert.ok(contHold.text.includes("可以变更吗"));

  const resolved = await client.post<{ status: string }>("/v1/incidents/inc-1/resolve", {
    status: "remediated", note: "替补批次已交付，旧泄漏行保持停止领取",
  }, "publisher", 201);
  assert.equal(resolved.status, "remediated");
  const incidentList = await client.get<{ items: { id: string; status: string }[]; next: null }>(
    "/v1/incidents?limit=10", "publisher");
  assert.equal(incidentList.items[0]?.id, "inc-1");
});

test("两笔无关资料事后确认同源时跨合作方停止相应行，谱系在后续计划中合并", async (t) => {
  const client = await deidSession();
  t.after(client.dispose);
  await client.setupTaxonomy();
  await partner(client, "co-g", "合作方庚");
  await partner(client, "co-h", "合作方辛");

  await client.agreeSource("ss-a", "周末团体能改预约吗？", "reschedule", [{ quote: "能改预约" }], "family-a");
  await client.confirmedDraft("d-ss-a", "ss-a", "周末团体问能改预约吗？", "reschedule",
    [{ quote: "能改预约" }], []);
  await client.agreeSource("ss-b", "周六那一团可以调整预约时间吗？", "reschedule",
    [{ quote: "可以调整预约时间" }], "family-b");
  await client.confirmedDraft("d-ss-b", "ss-b", "周六那一团问可以调整预约时间吗？", "reschedule",
    [{ quote: "可以调整预约时间" }], [], "reviewer2");

  const planG = await client.plan(planBody("co-g", [
    { disclosureId: "d-ss-a", partition: "train" },
    { disclosureId: "d-ss-b", partition: "holdout" },
  ]));
  assert.equal(planG.ready, true, JSON.stringify(planG.blocks));
  await client.issue({
    id: "batch-g", fingerprint: planG.fingerprint,
    ...planBody("co-g", [
      { disclosureId: "d-ss-a", partition: "train" },
      { disclosureId: "d-ss-b", partition: "holdout" },
    ]),
  });
  const planH = await client.plan(planBody("co-h", [
    { disclosureId: "d-ss-a", partition: "train" },
  ], { minPerIntent: 0 }));
  await client.issue({
    id: "batch-h", fingerprint: planH.fingerprint,
    ...planBody("co-h", [{ disclosureId: "d-ss-a", partition: "train" }], { minPerIntent: 0 }),
  });
  assert.equal((await client.rows("/v1/deliveries/batch-g/rows?partition=train", "coG")).rows.length, 1);
  assert.equal((await client.rows("/v1/deliveries/batch-h/rows?partition=train", "coH")).rows.length, 1);

  const incident = await client.post<{ diagnosis: { rootCause: string } }>("/v1/incidents", {
    id: "inc-ss", kind: "shared_source",
    target: { left: "ss-a", right: "ss-b" },
    note: "馆内核对发现两笔来件实为同一来源的两次来信",
  }, "publisher", 201);
  assert.equal(incident.diagnosis.rootCause, "shared_source");

  const links = await client.get<{ left: string; right: string; reason: string }[]>(
    "/v1/source-links?item=ss-a", "publisher");
  assert.deepEqual(links.map((link) => [link.left, link.right]), [["ss-a", "ss-b"]]);

  // 跨合作方的相应副本一并停止。
  const gTrain = await client.rows("/v1/deliveries/batch-g/rows?partition=train", "coG");
  const gHold = await client.rows("/v1/deliveries/batch-g/rows?partition=holdout", "coG");
  const hTrain = await client.rows("/v1/deliveries/batch-h/rows?partition=train", "coH");
  assert.equal(gTrain.text, "");
  assert.equal(gHold.text, "");
  assert.equal(hTrain.text, "");

  const staffG = await client.get<{ holds: unknown[] }>("/v1/deliveries/batch-g", "publisher");
  assert.equal(staffG.holds.length, 2);
  const staffH = await client.get<{ holds: unknown[] }>("/v1/deliveries/batch-h", "publisher");
  assert.equal(staffH.holds.length, 1);

  // 同源关系登记后，两份稿再分到两侧会被谱系/历史规则拦截；自动分配会同侧。
  const splitAgain = await client.plan(planBody("co-g", [
    { disclosureId: "d-ss-a", partition: "train" },
    { disclosureId: "d-ss-b", partition: "holdout" },
  ], { minPerIntent: 0 }));
  assert.ok(splitAgain.blocks.some((block) =>
    block.code === "split_conflict" || block.code === "history_lineage"), JSON.stringify(splitAgain.blocks));
  const grouped = await client.plan(planBody("co-g", [
    { disclosureId: "d-ss-a" },
    { disclosureId: "d-ss-b" },
  ], { minPerIntent: 0 }));
  assert.equal(grouped.ready, true, JSON.stringify(grouped.blocks));
  const sides = grouped.assignments.map((item) => item.partition);
  assert.equal(sides[0], sides[1]);
});

test("服务重启后合作方、披露稿、交付与累计账本仍可核对和下载", async (t) => {
  const client = await deidSession();
  t.after(client.dispose);
  await client.setupTaxonomy();
  await partner(client, "co-a", "合作方甲");
  await client.agreeSource("restart-1", "团体预约能改吗？", "reschedule", [{ quote: "能改吗" }]);
  await client.addClue("restart-1", {
    id: "c-r", kind: "quasi", referent: "visitor", cluster: "r-party", weight: 1,
    start: 0, end: 2, quote: "团体", note: "通称线索",
  });
  await client.confirmedDraft("d-r", "restart-1", "团体问预约能改吗？", "reschedule",
    [{ quote: "能改吗" }], [{ clueId: "c-r", granularity: "exact" }]);
  const plan = await client.plan(planBody("co-a", [{ disclosureId: "d-r", partition: "train" }], { minPerIntent: 0 }));
  await client.issue({ id: "batch-r", fingerprint: plan.fingerprint, ...planBody("co-a", [{ disclosureId: "d-r", partition: "train" }], { minPerIntent: 0 }) });

  await client.close();
  await client.open();

  const partnerAfter = await client.get<{ id: string }>("/v1/partners/co-a", "publisher");
  assert.equal(partnerAfter.id, "co-a");
  const delivery = await client.get<{ id: string; available: { train: number } }>(
    "/v1/deliveries/batch-r", "coA");
  assert.equal(delivery.id, "batch-r");
  assert.equal(delivery.available.train, 1);
  const file = await client.rows("/v1/deliveries/batch-r/rows?partition=train", "coA");
  assert.equal(file.rows[0]?.text, "团体问预约能改吗？");
  const exposure = await client.get<{ clusters: { cluster: string; score: number }[] }>(
    "/v1/partners/co-a/exposure", "publisher");
  assert.equal(exposure.clusters.find((cluster) => cluster.cluster === "r-party")?.score, 1);
});

test("暴露引擎按簇去重累计，分区分配把历史来源强制训练", () => {
  const occurrences = [
    { clueId: "a", itemId: "i1", cluster: "c1", weight: 1, facets: [], literal: "甲", origin: "history" as const },
    { clueId: "a", itemId: "i1", cluster: "c1", weight: 1, facets: [], literal: "甲", origin: "history" as const },
    { clueId: "b", itemId: "i2", cluster: "c1", weight: 2, facets: ["x"], literal: "乙", origin: "batch" as const },
  ];
  const clusters = aggregateClusters(occurrences, 3);
  const c1 = clusters.find((cluster) => cluster.cluster === "c1")!;
  assert.equal(c1.score, 3);
  assert.equal(c1.exposed, true);
  assert.deepEqual(c1.clueIds, ["a", "b"]);

  const result = allocateDeid([
    { key: "assign:d-old", disclosureId: "d-old", itemId: "src-old", intent: "reschedule", textKey: normalizedKey("旧稿") },
    { key: "assign:d-new", disclosureId: "d-new", itemId: "src-new", intent: "reschedule", textKey: normalizedKey("新稿") },
  ], new Map([["src-old", "root-old"], ["src-new", "root-new"]]), new Set(["src-old"]),
  { seed: "s", holdoutPercent: 40, minPerIntent: 0, comboLimit: 3 }, ["reschedule"]);
  assert.equal(result.partitionByDisclosure.get("d-old"), "train");
  assert.ok(["train", "holdout"].includes(result.partitionByDisclosure.get("d-new")!));

  const collisions = surfaceGroups([
    { disclosureId: "d-src-a", itemId: "src-a", intent: "reschedule", textKey: normalizedKey("能改预约吗") },
    { disclosureId: "d-src-b", itemId: "src-b", intent: "reschedule", textKey: normalizedKey("能改预约吗") },
    { disclosureId: "d-src-c", itemId: "src-c", intent: "group-visit", textKey: normalizedKey("能改预约吗") },
    { disclosureId: "d-unique", itemId: "src-d", intent: "reschedule", textKey: normalizedKey("另有文字") },
  ]);
  assert.equal(collisions.length, 1);
  assert.deepEqual(collisions[0]!.disclosureIds, ["d-src-a", "d-src-b", "d-src-c"]);
  assert.equal(collisions[0]!.representative, "d-src-a");
  assert.equal(collisions[0]!.conflicting, true);
});

test("诊断区分证据不足与持有历史；暂停合作方会阻止新计划与下载", async (t) => {
  const client = await deidSession();
  t.after(client.dispose);
  await client.setupTaxonomy();
  await partner(client, "co-i", "合作方壬");
  await partner(client, "co-a", "合作方甲");

  // 唯一候选稿被复核驳回：所有候选稿都没有成立原意的证据。
  await client.agreeSource("no-basis", "我只能跟这个团进公共区，能改预约吗？", "reschedule",
    [{ quote: "能改预约" }]);
  await client.draft({ id: "d-nb", itemId: "no-basis", text: "能改吗？", masks: [] });
  await client.confirm("d-nb", {
    outcome: "rejected", reason: "lost_intent",
    note: "团体与范围被抹掉，改约证据无从判断",
  }, "reviewer2", 201);
  const incident = await client.post<{ diagnosis: { rootCause: string; substitutes: unknown[] } }>(
    "/v1/incidents", {
      kind: "cumulative_exposure",
      target: { partner: "co-i", itemId: "no-basis" },
      note: "新一批无可用稿，请求诊断根因",
    }, "publisher", 201);
  assert.equal(incident.diagnosis.rootCause, "insufficient_evidence");
  assert.deepEqual(incident.diagnosis.substitutes, []);

  // 暂停合作方：预检带 partner_suspended 块，下载被拒。
  await client.agreeSource("pause-1", "团体预约能改吗？", "reschedule", [{ quote: "能改吗" }]);
  await client.confirmedDraft("d-pause", "pause-1", "团体问预约能改吗？", "reschedule",
    [{ quote: "能改吗" }], []);
  const plan = await client.plan(planBody("co-a", [{ disclosureId: "d-pause", partition: "train" }], { minPerIntent: 0 }));
  assert.equal(plan.ready, true);
  await client.issue({ id: "batch-pause", fingerprint: plan.fingerprint,
    ...planBody("co-a", [{ disclosureId: "d-pause", partition: "train" }], { minPerIntent: 0 }) });
  await client.post("/v1/partners/co-a/status", { status: "suspended", reason: "合作协议到期暂停" },
    "publisher", 201);
  const suspendedPlan = await client.plan(planBody("co-a", [{ disclosureId: "d-pause", partition: "train" }], { minPerIntent: 0 }));
  assert.ok(suspendedPlan.blocks.some((block) => block.code === "partner_suspended"));
  const download = await client.rows("/v1/deliveries/batch-pause/rows?partition=train", "coA");
  assert.equal(download.status, 409);
  assert.match(download.text, /partner_suspended/);
  // 恢复后下载与办理恢复。
  await client.post("/v1/partners/co-a/status", { status: "active", reason: "协议恢复" }, "publisher", 201);
  const again = await client.rows("/v1/deliveries/batch-pause/rows?partition=train", "coA");
  assert.equal(again.status, 200);
  assert.ok(again.text.includes("团体问预约能改吗"));
});


