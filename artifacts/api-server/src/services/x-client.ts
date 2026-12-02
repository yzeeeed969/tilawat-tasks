// النشر الآلي في تويتر (X) — الإصدار 97، قرار المدير 2026-12-01.
//
// • تطبيق مطوّر واحد يملكه حساب «تلاوات تطبيق الحرمين»، والدفع بالاستخدام (رصيد مقدّم).
// • كل حساب شيخ يُربط مرة واحدة: زر «ربط» ⇐ صفحة موافقة تويتر (OAuth 2.0 مع PKCE) ⇐ نعود للموقع.
//   نتحقق أن الحساب الذي وافق هو نفس حساب صفحة الشيخ في «المنصات والصفحات» (منصة تويتر) — لا نشر في حساب خطأ.
// • المفاتيح: X_CLIENT_ID و X_CLIENT_SECRET في متغيرات الخادم (يضعها المدير بنفسه). رموز الحسابات مشفّرة في القاعدة.
// • النص بلا روابط (التغريدة بالرابط أغلى بكثير) ومقصوص لحد تويتر.

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { decryptToken, encryptToken } from "../lib/instagram-token-crypto";

const API = "https://api.x.com";
const AUTHORIZE = "https://x.com/i/oauth2/authorize";
const SCOPES = "tweet.read tweet.write users.read media.write offline.access";
const CHUNK = 4 * 1024 * 1024; // ≤ 5MB لكل جزء
export const X_CALLBACK_PATH = "/api/x/callback";

