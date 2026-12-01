import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { callTelegramApi } from "./telegram";
import { sendDeferredCompletion } from "./auto-documentation";

// «من نشره؟» لمنشورات تيليجرام (الإصدار 96، قرار المدير 2026-12-01):
// • design — كل تصميم في قناة «تصاميم الحرمين»: يُسأل كل أعضاء صفحة القناة «من نشرت هذا التصميم؟».
//     أول تصميم في اليوم يوثّق مهمة اليوم وتُحسب لمن تضغط؛ ما بعده يصير «مهمة إضافية» مكتملة لمن تضغط.
// • app — كل تلاوة وُثّقت بها مهمة النشر في «تطبيق تلاوات الحرمين»: يُسأل أعضاء صفحة القارئ على منصة التطبيق.
// الاحتساب: من يضغط تُحسب له المهمة (tasks.credited_member_id) في التقارير والمكتب.
// بلا ضغط خلال 6 ساعات ⇐ تبقى لصاحبها في الجدول (والإضافي لا يُنشأ).
// رسالة واحدة: نصها يقول إن المهمة اكتملت — بلا رسالة «تم إكمال مهمة» منفصلة.

const TIMEOUT_HOURS = 6;
const PREFIX = "pa:";
export const DESIGN_EXTRA_SOURCE = "design_extra";

function rowsOf(result: any): any[] {
  return Array.isArray(result) ? result : (result?.rows ?? []);
}
function intArray(ids: number[]) {
  const clean = ids.map(Number).filter((n) => Number.isInteger(n));
  return sql`${`{${clean.join(",")}}`}::int[]`;
}
const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

