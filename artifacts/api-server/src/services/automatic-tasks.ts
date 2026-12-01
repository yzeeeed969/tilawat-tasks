// الأعمال الآلية (الإصدار 95، قرار المدير 2026-12-01).
//
// ما ينشره النظام بنفسه عمل آلي، والنظام هو من يقرّر ذلك (لا مفتاح يدوي):
//   app_channel    — نشر التلاوة في قناة «تطبيق تلاوات الحرمين» (مهام تلقرام العامة بلا قارئ على صفحة القناة).
//   sheikh_channel — نسختها في قناة الشيخ الخاصة (مهام تلقرام بقارئ له قناة يصلها البوت، عدا الدوسري).
//   imam_app       — نشرها في تطبيق الشيخ (الجهني، بليلة، المعيقلي، الدوسري).
// المهمة الآلية: تُوثَّق آليًا، لا تُنسب لعضو (تُستبعد من التقارير والمكتب)، بلا تذكير، ولا تصير «متأخرة».
// الأصل: مهمة نشر نفس التلاوة في «تطبيق تلاوات الحرمين» (يدوية) — يظهر الربط في الاتجاهين.
// يبدأ من 1-12-2026 (بتوقيت الرياض)؛ قنوات المشايخ من مغرب 1-12 (فجر ذلك اليوم نُشر يدويًا).

import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { documentTaskAutomatically } from "./auto-documentation";
import { matchRecitationToTask } from "./recitation-matcher";
import { loadTargets } from "./telegram-design-relay";
import { appForReciter, imamAppProofUrl } from "./imam-apps-publish";
import { normalizeName } from "./weekly-schedule-template";
import type { PrayerCode } from "../lib/prayer";

export type AutomaticKind = "app_channel" | "sheikh_channel" | "imam_app";
// due_date يُخزَّن تاريخًا حرفيًا (منتصف الليل بلا منطقة زمنية) ⇐ المقارنة بتاريخ حرفي.
export const AUTOMATIC_FROM = "2026-12-01";
const SHEIKH_FROM_FAJR = "2026-12-02"; // فجر 1-12 مستثنى من قنوات المشايخ
const AUTOMATIC_PRAYERS = ["fajr", "maghrib", "isha", "jumuah"];
const EXCLUDED_SHEIKH_CHANNEL = new Set(["ياسر الدوسري"].map((n) => normalizeName(n)));

function rowsOf<T = any>(result: any): T[] {
  return (Array.isArray(result) ? result : result?.rows ?? []) as T[];
}
const intArray = (ids: number[]) => `{${ids.join(",")}}`;

type Context = {
  telegramPlatformId: number | null;
  recitationsChatId: string | null;
  appChannelPageIds: number[];
  sheikhReciterIds: number[];
  imamPlatforms: Array<{ id: number; app: string }>;
};

async function context(): Promise<Context> {
  const [ch] = rowsOf(await db.execute(sql`SELECT chat_id, username, telegram_platform_id FROM telegram_channels WHERE kind = 'recitations' AND enabled = true ORDER BY id LIMIT 1`).catch(() => [] as any));
  const telegramPlatformId = ch?.telegram_platform_id != null ? Number(ch.telegram_platform_id) : null;
  const username = ch?.username ? String(ch.username).toLowerCase() : null;
  let appChannelPageIds: number[] = [];
  if (telegramPlatformId && username) {
    const pages = rowsOf(await db.execute(sql`SELECT id, page_url FROM platform_pages WHERE platform_id = ${telegramPlatformId}`));
    appChannelPageIds = pages
      .filter((p) => String(p.page_url ?? "").toLowerCase().match(/(?:t|telegram)\.me\/([a-z0-9_]+)/)?.[1] === username)
      .map((p) => Number(p.id));
  }
  const sheikhReciterIds = telegramPlatformId
    ? [...(await loadTargets(telegramPlatformId)).values()].filter((t) => !EXCLUDED_SHEIKH_CHANNEL.has(normalizeName(t.reciterName))).map((t) => t.reciterId)
    : [];
  const imamPlatforms = rowsOf(await db.execute(sql`SELECT id, name FROM platforms`))
    .map((p) => ({ id: Number(p.id), name: String(p.name), app: appForReciter(String(p.name)) }))
    .filter((p) => p.app && /تطبيق/.test(p.name))
    .map((p) => ({ id: p.id, app: p.app as string }));
  return { telegramPlatformId, recitationsChatId: ch?.chat_id ? String(ch.chat_id) : null, appChannelPageIds, sheikhReciterIds, imamPlatforms };
}