function rowsOf<T = any>(result: any): T[] {
  return (Array.isArray(result) ? result : result?.rows ?? []) as T[];
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function getXConfig() {
  const clientId = process.env.X_CLIENT_ID?.trim();
  const clientSecret = process.env.X_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}
const tokenKey = (secret: string) => `x-oauth2:${secret}`;

let ready: Promise<void> | null = null;
export function ensureXSchema() {
  if (!ready) {
    ready = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS x_accounts (
          page_id integer PRIMARY KEY,           -- platform_pages.id (منصة تويتر)
          reciter_id integer,
          x_user_id text,
          username text,
          access_token_enc text,
          refresh_token_enc text,
          expires_at timestamptz,
          status text NOT NULL DEFAULT 'connected', -- connected | needs_reconnect
          last_error text,
          connected_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )`);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS x_oauth_states (
          state text PRIMARY KEY,
          verifier text NOT NULL,
          page_id integer NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        )`);
      // حساب عام تأتيه مقاطع قناة تيليجرام بعينها (لا شيخ): «تلاوات تطبيق الحرمين» ← قناة «تصاميم الحرمين» (قرار المدير 2026-12-01).
      await db.execute(sql`ALTER TABLE x_accounts ADD COLUMN IF NOT EXISTS tg_handle text`);
      await db.execute(sql`UPDATE x_accounts SET tg_handle = 'tasmim6017' WHERE lower(username) = 'tilawatalharam1' AND tg_handle IS NULL`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS x_settings (id integer PRIMARY KEY DEFAULT 1, enabled boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now())`);
      await db.execute(sql`INSERT INTO x_settings (id) VALUES (1) ON CONFLICT DO NOTHING`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

export async function xEnabled(): Promise<boolean> {
  await ensureXSchema();
  const [r] = rowsOf(await db.execute(sql`SELECT enabled FROM x_settings WHERE id = 1`));
  return r?.enabled === true;
}
export async function setXEnabled(enabled: boolean) {
  await ensureXSchema();
  await db.execute(sql`UPDATE x_settings SET enabled = ${enabled}, updated_at = now() WHERE id = 1`);
}

const handleOfX = (url: unknown) => String(url ?? "").trim().match(/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:twitter|x)\.com\/([A-Za-z0-9_]{1,15})\/?(?:\?.*)?$/i)?.[1]?.toLowerCase() ?? null;

async function xPlatformId(): Promise<number | null> {
  const [p] = rowsOf(await db.execute(sql`SELECT id FROM platforms WHERE name ILIKE '%تويتر%' OR name ILIKE '%twitter%' OR name = 'X' ORDER BY id LIMIT 1`));
  return p ? Number(p.id) : null;
}

// صفحات منصة تويتر مع حالة الربط.
export async function listXAccounts() {
  await ensureXSchema();
  const pid = await xPlatformId();
  if (!pid) return [];
  const rows = rowsOf(await db.execute(sql`
    SELECT pp.id, pp.name, pp.page_url, pp.reciter_id, r.name AS reciter_name, a.username, a.status, a.last_error, a.connected_at, a.tg_handle
    FROM platform_pages pp LEFT JOIN reciters r ON r.id = pp.reciter_id LEFT JOIN x_accounts a ON a.page_id = pp.id
    WHERE pp.platform_id = ${pid} ORDER BY pp.id`));
  return rows.map((r) => ({
    pageId: Number(r.id), name: String(r.name), url: r.page_url ?? null, handle: handleOfX(r.page_url), reciterId: r.reciter_id == null ? null : Number(r.reciter_id),
    reciterName: r.reciter_name ?? null, sourceChannel: r.tg_handle ?? null, connectedAs: r.username ?? null, status: r.status ?? "not_connected", lastError: r.last_error ?? null, connectedAt: r.connected_at ?? null,
  }));
}

const b64url = (buf: Buffer) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function startXConnect(pageId: number, origin: string): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
  const cfg = getXConfig();
  if (!cfg) return { ok: false, message: "مفاتيح تويتر غير مضبوطة في الخادم (X_CLIENT_ID و X_CLIENT_SECRET)" };
  await ensureXSchema();
  const page = (await listXAccounts()).find((p) => p.pageId === pageId);
  if (!page) return { ok: false, message: "الصفحة ليست في منصة تويتر" };
  if (!page.handle) return { ok: false, message: "رابط الحساب في الصفحة غير صالح" };
  const state = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  await db.execute(sql`DELETE FROM x_oauth_states WHERE created_at < now() - interval '30 minutes'`);
  await db.execute(sql`INSERT INTO x_oauth_states (state, verifier, page_id) VALUES (${state}, ${verifier}, ${pageId})`);
  const params = new URLSearchParams({
    response_type: "code", client_id: cfg.clientId, redirect_uri: `${origin}${X_CALLBACK_PATH}`, scope: SCOPES, state,
    code_challenge: challenge, code_challenge_method: "S256",
  });
  return { ok: true, url: `${AUTHORIZE}?${params.toString()}` };
}

async function tokenRequest(body: Record<string, string>) {
  const cfg = getXConfig()!;
  const res = await fetch(`${API}/2/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}` },
    body: new URLSearchParams(body).toString(),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) throw new Error(`رفض تويتر إصدار الرمز (${res.status}): ${json.error_description ?? json.error ?? JSON.stringify(json).slice(0, 200)}`);
  return json as { access_token: string; refresh_token?: string; expires_in?: number };
}

async function saveTokens(pageId: number, t: { access_token: string; refresh_token?: string; expires_in?: number }, extra: { userId?: string; username?: string; reciterId?: number | null } = {}) {
  const cfg = getXConfig()!;
  const key = tokenKey(cfg.clientSecret);
  const expires = new Date(Date.now() + Math.max(60, Number(t.expires_in ?? 7200) - 120) * 1000).toISOString();
  await db.execute(sql`
    INSERT INTO x_accounts (page_id, reciter_id, x_user_id, username, access_token_enc, refresh_token_enc, expires_at, status, last_error, connected_at, updated_at)
    VALUES (${pageId}, ${extra.reciterId ?? null}, ${extra.userId ?? null}, ${extra.username ?? null}, ${encryptToken(t.access_token, key)},
      ${t.refresh_token ? encryptToken(t.refresh_token, key) : null}, ${expires}::timestamptz, 'connected', NULL, now(), now())
    ON CONFLICT (page_id) DO UPDATE SET
      access_token_enc = EXCLUDED.access_token_enc,
      refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, x_accounts.refresh_token_enc),
      expires_at = EXCLUDED.expires_at, status = 'connected', last_error = NULL, updated_at = now(),
      x_user_id = COALESCE(EXCLUDED.x_user_id, x_accounts.x_user_id), username = COALESCE(EXCLUDED.username, x_accounts.username),
      reciter_id = COALESCE(EXCLUDED.reciter_id, x_accounts.reciter_id),
      connected_at = CASE WHEN EXCLUDED.x_user_id IS NOT NULL THEN now() ELSE x_accounts.connected_at END`);
}

export async function finishXConnect(code: string, state: string, origin: string): Promise<{ ok: boolean; message: string }> {
  if (!getXConfig()) return { ok: false, message: "مفاتيح تويتر غير مضبوطة في الخادم" };
  await ensureXSchema();
  const [s] = rowsOf(await db.execute(sql`DELETE FROM x_oauth_states WHERE state = ${state} AND created_at > now() - interval '30 minutes' RETURNING verifier, page_id`));
  if (!s) return { ok: false, message: "انتهت صلاحية طلب الربط — اضغط «ربط» مرة أخرى" };
  const pageId = Number(s.page_id);
  const page = (await listXAccounts()).find((p) => p.pageId === pageId);
  if (!page) return { ok: false, message: "الصفحة لم تعد موجودة" };
  const t = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: `${origin}${X_CALLBACK_PATH}`, code_verifier: String(s.verifier), client_id: getXConfig()!.clientId });
  const me: any = await fetch(`${API}/2/users/me`, { headers: { Authorization: `Bearer ${t.access_token}` } }).then((r) => r.json()).catch(() => ({}));
  const username = String(me?.data?.username ?? "");
  if (!username) return { ok: false, message: "تعذّر معرفة الحساب الذي وافق" };
  if (username.toLowerCase() !== page.handle) {
    return { ok: false, message: `وافقتَ بحساب @${username}، لكن صفحة «${page.name}» مسجّلة لحساب @${page.handle}. سجّل الدخول في تويتر بالحساب الصحيح ثم اضغط «ربط» مرة أخرى. لم يُحفظ شيء.` };
  }
  await saveTokens(pageId, t, { userId: String(me.data.id), username, reciterId: page.reciterId });
  return { ok: true, message: `تم ربط @${username} بصفحة «${page.name}»` };
}

// رمز صالح (يُجدَّد تلقائيًا قبل انتهائه — رمز التجديد يتغيّر مع كل تجديد فيُحفظ الجديد).
async function accessTokenFor(pageId: number): Promise<string> {
  const cfg = getXConfig();
  if (!cfg) throw new Error("مفاتيح تويتر غير مضبوطة في الخادم");
  const key = tokenKey(cfg.clientSecret);
  const [a] = rowsOf(await db.execute(sql`SELECT * FROM x_accounts WHERE page_id = ${pageId}`));
  if (!a || a.status !== "connected") throw new Error("حساب تويتر غير مربوط — اضغط «ربط»");
  if (a.expires_at && new Date(a.expires_at).getTime() > Date.now() + 60_000) {
    const tok = decryptToken(a.access_token_enc, key);
    if (tok) return tok;
  }
  const refresh = decryptToken(a.refresh_token_enc, key);
  if (!refresh) {
    await db.execute(sql`UPDATE x_accounts SET status = 'needs_reconnect', last_error = 'لا يوجد رمز تجديد' WHERE page_id = ${pageId}`);
    throw new Error("حساب تويتر يحتاج إعادة ربط");
  }
  try {
    const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: refresh, client_id: cfg.clientId });
    await saveTokens(pageId, t);
    return t.access_token;
  } catch (e) {
    await db.execute(sql`UPDATE x_accounts SET status = 'needs_reconnect', last_error = ${(e as Error).message.slice(0, 300)} WHERE page_id = ${pageId}`);
    throw e;
  }
}

// نص التغريدة: نص منشور تيليجرام بلا روابط ولا إشارات للقنوات، بحد تويتر (280 بالوزن؛ العربية بوزن 1).
export function xTextOf(caption: string): string {
  const cleaned = String(caption ?? "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\b(?:www\.)?(?:t\.me|telegram\.me)\/\S+/gi, "")
    .split("\n").map((l) => l.replace(/[ \t]{2,}/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const weight = (ch: string) => ((ch.codePointAt(0) ?? 0) <= 0x10ff || (ch.codePointAt(0)! >= 0x2000 && ch.codePointAt(0)! <= 0x200d) ? 1 : 2);
  const chars = Array.from(cleaned);
  let total = 0;
  const out: string[] = [];
  for (const ch of chars) {
    if (total + weight(ch) > 279) { while (out.length && !/\s/.test(out[out.length - 1])) out.pop(); return out.join("").trim() + "…"; }
    total += weight(ch);
    out.push(ch);
  }
  return out.join("");
}

async function xFetch(token: string, path: string, init: RequestInit = {}) {
  const res = await fetch(`${API}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const detail = json?.detail ?? json?.title ?? json?.errors?.[0]?.message ?? json?.raw ?? res.statusText;
    throw new Error(`تويتر ${res.status}: ${String(detail).slice(0, 300)}`);
  }
  return json;
}

