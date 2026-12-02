// مسار تيليجرام ← فيسبوك (الإصدار 76، قرار المدير 2026-11-02): بديل التنزيل من يوتيوب (خطر 0% على يوتيوب).
// بوت جديد مشرف في قناة تيليجرام لكل شيخ (يعمل على «خادم البوتات المحلي» الرسمي في خدمة tg-bridge)،
// وكل فيديو **أفقي** يُنشر في القناة يُرسل هنا ثم يُنشر في صفحة فيسبوك لنفس الشيخ، **بنص منشور تيليجرام عنوانًا**.
//
// قرار «ما يُرفع وما لا يُرفع» هنا في الخادم (قاعدة المشروع)، وخدمة tg-bridge تنفّذ فقط:
//  • مفتاح تشغيل مستقل (معطّل افتراضيًا).
//  • القناة ← القارئ: من «المنصات والصفحات» (صفحة القارئ على تلقرام t.me/<username>) ← صفحة فيسبوك للقارئ.
//  • أفقي فقط (العرض أكبر من الارتفاع)؛ الشورت العمودي والمربع لا يُرفع.
//  • لا تكرار: (القناة، رقم الرسالة) فريد، وكذلك نفس العنوان لنفس الصفحة خلال 3 أيام.

import { sql } from "drizzle-orm";
import { editXPost, postXVideo, xAccountForChannel, xAccountForReciter, xEnabled, xTextOf } from "./x-client";
import { db } from "@workspace/db";
import { ensureInstagramSchema } from "./instagram-schema";
import { getFacebookConfig } from "./facebook-client";
import { uploadFacebookVideo } from "./facebook-video-upload";
import { decryptToken } from "../lib/instagram-token-crypto";
import { notifyTelegramAdminsGeneric } from "./telegram-notification-engine";

const MAX_ATTEMPTS = 3;
const STALE_MINUTES = 70;

function rowsOf<T = any>(result: any): T[] {
  return (Array.isArray(result) ? result : result?.rows ?? []) as T[];
}