// ── التعليم المسبق: المهام القادمة تُعلَّم آلية قبل وقتها، فلا تذكير ولا «متأخرة» ─────────────────
export async function markAutomaticTasks(ctx?: Context): Promise<number> {
  const c = ctx ?? (await context());
  let marked = 0;
  if (c.telegramPlatformId && c.appChannelPageIds.length > 0) {
    const r = rowsOf(await db.execute(sql`
      UPDATE tasks SET automatic_kind = 'app_channel'
      WHERE automatic_kind IS NULL AND deleted_at IS NULL AND due_date >= ${AUTOMATIC_FROM}::timestamp
        AND platform_id = ${c.telegramPlatformId} AND reciter_id IS NULL AND page_id = ANY(${intArray(c.appChannelPageIds)}::int[])
      RETURNING id`));
    marked += r.length;
  }
  if (c.telegramPlatformId && c.sheikhReciterIds.length > 0) {
    const r = rowsOf(await db.execute(sql`
      UPDATE tasks SET automatic_kind = 'sheikh_channel'
      WHERE automatic_kind IS NULL AND deleted_at IS NULL AND status <> 'completed' AND due_date >= ${AUTOMATIC_FROM}::timestamp
        AND NOT (prayer = 'fajr' AND due_date < ${SHEIKH_FROM_FAJR}::timestamp)
        AND platform_id = ${c.telegramPlatformId} AND reciter_id = ANY(${intArray(c.sheikhReciterIds)}::int[])
        AND prayer = ANY(${`{${AUTOMATIC_PRAYERS.join(",")}}`}::text[])
      RETURNING id`));
    marked += r.length;
  }
  if (c.imamPlatforms.length > 0) {
    const r = rowsOf(await db.execute(sql`
      UPDATE tasks SET automatic_kind = 'imam_app'
      WHERE automatic_kind IS NULL AND deleted_at IS NULL AND due_date >= ${AUTOMATIC_FROM}::timestamp
        AND platform_id = ANY(${intArray(c.imamPlatforms.map((p) => p.id))}::int[]) AND reciter_id IS NOT NULL
        AND prayer = ANY(${`{${AUTOMATIC_PRAYERS.join(",")}}`}::text[])
      RETURNING id`));
    marked += r.length;
  }
  return marked;
}

// ── هل منشور قناة التطبيق من نشر النظام؟ ───────────────────────────────────────────────────
export async function isOwnAppChannelPost(messageId: number): Promise<boolean> {
  const [a] = rowsOf(await db.execute(sql`SELECT 1 FROM app_tg_autopost WHERE message_id = ${messageId} AND status = 'posted' LIMIT 1`).catch(() => [] as any));
  if (a) return true;
  const [k] = rowsOf(await db.execute(sql`SELECT 1 FROM app_tg_khutbah_autopost WHERE message_id = ${messageId} AND status = 'posted' LIMIT 1`).catch(() => [] as any));
  return Boolean(k);
}