// رفع فيديو (أجزاء) ثم تغريدة به. يُرجع رقم التغريدة.
export async function postXVideo(input: { pageId: number; filePath: string; fileSize: number; text: string }): Promise<{ tweetId: string; username: string | null }> {
  const token = await accessTokenFor(input.pageId);
  const init = await xFetch(token, "/2/media/upload/initialize", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ media_type: "video/mp4", total_bytes: input.fileSize, media_category: "tweet_video" }),
  });
  const mediaId = String(init?.data?.id ?? "");
  if (!mediaId) throw new Error("لم يُرجع تويتر رقم الوسائط");
  const fd = await fs.promises.open(input.filePath, "r");
  try {
    let index = 0;
    for (let offset = 0; offset < input.fileSize; offset += CHUNK) {
      const len = Math.min(CHUNK, input.fileSize - offset);
      const buf = Buffer.alloc(len);
      await fd.read(buf, 0, len, offset);
      const form = new FormData();
      form.append("segment_index", String(index));
      form.append("media", new Blob([buf], { type: "application/octet-stream" }), "chunk.mp4");
      await xFetch(token, `/2/media/upload/${mediaId}/append`, { method: "POST", body: form });
      index++;
    }
  } finally {
    await fd.close();
  }
  let fin = await xFetch(token, `/2/media/upload/${mediaId}/finalize`, { method: "POST" });
  let info = fin?.data?.processing_info;
  for (let i = 0; info && info.state !== "succeeded" && i < 90; i++) {
    if (info.state === "failed") throw new Error(`فشلت معالجة الفيديو في تويتر: ${info.error?.message ?? info.error?.name ?? ""}`);
    await sleep(Math.min(20, Math.max(1, Number(info.check_after_secs ?? 3))) * 1000);
    fin = await xFetch(token, `/2/media/upload?command=STATUS&media_id=${mediaId}`);
    info = fin?.data?.processing_info;
  }
  if (info && info.state !== "succeeded") throw new Error("انتهت مهلة معالجة الفيديو في تويتر");
  const tweet = await xFetch(token, "/2/tweets", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...(input.text ? { text: input.text } : {}), media: { media_ids: [mediaId] } }),
  });
  const tweetId = String(tweet?.data?.id ?? "");
  if (!tweetId) throw new Error("لم يُرجع تويتر رقم التغريدة");
  const [a] = rowsOf(await db.execute(sql`SELECT username FROM x_accounts WHERE page_id = ${input.pageId}`));
  return { tweetId, username: a?.username ?? null };
}

