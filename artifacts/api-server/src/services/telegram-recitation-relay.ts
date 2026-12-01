// نشر التلاوات آليًا في قنوات المشايخ الخاصة (الإصدار 95، قرار المدير 2026-12-01).
//
// • كل تلاوة (فرض جهري أو صلاة جمعة) أو خطبة جمعة ينشرها النظام في قناة «تطبيق تلاوات الحرمين»
//   تُنسخ فورًا إلى قناة الشيخ الخاصة (صفحة القارئ على منصة تلقرام في «المنصات والصفحات»).
// • copyMessage: نفس الملف الصوتي ونفس النص كمنشور أصلي (بلا «محوّل من») + سطر عريض في آخره
//   «قناة تطبيق تلاوات الحرمين» مضمَّن فيه رابط المنشور الأصلي.
// • مستثنى: الشيخ ياسر الدوسري (له نشره الآلي الخاص). الجديد فقط (يُستدعى بعد النشر في قناة التطبيق).
// • منع التكرار: مفتاح فريد (القناة المصدر، رقم الرسالة، القناة الهدف). إعادة حتى 3 محاولات خلال 6 ساعات.
// • منشور آلي: لا رسالة اعتماد ولا يُحسب لأحد.

import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { callTelegramApi } from "./telegram";
import { normalizeName } from "./weekly-schedule-template";
import { friendlyError, loadTargets } from "./telegram-design-relay";
import { kickAutomaticTasks } from "./automatic-tasks";

const LINK_LABEL = "قناة تطبيق تلاوات الحرمين";
const CAPTION_LIMIT = 1024;
const MAX_ATTEMPTS = 3;
const EXCLUDED = new Set(["ياسر الدوسري"].map((n) => normalizeName(n)));

