import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { callTelegramApi } from "./telegram";
import { documentTaskAutomatically, sendDeferredCompletion } from "./auto-documentation";

// «اعتماد الناشر» لمقاطع اليوتيوب (الإصدار 92، قرارات المدير 2026-11-30):
// - كل مقطع عام يُنشر في القنوات المراقَبة يوثَّق بلا علامة في الوصف، ثم يُسأل الأعضاء في تلقرام:
//   • المستلمون = أعضاء صفحة القارئ في «المنصات والصفحات» (لا المسؤولون عن المهمة) — قرار 2026-11-30.
//   • عضو واحد (غير المدير) ⇐ رسالة له بزر «✅ أعتمد أني نشرته» (لا تُحسب له حتى يضغط).
//   • مهمة لأكثر من عضو ⇐ رسالة لكلٍّ منهم بزر «✋ نعم، أنا نشرته» — أول ضغطة تُثبت الناشر.
//   • مهمتان (شؤون + تلفزيون) ⇐ لا توثيق حتى يختار العضو النوع بزرّين؛ ضغطه يوثّق المختارة ويسجّلها باسمه.
//   • بلا مهمة ⇐ «هل أنت من نشره؟» لأعضاء صفحة القارئ على يوتيوب؛ يُسجَّل عملًا إضافيًا لمن يضغط.
// - نسخة للمدير بأزرار بأسماء الأعضاء (وبزرَّي النوع في حالة الاختيار).
// - لا ضغطة خلال 6 ساعات ⇐ «بلا ناشر» (والمهمة تبقى مكتملة؛ وفي حالة الاختيار يذهب المقطع للمراجعة).

const TIMEOUT_HOURS = 6;
const PREFIX = "yta:";

function rowsOf(result: any): any[] {
  return Array.isArray(result) ? result : (result?.rows ?? []);
}
function intArray(ids: number[]) {
  const clean = ids.map(Number).filter((n) => Number.isInteger(n));
  return sql`${`{${clean.join(",")}}`}::int[]`;
}
const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

