import assert from "node:assert/strict";
import { deidSession, planBody } from "./deid-kit.js";

/**
 * 去标识语料办理的本地合成验收：
 * 三条来件的弱线索在同一合作方累计后越阈，两种披露稿只剩安全稿可用；
 * 换稿续办后合作方文件不含被限制的来源事实，且全部使用本地合成资料。
 * 运行：npm run build && npm run acceptance:deid
 */
const client = await deidSession();
try {
  await client.setupTaxonomy();
  await client.post("/v1/partners", { id: "co-a", name: "合成合作方甲" }, "publisher", 201);

  await client.agreeSource("lin-1", "林老师问：这周末团体预约还能改时间吗？", "reschedule", [
    { quote: "还能改时间吗" },
  ]);
  await client.addClue("lin-1", {
    id: "c-lin", kind: "quasi", referent: "visitor", cluster: "party-lin", weight: 1,
    start: 0, end: 3, quote: "林老师", note: "单看是常见称谓，与其他线索合用才指向具体访客",
  });
  await client.confirmedDraft("d-lin-keep", "lin-1",
    "林老师询问团体预约能不能改时间？", "reschedule", [{ quote: "能不能改时间" }],
    [{ clueId: "c-lin", granularity: "exact" }]);

  await client.agreeSource("lin-2", "周六唯一一团的观众来电，想确认改预约的流程。", "reschedule", [
    { quote: "改预约" },
  ]);
  await client.addClue("lin-2", {
    id: "c-slot", kind: "quasi", referent: "visitor", cluster: "party-lin", weight: 1,
    start: 0, end: 6, quote: "周六唯一一团", note: "稀有时段加唯一团体",
  });
  await client.confirmedDraft("d-slot-keep", "lin-2",
    "周六唯一一团的观众问能不能改预约？", "reschedule", [{ quote: "能不能改预约" }],
    [{ clueId: "c-slot", granularity: "exact" }]);

  await client.agreeSource("lin-3", "实验三小的老师来信，问团体预约可以改到下周吗。", "reschedule", [
    { quote: "可以改到下周" },
  ]);
  await client.addClue("lin-3", {
    id: "c-school", kind: "quasi", referent: "organization", cluster: "party-lin", weight: 1,
    start: 0, end: 4, quote: "实验三小", note: "学校简称，合用指向同一位访客",
  });
  await client.confirmedDraft("d-school-exact", "lin-3",
    "实验三小的老师问团体预约能改到下周吗？", "reschedule", [{ quote: "能改到下周" }],
    [{ clueId: "c-school", granularity: "exact" }]);
  await client.confirmedDraft("d-school-safe", "lin-3",
    "一所学校的团体问预约能改到下周吗？", "reschedule", [{ quote: "预约能改到下周" }],
    [{ clueId: "c-school", granularity: "removed" }], "reviewer2");

  const policy = { minPerIntent: 0 } as const;
  const plan1 = await client.plan(planBody("co-a", [{ disclosureId: "d-lin-keep", partition: "train" }], policy));
  assert.equal(plan1.ready, true);
  await client.issue({ id: "batch-a1", fingerprint: plan1.fingerprint,
    ...planBody("co-a", [{ disclosureId: "d-lin-keep", partition: "train" }], policy) });

  const plan2 = await client.plan(planBody("co-a", [{ disclosureId: "d-slot-keep", partition: "train" }], policy));
  assert.equal(plan2.ready, true);
  await client.issue({ id: "batch-a2", fingerprint: plan2.fingerprint,
    ...planBody("co-a", [{ disclosureId: "d-slot-keep", partition: "train" }], policy) });

  const blocked = await client.plan(planBody("co-a", [{ disclosureId: "d-school-exact", partition: "train" }], policy));
  assert.equal(blocked.ready, false);
  const block = blocked.blocks.find((item) => item.code === "cumulative_exposure");
  assert.ok(block);
  const options = blocked.draftOptions.filter((option) => option.itemId === "lin-3")
    .map((option) => ({ disclosureId: option.disclosureId, usable: option.usable }));

  const safePlan = await client.plan(planBody("co-a", [{ disclosureId: "d-school-safe", partition: "train" }], policy));
  assert.equal(safePlan.ready, true);
  await client.issue({ id: "batch-a3", fingerprint: safePlan.fingerprint,
    ...planBody("co-a", [{ disclosureId: "d-school-safe", partition: "train" }], policy) });

  const files = await Promise.all([
    client.rows("/v1/deliveries/batch-a1/rows?partition=train", "coA"),
    client.rows("/v1/deliveries/batch-a2/rows?partition=train", "coA"),
    client.rows("/v1/deliveries/batch-a3/rows?partition=train", "coA"),
  ]);
  const exposure = await client.get<{ clusters: { cluster: string; score: number; exposed: boolean }[] }>(
    "/v1/partners/co-a/exposure", "publisher");

  console.log(JSON.stringify({
    故事: "林老师+周末唯一一团+学校简称三条弱线索在同一合作方累计后越阈",
    第三批保留学校稿预检: blocked.blocks.map((item) => ({ code: item.code, details: item.details })),
    同来件两种稿可行性: options,
    续办批次: "batch-a3 使用 d-school-safe",
    合作方实际收到的字面: files.map((file) => file.rows.map((row) => row.text)),
    累计身份簇: exposure.clusters,
    交付行字段: Object.keys(files[2]!.rows[0]!).sort(),
  }, null, 2));
} finally {
  await client.dispose();
}