function rowsOf<T = any>(result: any): T[] {
  return (Array.isArray(result) ? result : result?.rows ?? []) as T[];
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let ready: Promise<void> | null = null;
function ensureSchema() {
  if (!ready) {
    ready = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS telegram_recitation_relays (
          id serial PRIMARY KEY,
          source_chat text NOT NULL,
          source_message_id bigint NOT NULL,
          source_url text,
          kind text NOT NULL,
          reciter_id integer,
          target_chat text NOT NULL,
          target_name text,
          caption text,
          caption_entities jsonb,
          status text NOT NULL DEFAULT 'sending',
          attempts integer NOT NULL DEFAULT 1,
          error text,
          target_message_id bigint,
          created_at timestamp NOT NULL DEFAULT now(),
          sent_at timestamp
        )`);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS uq_tg_recitation_relays ON telegram_recitation_relays(source_chat, source_message_id, target_chat)`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

function buildCaption(caption: string, entities: any[] | null, url: string) {
  const suffix = `\n\n${LINK_LABEL}`;
  let base = (caption ?? "").replace(/\s+$/u, "");
  const room = CAPTION_LIMIT - suffix.length;
  if (base.length > room) base = base.slice(0, room - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
  const kept = (Array.isArray(entities) ? entities : [])
    .filter((e) => Number.isInteger(e?.offset) && Number.isInteger(e?.length) && e.offset + e.length <= base.length)
    .map((e) => ({ ...e }));
  const text = base ? `${base}${suffix}` : LINK_LABEL;
  const offset = text.length - LINK_LABEL.length;
  kept.push({ type: "bold", offset, length: LINK_LABEL.length });
  kept.push({ type: "text_link", offset, length: LINK_LABEL.length, url });
  return { caption: text, caption_entities: kept };
}

async function recitationsPlatformId(): Promise<number | null> {
  const [r] = rowsOf(await db.execute(sql`SELECT telegram_platform_id FROM telegram_channels WHERE kind = 'recitations' AND enabled = true ORDER BY id LIMIT 1`).catch(() => [] as any));
  return r?.telegram_platform_id != null ? Number(r.telegram_platform_id) : null;
}

async function reciterIdByName(name: string): Promise<number | null> {
  const n = normalizeName(name);
  if (!n) return null;
  const rows = rowsOf(await db.execute(sql`SELECT id, name FROM reciters`));
  const hit = rows.filter((r) => normalizeName(String(r.name)) === n);
  return hit.length === 1 ? Number(hit[0].id) : null;
}

async function copyTo(row: { source_chat: string; source_message_id: number; target_chat: string; caption: string; caption_entities: any[] }) {
  const payload = { chat_id: row.target_chat, from_chat_id: row.source_chat, message_id: Number(row.source_message_id), caption: row.caption, caption_entities: row.caption_entities };
  let result = await callTelegramApi<{ message_id: number }>("copyMessage", payload);
  const wait = result.error?.match(/retry after (\d+)/i)?.[1];
  if (!result.ok && wait) {
    await sleep((Number(wait) + 1) * 1000);
    result = await callTelegramApi<{ message_id: number }>("copyMessage", payload);
  }
  return result;
}

// يُستدعى بعد نجاح النشر في قناة «تطبيق تلاوات الحرمين» (sentMessage = نتيجة sendAudio).
export async function relayRecitationToSheikh(input: { kind: "prayer" | "khutbah"; reciterName: string; sentMessage: any }): Promise<"sent" | "failed" | "skipped"> {
  await ensureSchema();
  const msg = input.sentMessage;
  const sourceChat = msg?.chat?.id != null ? String(msg.chat.id) : "";
  const sourceMessageId = Number(msg?.message_id ?? 0);
  if (!sourceChat || !sourceMessageId) return "skipped";
  if (EXCLUDED.has(normalizeName(input.reciterName))) return "skipped";
  const reciterId = await reciterIdByName(input.reciterName);
  if (reciterId == null) return "skipped";
  const target = (await loadTargets(await recitationsPlatformId())).get(reciterId);
  if (!target) return "skipped"; // لا قناة خاصة لهذا الشيخ
  const username = msg?.chat?.username ? String(msg.chat.username) : null;
  const internal = sourceChat.match(/^-100(\d+)$/)?.[1];
  const url = username ? `https://t.me/${username}/${sourceMessageId}` : internal ? `https://t.me/c/${internal}/${sourceMessageId}` : "https://t.me/telawatalharamain";
  const { caption, caption_entities } = buildCaption(String(msg?.caption ?? ""), msg?.caption_entities ?? null, url);
  const claimed = rowsOf(await db.execute(sql`
    INSERT INTO telegram_recitation_relays (source_chat, source_message_id, source_url, kind, reciter_id, target_chat, target_name, caption, caption_entities)
    VALUES (${sourceChat}, ${sourceMessageId}, ${url}, ${input.kind}, ${reciterId}, ${target.chat}, ${target.pageName}, ${caption}, ${JSON.stringify(caption_entities)}::jsonb)
    ON CONFLICT (source_chat, source_message_id, target_chat) DO NOTHING RETURNING id`));
  if (claimed.length === 0) return "skipped";
  const result = await copyTo({ source_chat: sourceChat, source_message_id: sourceMessageId, target_chat: target.chat, caption, caption_entities });
  if (result.ok) {
    await db.execute(sql`UPDATE telegram_recitation_relays SET status = 'sent', sent_at = now(), target_message_id = ${result.result?.message_id ?? null} WHERE id = ${Number(claimed[0].id)}`);
    return "sent";
  }
  await db.execute(sql`UPDATE telegram_recitation_relays SET status = 'failed', error = ${friendlyError(result.error ?? "خطأ غير معروف")} WHERE id = ${Number(claimed[0].id)}`);
  return "failed";
}

// إعادة المحاولة للفاشل (حتى 3 محاولات، خلال 6 ساعات من النشر الأصلي) — مع كل دورة نشر التطبيق.
let retrying = false;
export async function retryRecitationRelays(): Promise<number> {
  if (retrying) return 0;
  retrying = true;
  try {
    await ensureSchema();
    const rows = rowsOf(await db.execute(sql`
      UPDATE telegram_recitation_relays SET status = 'sending', attempts = attempts + 1
      WHERE id IN (SELECT id FROM telegram_recitation_relays WHERE status = 'failed' AND attempts < ${MAX_ATTEMPTS} AND created_at > now() - interval '6 hours' ORDER BY id LIMIT 10)
      RETURNING *`));
    let sent = 0;
    for (const r of rows) {
      const result = await copyTo({ source_chat: String(r.source_chat), source_message_id: Number(r.source_message_id), target_chat: String(r.target_chat), caption: String(r.caption ?? ""), caption_entities: r.caption_entities ?? [] });
      if (result.ok) { sent++; kickAutomaticTasks(); await db.execute(sql`UPDATE telegram_recitation_relays SET status = 'sent', sent_at = now(), error = NULL, target_message_id = ${result.result?.message_id ?? null} WHERE id = ${Number(r.id)}`); }
      else await db.execute(sql`UPDATE telegram_recitation_relays SET status = 'failed', error = ${friendlyError(result.error ?? "خطأ غير معروف")} WHERE id = ${Number(r.id)}`);
      await sleep(1000);
    }
    return sent;
  } finally {
    retrying = false;
  }
}

export async function listRecitationRelays(limit = 40) {
  await ensureSchema();
  return rowsOf(await db.execute(sql`
    SELECT id, kind, target_name, target_chat, status, attempts, error, source_url, target_message_id, created_at, sent_at, left(coalesce(caption, ''), 140) AS caption
    FROM telegram_recitation_relays ORDER BY id DESC LIMIT ${limit}`));
}