let ready: Promise<void> | null = null;
export function ensureYoutubeAttributionSchema() {
  if (!ready) {
    ready = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS youtube_attribution (
          video_row_id integer PRIMARY KEY,
          kind text NOT NULL,                 -- task | choose | no_task
          task_id integer,
          choice_task_ids integer[],
          candidates integer[] NOT NULL DEFAULT '{}',
          status text NOT NULL DEFAULT 'pending', -- pending | member | admin | timeout | no_members
          posted_by_member_id integer,
          asked_at timestamptz NOT NULL DEFAULT now(),
          attributed_at timestamptz,
          attributed_by_user_id integer
        )`);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS youtube_attribution_messages (
          id serial PRIMARY KEY,
          video_row_id integer NOT NULL,
          chat_id text NOT NULL,
          message_id bigint NOT NULL,
          base_text text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        )`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_yt_attr_msgs_video ON youtube_attribution_messages(video_row_id)`);
      // المهمة الإضافية المنشأة لمقطع بلا مهمة (الإصدار 94).
      await db.execute(sql`ALTER TABLE youtube_attribution ADD COLUMN IF NOT EXISTS extra_task_id integer`);
      // لحظة إلغاء العلامة: ما نُشر قبلها يبقى بالقواعد القديمة (لا رسائل على مقاطع قديمة).
      await db.execute(sql`CREATE TABLE IF NOT EXISTS youtube_markerless (id integer PRIMARY KEY DEFAULT 1, since timestamptz NOT NULL DEFAULT now())`);
      await db.execute(sql`INSERT INTO youtube_markerless (id) VALUES (1) ON CONFLICT DO NOTHING`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

let sinceCache: Date | null = null;
export async function markerlessSince(): Promise<Date> {
  if (sinceCache) return sinceCache;
  await ensureYoutubeAttributionSchema();
  const [r] = rowsOf(await db.execute(sql`SELECT since FROM youtube_markerless WHERE id = 1`));
  sinceCache = new Date(r.since);
  return sinceCache;
}

async function memberNames(ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const rows = rowsOf(await db.execute(sql`SELECT id, name FROM members WHERE id = ANY(${intArray(ids)})`));
  return new Map(rows.map((r) => [Number(r.id), String(r.name)]));
}
// أعضاء المهمة النشطون (المسؤول + الأعضاء الإضافيون).
async function taskMembers(taskIds: number[]): Promise<number[]> {
  if (taskIds.length === 0) return [];
  const rows = rowsOf(await db.execute(sql`
    SELECT DISTINCT m.id FROM members m WHERE m.is_active = true AND (
      m.id IN (SELECT member_id FROM tasks WHERE id = ANY(${intArray(taskIds)}) AND member_id IS NOT NULL)
      OR m.id IN (SELECT member_id FROM task_members WHERE task_id = ANY(${intArray(taskIds)})))
    ORDER BY m.id`));
  return rows.map((r) => Number(r.id));
}
// أعضاء مرتبطون بحساب مدير (لا يُحسبون عند تحديد «عضو واحد»: نسخة المدير تصلهم دائمًا).
async function adminMemberIds(): Promise<Set<number>> {
  const rows = rowsOf(await db.execute(sql`SELECT member_id FROM app_users WHERE role = 'admin' AND member_id IS NOT NULL`));
  return new Set(rows.map((r) => Number(r.member_id)));
}
// أعضاء صفحة القارئ على منصة القناة.
export async function channelMembers(platformId: number, reciterId: number): Promise<number[]> {
  const rows = rowsOf(await db.execute(sql`
    SELECT DISTINCT m.id FROM page_members pm
    JOIN platform_pages p ON p.id = pm.page_id
    JOIN members m ON m.id = pm.member_id
    WHERE p.platform_id = ${platformId} AND p.reciter_id = ${reciterId} AND m.is_active = true
    ORDER BY m.id`));
  return rows.map((r) => Number(r.id));
}

type Recipient = { chatId: string; userId: number | null; memberId: number | null; role: string };
// المستلمون: سجل تلقرام مربوط بالعضو مباشرة (member_id) أو عبر حساب الموقع (app_users.member_id).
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

async function sendAndStore(videoRowId: number, chatId: string, text: string, keyboard: unknown[][]) {
  const result = await callTelegramApi<{ message_id: number }>("sendMessage", {
    chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true,
    ...(keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  });
  if (result.ok && result.result?.message_id) {
    await db.execute(sql`INSERT INTO youtube_attribution_messages (video_row_id, chat_id, message_id, base_text)
      VALUES (${videoRowId}, ${chatId}, ${result.result.message_id}, ${text})`);
    return true;
  }
  return false;
}
async function finalizeMessages(videoRowId: number, footer: string) {
  const messages = rowsOf(await db.execute(sql`SELECT chat_id, message_id, base_text FROM youtube_attribution_messages WHERE video_row_id = ${videoRowId}`));
  for (const m of messages) {
    await callTelegramApi("editMessageText", {
      chat_id: String(m.chat_id), message_id: Number(m.message_id),
      text: `${String(m.base_text)}\n\n${footer}`, parse_mode: "HTML", disable_web_page_preview: true,
    });
  }
}

type VideoInfo = { videoRowId: number; title: string; url: string; channelName: string };
const FILMING_LABEL: Record<string, string> = { tv: "📺 تصوير التلفزيون", affairs: "🎥 تصوير الشؤون" };

async function taskInfo(taskIds: number[]) {
  if (taskIds.length === 0) return [];
  return rowsOf(await db.execute(sql`SELECT id, title, filming_type FROM tasks WHERE id = ANY(${intArray(taskIds)}) ORDER BY id`))
    .map((r) => ({ id: Number(r.id), title: String(r.title), filmingType: r.filming_type == null ? null : String(r.filming_type) }));
}

// يرسل رسائل السؤال حسب نوع الحالة (يُستدعى عند البدء، وبعد أن يحدد المدير نوع التصوير).
async function sendAsk(v: VideoInfo, kind: "task" | "choose" | "no_task", candidates: number[], taskIds: number[]): Promise<number> {
  let delivered = 0;
  const names = await memberNames(candidates);
  const tasks = await taskInfo(taskIds);
  const head = [`🎬 <b>مقطع جديد على يوتيوب — ${esc(v.channelName)}</b>`, esc(v.title), `<a href="${esc(v.url)}">فتح المقطع</a>`, ""];
  let memberText: string;
  let memberKeyboard: unknown[][];
  const admins0 = await adminMemberIds();
  const single = kind === "task" && candidates.filter((id) => !admins0.has(id)).length === 1;
  if (kind === "task") {
    head.push(`✅ وُثّقت به المهمة: ${esc(tasks[0]?.title ?? "")}`);
    memberText = [...head, single
      ? `\nسُجّلت باسمك. اضغط الزر لاعتمادها خلال ${TIMEOUT_HOURS} ساعات.`
      : `\nمن نشر هذا المقطع؟ أول من يضغط تُحسب له المهمة (خلال ${TIMEOUT_HOURS} ساعات).`].join("\n");
    memberKeyboard = [[{ text: single ? "✅ أعتمد أني نشرته" : "✋ نعم، أنا نشرته", callback_data: `${PREFIX}${v.videoRowId}:me` }]];
  } else if (kind === "choose") {
    head.push("يطابق مهمتين لنفس الصلاة. أي مهمة هذا المقطع؟");
    memberText = [...head, `\nضغطك يوثّق المهمة المختارة ويسجّلها باسمك (خلال ${TIMEOUT_HOURS} ساعات).`].join("\n");
    memberKeyboard = [tasks.map((t) => ({ text: FILMING_LABEL[t.filmingType ?? "affairs"] ?? "🎥 تصوير الشؤون", callback_data: `${PREFIX}${v.videoRowId}:k${t.id}` }))];
  } else {
    head.push("⚪ لا تقابله مهمة في الموقع.");
    memberText = [...head, `\nهل أنت من نشره؟ يُسجَّل عملًا إضافيًا لمن يضغط (خلال ${TIMEOUT_HOURS} ساعات).`].join("\n");
    memberKeyboard = [[{ text: "✋ نعم، أنا نشرته", callback_data: `${PREFIX}${v.videoRowId}:me` }]];
  }

  const admins = await adminRecipients();
  const adminChats = new Set(admins.map((a) => a.chatId));
  const sent = new Set<string>();
  for (const admin of admins) {
    if (sent.has(admin.chatId)) continue;
    sent.add(admin.chatId);
    const keyboard: unknown[][] = kind === "choose"
      ? [tasks.map((t) => ({ text: FILMING_LABEL[t.filmingType ?? "affairs"] ?? "🎥 تصوير الشؤون", callback_data: `${PREFIX}${v.videoRowId}:k${t.id}` }))]
      : candidates.map((id) => [{ text: names.get(id) ?? `عضو ${id}`, callback_data: `${PREFIX}${v.videoRowId}:m${id}` }]);
    const who = candidates.length ? `الأعضاء: ${candidates.map((id) => esc(names.get(id) ?? id)).join("، ")}` : "⚠️ لا يوجد أعضاء لهذه المهمة/القناة";
    const hint = kind === "choose" ? "اختر النوع إن لم يختره الأعضاء." : "اختر الناشر إن لم يحدده الأعضاء.";
    if (await sendAndStore(v.videoRowId, admin.chatId, `${head.join("\n")}\n${who}\n<i>(نسخة المدير — ${hint} بعد ${TIMEOUT_HOURS} ساعات بلا ضغط تبقى المهمة لصاحبها في الجدول)</i>`, keyboard)) delivered++;
  }
  for (const member of await recipientsForMembers(candidates)) {
    if (sent.has(member.chatId) || adminChats.has(member.chatId)) continue;
    sent.add(member.chatId);
    if (await sendAndStore(v.videoRowId, member.chatId, memberText, memberKeyboard)) delivered++;
  }
  return delivered;
}

// ── المهام الإضافية (الإصدار 94، قرار المدير 2026-11-30) ─────────────────────────────────────
// مقطع بلا مهمة يعتمده عضو ⇐ مهمة مكتملة «إضافية» باسمه (source = youtube_extra)، تُحسب في التقارير والمكتب.
export const EXTRA_SOURCE = "youtube_extra";
async function createExtraTask(videoRowId: number, memberId: number): Promise<number | null> {
  const [v] = rowsOf(await db.execute(sql`
    SELECT v.url, v.title, v.published_at, c.platform_id, c.reciter_id, r.name AS reciter, r.mosque,
      (SELECT p.id FROM platform_pages p WHERE p.platform_id = c.platform_id AND p.reciter_id = c.reciter_id ORDER BY p.id LIMIT 1) AS page_id
    FROM youtube_videos v JOIN youtube_channels c ON c.id = v.channel_row_id LEFT JOIN reciters r ON r.id = c.reciter_id
    WHERE v.id = ${videoRowId}`));
  if (!v) return null;
  const published = new Date(v.published_at);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(published);
  const title = `مقطع إضافي — ${v.reciter ?? "قارئ"} — يوتيوب`;
  const [t] = rowsOf(await db.execute(sql`
    INSERT INTO tasks (title, description, platform_id, member_id, reciter_id, page_id, status, start_date, due_date, completed_at, submission_url, source, assignee_note, mosque)
    VALUES (${title}, ${`مهمة إضافية: مقطع يوتيوب نُشر بلا مهمة في الجدول — ${String(v.title).slice(0, 200)}`}, ${Number(v.platform_id)}, ${memberId},
      ${v.reciter_id == null ? null : Number(v.reciter_id)}, ${v.page_id == null ? null : Number(v.page_id)}, 'completed',
      ${`${day} 00:00:00`}::timestamp, ${`${day} 00:00:00`}::timestamp, ${published.toISOString()}::timestamptz AT TIME ZONE 'UTC', ${String(v.url)}, ${EXTRA_SOURCE}, 'مهمة إضافية', ${v.mosque == null ? null : String(v.mosque)})
    RETURNING id`));
  const taskId = Number(t.id);
  await db.execute(sql`INSERT INTO task_proofs (task_id, url, note) VALUES (${taskId}, ${String(v.url)}, ${`مهمة إضافية من مقطع يوتيوب بلا مهمة — اعتمده العضو من تيليجرام`})`);
  await db.execute(sql`INSERT INTO activity_log (user_name, action, entity_type, entity_id, entity_name) VALUES ('اعتماد الناشر (يوتيوب)', 'youtube_extra_task_created', 'task', ${taskId}, ${title})`).catch(() => {});
  await db.execute(sql`UPDATE youtube_attribution SET extra_task_id = ${taskId} WHERE video_row_id = ${videoRowId}`);
  return taskId;
}
// ظهرت مهمة حقيقية لنفس المقطع (إعادة الفحص أو الربط اليدوي) ⇐ المهمة الإضافية إلى السلة، والناشر يبقى.
export async function onYoutubeVideoLinkedToTask(videoRowId: number, taskId: number): Promise<void> {
  await ensureYoutubeAttributionSchema();
  const [a] = rowsOf(await db.execute(sql`SELECT extra_task_id FROM youtube_attribution WHERE video_row_id = ${videoRowId}`));
  if (!a) return;
  if (a.extra_task_id) {
    await db.execute(sql`UPDATE tasks SET deleted_at = now() WHERE id = ${Number(a.extra_task_id)} AND source = ${EXTRA_SOURCE} AND deleted_at IS NULL`);
  }
  await db.execute(sql`UPDATE youtube_attribution SET kind = CASE WHEN kind = 'no_task' THEN 'task' ELSE kind END, task_id = ${taskId}, extra_task_id = NULL WHERE video_row_id = ${videoRowId}`);
}

// يُستدعى من مراقبة يوتيوب بعد معالجة مقطع جديد (بلا علامة، بعد لحظة الإلغاء، خارج وضع التجربة).
export async function startYoutubeAttribution(input: {
  videoRowId: number; title: string; url: string; channelName: string; platformId: number; reciterId: number;
  status: string; matchedTaskId: number | null; choiceTaskIds?: number[];
}): Promise<void> {
  await ensureYoutubeAttributionSchema();
  const [existing] = rowsOf(await db.execute(sql`SELECT kind, task_id FROM youtube_attribution WHERE video_row_id = ${input.videoRowId}`));
  if (existing) {
    // سبق السؤال (مثلًا «بلا مهمة») ثم وُثّق لاحقًا بإعادة الفحص: نربط المهمة فقط بلا رسائل جديدة.
    if (input.status === "documented" && input.matchedTaskId && !existing.task_id) {
      await onYoutubeVideoLinkedToTask(input.videoRowId, input.matchedTaskId);
    }
    return;
  }
  let kind: "task" | "choose" | "no_task";
  let taskIds: number[] = [];
  let candidates: number[];
  // المستلمون = أعضاء صفحة القارئ في «المنصات والصفحات» (قرار المدير 2026-11-30)، وإن كانت الصفحة بلا أعضاء فالمسؤولون عن المهمة.
  if (input.status === "documented" && input.matchedTaskId) {
    kind = "task"; taskIds = [input.matchedTaskId];
  } else if (input.status === "awaiting_choice" && input.choiceTaskIds?.length) {
    kind = "choose"; taskIds = input.choiceTaskIds;
  } else {
    kind = "no_task";
  }
  candidates = await channelMembers(input.platformId, input.reciterId);
  if (candidates.length === 0) candidates = await taskMembers(taskIds);
  const inserted = rowsOf(await db.execute(sql`
    INSERT INTO youtube_attribution (video_row_id, kind, task_id, choice_task_ids, candidates, status)
    VALUES (${input.videoRowId}, ${kind}, ${kind === "task" ? taskIds[0] : null}, ${kind === "choose" ? intArray(taskIds) : null},
      ${intArray(candidates)}, ${candidates.length ? "pending" : "no_members"})
    ON CONFLICT (video_row_id) DO NOTHING RETURNING video_row_id`));
  if (inserted.length === 0) return;
  const delivered = await sendAsk({ videoRowId: input.videoRowId, title: input.title, url: input.url, channelName: input.channelName }, kind, candidates, taskIds);
  // لم تصل رسالة اعتماد لأحد ⇐ رسالة «تم إكمال مهمة» العادية للمدير.
  if (delivered === 0 && kind === "task" && taskIds[0]) await sendDeferredCompletion(taskIds[0]);
}

async function videoRow(videoRowId: number) {
  const [v] = rowsOf(await db.execute(sql`
    SELECT v.id, v.title, v.url, v.published_at, c.display_name, c.platform_id, c.reciter_id
    FROM youtube_videos v JOIN youtube_channels c ON c.id = v.channel_row_id WHERE v.id = ${videoRowId}`));
  return v;
}

// توثيق مهمة اختارها العضو/المدير (حالة شؤون/تلفزيون).
async function documentChosen(videoRowId: number, taskId: number): Promise<{ ok: boolean; reason?: string }> {
  const v = await videoRow(videoRowId);
  if (!v) return { ok: false, reason: "المقطع غير موجود" };
  const r = await documentTaskAutomatically({
    taskId, proofUrl: String(v.url), publishedAt: new Date(v.published_at),
    note: `وثّقه النظام من مقطع يوتيوب بعد اختيار نوع التصوير في تلقرام — نُشر بتاريخ ${new Date(v.published_at).toISOString()}`,
    activityUserName: "مراقبة يوتيوب (اختيار من تلقرام)", activityAction: "youtube_video_documented", meta: { videoUrl: String(v.url) },
    skipTelegramCompletion: true,
  });
  if (!r.documented) return { ok: false, reason: r.reason ?? "تعذّر التوثيق" };
  await db.execute(sql`UPDATE youtube_videos SET status = 'documented', matched_task_id = ${taskId}, created_proof_id = ${r.createdProofId},
    decision_reason = 'وُثّق بعد اختيار نوع التصوير في تلقرام', processed_at = now() WHERE id = ${videoRowId}`);
  return { ok: true };
}

// ضغطة زر في تلقرام. ترجع true إن كانت لهذه الخدمة.
export async function handleYoutubeAttributionCallback(callback: any): Promise<boolean> {
  const data = typeof callback?.data === "string" ? callback.data : "";
  if (!data.startsWith(PREFIX)) return false;
  await ensureYoutubeAttributionSchema();
  const answer = (text: string) => callTelegramApi("answerCallbackQuery", { callback_query_id: callback.id, text, show_alert: false });
  const match = /^yta:(\d+):(me|m(\d+)|k(\d+))$/.exec(data);
  const chatId = callback?.message?.chat?.id != null ? String(callback.message.chat.id) : "";
  if (!match || !chatId) { await answer("طلب غير صالح"); return true; }
  const videoRowId = Number(match[1]);

  const [user] = rowsOf(await db.execute(sql`${recipientSelect} AND r.chat_id = ${chatId} LIMIT 1`)).map(toRecipient);
  if (!user) { await answer("حسابك غير مربوط بالموقع"); return true; }
  const [attr] = rowsOf(await db.execute(sql`SELECT * FROM youtube_attribution WHERE video_row_id = ${videoRowId}`));
  if (!attr) { await answer("المقطع غير موجود"); return true; }
  if (attr.status !== "pending") {
    const names = await memberNames([Number(attr.posted_by_member_id ?? 0)].filter(Boolean));
    await answer(attr.posted_by_member_id ? `سبق تحديده: ${names.get(Number(attr.posted_by_member_id)) ?? "—"}` : "انتهى وقت هذا السؤال");
    return true;
  }
  const candidates: number[] = (attr.candidates ?? []).map(Number);
  const isAdmin = user.role === "admin";
  const myMember = user.memberId;

  // اختيار النوع (شؤون/تلفزيون).
  if (match[4]) {
    const taskId = Number(match[4]);
    const choices: number[] = (attr.choice_task_ids ?? []).map(Number);
    if (attr.kind !== "choose" || !choices.includes(taskId)) { await answer("اختيار غير صالح"); return true; }
    const memberPick = myMember != null && candidates.includes(myMember);
    if (!memberPick && !isAdmin) { await answer("لست من أعضاء هذه المهمة"); return true; }
    // قفل: أول ضغطة فقط.
    const locked = rowsOf(await db.execute(sql`UPDATE youtube_attribution SET status = 'choosing' WHERE video_row_id = ${videoRowId} AND status = 'pending' RETURNING video_row_id`));
    if (locked.length === 0) { await answer("سبق الاختيار"); return true; }
    const doc = await documentChosen(videoRowId, taskId);
    if (!doc.ok) {
      await db.execute(sql`UPDATE youtube_attribution SET status = 'pending' WHERE video_row_id = ${videoRowId}`);
      await answer(`تعذّر: ${doc.reason}`);
      return true;
    }
    const [t] = await taskInfo([taskId]);
    const label = FILMING_LABEL[t?.filmingType ?? "affairs"] ?? "";
    if (memberPick) {
      await db.execute(sql`UPDATE youtube_attribution SET kind = 'task', task_id = ${taskId}, status = 'member', posted_by_member_id = ${myMember},
        attributed_at = now(), attributed_by_user_id = ${user.userId} WHERE video_row_id = ${videoRowId}`);
      await db.execute(sql`UPDATE tasks SET credited_member_id = ${myMember} WHERE id = ${taskId}`);
      const names = await memberNames([myMember!]);
      await finalizeMessages(videoRowId, `✅ <b>وُثّقت مهمة ${label} — الناشر: ${esc(names.get(myMember!) ?? "")}</b>`);
      await answer("تم التوثيق وسُجّلت باسمك");
    } else {
      // المدير حدد النوع: تُوثَّق المهمة، ثم يُسأل أعضاؤها من جديد عن الناشر.
      const newCandidates = candidates;
      await db.execute(sql`UPDATE youtube_attribution SET kind = 'task', task_id = ${taskId}, candidates = ${intArray(newCandidates)},
        status = ${newCandidates.length ? "pending" : "no_members"}, asked_at = now() WHERE video_row_id = ${videoRowId}`);
      await finalizeMessages(videoRowId, `☑️ <b>حدد المدير النوع: ${label} — وُثّقت المهمة</b>`);
      await db.execute(sql`DELETE FROM youtube_attribution_messages WHERE video_row_id = ${videoRowId}`);
      const v = await videoRow(videoRowId);
      await sendAsk({ videoRowId, title: String(v.title), url: String(v.url), channelName: String(v.display_name) }, "task", newCandidates, [taskId]);
      await answer("تم التوثيق، وسُئل الأعضاء عن الناشر");
    }
    return true;
  }

  if (attr.kind === "choose") { await answer("اختر نوع التصوير أولًا"); return true; }
  let memberId: number;
  let how: "member" | "admin";
  if (match[2] === "me") {
    if (myMember == null || !candidates.includes(myMember)) { await answer("لست من أعضاء هذه المهمة/القناة"); return true; }
    memberId = myMember; how = "member";
  } else {
    if (!isAdmin) { await answer("هذا الاختيار للمدير فقط"); return true; }
    memberId = Number(match[3]);
    if (!candidates.includes(memberId)) { await answer("العضو ليس من الأعضاء المعنيين"); return true; }
    how = "admin";
  }
  const updated = rowsOf(await db.execute(sql`UPDATE youtube_attribution SET posted_by_member_id = ${memberId}, status = ${how},
    attributed_at = now(), attributed_by_user_id = ${user.userId} WHERE video_row_id = ${videoRowId} AND status = 'pending' RETURNING video_row_id`));
  if (updated.length === 0) { await answer("سبق تحديده"); return true; }
  const names = await memberNames([memberId]);
  const name = names.get(memberId) ?? `عضو ${memberId}`;
  let extraNote = "";
  // من يضغط تُحسب له المهمة في التقارير والمكتب (الإصدار 96).
  if (attr.task_id) {
    await db.execute(sql`UPDATE tasks SET credited_member_id = ${memberId} WHERE id = ${Number(attr.task_id)}`);
    extraNote = "\nتُحسب المهمة له في التقارير والمكتب.";
  }
  if (attr.kind === "no_task" && !attr.task_id) {
    const extraId = await createExtraTask(videoRowId, memberId).catch((e) => { console.error("[youtube-attribution] مهمة إضافية:", e); return null; });
    if (extraId) extraNote = `\n➕ أُضيفت له مهمة إضافية مكتملة (#${extraId})`;
  }
  await finalizeMessages(videoRowId, `✅ <b>الناشر: ${esc(name)}</b>${how === "admin" ? " (حدّده المدير)" : ""}${extraNote}`);
  await answer(`تم — سُجّل باسم ${name}`);
  return true;
}

// بعد 6 ساعات بلا ضغط ⇐ «بلا ناشر». (حالة الاختيار ⇐ المقطع للمراجعة اليدوية، بلا توثيق.)
export async function processYoutubeAttributionTimeouts(): Promise<number> {
  await ensureYoutubeAttributionSchema();
  const rows = rowsOf(await db.execute(sql`UPDATE youtube_attribution SET status = 'timeout', attributed_at = now()
    WHERE status = 'pending' AND asked_at < now() - make_interval(hours => ${TIMEOUT_HOURS}) RETURNING video_row_id, kind`));
  for (const r of rows) {
    if (r.kind === "choose") {
      const reason = `لم يُختر نوع التصوير (شؤون/تلفزيون) في تلقرام خلال ${TIMEOUT_HOURS} ساعات — بحاجة ربط يدوي`;
      await db.execute(sql`UPDATE youtube_videos SET status = 'needs_review', decision_reason = ${reason}, processed_at = now()
        WHERE id = ${Number(r.video_row_id)} AND status = 'awaiting_choice'`);
      await finalizeMessages(Number(r.video_row_id), `⏱ <b>لم يُختر النوع خلال ${TIMEOUT_HOURS} ساعات — حُوّل للمراجعة في الموقع، و«بلا ناشر»</b>`);
    } else {
      await finalizeMessages(Number(r.video_row_id), `⏱ <b>لم يعتمده أحد خلال ${TIMEOUT_HOURS} ساعات — بقيت المهمة لصاحبها في الجدول</b>`);
    }
  }
  return rows.length;
}

// سجل النشر — يوتيوب.
export async function youtubePublishLog(days: number) {
  await ensureYoutubeAttributionSchema();
  const since = await markerlessSince();
  const videos = rowsOf(await db.execute(sql`
    SELECT v.id, v.title, v.url, v.published_at, v.status, v.decision_reason, v.matched_task_id, t.title AS task_title,
      c.display_name AS channel, a.kind, a.status AS attr_status, a.candidates, a.extra_task_id, pm.name AS posted_by
    FROM youtube_videos v
    JOIN youtube_channels c ON c.id = v.channel_row_id
    LEFT JOIN tasks t ON t.id = v.matched_task_id
    LEFT JOIN youtube_attribution a ON a.video_row_id = v.id
    LEFT JOIN members pm ON pm.id = a.posted_by_member_id
    WHERE v.published_at >= ${since} AND v.published_at > now() - make_interval(days => ${Math.max(1, Math.min(90, days))})
      AND v.status NOT IN ('historical')
    ORDER BY v.published_at DESC LIMIT 300`));
  const allCandidates = [...new Set(videos.flatMap((v) => (v.candidates ?? []).map(Number)))];
  const names = await memberNames(allCandidates);
  // أعضاء صفحات اليوتيوب غير المربوطين بتلقرام (لن تصلهم الرسائل).
  const unlinked = rowsOf(await db.execute(sql`
    SELECT DISTINCT m.id, m.name FROM youtube_channels c
    JOIN platform_pages p ON p.platform_id = c.platform_id AND p.reciter_id = c.reciter_id
    JOIN page_members pmb ON pmb.page_id = p.id
    JOIN members m ON m.id = pmb.member_id AND m.is_active = true
    WHERE c.enabled = true AND NOT EXISTS (
      SELECT 1 FROM telegram_recipients r LEFT JOIN app_users u ON u.id = r.user_id
      WHERE r.is_enabled = true AND COALESCE(r.member_id, u.member_id) = m.id)
    ORDER BY m.name`)).map((r) => String(r.name));
  return {
    since: since.toISOString(),
    unlinked,
    videos: videos.map((v) => ({
      id: Number(v.id), title: String(v.title), url: String(v.url), publishedAt: new Date(v.published_at).toISOString(),
      channel: String(v.channel), status: String(v.status), reason: v.decision_reason == null ? null : String(v.decision_reason),
      taskId: v.matched_task_id == null ? null : Number(v.matched_task_id), taskTitle: v.task_title == null ? null : String(v.task_title),
      kind: v.kind == null ? null : String(v.kind), attribution: v.attr_status == null ? null : String(v.attr_status),
      extraTaskId: v.extra_task_id == null ? null : Number(v.extra_task_id),
      postedBy: v.posted_by == null ? null : String(v.posted_by),
      candidates: (v.candidates ?? []).map((id: number) => names.get(Number(id)) ?? String(id)),
    })),
  };
}

// عند ربط عضو بتلقرام: تصله أسئلة مقاطع اليوتيوب التي ما زالت «بانتظار الاعتماد» وهو من أعضائها.
export async function sendPendingYoutubeToChat(chatId: string): Promise<number> {
  await ensureYoutubeAttributionSchema();
  const [rec] = rowsOf(await db.execute(sql`${recipientSelect} AND r.chat_id = ${chatId} LIMIT 1`)).map(toRecipient);
  if (!rec?.memberId) return 0;
  const items = rowsOf(await db.execute(sql`SELECT a.video_row_id, a.kind, a.candidates, a.task_id, a.choice_task_ids FROM youtube_attribution a
    WHERE a.status = 'pending' AND ${rec.memberId} = ANY(a.candidates)
      AND NOT EXISTS (SELECT 1 FROM youtube_attribution_messages m WHERE m.video_row_id = a.video_row_id AND m.chat_id = ${chatId})`));
  let sent = 0;
  for (const a of items) {
    // نص العضو: نأخذه من رسالة عضو سابقة لنفس المقطع إن وُجدت (نفس الصياغة والزر).
    const [prev] = rowsOf(await db.execute(sql`SELECT base_text FROM youtube_attribution_messages WHERE video_row_id = ${Number(a.video_row_id)} AND base_text NOT LIKE '%نسخة المدير%' LIMIT 1`));
    const candidates: number[] = (a.candidates ?? []).map(Number);
    const admins0 = await adminMemberIds();
    const single = a.kind === "task" && candidates.filter((id) => !admins0.has(id)).length === 1;
    let keyboard: unknown[][];
    if (a.kind === "choose") {
      const tasks = await taskInfo((a.choice_task_ids ?? []).map(Number));
      keyboard = [tasks.map((t) => ({ text: FILMING_LABEL[t.filmingType ?? "affairs"] ?? "🎥 تصوير الشؤون", callback_data: `${PREFIX}${Number(a.video_row_id)}:k${t.id}` }))];
    } else {
      keyboard = [[{ text: single ? "✅ أعتمد أني نشرته" : "✋ نعم، أنا نشرته", callback_data: `${PREFIX}${Number(a.video_row_id)}:me` }]];
    }
    let text = prev?.base_text ? String(prev.base_text) : "";
    if (!text) {
      const v = await videoRow(Number(a.video_row_id));
      if (!v) continue;
      text = [`🎬 <b>مقطع جديد على يوتيوب — ${esc(v.display_name)}</b>`, esc(v.title), `<a href="${esc(v.url)}">فتح المقطع</a>`, "",
        a.kind === "no_task" ? "⚪ لا تقابله مهمة في الموقع.\n\nهل أنت من نشره؟" : "من نشر هذا المقطع؟"].join("\n");
    }
    await sendAndStore(Number(a.video_row_id), chatId, text, keyboard);
    sent++;
  }
  return sent;
}