let ready: Promise<void> | null = null;
export function ensurePublishAttributionSchema() {
  if (!ready) {
    ready = (async () => {
      await db.execute(sql`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS credited_member_id integer`);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS publish_attribution (
          id serial PRIMARY KEY,
          source text NOT NULL,                 -- design | app
          ref_id integer NOT NULL,              -- telegram_channel_posts.id
          mode text NOT NULL,                   -- task | extra
          task_id integer,                      -- المهمة الموثَّقة (أو مهمة اليوم للإضافي)
          title text NOT NULL,
          link text,
          candidates integer[] NOT NULL DEFAULT '{}',
          status text NOT NULL DEFAULT 'pending', -- pending | member | admin | timeout | no_members
          posted_by_member_id integer,
          extra_task_id integer,
          asked_at timestamptz NOT NULL DEFAULT now(),
          attributed_at timestamptz,
          attributed_by_user_id integer,
          UNIQUE (source, ref_id)
        )`);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS publish_attribution_messages (
          id serial PRIMARY KEY,
          attribution_id integer NOT NULL,
          chat_id text NOT NULL,
          message_id bigint NOT NULL,
          base_text text NOT NULL,
          is_admin boolean NOT NULL DEFAULT false,
          created_at timestamptz NOT NULL DEFAULT now()
        )`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_pub_attr_msgs ON publish_attribution_messages(attribution_id)`);
      // لحظة التفعيل: المنشورات الأقدم لا تُسأل عنها (الجديد فقط).
      await db.execute(sql`CREATE TABLE IF NOT EXISTS publish_attribution_since (id integer PRIMARY KEY DEFAULT 1, since timestamptz NOT NULL DEFAULT now())`);
      await db.execute(sql`INSERT INTO publish_attribution_since (id) VALUES (1) ON CONFLICT DO NOTHING`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

let sinceCache: Date | null = null;
export async function publishAttributionSince(): Promise<Date> {
  if (sinceCache) return sinceCache;
  await ensurePublishAttributionSchema();
  const [r] = rowsOf(await db.execute(sql`SELECT since FROM publish_attribution_since WHERE id = 1`));
  sinceCache = new Date(r.since);
  return sinceCache;
}
export async function attributionActiveFor(publishedAt: Date): Promise<boolean> {
  return publishedAt.getTime() >= (await publishAttributionSince()).getTime();
}

async function memberNames(ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const rows = rowsOf(await db.execute(sql`SELECT id, name FROM members WHERE id = ANY(${intArray(ids)})`));
  return new Map(rows.map((r) => [Number(r.id), String(r.name)]));
}
async function adminMemberIds(): Promise<Set<number>> {
  const rows = rowsOf(await db.execute(sql`SELECT member_id FROM app_users WHERE role = 'admin' AND member_id IS NOT NULL`));
  return new Set(rows.map((r) => Number(r.member_id)));
}
async function pageMembers(pageIds: number[]): Promise<number[]> {
  if (pageIds.length === 0) return [];
  const rows = rowsOf(await db.execute(sql`
    SELECT DISTINCT m.id FROM page_members pm JOIN members m ON m.id = pm.member_id
    WHERE pm.page_id = ANY(${intArray(pageIds)}) AND m.is_active = true ORDER BY m.id`));
  return rows.map((r) => Number(r.id));
}
async function taskMembers(taskId: number | null): Promise<number[]> {
  if (!taskId) return [];
  const rows = rowsOf(await db.execute(sql`
    SELECT DISTINCT m.id FROM members m WHERE m.is_active = true AND (
      m.id IN (SELECT member_id FROM tasks WHERE id = ${taskId}) OR m.id IN (SELECT member_id FROM task_members WHERE task_id = ${taskId}))
    ORDER BY m.id`));
  return rows.map((r) => Number(r.id));
}

type Recipient = { chatId: string; userId: number | null; memberId: number | null; role: string };
const recipientSelect = sql`
  SELECT DISTINCT r.chat_id, u.id AS user_id, COALESCE(r.member_id, u.member_id) AS member_id, COALESCE(u.role, 'member') AS role
  FROM telegram_recipients r LEFT JOIN app_users u ON u.id = r.user_id
  WHERE r.is_enabled = true AND (u.id IS NULL OR (u.is_approved = true AND u.is_frozen = false))`;
const toRecipient = (r: any): Recipient => ({ chatId: String(r.chat_id), userId: r.user_id == null ? null : Number(r.user_id), memberId: r.member_id == null ? null : Number(r.member_id), role: String(r.role) });
async function recipientsForMembers(memberIds: number[]): Promise<Recipient[]> {
  if (memberIds.length === 0) return [];
  return rowsOf(await db.execute(sql`${recipientSelect} AND COALESCE(r.member_id, u.member_id) = ANY(${intArray(memberIds)})`)).map(toRecipient);
}
async function adminRecipients(): Promise<Recipient[]> {
  return rowsOf(await db.execute(sql`${recipientSelect} AND u.role = 'admin'`)).map(toRecipient);
}

async function sendAndStore(attributionId: number, chatId: string, text: string, keyboard: unknown[][], isAdmin: boolean) {
  const result = await callTelegramApi<{ message_id: number }>("sendMessage", {
    chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true,
    ...(keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  });
  if (result.ok && result.result?.message_id) {
    await db.execute(sql`INSERT INTO publish_attribution_messages (attribution_id, chat_id, message_id, base_text, is_admin)
      VALUES (${attributionId}, ${chatId}, ${result.result.message_id}, ${text}, ${isAdmin})`);
    return true;
  }
  return false;
}
async function finalizeMessages(attributionId: number, footer: string) {
  const messages = rowsOf(await db.execute(sql`SELECT chat_id, message_id, base_text FROM publish_attribution_messages WHERE attribution_id = ${attributionId}`));
  for (const m of messages) {
    await callTelegramApi("editMessageText", {
      chat_id: String(m.chat_id), message_id: Number(m.message_id),
      text: `${String(m.base_text)}\n\n${footer}`, parse_mode: "HTML", disable_web_page_preview: true,
    });
  }
}

type Attr = { id: number; source: "design" | "app"; mode: "task" | "extra"; taskId: number | null; title: string; link: string | null; candidates: number[] };

function texts(a: Attr, single: boolean, taskTitle: string | null) {
  const open = a.link ? `<a href="${esc(a.link)}">فتح المنشور</a>` : "";
  if (a.source === "design") {
    const head = [`🎨 <b>${a.mode === "extra" ? "تصميم إضافي" : "تصميم جديد"} في قناة «تصاميم الحرمين»</b>`, esc(a.title), open, ""];
    if (a.mode === "task") head.push(`✅ اكتملت مهمة: ${esc(taskTitle ?? "")}`);
    else head.push("➕ مهمة اليوم مكتملة مسبقًا — هذا تصميم إضافي.");
    const ask = a.mode === "task"
      ? (single ? `\nسُجّلت باسمك. اضغطي الزر للاعتماد خلال ${TIMEOUT_HOURS} ساعات.` : `\nمن نشرت هذا التصميم؟ أول من تضغط تُحسب لها (خلال ${TIMEOUT_HOURS} ساعات).`)
      : `\nمن نشرت هذا التصميم؟ تُسجَّل مهمة إضافية مكتملة لمن تضغط (خلال ${TIMEOUT_HOURS} ساعات).`;
    return { head, ask, button: single && a.mode === "task" ? "✅ أعتمد أني نشرته" : "✋ نعم، أنا نشرته" };
  }
  const head = [`📱 <b>تلاوة جديدة في «تطبيق تلاوات الحرمين»</b>`, esc(a.title), open, "", `✅ اكتملت مهمة: ${esc(taskTitle ?? "")}`];
  const ask = single ? `\nسُجّلت باسمك. اضغط الزر للاعتماد خلال ${TIMEOUT_HOURS} ساعات.` : `\nمن نشر هذه التلاوة في التطبيق؟ أول من يضغط تُحسب له (خلال ${TIMEOUT_HOURS} ساعات).`;
  return { head, ask, button: single ? "✅ أعتمد أني نشرته" : "✋ نعم، أنا نشرته" };
}

async function taskTitle(taskId: number | null) {
  if (!taskId) return null;
  const [t] = rowsOf(await db.execute(sql`SELECT title FROM tasks WHERE id = ${taskId}`));
  return t ? String(t.title).replace(/^https?:\/\/\S+\s+/, "") : null;
}

async function sendAsk(a: Attr): Promise<number> {
  const names = await memberNames(a.candidates);
  const admins0 = await adminMemberIds();
  const single = a.candidates.filter((id) => !admins0.has(id)).length === 1;
  const t = texts(a, single, await taskTitle(a.taskId));
  const cb = `${PREFIX}${a.id}:`;
  let delivered = 0;
  const admins = await adminRecipients();
  const sent = new Set<string>();
  for (const admin of admins) {
    if (sent.has(admin.chatId)) continue;
    sent.add(admin.chatId);
    const keyboard = a.candidates.map((id) => [{ text: names.get(id) ?? `عضو ${id}`, callback_data: `${cb}m${id}` }]);
    const who = a.candidates.length ? `الأعضاء: ${a.candidates.map((id) => esc(names.get(id) ?? id)).join("، ")}` : "⚠️ لا يوجد أعضاء في الصفحة";
    const after = a.mode === "task" ? "تبقى لصاحبها في الجدول" : "لا تُنشأ مهمة إضافية";
    if (await sendAndStore(a.id, admin.chatId, `${t.head.join("\n")}\n${who}\n<i>(نسخة المدير — اختر الناشر إن لم يحدده الأعضاء. بعد ${TIMEOUT_HOURS} ساعات بلا ضغط ${after})</i>`, keyboard, true)) delivered++;
  }
  for (const member of await recipientsForMembers(a.candidates)) {
    if (sent.has(member.chatId)) continue;
    sent.add(member.chatId);
    if (await sendAndStore(a.id, member.chatId, [...t.head, t.ask].join("\n"), [[{ text: t.button, callback_data: `${cb}me` }]], false)) delivered++;
  }
  return delivered;
}

// يبدأ السؤال لمنشور. pageIds = صفحات المعنيين (صفحة القناة للتصاميم، صفحة القارئ على منصة التطبيق).
export async function startPublishAttribution(input: {
  source: "design" | "app"; refId: number; mode: "task" | "extra"; taskId: number | null; title: string; link: string | null; pageIds: number[];
}): Promise<void> {
  await ensurePublishAttributionSchema();
  let candidates = await pageMembers(input.pageIds);
  if (candidates.length === 0 && input.mode === "task") candidates = await taskMembers(input.taskId);
  const inserted = rowsOf(await db.execute(sql`
    INSERT INTO publish_attribution (source, ref_id, mode, task_id, title, link, candidates, status)
    VALUES (${input.source}, ${input.refId}, ${input.mode}, ${input.taskId}, ${input.title.slice(0, 300)}, ${input.link}, ${intArray(candidates)}, ${candidates.length ? "pending" : "no_members"})
    ON CONFLICT (source, ref_id) DO NOTHING RETURNING id`));
  if (inserted.length === 0) return;
  const id = Number(inserted[0].id);
  const delivered = await sendAsk({ id, source: input.source, mode: input.mode, taskId: input.taskId, title: input.title, link: input.link, candidates });
  // لم تصل رسالة لأحد ⇐ رسالة الإكمال العادية للمدير (لا تضيع معلومة الإكمال).
  if (delivered === 0 && input.mode === "task" && input.taskId) await sendDeferredCompletion(input.taskId);
}

// مهمة إضافية مكتملة لتصميم بعد مهمة اليوم.
async function createDesignExtraTask(attr: any, memberId: number): Promise<number | null> {
  const [p] = rowsOf(await db.execute(sql`
    SELECT p.post_url, p.published_at, t.platform_id, t.page_id, t.due_date, t.title AS day_title
    FROM telegram_channel_posts p LEFT JOIN tasks t ON t.id = ${attr.task_id == null ? null : Number(attr.task_id)}
    WHERE p.id = ${Number(attr.ref_id)}`));
  if (!p || !p.platform_id) return null;
  const title = "تصميم إضافي — تصاميم الحرمين — تلقرام";
  const url = String(p.post_url ?? attr.link ?? "");
  const [t] = rowsOf(await db.execute(sql`
    INSERT INTO tasks (title, description, platform_id, member_id, page_id, status, start_date, due_date, completed_at, submission_url, source, assignee_note, credited_member_id)
    VALUES (${title}, ${`مهمة إضافية: تصميم نُشر بعد إكمال مهمة اليوم — اعتمدته العضو من تيليجرام`}, ${Number(p.platform_id)}, ${memberId},
      ${p.page_id == null ? null : Number(p.page_id)}, 'completed', ${p.due_date}, ${p.due_date}, ${new Date(p.published_at).toISOString()}::timestamptz AT TIME ZONE 'UTC',
      ${url}, ${DESIGN_EXTRA_SOURCE}, 'مهمة إضافية', ${memberId})
    RETURNING id`));
  const taskId = Number(t.id);
  if (url) await db.execute(sql`INSERT INTO task_proofs (task_id, url, note) VALUES (${taskId}, ${url}, 'تصميم إضافي — اعتمدته العضو من تيليجرام')`);
  await db.execute(sql`INSERT INTO activity_log (user_name, action, entity_type, entity_id, entity_name) VALUES ('اعتماد الناشر (التصاميم)', 'design_extra_task_created', 'task', ${taskId}, ${title})`).catch(() => {});
  await db.execute(sql`UPDATE publish_attribution SET extra_task_id = ${taskId} WHERE id = ${Number(attr.id)}`);
  return taskId;
}

export async function handlePublishAttributionCallback(callback: any): Promise<boolean> {
  const data = typeof callback?.data === "string" ? callback.data : "";
  if (!data.startsWith(PREFIX)) return false;
  await ensurePublishAttributionSchema();
  const answer = (text: string) => callTelegramApi("answerCallbackQuery", { callback_query_id: callback.id, text, show_alert: false });
  const match = /^pa:(\d+):(me|m(\d+))$/.exec(data);
  const chatId = callback?.message?.chat?.id != null ? String(callback.message.chat.id) : "";
  if (!match || !chatId) { await answer("طلب غير صالح"); return true; }
  const id = Number(match[1]);
  const [user] = rowsOf(await db.execute(sql`${recipientSelect} AND r.chat_id = ${chatId} LIMIT 1`)).map(toRecipient);
  if (!user) { await answer("حسابك غير مربوط بالموقع"); return true; }
  const [attr] = rowsOf(await db.execute(sql`SELECT * FROM publish_attribution WHERE id = ${id}`));
  if (!attr) { await answer("المنشور غير موجود"); return true; }
  if (attr.status !== "pending") {
    const names = await memberNames([Number(attr.posted_by_member_id ?? 0)].filter(Boolean));
    await answer(attr.posted_by_member_id ? `سبق تحديده: ${names.get(Number(attr.posted_by_member_id)) ?? "—"}` : "انتهى وقت هذا السؤال");
    return true;
  }
  const candidates: number[] = (attr.candidates ?? []).map(Number);
  let memberId: number;
  let how: "member" | "admin";
  if (match[2] === "me") {
    if (user.memberId == null || !candidates.includes(user.memberId)) { await answer("لست من أعضاء هذه الصفحة"); return true; }
    memberId = user.memberId; how = "member";
  } else {
    if (user.role !== "admin") { await answer("هذا الاختيار للمدير فقط"); return true; }
    memberId = Number(match[3]);
    if (!candidates.includes(memberId)) { await answer("العضو ليس من أعضاء الصفحة"); return true; }
    how = "admin";
  }
  const updated = rowsOf(await db.execute(sql`UPDATE publish_attribution SET posted_by_member_id = ${memberId}, status = ${how},
    attributed_at = now(), attributed_by_user_id = ${user.userId} WHERE id = ${id} AND status = 'pending' RETURNING id`));
  if (updated.length === 0) { await answer("سبق تحديده"); return true; }
  const name = (await memberNames([memberId])).get(memberId) ?? `عضو ${memberId}`;
  let note = "";
  if (attr.mode === "task" && attr.task_id) {
    await db.execute(sql`UPDATE tasks SET credited_member_id = ${memberId} WHERE id = ${Number(attr.task_id)}`);
    note = "\nتُحسب المهمة له في التقارير والمكتب.";
  } else if (attr.mode === "extra") {
    const extraId = await createDesignExtraTask(attr, memberId).catch((e) => { console.error("[publish-attribution] مهمة إضافية:", e); return null; });
    if (extraId) note = `\n➕ أُضيفت مهمة إضافية مكتملة (#${extraId})`;
  }
  await finalizeMessages(id, `✅ <b>الناشر: ${esc(name)}</b>${how === "admin" ? " (حدّده المدير)" : ""}${note}`);
  await answer(`تم — سُجّل باسم ${name}`);
  return true;
}

// بعد 6 ساعات بلا ضغط ⇐ المهمة تبقى لصاحبها في الجدول، والإضافي لا يُنشأ.
export async function processPublishAttributionTimeouts(): Promise<number> {
  await ensurePublishAttributionSchema();
  const rows = rowsOf(await db.execute(sql`UPDATE publish_attribution SET status = 'timeout', attributed_at = now()
    WHERE status = 'pending' AND asked_at < now() - make_interval(hours => ${TIMEOUT_HOURS}) RETURNING id, mode`));
  for (const r of rows) {
    await finalizeMessages(Number(r.id), r.mode === "extra"
      ? `⏱ <b>لم يعتمده أحد خلال ${TIMEOUT_HOURS} ساعات — لم تُسجَّل مهمة إضافية</b>`
      : `⏱ <b>لم يعتمده أحد خلال ${TIMEOUT_HOURS} ساعات — بقيت المهمة لصاحبها في الجدول</b>`);
  }
  return rows.length;
}

// عند ربط عضو بتيليجرام: تصله الأسئلة التي ما زالت تنتظر وهو من أعضائها.
export async function sendPendingPublishToChat(chatId: string): Promise<number> {
  await ensurePublishAttributionSchema();
  const [rec] = rowsOf(await db.execute(sql`${recipientSelect} AND r.chat_id = ${chatId} LIMIT 1`)).map(toRecipient);
  if (!rec?.memberId) return 0;
  const items = rowsOf(await db.execute(sql`SELECT a.* FROM publish_attribution a
    WHERE a.status = 'pending' AND ${rec.memberId} = ANY(a.candidates)
      AND NOT EXISTS (SELECT 1 FROM publish_attribution_messages m WHERE m.attribution_id = a.id AND m.chat_id = ${chatId})`));
  let sent = 0;
  const admins0 = await adminMemberIds();
  for (const a of items) {
    const candidates: number[] = (a.candidates ?? []).map(Number);
    const attr: Attr = { id: Number(a.id), source: a.source, mode: a.mode, taskId: a.task_id == null ? null : Number(a.task_id), title: String(a.title), link: a.link ?? null, candidates };
    const t = texts(attr, candidates.filter((id) => !admins0.has(id)).length === 1, await taskTitle(attr.taskId));
    if (await sendAndStore(attr.id, chatId, [...t.head, t.ask].join("\n"), [[{ text: t.button, callback_data: `${PREFIX}${attr.id}:me` }]], false)) sent++;
  }
  return sent;
}

// سجل للمدير.
export async function publishAttributionLog(days = 7) {
  await ensurePublishAttributionSchema();
  return rowsOf(await db.execute(sql`
    SELECT a.id, a.source, a.mode, a.task_id, a.title, a.link, a.status, a.extra_task_id, a.asked_at, m.name AS posted_by
    FROM publish_attribution a LEFT JOIN members m ON m.id = a.posted_by_member_id
    WHERE a.asked_at > now() - make_interval(days => ${Math.max(1, Math.min(60, days))}) ORDER BY a.id DESC LIMIT 300`));
}