// حساب تويتر المربوط لقارئ (صفحة واحدة فقط — لا تخمين).
export async function xAccountForReciter(reciterId: number): Promise<{ pageId: number; username: string } | { reason: string }> {
  await ensureXSchema();
  const rows = rowsOf(await db.execute(sql`SELECT page_id, username, status FROM x_accounts WHERE reciter_id = ${reciterId}`));
  if (rows.length === 0) return { reason: "لا يوجد حساب تويتر مربوط لهذا الشيخ" };
  if (rows.length > 1) return { reason: "أكثر من حساب تويتر لهذا الشيخ — لا تخمين" };
  if (rows[0].status !== "connected") return { reason: `حساب تويتر @${rows[0].username} يحتاج إعادة ربط` };
  return { pageId: Number(rows[0].page_id), username: String(rows[0].username) };
}

// حساب تويتر عام مربوط بقناة تيليجرام بعينها (مثل قناة التصاميم).
export async function xAccountForChannel(username: string | null): Promise<{ pageId: number; username: string } | null> {
  if (!username) return null;
  await ensureXSchema();
  const [a] = rowsOf(await db.execute(sql`SELECT page_id, username FROM x_accounts WHERE lower(tg_handle) = ${username.replace(/^@/, "").toLowerCase()} AND status = 'connected' LIMIT 1`));
  return a ? { pageId: Number(a.page_id), username: String(a.username) } : null;
}

// تعديل تغريدة نشرها النظام (خلال 30 دقيقة، حتى 5 مرات) مع إبقاء الوسائط نفسها.
export async function editXPost(input: { pageId: number; tweetId: string; text: string }): Promise<{ newId: string; mediaIds: string[] }> {
  const token = await accessTokenFor(input.pageId);
  const cur = await xFetch(token, `/2/tweets/${input.tweetId}?tweet.fields=edit_controls,attachments&expansions=attachments.media_keys`);
  const keys: string[] = cur?.data?.attachments?.media_keys ?? [];
  const mediaIds = keys.map((k) => String(k).split("_").pop()!).filter(Boolean);
  const body: any = { text: input.text, edit_options: { previous_post_id: input.tweetId } };
  if (mediaIds.length) body.media = { media_ids: mediaIds };
  const res = await xFetch(token, "/2/tweets", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const newId = String(res?.data?.id ?? "");
  if (!newId) throw new Error("لم يُرجع تويتر رقم التعديل");
  return { newId, mediaIds };
}
export async function getXPost(pageId: number, tweetId: string) {
  const token = await accessTokenFor(pageId);
  return xFetch(token, `/2/tweets/${tweetId}?tweet.fields=edit_controls,attachments,edit_history_tweet_ids&expansions=attachments.media_keys&media.fields=type`);
}