let schemaReady: Promise<void> | null = null;
export function ensureTgCrosspostSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS tg_fb_settings (
          id integer PRIMARY KEY DEFAULT 1,
          enabled boolean NOT NULL DEFAULT false,
          enabled_at timestamp,
          last_bridge_at timestamp,
          updated_at timestamp NOT NULL DEFAULT now(),
          CONSTRAINT tg_fb_settings_single CHECK (id = 1)
        )`);
      await db.execute(sql`INSERT INTO tg_fb_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS tg_fb_channels (
          chat_id text PRIMARY KEY,
          title text,
          username text,
          bot_status text,
          seen_at timestamp NOT NULL DEFAULT now(),
          updated_at timestamp NOT NULL DEFAULT now()
        )`);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS tg_fb_uploads (
          id serial PRIMARY KEY,
          chat_id text NOT NULL,
          message_id bigint NOT NULL,
          fb_page_id text,
          fb_page_name text,
          reciter_name text,
          title text,
          status text NOT NULL,
          reason text,
          fb_video_id text,
          attempts integer NOT NULL DEFAULT 1,
          file_size bigint,
          width integer,
          height integer,
          duration integer,
          started_at timestamp NOT NULL DEFAULT now(),
          uploaded_at timestamp,
          created_at timestamp NOT NULL DEFAULT now(),
          UNIQUE (chat_id, message_id)
        )`);
      // الإصدار 77: حفظ معرّف الملف لإعادة المحاولة، وطلب إعادة من المدير.
      await db.execute(sql`ALTER TABLE tg_fb_uploads ADD COLUMN IF NOT EXISTS file_id text`);
      await db.execute(sql`ALTER TABLE tg_fb_uploads ADD COLUMN IF NOT EXISTS retry_requested boolean NOT NULL DEFAULT false`);
      // محادثة الاسترجاع الخاصة (المدير مع البوت) + رمز الربط المؤقت (الإصدار 78).
      await db.execute(sql`ALTER TABLE tg_fb_settings ADD COLUMN IF NOT EXISTS recovery_chat_id text`);
      // ربط يدوي: قارئ ← صفحة فيسبوك، لمن ليس له حساب إنستقرام مربوط (مثل السديس) — الإصدار 82.
      await db.execute(sql`CREATE TABLE IF NOT EXISTS tg_fb_page_overrides (reciter_id integer PRIMARY KEY, fb_page_id text NOT NULL, created_at timestamp NOT NULL DEFAULT now())`);
      // الإصدار 97: نفس المقطع إلى تويتر (أفقي وعمودي) — حالة مستقلة لكل منصة، فإعادة المحاولة لا تكرر الناجحة.
      for (const col of ["x_page_id integer", "x_username text", "x_status text", "x_tweet_id text", "x_reason text", "fb_reason text", "x_posted_at timestamptz"]) {
        await db.execute(sql.raw(`ALTER TABLE tg_fb_uploads ADD COLUMN IF NOT EXISTS ${col}`));
      }
      await db.execute(sql`ALTER TABLE tg_fb_settings ADD COLUMN IF NOT EXISTS pair_code text`);
      await db.execute(sql`ALTER TABLE tg_fb_settings ADD COLUMN IF NOT EXISTS pair_expires timestamp`);
      // الإصدار 84: محادثة «النشر في عدة صفحات» قد تختلف عن محادثة التقارير (مثلًا التقارير في مجموعة).
      await db.execute(sql`ALTER TABLE tg_fb_settings ADD COLUMN IF NOT EXISTS broadcast_chat_id text`);
      await db.execute(sql`ALTER TABLE tg_fb_settings ADD COLUMN IF NOT EXISTS pair_kind text`);
      // الإصدار 85: أكثر من حساب تيليجرام مسموح له بالنشر في عدة صفحات.
      await db.execute(sql`CREATE TABLE IF NOT EXISTS tg_fb_broadcast_chats (chat_id text PRIMARY KEY, created_at timestamp NOT NULL DEFAULT now())`);
      await db.execute(sql`INSERT INTO tg_fb_broadcast_chats (chat_id) SELECT broadcast_chat_id FROM tg_fb_settings WHERE id = 1 AND broadcast_chat_id IS NOT NULL ON CONFLICT DO NOTHING`);
    })().catch((err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

async function settings() {
  await ensureTgCrosspostSchema();
  const [row] = rowsOf(await db.execute(sql`SELECT enabled, enabled_at, last_bridge_at FROM tg_fb_settings WHERE id = 1`));
  return { enabled: row?.enabled === true, enabledAt: row?.enabled_at ?? null, lastBridgeAt: row?.last_bridge_at ?? null };
}

export async function setTgCrosspostEnabled(enabled: boolean) {
  await ensureTgCrosspostSchema();
  await db.execute(sql`UPDATE tg_fb_settings SET enabled = ${enabled}, enabled_at = CASE WHEN ${enabled} THEN now() ELSE enabled_at END, updated_at = now() WHERE id = 1`);
  return { ok: true, enabled };
}

const handleOf = (url: unknown) => String(url ?? "").trim().match(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/([A-Za-z][A-Za-z0-9_]{3,})\/?$/i)?.[1]?.toLowerCase() ?? null;

// قناة عامة ← صفحة فيسبوك مباشرة (بلا قارئ). الإصدار 99.
async function fbPageForChannel(username: string | null): Promise<{ pageId: string; pageName: string } | { reason: string } | null> {
  if (!username) return null;
  await db.execute(sql`CREATE TABLE IF NOT EXISTS tg_fb_channel_routes (username text PRIMARY KEY, fb_page_id text NOT NULL, created_at timestamp NOT NULL DEFAULT now())`);
  await db.execute(sql`INSERT INTO tg_fb_channel_routes (username, fb_page_id) VALUES ('tasmim6017', '112084043986952') ON CONFLICT DO NOTHING`);
  const [r] = rowsOf(await db.execute(sql`
    SELECT r.fb_page_id, fp.name, fp.status FROM tg_fb_channel_routes r LEFT JOIN facebook_pages fp ON fp.fb_page_id = r.fb_page_id
    WHERE r.username = ${username.replace(/^@/, "").toLowerCase()}`));
  if (!r) return null;
  if (!r.name) return { reason: "صفحة فيسبوك القناة غير موجودة في الصفحات المربوطة" };
  if (r.status !== "connected") return { reason: `صفحة «${r.name}» غير متصلة — أعد «ربط فيسبوك»` };
  return { pageId: String(r.fb_page_id), pageName: String(r.name) };
}
async function isGeneralXChannel(username: string | null): Promise<boolean> {
  if (!username) return false;
  const [r] = rowsOf(await db.execute(sql`SELECT 1 FROM x_accounts WHERE lower(tg_handle) = ${username.replace(/^@/, "").toLowerCase()} LIMIT 1`).catch(() => [] as any));
  return Boolean(r);
}

// القناة ← القارئ. يُرجع السبب بالعربية إن تعذّر.
export async function resolveReciterByHandle(username: string | null): Promise<{ ok: true; reciterId: number; reciterName: string } | { ok: false; reason: string }> {
  const handle = (username ?? "").replace(/^@/, "").toLowerCase();
  if (!handle) return { ok: false, reason: "القناة بلا اسم مستخدم عام (@username) — لا يمكن ربطها بقارئ" };
  const pages = rowsOf(await db.execute(sql`
    SELECT pp.reciter_id, pp.page_url, r.name AS reciter_name
    FROM platform_pages pp JOIN reciters r ON r.id = pp.reciter_id JOIN platforms p ON p.id = pp.platform_id
    WHERE pp.reciter_id IS NOT NULL AND (p.name ILIKE '%تلقرام%' OR p.name ILIKE '%تيليجرام%' OR p.name ILIKE '%telegram%')`));
  const reciters = [...new Map(pages.filter((p) => handleOf(p.page_url) === handle).map((p) => [Number(p.reciter_id), String(p.reciter_name)])).entries()];
  if (reciters.length === 0) return { ok: false, reason: `القناة @${handle} غير مسجّلة لقارئ في «المنصات والصفحات» (منصة تلقرام)` };
  if (reciters.length > 1) return { ok: false, reason: `القناة @${handle} مسجّلة لأكثر من قارئ — لا تخمين` };
  return { ok: true, reciterId: reciters[0][0], reciterName: reciters[0][1] };
}

// القناة ← القارئ ← صفحة فيسبوك. يُرجع السبب بالعربية إن تعذّر.
export async function resolveTarget(username: string | null): Promise<{ ok: true; reciterId: number; reciterName: string; pageId: string; pageName: string } | { ok: false; reason: string }> {
  const rec = await resolveReciterByHandle(username);
  if (!rec.ok) return rec;
  const { reciterId, reciterName } = rec;
  await ensureInstagramSchema();
  await ensureTgCrosspostSchema();
  const [override] = rowsOf(await db.execute(sql`
    SELECT fp.fb_page_id, fp.name, fp.status FROM tg_fb_page_overrides o JOIN facebook_pages fp ON fp.fb_page_id = o.fb_page_id WHERE o.reciter_id = ${reciterId}`));
  const fb = override ? [override] : rowsOf(await db.execute(sql`
    SELECT DISTINCT fp.fb_page_id, fp.name, fp.status FROM instagram_accounts a JOIN facebook_pages fp ON fp.fb_page_id = a.fb_page_id
    WHERE a.reciter_id = ${reciterId} AND a.fb_page_id IS NOT NULL`));
  const unique = [...new Map(fb.map((p) => [String(p.fb_page_id), p])).values()];
  if (unique.length === 0) return { ok: false, reason: `لا توجد صفحة فيسبوك مربوطة للشيخ ${reciterName}` };
  if (unique.length > 1) return { ok: false, reason: `أكثر من صفحة فيسبوك للشيخ ${reciterName} — لا تخمين` };
  if (unique[0].status !== "connected") return { ok: false, reason: `صفحة فيسبوك «${unique[0].name}» تحتاج إعادة ربط` };
  return { ok: true, reciterId, reciterName, pageId: String(unique[0].fb_page_id), pageName: String(unique[0].name) };
}

// قنوات المشايخ المسجّلة في «المنصات والصفحات» (منصة تلقرام) — ليتحقق العامل من وجود البوت فيها.
export async function reciterTelegramHandles(): Promise<string[]> {
  const rows = rowsOf(await db.execute(sql`
    SELECT pp.page_url FROM platform_pages pp JOIN platforms p ON p.id = pp.platform_id
    WHERE pp.reciter_id IS NOT NULL AND (p.name ILIKE '%تلقرام%' OR p.name ILIKE '%تيليجرام%' OR p.name ILIKE '%telegram%')`));
  return [...new Set(rows.map((r) => handleOf(r.page_url)).filter((h): h is string => Boolean(h)))];
}

// محادثة المدير الخاصة مع البوت — تصلها تقارير كل فيديو (الإصدار 80).
// المحادثات المسموح لها بـ«النشر في عدة صفحات»: محادثة التقارير + محادثة النشر (الإصدار 84).
export async function broadcastChatIds(): Promise<string[]> {
  await ensureTgCrosspostSchema();
  const [r] = rowsOf(await db.execute(sql`SELECT recovery_chat_id FROM tg_fb_settings WHERE id = 1`));
  const extra = rowsOf(await db.execute(sql`SELECT chat_id FROM tg_fb_broadcast_chats`)).map((x) => String(x.chat_id));
  return [r?.recovery_chat_id ? String(r.recovery_chat_id) : null, ...extra].filter((x): x is string => Boolean(x));
}

export async function recoveryChatId(): Promise<string | null> {
  await ensureTgCrosspostSchema();
  const [r] = rowsOf(await db.execute(sql`SELECT recovery_chat_id FROM tg_fb_settings WHERE id = 1`));
  return r?.recovery_chat_id ? String(r.recovery_chat_id) : null;
}

export async function bridgeHeartbeat() {
  await ensureTgCrosspostSchema();
  await db.execute(sql`UPDATE tg_fb_settings SET last_bridge_at = now() WHERE id = 1`);
}

// ── من خدمة tg-bridge ─────────────────────────────────────────────────────────────────────────
export async function registerChannel(input: { chatId: string; title?: string | null; username?: string | null; botStatus?: string | null }) {
  await ensureTgCrosspostSchema();
  await db.execute(sql`
    INSERT INTO tg_fb_channels (chat_id, title, username, bot_status) VALUES (${input.chatId}, ${input.title ?? null}, ${input.username ?? null}, ${input.botStatus ?? null})
    ON CONFLICT (chat_id) DO UPDATE SET title = coalesce(EXCLUDED.title, tg_fb_channels.title), username = coalesce(EXCLUDED.username, tg_fb_channels.username),
      bot_status = coalesce(EXCLUDED.bot_status, tg_fb_channels.bot_status), seen_at = now(), updated_at = now()`);
  await db.execute(sql`UPDATE tg_fb_settings SET last_bridge_at = now() WHERE id = 1`);
}

export type TgCheckInput = { chatId: string; messageId: number; username: string | null; chatTitle: string | null; caption: string; width: number; height: number; duration: number; fileSize: number; fileId?: string | null };

// عنوان فيسبوك: أول سطر من نص المنشور فقط وبحد 90 حرفًا (فيسبوك يرفض العنوان الطويل: «اسم الملف طويل للغاية»)،
// والنص الكامل يذهب في وصف المنشور. (الإصدار 77)
export function facebookTitleOf(caption: string): string {
  const first = caption.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  if (first.length <= 90) return first;
  const cut = first.slice(0, 90);
  const sp = cut.lastIndexOf(" ");
  return (sp > 40 ? cut.slice(0, sp) : cut).trim() + "…";
}
export type TgCheckResult = { upload: true; uploadId: number; pageName: string } | { upload: false; reason: string };

export async function checkTgVideo(input: TgCheckInput): Promise<TgCheckResult> {
  await registerChannel({ chatId: input.chatId, title: input.chatTitle, username: input.username });
  const s = await settings();
  const xOn = await xEnabled().catch(() => false);
  const record = async (status: string, reason: string, extra: { pageId?: string; pageName?: string; reciterName?: string } = {}) => {
    await db.execute(sql`
      INSERT INTO tg_fb_uploads (chat_id, message_id, fb_page_id, fb_page_name, reciter_name, title, status, reason, width, height, duration, file_size)
      VALUES (${input.chatId}, ${input.messageId}, ${extra.pageId ?? null}, ${extra.pageName ?? null}, ${extra.reciterName ?? null}, ${input.caption.slice(0, 2000)},
        ${status}, ${reason}, ${input.width}, ${input.height}, ${input.duration}, ${input.fileSize})
      ON CONFLICT (chat_id, message_id) DO NOTHING`);
  };
  if (!s.enabled && !xOn) return { upload: false, reason: "الرفع من تيليجرام معطّل (مفتاح التشغيل)" };
  const horizontal = input.width > 0 && input.height > 0 && input.width > input.height;
  const title = input.caption.trim();

  // قناة عامة مربوطة بحساب تويتر عام (قناة التصاميم ← «تلاوات تطبيق الحرمين»): تويتر فقط، بلا فيسبوك.
  const channelRoute = xOn ? await xAccountForChannel(input.username) : null;
  // قناة عامة (لا شيخ) لها صفحة فيسبوك مباشرة: قناة التصاميم ← صفحة «تطبيق تلاوات الحرمين» (قرار المدير 2026-12-01، الأفقي فقط).
  const fbChannel = await fbPageForChannel(input.username);
  const generalChannel = Boolean(channelRoute || fbChannel || (await isGeneralXChannel(input.username)));
  const isDup = async (pageId: string) => {
    if (!title) return false;
    const [dup] = rowsOf(await db.execute(sql`
      SELECT 1 FROM tg_fb_uploads WHERE fb_page_id = ${pageId} AND title = ${title.slice(0, 2000)} AND status IN ('uploaded','uploading')
        AND NOT (chat_id = ${input.chatId} AND message_id = ${input.messageId}) AND created_at > now() - interval '3 days'
        -- الإصدار 79: التكرار = نفس النص ونفس الملف (الحجم متطابق تقريبًا). الفريق ينشر أحيانًا مقطعين مختلفين بنفس النص، فكلاهما يُنشر.
        AND file_size > 0 AND ${input.fileSize} > 0 AND abs(file_size - ${input.fileSize}) <= greatest(file_size, ${input.fileSize}) * 0.02
      LIMIT 1`));
    return Boolean(dup);
  };
  // فيسبوك: أفقي فقط (قرار المدير) — مقاس فيديو يوتيوب، لا الشورت.
  let fb: { pageId: string; pageName: string; reciterName: string } | null = null;
  let fbReason = "";
  if (!s.enabled) fbReason = "فيسبوك معطّل";
  else if (!horizontal) fbReason = `ليس فيديو أفقيًا (${input.width}×${input.height}) — الشورت لا يُرفع لفيسبوك`;
  else if (generalChannel) {
    if (!fbChannel) fbReason = "قناة عامة — تويتر فقط";
    else if ("reason" in fbChannel) fbReason = fbChannel.reason;
    else if (await isDup(fbChannel.pageId)) fbReason = "نفس النص ونفس الملف نُشر في نفس الصفحة خلال 3 أيام — منع تكرار";
    else fb = { pageId: fbChannel.pageId, pageName: fbChannel.pageName, reciterName: "" };
  } else {
    const target = await resolveTarget(input.username);
    if (!target.ok) {
      fbReason = target.reason;
      await notifyTelegramAdminsGeneric({ title: "فيديو في تيليجرام لم يُنشر في فيسبوك", lines: [`القناة: ${input.chatTitle ?? input.chatId}`, `السبب: ${target.reason}`], alertKey: `tg_fb_map:${input.chatId}` }).catch(() => {});
    } else if (await isDup(target.pageId)) fbReason = "نفس النص ونفس الملف نُشر في نفس الصفحة خلال 3 أيام — منع تكرار";
    else fb = { pageId: target.pageId, pageName: target.pageName, reciterName: target.reciterName };
  }

  // تويتر (الإصدار 97): أفقي وعمودي، في حساب الشيخ نفسه المربوط.
  let x: { pageId: number; username: string } | null = null;
  let xReason = "";
  let reciterName: string | null = fb?.reciterName || null;
  if (!xOn) xReason = "تويتر معطّل";
  else if (channelRoute) x = channelRoute;
  else {
    const rec = await resolveReciterByHandle(input.username);
    if (!rec.ok) xReason = rec.reason;
    else {
      reciterName = rec.reciterName;
      const acc = await xAccountForReciter(rec.reciterId);
      if ("reason" in acc) xReason = acc.reason;
      else x = acc;
    }
  }

  if (!fb && !x) {
    await record("skipped", [fbReason && `فيسبوك: ${fbReason}`, xOn && xReason ? `تويتر: ${xReason}` : ""].filter(Boolean).join(" — ") || "لا وجهة", { reciterName: reciterName ?? undefined });
    return { upload: false, reason: [fbReason, xOn ? xReason : ""].filter(Boolean).join(" / ") || "لا وجهة" };
  }
  const [claimed] = rowsOf(await db.execute(sql`
    INSERT INTO tg_fb_uploads (chat_id, message_id, fb_page_id, fb_page_name, reciter_name, title, status, width, height, duration, file_size, file_id, x_page_id, x_username, x_status, fb_reason, x_reason)
    VALUES (${input.chatId}, ${input.messageId}, ${fb?.pageId ?? null}, ${fb?.pageName ?? null}, ${reciterName}, ${title.slice(0, 2000)}, 'uploading',
      ${input.width}, ${input.height}, ${input.duration}, ${input.fileSize}, ${input.fileId ?? null}, ${x?.pageId ?? null}, ${x?.username ?? null}, ${x ? "pending" : null},
      ${fb ? null : fbReason || null}, ${x ? null : xReason || null})
    ON CONFLICT (chat_id, message_id) DO UPDATE SET status = 'uploading', attempts = tg_fb_uploads.attempts + 1, started_at = now(), reason = NULL,
      title = EXCLUDED.title, file_id = coalesce(EXCLUDED.file_id, tg_fb_uploads.file_id), retry_requested = false
    WHERE (tg_fb_uploads.status = 'failed' AND (tg_fb_uploads.attempts < ${MAX_ATTEMPTS} OR tg_fb_uploads.retry_requested))
      OR (tg_fb_uploads.status = 'uploading' AND tg_fb_uploads.started_at < now() - make_interval(mins => ${STALE_MINUTES}))
    RETURNING id`));
  if (!claimed) return { upload: false, reason: "سبق التعامل مع هذا المنشور" };
  const pageName = [fb ? fb.pageName : null, x ? `تويتر @${x.username}` : null].filter(Boolean).join(" + ");
  return { upload: true, uploadId: Number(claimed.id), pageName };
}

export async function performTgUpload(uploadId: number, filePath: string, fileSize: number): Promise<{ ok: boolean; message?: string; fbVideoId?: string; tweetUrl?: string; summary?: string[] }> {
  await ensureTgCrosspostSchema();
  const [row] = rowsOf(await db.execute(sql`SELECT * FROM tg_fb_uploads WHERE id = ${uploadId}`));
  if (!row || row.status !== "uploading") return { ok: false, message: "طلب رفع غير صالح أو منتهٍ" };
  const fail = async (message: string, summary: string[] = []) => {
    await db.execute(sql`UPDATE tg_fb_uploads SET status = 'failed', reason = ${message}, file_size = ${fileSize} WHERE id = ${uploadId}`);
    const [r] = rowsOf(await db.execute(sql`SELECT attempts FROM tg_fb_uploads WHERE id = ${uploadId}`));
    if (Number(r?.attempts ?? 0) >= MAX_ATTEMPTS) {
      await notifyTelegramAdminsGeneric({ title: "فشل نشر فيديو تيليجرام", lines: [`الوجهة: ${[row.fb_page_name, row.x_username ? `تويتر @${row.x_username}` : null].filter(Boolean).join(" + ")}`, `العنوان: ${String(row.title ?? "").slice(0, 120)}`, `السبب: ${message}`], alertKey: `tg_fb_fail:${uploadId}` }).catch(() => {});
    }
    return { ok: false, message, summary };
  };
  if (fileSize < 1024) return fail("لم يصل ملف الفيديو");
  const caption = String(row.title ?? "").trim();
  const summary: string[] = [];
  const errors: string[] = [];
  let fbVideoId: string | undefined = row.fb_video_id ? String(row.fb_video_id) : undefined;

  // فيسبوك (إن لم يُنشر في محاولة سابقة).
  if (row.fb_page_id && !fbVideoId) {
    const config = getFacebookConfig();
    const [page] = config ? rowsOf(await db.execute(sql`SELECT access_token_encrypted, status FROM facebook_pages WHERE fb_page_id = ${row.fb_page_id}`)) : [];
    const token = config ? decryptToken(page?.access_token_encrypted, config.appSecret) : null;
    if (!config) errors.push("فيسبوك: متغيرات فيسبوك غير مضبوطة على الخادم");
    else if (!token || page?.status !== "connected") errors.push("فيسبوك: رمز الصفحة غير متاح — أعد «ربط فيسبوك»");
    else {
      const title = facebookTitleOf(caption) || String(row.fb_page_name ?? "");
      const result = await uploadFacebookVideo({ pageId: String(row.fb_page_id), token, filePath, fileSize, title, description: caption || title, published: true });
      if (!result.ok) errors.push(`فيسبوك: [${result.stage}] ${result.message}${result.metaError ? ` — ${JSON.stringify(result.metaError)}` : ""}`);
      else {
        fbVideoId = result.videoId;
        await db.execute(sql`UPDATE tg_fb_uploads SET fb_video_id = ${result.videoId} WHERE id = ${uploadId}`);
      }
    }
  }
  if (row.fb_page_id && fbVideoId) summary.push(`فيسبوك (${row.fb_page_name}): https://www.facebook.com/${fbVideoId}`);

  // تويتر (الإصدار 97).
  let tweetUrl: string | undefined = row.x_tweet_id ? `https://x.com/${row.x_username}/status/${row.x_tweet_id}` : undefined;
  if (row.x_page_id && !row.x_tweet_id) {
    try {
      const r = await postXVideo({ pageId: Number(row.x_page_id), filePath, fileSize, text: xTextOf(caption) });
      tweetUrl = `https://x.com/${r.username ?? row.x_username}/status/${r.tweetId}`;
      await db.execute(sql`UPDATE tg_fb_uploads SET x_status = 'posted', x_tweet_id = ${r.tweetId}, x_reason = NULL, x_posted_at = now() WHERE id = ${uploadId}`);
    } catch (e) {
      const msg = (e as Error).message;
      errors.push(`تويتر: ${msg}`);
      await db.execute(sql`UPDATE tg_fb_uploads SET x_status = 'failed', x_reason = ${msg.slice(0, 500)} WHERE id = ${uploadId}`);
    }
  }
  if (tweetUrl) summary.push(`تويتر: ${tweetUrl}`);

  if (errors.length) return fail(errors.join(" | "), summary);
  await db.execute(sql`UPDATE tg_fb_uploads SET status = 'uploaded', uploaded_at = now(), reason = NULL, file_size = ${fileSize} WHERE id = ${uploadId}`);
  // عُدّل نص منشور تيليجرام أثناء الرفع ⇐ نطبّق النص الجديد الآن (الإصدار 100).
  const [after] = rowsOf(await db.execute(sql`SELECT title FROM tg_fb_uploads WHERE id = ${uploadId}`));
  if (String(after?.title ?? "").trim() !== caption) {
    const lines = await editPlatformsForUpload(uploadId, String(after?.title ?? "").trim()).catch(() => [] as string[]);
    summary.push(...lines.map((l) => `✏️ ${l}`));
  }
  return { ok: true, fbVideoId, tweetUrl, summary };
}

export async function setPageOverride(reciterId: number, fbPageId: string) {
  await ensureTgCrosspostSchema();
  const [page] = rowsOf(await db.execute(sql`SELECT name FROM facebook_pages WHERE fb_page_id = ${fbPageId}`));
  if (!page) return { ok: false, message: "هذه الصفحة غير مربوطة بالموقع — أعد «ربط فيسبوك برمز» مع اختيارها" };
  await db.execute(sql`INSERT INTO tg_fb_page_overrides (reciter_id, fb_page_id) VALUES (${reciterId}, ${fbPageId}) ON CONFLICT (reciter_id) DO UPDATE SET fb_page_id = EXCLUDED.fb_page_id`);
  return { ok: true, page: page.name };
}

// ── إعادة المحاولة (الإصدار 77) ─────────────────────────────────────────────────────────────────
// المدير يطلب إعادة رفع منشور فشل؛ العامل يسأل كل 5 دقائق ويعيد المحاولة بمعرّف الملف المحفوظ.
export async function requestTgRetry(uploadId: number) {
  await ensureTgCrosspostSchema();
  const [row] = rowsOf(await db.execute(sql`UPDATE tg_fb_uploads SET retry_requested = true, status = 'failed' WHERE id = ${uploadId} AND (status = 'failed' OR (status = 'skipped' AND reason LIKE '%منع تكرار%')) RETURNING id, file_id`));
  if (!row) return { ok: false, message: "لا يوجد منشور فاشل أو متروك للتكرار بهذا الرقم" };
  return { ok: true, hasFile: Boolean(row.file_id), message: "ستُعاد المحاولة خلال 5 دقائق" };
}

export async function pendingTgRetries() {
  await ensureTgCrosspostSchema();
  const [s] = rowsOf(await db.execute(sql`SELECT recovery_chat_id FROM tg_fb_settings WHERE id = 1`));
  const recoveryChatId = s?.recovery_chat_id ? String(s.recovery_chat_id) : null;
  // بلا معرّف ملف: يُسترجع بإعادة توجيه المنشور لمحادثة المدير الخاصة مع البوت (إن رُبطت).
  const rows = rowsOf(await db.execute(sql`
    SELECT u.chat_id, u.message_id, u.title, u.width, u.height, u.duration, u.file_size, u.file_id, c.username, c.title AS chat_title
    FROM tg_fb_uploads u LEFT JOIN tg_fb_channels c ON c.chat_id = u.chat_id
    WHERE u.retry_requested AND u.status = 'failed' AND (u.file_id IS NOT NULL OR ${recoveryChatId}::text IS NOT NULL) ORDER BY u.id LIMIT 5`));
  return { recoveryChatId, retries: rows.map((r) => ({ chatId: String(r.chat_id), messageId: Number(r.message_id), caption: String(r.title ?? ""), width: Number(r.width ?? 0), height: Number(r.height ?? 0),
    duration: Number(r.duration ?? 0), fileSize: Number(r.file_size ?? 0), fileId: r.file_id ? String(r.file_id) : null, username: r.username ?? null, chatTitle: r.chat_title ?? null })) };
}

// تعذّر الاسترجاع (حُذف المنشور من القناة مثلًا): يُلغى طلب الإعادة ويُسجَّل السبب.
export async function retryFailed(chatId: string, messageId: number, reason: string) {
  await ensureTgCrosspostSchema();
  await db.execute(sql`UPDATE tg_fb_uploads SET retry_requested = false, reason = ${`تعذّرت الإعادة: ${reason}`.slice(0, 500)} WHERE chat_id = ${chatId} AND message_id = ${messageId}`);
}

// ربط محادثة المدير الخاصة مع البوت برمز مؤقت (30 دقيقة) — الرمز يولّده المدير من الموقع.
export async function createPairCode(kind: "recovery" | "broadcast" = "recovery") {
  await ensureTgCrosspostSchema();
  const code = String(Math.floor(100000 + Math.random() * 900000));
  await db.execute(sql`UPDATE tg_fb_settings SET pair_code = ${code}, pair_kind = ${kind}, pair_expires = now() + interval '30 minutes' WHERE id = 1`);
  return { ok: true, code };
}
export async function handlePrivateMessage(chatId: string, text: string): Promise<{ reply: string }> {
  await ensureTgCrosspostSchema();
  const code = text.match(/\b(\d{6})\b/)?.[1];
  if (!code) return { reply: "هذا البوت خاص بنظام النشر الآلي لتلاوات الحرمين." };
  const [row] = rowsOf(await db.execute(sql`
    UPDATE tg_fb_settings SET
      recovery_chat_id = CASE WHEN pair_kind = 'broadcast' THEN recovery_chat_id ELSE ${chatId} END,
      broadcast_chat_id = CASE WHEN pair_kind = 'broadcast' THEN ${chatId} ELSE broadcast_chat_id END,
      pair_code = NULL, pair_expires = NULL
    WHERE id = 1 AND pair_code = ${code} AND pair_expires > now() RETURNING pair_kind`));
  if (!row) return { reply: "الرمز غير صحيح أو انتهت صلاحيته." };
  if (row.pair_kind === "broadcast") await db.execute(sql`INSERT INTO tg_fb_broadcast_chats (chat_id) VALUES (${chatId}) ON CONFLICT DO NOTHING`);
  return { reply: row.pair_kind === "broadcast"
    ? "✅ تم ربط هذه المحادثة للنشر في عدة صفحات. أرسل هنا أي مقطع مع عنوانه في خانة الوصف، فتظهر لك قائمة الصفحات."
    : "✅ تم ربط هذه المحادثة. ستصلك هنا تقارير الرفع لفيسبوك." };
}

// ── المدير ────────────────────────────────────────────────────────────────────────────────────
export async function tgCrosspostOverview() {
  const s = await settings();
  const channels = rowsOf(await db.execute(sql`SELECT chat_id, title, username, bot_status, seen_at FROM tg_fb_channels ORDER BY seen_at DESC`));
  const mapped = [];
  for (const c of channels) {
    const t = await resolveTarget(c.username ? String(c.username) : null);
    mapped.push({ chatId: String(c.chat_id), title: c.title, username: c.username, botStatus: c.bot_status, seenAt: c.seen_at, target: t });
  }
  const uploads = rowsOf(await db.execute(sql`SELECT id, chat_id, message_id, fb_page_id, fb_page_name, reciter_name, title, status, reason, fb_video_id, fb_reason, x_username, x_status, x_tweet_id, x_reason, attempts, file_size, width, height, created_at, uploaded_at FROM tg_fb_uploads ORDER BY id DESC LIMIT 40`));
  return { enabled: s.enabled, enabledAt: s.enabledAt, lastBridgeAt: s.lastBridgeAt, channels: mapped, uploads };
}

// تعديل عنوان ووصف فيديو فيسبوك نشره النظام (المدير): نص منشور تيليجرام الجديد.
export async function editTgFacebookVideo(uploadId: number, text: string): Promise<{ ok: boolean; message?: string; fbVideoId?: string }> {
  await ensureTgCrosspostSchema();
  const [row] = rowsOf(await db.execute(sql`SELECT fb_page_id, fb_video_id FROM tg_fb_uploads WHERE id = ${uploadId}`));
  if (!row?.fb_video_id) return { ok: false, message: "لا فيديو فيسبوك لهذا المقطع" };
  const config = getFacebookConfig();
  const [page] = config ? rowsOf(await db.execute(sql`SELECT access_token_encrypted, status FROM facebook_pages WHERE fb_page_id = ${row.fb_page_id}`)) : [];
  const token = config ? decryptToken(page?.access_token_encrypted, config.appSecret) : null;
  if (!token) return { ok: false, message: "رمز صفحة فيسبوك غير متاح" };
  const caption = text.trim();
  const body = new URLSearchParams({ name: facebookTitleOf(caption) || caption.slice(0, 90), description: caption, access_token: token });
  const res = await fetch(`https://graph.facebook.com/v25.0/${row.fb_video_id}`, { method: "POST", body });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json?.error) return { ok: false, message: `فيسبوك: ${json?.error?.message ?? res.status}` };
  await db.execute(sql`UPDATE tg_fb_uploads SET title = ${caption} WHERE id = ${uploadId}`);
  return { ok: true, fbVideoId: String(row.fb_video_id) };
}

// ── تعديل النص آليًا (الإصدار 100، قرار المدير 2026-12-02) ─────────────────────────────────────
// إذا عُدّل نص منشور تيليجرام (أو أُضيف) بعد النشر: فيسبوك يُعدَّل (بلا مهلة)، وتويتر خلال 30 دقيقة من التغريدة.
const X_EDIT_WINDOW_MIN = 29;
async function editPlatformsForUpload(uploadId: number, caption: string): Promise<string[]> {
  const [row] = rowsOf(await db.execute(sql`SELECT * FROM tg_fb_uploads WHERE id = ${uploadId}`));
  if (!row || !caption) return [];
  const lines: string[] = [];
  if (row.fb_video_id) {
    const r = await editTgFacebookVideo(uploadId, caption).catch((e) => ({ ok: false, message: (e as Error).message }));
    lines.push(r.ok ? `فيسبوك: عُدّل النص — https://www.facebook.com/${row.fb_video_id}` : `فيسبوك: تعذّر التعديل — ${r.message}`);
  }
  if (row.x_tweet_id && row.x_page_id) {
    const postedAt = new Date(row.x_posted_at ?? row.uploaded_at ?? row.created_at).getTime();
    if (Date.now() - postedAt > X_EDIT_WINDOW_MIN * 60_000) lines.push("تويتر: لم يُعدَّل — مضى أكثر من 30 دقيقة على التغريدة (حد تويتر)");
    else {
      try {
        const r = await editXPost({ pageId: Number(row.x_page_id), tweetId: String(row.x_tweet_id), text: xTextOf(caption) });
        await db.execute(sql`UPDATE tg_fb_uploads SET x_tweet_id = ${r.newId} WHERE id = ${uploadId}`);
        lines.push(`تويتر: عُدّل النص — https://x.com/${row.x_username}/status/${r.newId}`);
      } catch (e) {
        lines.push(`تويتر: تعذّر التعديل — ${(e as Error).message}`);
      }
    }
  }
  return lines;
}

export async function handleTgCaptionEdit(input: { chatId: string; messageId: number; caption: string }): Promise<{ lines: string[]; reciter?: string | null }> {
  await ensureTgCrosspostSchema();
  const [row] = rowsOf(await db.execute(sql`SELECT id, title, status, reciter_name FROM tg_fb_uploads WHERE chat_id = ${input.chatId} AND message_id = ${input.messageId}`));
  if (!row) return { lines: [] };
  const caption = String(input.caption ?? "").trim();
  if (!caption || caption === String(row.title ?? "").trim()) return { lines: [] };
  await db.execute(sql`UPDATE tg_fb_uploads SET title = ${caption.slice(0, 2000)} WHERE id = ${Number(row.id)}`);
  if (row.status !== "uploaded") return { lines: [] }; // يُطبَّق عند انتهاء الرفع، أو يُنشر بالنص الجديد في المحاولة التالية
  return { lines: await editPlatformsForUpload(Number(row.id), caption), reciter: row.reciter_name ?? null };
}