let ready: Promise<void> | null = null;
function ensureSchema() {
  if (!ready) {
    ready = (async () => {
      await db.execute(sql`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS automatic_kind text`);
      await db.execute(sql`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS origin_task_id integer`);
      for (const t of ["telegram_recitation_relays", "imam_app_publish"]) {
        await db.execute(sql.raw(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS task_id integer`)).catch(() => {});
        await db.execute(sql.raw(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS task_note text`)).catch(() => {});
      }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

type SourcePost = { id: number; reciterId: number | null; prayer: string | null; hijriDay: number | null; hijriMonth: number | null; hijriYear: number | null; publishedAt: Date; appTaskId: number | null };
async function sourcePost(chatId: string, messageId: number): Promise<SourcePost | null> {
  const [p] = rowsOf(await db.execute(sql`
    SELECT id, reciter_id, extracted_prayer, hijri_day, hijri_month, hijri_year, published_at, app_task_id
    FROM telegram_channel_posts WHERE chat_id = ${chatId} AND message_id = ${messageId} LIMIT 1`));
  if (!p) return null;
  return {
    id: Number(p.id), reciterId: p.reciter_id != null ? Number(p.reciter_id) : null, prayer: p.extracted_prayer ?? null,
    hijriDay: p.hijri_day != null ? Number(p.hijri_day) : null, hijriMonth: p.hijri_month != null ? Number(p.hijri_month) : null,
    hijriYear: p.hijri_year != null ? Number(p.hijri_year) : null, publishedAt: new Date(p.published_at), appTaskId: p.app_task_id != null ? Number(p.app_task_id) : null,
  };
}

// توثيق مهمة فرعية آلية (قناة الشيخ / تطبيق الشيخ) من منشور قناة التطبيق الأصلي.
async function documentBranch(input: { kind: AutomaticKind; platformId: number; post: SourcePost; proofUrl: string; note: string; publishedAt: Date }): Promise<{ taskId: number | null; note: string; final: boolean }> {
  const p = input.post;
  if (!p.reciterId || !p.prayer || !p.hijriDay || !p.hijriMonth) return { taskId: null, note: "المنشور الأصلي بلا شيخ/صلاة/تاريخ مستخرَج", final: false };
  const match = await matchRecitationToTask({
    platformId: input.platformId,
    target: { kind: "reciter", reciterId: p.reciterId },
    prayer: p.prayer as PrayerCode,
    hijriDay: p.hijriDay,
    hijriMonth: p.hijriMonth,
    hijriYear: p.hijriYear,
    dayNameInTitle: null,
    publishedAt: input.publishedAt,
    window: { hours: 72 },
    noDateMatchAs: "no_task",
    noTaskReason: "لا توجد مهمة معلّقة لهذا الشيخ وهذه الصلاة",
  });
  if (match.kind !== "match") return { taskId: null, note: match.reason, final: false };
  const r = await documentTaskAutomatically({
    taskId: match.taskId,
    proofUrl: input.proofUrl,
    publishedAt: input.publishedAt,
    note: input.note,
    activityUserName: "النشر الآلي",
    activityAction: "automatic_task_documented",
    meta: { kind: input.kind, sourcePostId: p.id },
    automatic: { kind: input.kind, originTaskId: p.appTaskId },
  });
  return r.documented ? { taskId: match.taskId, note: "وُثّقت آليًا", final: true } : { taskId: null, note: r.reason ?? "تعذّر التوثيق", final: false };
}

// ── الدورة: تعليم + توثيق ما نشره النظام في قنوات المشايخ والتطبيقات + ربط الأصول ─────────────
let running = false;
export async function runAutomaticTasksTick(): Promise<{ marked: number; documented: number }> {
  if (running) return { marked: 0, documented: 0 };
  running = true;
  try {
    await ensureSchema();
    const ctx = await context();
    const marked = await markAutomaticTasks(ctx);
    let documented = 0;

    // قنوات المشايخ: نسخ نجح ولم تُوثَّق مهمته بعد (آخر 3 أيام).
    if (ctx.telegramPlatformId) {
      const relays = rowsOf(await db.execute(sql`
        SELECT id, source_chat, source_message_id, target_chat, target_message_id, sent_at FROM telegram_recitation_relays
        WHERE status = 'sent' AND task_id IS NULL AND kind = 'prayer' AND created_at > now() - interval '3 days' ORDER BY id LIMIT 30`).catch(() => [] as any));
      for (const r of relays) {
        const post = await sourcePost(String(r.source_chat), Number(r.source_message_id));
        if (!post) { await db.execute(sql`UPDATE telegram_recitation_relays SET task_note = 'المنشور الأصلي لم يُسجَّل بعد' WHERE id = ${Number(r.id)}`); continue; }
        const handle = String(r.target_chat).replace(/^@/, "");
        const proofUrl = `https://t.me/${handle}/${Number(r.target_message_id)}`;
        const res = await documentBranch({ kind: "sheikh_channel", platformId: ctx.telegramPlatformId, post, proofUrl, publishedAt: r.sent_at ? new Date(r.sent_at) : new Date(), note: `نشره النظام آليًا في قناة الشيخ (${String(r.target_chat)}) نسخةً من قناة «تطبيق تلاوات الحرمين»` });
        await db.execute(sql`UPDATE telegram_recitation_relays SET task_id = ${res.taskId}, task_note = ${res.note} WHERE id = ${Number(r.id)}`);
        if (res.final) documented++;
      }
    }

    // تطبيقات المشايخ: صلاة نُشرت (أو وُجدت منشورة) ولم تُوثَّق مهمتها بعد (آخر 3 أيام).
    if (ctx.imamPlatforms.length > 0 && ctx.recitationsChatId) {
      const rows = rowsOf(await db.execute(sql`
        SELECT i.id, i.app, i.remote_id, i.updated_at, a.message_id FROM imam_app_publish i
        LEFT JOIN app_tg_autopost a ON a.post_id = i.source_id
        WHERE i.kind = 'prayer' AND i.task_id IS NULL AND i.remote_id IS NOT NULL
          AND (i.status = 'published' OR (i.status = 'skipped' AND i.reason LIKE 'موجودة في التطبيق مسبقًا%'))
          AND i.created_at > now() - interval '3 days' ORDER BY i.id LIMIT 30`).catch(() => [] as any));
      for (const r of rows) {
        const platform = ctx.imamPlatforms.find((p) => p.app === r.app);
        if (!platform || !r.message_id) continue;
        const post = await sourcePost(ctx.recitationsChatId, Number(r.message_id));
        if (!post) continue;
        const res = await documentBranch({ kind: "imam_app", platformId: platform.id, post, proofUrl: imamAppProofUrl(String(r.app), "prayer", String(r.remote_id)), publishedAt: new Date(r.updated_at), note: "نشره النظام آليًا في تطبيق الشيخ من «تطبيق تلاوات الحرمين»" });
        await db.execute(sql`UPDATE imam_app_publish SET task_id = ${res.taskId}, task_note = ${res.note} WHERE id = ${Number(r.id)}`);
        if (res.final) documented++;
      }
    }

    // ربط الأصل متأخرًا: مهمة التطبيق اليدوية قد تُوثَّق بعد المهمة الآلية.
    await db.execute(sql`
      UPDATE tasks t SET origin_task_id = p.app_task_id
      FROM telegram_channel_posts p
      WHERE t.id = p.telegram_task_id AND t.automatic_kind = 'app_channel' AND t.origin_task_id IS NULL AND p.app_task_id IS NOT NULL
        AND p.published_at > now() - interval '3 days'`);
    await db.execute(sql`
      UPDATE tasks t SET origin_task_id = p.app_task_id
      FROM telegram_recitation_relays r JOIN telegram_channel_posts p ON p.chat_id = r.source_chat AND p.message_id = r.source_message_id
      WHERE t.id = r.task_id AND t.origin_task_id IS NULL AND p.app_task_id IS NOT NULL AND r.created_at > now() - interval '3 days'`).catch(() => {});
    if (ctx.recitationsChatId) {
      await db.execute(sql`
        UPDATE tasks t SET origin_task_id = p.app_task_id
        FROM imam_app_publish i JOIN app_tg_autopost a ON a.post_id = i.source_id
          JOIN telegram_channel_posts p ON p.chat_id = ${ctx.recitationsChatId} AND p.message_id = a.message_id
        WHERE t.id = i.task_id AND t.origin_task_id IS NULL AND p.app_task_id IS NOT NULL AND i.created_at > now() - interval '3 days'`).catch(() => {});
    }
    return { marked, documented };
  } finally {
    running = false;
  }
}

// تشغيل سريع بعد حدث (نسخ لقناة شيخ، نشر في تطبيق، منشور جديد) — بلا انتظار ولا أخطاء.
export function kickAutomaticTasks() {
  setTimeout(() => { runAutomaticTasksTick().catch((e) => console.error("[automatic-tasks]", e)); }, 3000).unref?.();
}
