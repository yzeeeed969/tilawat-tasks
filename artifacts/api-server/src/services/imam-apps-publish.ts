// نشر صلوات اليوم من «تطبيق تلاوات الحرمين» في تطبيق الإمام نفسه (الإصدار 91، قرارات المدير 2026-11-29):
//  • التطبيقات: الجهني، بليلة، المعيقلي، الدوسري (لوحات Laravel بنفس بنية لوحة تطبيق الحرمين).
//  • يُنقل: الفروض + صلاة الجمعة (قسم الصلوات) + خطبة الجمعة (قسم المنوعات/الخطب).
//  • صلوات اليوم نفسه فقط (والعشاء بعد منتصف الليل حتى 6 صباحًا تُعدّ من الأمس)، وبإشعار للتطبيقات (قرار المدير).
//  • الرابط الصوتي = نفس رابط تطبيق الحرمين. العنوان = نفس العنوان تمامًا؛ وإن كان في اللوحة خانة إنجليزي
//    يوضع الجزء الإنجليزي (بعد آخر « | ») فيها والعربي في خانة العربي.
//  • لا تكرار: سجل خاص + بحث في آخر ما نُشر في تطبيق الإمام (بنفس التاريخ الهجري ونوع الصلاة) قبل الحفظ.
//  • بعد الحفظ: فتح صفحة التعديل والتحقق من الاسم والرابط والحالة — لا اعتماد على رسالة «تم الحفظ».
//  • حساب النظام المشترك: IMAM_APPS_EMAIL / IMAM_APPS_PASSWORD إن وُضعت، وإلا نفس حساب «نظام النشر الآلي»
//    في تطبيق الحرمين (APP_ADMIN_EMAIL / APP_ADMIN_PASSWORD) — قرار المدير 2026-11-29: نفس البيانات في اللوحات الخمس.

import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { notifyTelegramAdminsGeneric } from "./telegram-notification-engine";

const UA = "TilawatTasksBot/1.0";
const MAX_ATTEMPTS = 3;
const SOURCE_SITE = "https://tilawatalharamain.com";

type AppKey = "juhany" | "balilah" | "muaiqly" | "dosari";
const APPS: Record<AppKey, { site: string; label: string; match: RegExp }> = {
  juhany: { site: "https://abdullahjuhany.com", label: "تطبيق الجهني", match: /الجهني/ },
  balilah: { site: "https://bandarbalilah.com", label: "تطبيق بليلة", match: /بليل[ةه]/ },
  muaiqly: { site: "https://maheralmuaiqly.com", label: "تطبيق المعيقلي", match: /المعيقلي/ },
  dosari: { site: "https://yaldosry.com", label: "تطبيق الدوسري", match: /الدوسري/ },
};

function rowsOf<T = any>(result: any): T[] {
  return (Array.isArray(result) ? result : result?.rows ?? []) as T[];
}

let ready: Promise<void> | null = null;
function ensureSchema() {
  if (!ready) {
    ready = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS imam_app_publish (
          id serial PRIMARY KEY,
          kind text NOT NULL,              -- prayer | khutbah
          source_id integer NOT NULL,      -- رقم التلاوة (/p/ID) أو الخطبة (/miscellanies/ID) في تطبيق الحرمين
          app text NOT NULL,
          title text NOT NULL,
          reciter text,
          audio_url text,
          hijri_key text,
          prayer text,
          status text NOT NULL DEFAULT 'pending',  -- pending | working | published | skipped | failed
          reason text,
          remote_id text,
          attempts integer NOT NULL DEFAULT 0,
          created_at timestamp NOT NULL DEFAULT now(),
          updated_at timestamp NOT NULL DEFAULT now(),
          UNIQUE (kind, source_id, app)
        )`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS imam_app_settings (id integer PRIMARY KEY DEFAULT 1, enabled boolean NOT NULL DEFAULT true, updated_at timestamp NOT NULL DEFAULT now())`);
      await db.execute(sql`INSERT INTO imam_app_settings (id) VALUES (1) ON CONFLICT DO NOTHING`);
      await db.execute(sql`ALTER TABLE imam_app_settings ADD COLUMN IF NOT EXISTS login_check_sent_at timestamp`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

export function appForReciter(reciter: string): AppKey | null {
  for (const [k, v] of Object.entries(APPS) as Array<[AppKey, (typeof APPS)[AppKey]]>) if (v.match.test(reciter)) return k;
  return null;
}

// ── «اليوم» بالتقويم الهجري (أم القرى) بتوقيت الرياض ─────────────────────────────────────────
const UMM_AL_QURA = new Intl.DateTimeFormat("en-u-ca-islamic-umalqura-nu-latn", { timeZone: "Asia/Riyadh", day: "numeric", month: "numeric", year: "numeric" });
function hijriKeyOf(d: Date) {
  const p = Object.fromEntries(UMM_AL_QURA.formatToParts(d).map((x) => [x.type, x.value]));
  return `${Number(p.day)}-${Number(p.month)}-${Number(String(p.year).replace(/\D/g, ""))}`;
}
function riyadhHour() {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Riyadh", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
}
export function isTodayHijri(key: string | null): boolean {
  if (!key) return false;
  if (key === hijriKeyOf(new Date())) return true;
  // صلاة العشاء تُرفع أحيانًا بعد منتصف الليل: تبقى «صلاة اليوم» حتى 6 صباحًا.
  return riyadhHour() < 6 && key === hijriKeyOf(new Date(Date.now() - 86_400_000));
}
function todayGregorianKey() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "numeric", day: "numeric" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${Number(p.day)}-${Number(p.month)}-${p.year}`;
}

// ── الإدراج في الطابور (من نشر التطبيق ← تلقرام) ─────────────────────────────────────────────
export async function enqueuePrayerForImamApp(input: { sourceId: number; title: string; reciter: string; audioUrl: string; hijriKey: string | null; prayer: string | null }) {
  await ensureSchema();
  const app = appForReciter(input.reciter);
  if (!app || !isTodayHijri(input.hijriKey)) return;
  await db.execute(sql`
    INSERT INTO imam_app_publish (kind, source_id, app, title, reciter, audio_url, hijri_key, prayer)
    VALUES ('prayer', ${input.sourceId}, ${app}, ${input.title}, ${input.reciter}, ${input.audioUrl}, ${input.hijriKey}, ${input.prayer})
    ON CONFLICT (kind, source_id, app) DO NOTHING`);
}
export async function enqueueKhutbahForImamApp(input: { sourceId: number; title: string; reciter: string; dateKey: string }) {
  await ensureSchema();
  const app = appForReciter(input.reciter);
  if (!app || input.dateKey !== todayGregorianKey()) return;
  await db.execute(sql`
    INSERT INTO imam_app_publish (kind, source_id, app, title, reciter, prayer)
    VALUES ('khutbah', ${input.sourceId}, ${app}, ${input.title}, ${input.reciter}, 'خطبة')
    ON CONFLICT (kind, source_id, app) DO NOTHING`);
}

// ── جلسة لوحة التحكم (لكل تطبيق) ─────────────────────────────────────────────────────────────
const sessions = new Map<AppKey, { cookie: string; at: number }>();
function mergeCookies(current: string, res: Response) {
  const jar = new Map(current.split(/;\s*/).filter(Boolean).map((c) => [c.split("=")[0], c] as const));
  const set = (res.headers as any).getSetCookie?.() ?? [];
  for (const c of set) { const kv = String(c).split(";")[0]; jar.set(kv.split("=")[0], kv); }
  return [...jar.values()].join("; ");
}
const tokenOf = (html: string) => html.match(/name="_token"\s+value="([^"]+)"/)?.[1] ?? html.match(/<meta name="csrf-token" content="([^"]+)"/)?.[1] ?? "";
const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

// للاختبار المحلي فقط: توجيه كل اللوحات إلى خادم وهمي.
const siteOf = (app: AppKey) => process.env.IMAM_APPS_TEST_SITE || APPS[app].site;
async function get(app: AppKey, path: string, cookie: string) {
  const res = await fetch(`${siteOf(app)}${path}`, { headers: { "User-Agent": UA, Cookie: cookie }, redirect: "manual" });
  return { status: res.status, location: res.headers.get("location") ?? "", html: res.status === 200 ? await res.text() : "", cookie: mergeCookies(cookie, res) };
}
function credentials() {
  const email = (process.env.IMAM_APPS_EMAIL ?? "").trim() || (process.env.APP_ADMIN_EMAIL ?? "").trim();
  const password = process.env.IMAM_APPS_PASSWORD || process.env.APP_ADMIN_PASSWORD || "";
  return { email, password };
}
async function login(app: AppKey): Promise<string> {
  const { email, password } = credentials();
  if (!email || !password) throw new Error("حساب النظام غير مضبوط على الخادم");
  const page = await get(app, "/admin/login", "");
  const token = tokenOf(page.html);
  if (!token) throw new Error(`تعذّر فتح صفحة الدخول في ${APPS[app].label}`);
  const res = await fetch(`${siteOf(app)}/admin/login`, {
    method: "POST", redirect: "manual",
    headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", Cookie: page.cookie },
    body: new URLSearchParams({ _token: token, email, password, remember: "on" }).toString(),
  });
  const cookie = mergeCookies(page.cookie, res);
  if (res.status !== 302 || /\/admin\/login/.test(res.headers.get("location") ?? "")) throw new Error(`رفضت لوحة ${APPS[app].label} الدخول بحساب النظام`);
  sessions.set(app, { cookie, at: Date.now() });
  return cookie;
}
async function page(app: AppKey, path: string): Promise<{ html: string; cookie: string }> {
  for (let i = 0; i < 2; i++) {
    const s = sessions.get(app);
    const cookie = s && Date.now() - s.at < 50 * 60_000 ? s.cookie : await login(app);
    const r = await get(app, path, cookie);
    if (r.status === 200 && !/name="password"/.test(r.html)) { sessions.set(app, { cookie: r.cookie, at: s?.at ?? Date.now() }); return { html: r.html, cookie: r.cookie }; }
    sessions.delete(app);
  }
  throw new Error(`تعذّر فتح ${path} في ${APPS[app].label} (ربما ينقص حساب النظام تصريح)`);
}
async function post(app: AppKey, path: string, cookie: string, fields: Array<[string, string]>) {
  const res = await fetch(`${siteOf(app)}${path}`, {
    method: "POST", redirect: "manual",
    headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: new URLSearchParams(fields).toString(),
  });
  if (res.status !== 302) throw new Error(`ردّت لوحة ${APPS[app].label} برمز ${res.status} عند الحفظ`);
  sessions.set(app, { cookie: mergeCookies(cookie, res), at: sessions.get(app)?.at ?? Date.now() });
  return res.headers.get("location") ?? "";
}

// ── أدوات النماذج ───────────────────────────────────────────────────────────────────────────
function formOf(html: string, actionPart: string) {
  return html.match(new RegExp(`<form[^>]*action="[^"]*${actionPart}"[\\s\\S]*?</form>`))?.[0] ?? "";
}
function selectOptions(form: string, name: string) {
  const sel = form.match(new RegExp(`<select[^>]*name="${name}"[\\s\\S]*?</select>`))?.[0] ?? "";
  return [...sel.matchAll(/<option value="([^"]*)"[^>]*>([\s\S]*?)<\/option>/g)].map((m) => ({ value: m[1], text: decode(m[2].replace(/<[^>]*>/g, "")).trim() }));
}
const hasField = (form: string, name: string) => new RegExp(`name="${name.replace(/[[\]]/g, "\\$&")}"`).test(form);

// العنوان: العربي قبل آخر « | »، والإنجليزي بعده (إن كان لاتينيًا).
export function splitTitle(title: string): { ar: string; en: string | null } {
  const i = title.lastIndexOf(" | ");
  if (i > 0) {
    const tail = title.slice(i + 3).trim();
    if (/^[A-Za-z]/.test(tail)) return { ar: title.slice(0, i).trim(), en: tail };
  }
  return { ar: title.trim(), en: null };
}

// قائمة آخر ما نُشر في قسم (صلوات أو منوعات) — آخر صفحتين.
async function recentListText(app: AppKey, base: "prayers" | "miscellanies"): Promise<string> {
  const first = await page(app, `/admin/${base}`);
  const pages = [...first.html.matchAll(/[?&]page=(\d+)/g)].map((m) => Number(m[1]));
  const last = Math.max(1, ...pages);
  const texts: string[] = [];
  for (const p of [last, last - 1].filter((n) => n >= 1)) {
    const r = p === 1 ? first : await page(app, `/admin/${base}?page=${p}`);
    texts.push(decode(r.html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " "));
  }
  return texts.join(" ");
}
// رقم السجل وآخر ظهور للعنوان في القائمة.
async function findRemoteId(app: AppKey, base: "prayers" | "miscellanies", nameAr: string): Promise<string | null> {
  const first = await page(app, `/admin/${base}`);
  const pages = [...first.html.matchAll(/[?&]page=(\d+)/g)].map((m) => Number(m[1]));
  const last = Math.max(1, ...pages);
  for (const p of [last, last - 1].filter((n) => n >= 1)) {
    const r = p === 1 ? first : await page(app, `/admin/${base}?page=${p}`);
    const rows = r.html.split(/<tr[\s>]/).slice(1);
    for (const row of rows.reverse()) {
      const text = decode(row.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ");
      if (text.includes(nameAr.replace(/\s+/g, " ").trim())) {
        const id = row.match(new RegExp(`/admin/${base}/(\\d+)/edit`))?.[1];
        if (id) return id;
      }
    }
  }
  return null;
}

// هل في التطبيق صلاة بنفس التاريخ الهجري ونوع الصلاة (نشرها الفريق أو النظام)؟
function alreadyThere(listText: string, prayer: string | null, hijriKey: string | null, nameAr: string): boolean {
  if (listText.includes(nameAr.replace(/\s+/g, " ").trim())) return true;
  if (!prayer || !hijriKey) return false;
  const [d, m, y] = hijriKey.split("-");
  const re = new RegExp(`${prayer}[^|]{0,25}?\\b0?${d}\\s*-\\s*0?${m}\\s*-\\s*${y}`);
  return re.test(listText);
}

// ── النشر في تطبيق واحد ──────────────────────────────────────────────────────────────────────
async function publishOne(row: any): Promise<{ status: "published" | "skipped"; reason?: string; remoteId?: string }> {
  const app = row.app as AppKey;
  const base: "prayers" | "miscellanies" = row.kind === "khutbah" ? "miscellanies" : "prayers";
  // صلاة اليوم فقط حتى لحظة النشر (لو تأخر النشر لأي سبب لا تُنشر صلاة قديمة بإشعار).
  if (row.kind === "prayer" && !isTodayHijri(row.hijri_key)) return { status: "skipped", reason: "لم تعد صلاة اليوم — لم تُنشر" };
  if (row.kind === "khutbah" && new Date(row.created_at).getTime() < Date.now() - 20 * 3600_000) return { status: "skipped", reason: "لم تعد خطبة اليوم — لم تُنشر" };
  let audioUrl: string = row.audio_url ?? "";
  if (!audioUrl && row.kind === "khutbah") {
    const r = await fetch(`${SOURCE_SITE}/miscellanies/${row.source_id}`, { headers: { "User-Agent": UA } });
    const html = r.ok ? await r.text() : "";
    audioUrl = decode(html.match(/(?:href|src)="(https?:\/\/[^"]+\.(?:mp3|m4a))(?:\?[^"]*)?"/i)?.[1] ?? "");
    if (!audioUrl) throw new Error("لا يوجد رابط ملف صوتي في صفحة الخطبة بتطبيق الحرمين");
    await db.execute(sql`UPDATE imam_app_publish SET audio_url = ${audioUrl} WHERE id = ${row.id}`);
  }
  if (!/^https:\/\/\S+\.(?:mp3|m4a)$/i.test(audioUrl)) throw new Error("رابط الملف الصوتي غير صالح");

  const { ar, en } = splitTitle(String(row.title));
  const list = await recentListText(app, base);
  if (alreadyThere(list, row.prayer, row.hijri_key, ar)) return { status: "skipped", reason: "موجودة في التطبيق مسبقًا" };

  const form = await page(app, `/admin/${base}/create`);
  const f = formOf(form.html, `/admin/${base}`);
  if (!f) throw new Error(`تعذّر قراءة نموذج الإضافة في ${APPS[app].label}`);
  const token = tokenOf(form.html);
  const fields: Array<[string, string]> = [["_token", token], ["_method", "POST"]];

  if (base === "prayers") {
    const [, hm, hy] = String(row.hijri_key ?? "").split("-");
    const cat = selectOptions(f, "category").find((o) => o.value && new RegExp(`(^|\\D)${hy}(\\D|$)`).test(o.text.replace(/[٠-٩]/g, (c) => String("٠١٢٣٤٥٦٧٨٩".indexOf(c)))));
    if (!cat) throw new Error(`لا يوجد قسم لعام ${hy} في ${APPS[app].label}`);
    const positionsJson = form.html.match(/var positions\s*=\s*(\{[\s\S]*?\});/)?.[1];
    const position = positionsJson ? JSON.parse(positionsJson)?.[cat.value]?.[String(Number(hm))] : null;
    if (!position) throw new Error(`تعذّر تحديد الترتيب في ${APPS[app].label}`);
    fields.push(["category", cat.value], ["month", String(Number(hm))], ["position", String(position)]);
  } else {
    const cat = selectOptions(f, "category").find((o) => o.value && /خطب/.test(o.text));
    if (!cat) return { status: "skipped", reason: `لا يوجد قسم للخطب في ${APPS[app].label}` };
    const position = f.match(/name="position"[^>]*value="(\d+)"/)?.[1] ?? f.match(/value="(\d+)"[^>]*name="position"/)?.[1] ?? "";
    fields.push(["category", cat.value], ["position", position]);
  }
  // الاسم: خانتان (عربي/إنجليزي) إن وُجدتا، وإلا خانة واحدة بالعنوان كاملًا.
  const twoNames = hasField(f, "name_ar");
  if (twoNames) {
    fields.push(["name_ar", ar], ["name_en", en ?? ""]);
  } else {
    fields.push(["name", String(row.title)]);
  }
  fields.push(["sound_url", audioUrl]);
  if (hasField(f, "youtube_id")) fields.push(["youtube_id", ""]);
  fields.push(["status", "1"], ["send_push_notification", "1"]); // بإشعار (قرار المدير 2026-11-29)

  await post(app, `/admin/${base}`, form.cookie, fields);

  // التحقق الفعلي: نجد السجل ونفتح صفحة تعديله.
  const remoteId = await findRemoteId(app, base, twoNames ? ar : String(row.title));
  if (!remoteId) throw new Error("حُفظ الطلب لكن لم أجد الصلاة في قائمة التطبيق للتحقق");
  const edit = await page(app, `/admin/${base}/${remoteId}/edit`);
  const ef = edit.html;
  const val = (name: string) => decode(ef.match(new RegExp(`name="${name}"[^>]*value="([^"]*)"`))?.[1] ?? ef.match(new RegExp(`value="([^"]*)"[^>]*name="${name}"`))?.[1] ?? "");
  const statusChecked = new RegExp(`name="status"[^>]*checked|checked[^>]*name="status"`).test(ef);
  const nameOk = twoNames ? val("name_ar").trim() === ar && (!en || val("name_en").trim() === en) : val("name").trim() === String(row.title).trim();
  const urlOk = val("sound_url").trim() === audioUrl;
  if (!nameOk || !urlOk || !statusChecked) {
    throw new Error(`التحقق بعد الحفظ فشل (السجل ${remoteId}): ${[!nameOk && "الاسم", !urlOk && "الرابط", !statusChecked && "الحالة"].filter(Boolean).join("، ")}`);
  }
  return { status: "published", remoteId };
}

// ── المعالجة الدورية ─────────────────────────────────────────────────────────────────────────
let running = false;
export async function runImamAppsPublish(): Promise<{ published: number }> {
  if (running) return { published: 0 };
  // إيقاف طارئ 2026-11-29 19:50: تكرار نشر عشاء المعيقلي — لا نشر حتى يُصلح التحقق ويعتمد المدير.
  if (process.env.IMAM_APPS_FORCE_ON !== "1") return { published: 0 };
  running = true;
  try {
    await ensureSchema();
    const [s] = rowsOf(await db.execute(sql`SELECT enabled FROM imam_app_settings WHERE id = 1`));
    if (s && s.enabled === false) return { published: 0 };
    if (!credentials().email || !credentials().password) return { published: 0 };
    const due = rowsOf(await db.execute(sql`
      UPDATE imam_app_publish SET status = 'working', attempts = attempts + 1, updated_at = now()
      WHERE id IN (SELECT id FROM imam_app_publish
        WHERE (status = 'pending' OR (status = 'failed' AND attempts < ${MAX_ATTEMPTS}) OR (status = 'working' AND updated_at < now() - interval '15 minutes'))
          AND created_at > now() - interval '30 hours'
        ORDER BY id LIMIT 8 FOR UPDATE SKIP LOCKED)
      RETURNING *`));
    let published = 0;
    for (const row of due) {
      try {
        const r = await publishOne(row);
        await db.execute(sql`UPDATE imam_app_publish SET status = ${r.status}, reason = ${r.reason ?? null}, remote_id = ${r.remoteId ?? null}, updated_at = now() WHERE id = ${row.id}`);
        if (r.status === "published") published++;
      } catch (e) {
        const reason = (e as Error).message.slice(0, 400);
        // الحساب لم يُنشأ بعد في هذه اللوحة: تبقى الصلاة منتظرة (لا تُحتسب محاولة ولا تنبيه)، وتسقط وحدها إن لم تعد «صلاة اليوم».
        if (/رفضت لوحة .* الدخول/.test(reason)) {
          await db.execute(sql`UPDATE imam_app_publish SET status = 'pending', attempts = GREATEST(attempts - 1, 0), reason = ${reason}, updated_at = now() WHERE id = ${row.id}`);
          continue;
        }
        await db.execute(sql`UPDATE imam_app_publish SET status = 'failed', reason = ${reason}, updated_at = now() WHERE id = ${row.id}`);
        if (Number(row.attempts) >= MAX_ATTEMPTS) {
          await notifyTelegramAdminsGeneric({
            title: `لم تُنشر في ${APPS[row.app as AppKey]?.label ?? row.app}`,
            lines: [`العنوان: ${row.title}`, `السبب: ${reason}`, "", "لم يُنشر شيء مكرر. انشرها يدويًا إن لزم."],
            alertKey: `imam_app:${row.id}`,
          }).catch(() => {});
        }
      }
    }
    return { published };
  } finally {
    running = false;
  }
}

export async function imamAppsOverview() {
  await ensureSchema();
  const [s] = rowsOf(await db.execute(sql`SELECT enabled FROM imam_app_settings WHERE id = 1`));
  const items = rowsOf(await db.execute(sql`SELECT id, kind, source_id, app, title, status, reason, remote_id, attempts, created_at, updated_at FROM imam_app_publish ORDER BY id DESC LIMIT 40`));
  return { enabled: s?.enabled !== false, configured: Boolean(credentials().email && credentials().password), items };
}
export async function setImamAppsEnabled(enabled: boolean) {
  await ensureSchema();
  await db.execute(sql`UPDATE imam_app_settings SET enabled = ${enabled}, updated_at = now() WHERE id = 1`);
  return { ok: true, enabled };
}
// للمدير: اختبار الدخول وقراءة النموذج دون أي حفظ.
export async function imamAppsCheck() {
  const out: Record<string, unknown> = {};
  for (const app of Object.keys(APPS) as AppKey[]) {
    try {
      const p = await page(app, "/admin/prayers/create");
      const f = formOf(p.html, "/admin/prayers");
      out[app] = { ok: true, twoNames: hasField(f, "name_ar"), notifyDefault: /name="send_push_notification"[^>]*checked/.test(f), years: selectOptions(f, "category").filter((o) => /144[78]/.test(o.text)).map((o) => o.text) };
    } catch (e) { out[app] = { ok: false, error: (e as Error).message }; }
  }
  return out;
}

// فحص الدخول (بلا أي حفظ) حتى تنجح اللوحات الأربع: يُعاد كل 10 دقائق، ويُرسل للمدير في تلقرام عند كل تغيّر فقط.
export async function loginCheckOnce() {
  await ensureSchema();
  await db.execute(sql`ALTER TABLE imam_app_settings ADD COLUMN IF NOT EXISTS login_check_summary text`);
  const [s] = rowsOf(await db.execute(sql`SELECT login_check_summary FROM imam_app_settings WHERE id = 1`));
  if (s?.login_check_summary === "all-ok") return;
  const r = await imamAppsCheck();
  const okKeys = (Object.keys(APPS) as AppKey[]).filter((k) => (r as any)[k]?.ok);
  const summary = okKeys.length === 4 ? "all-ok" : okKeys.join(",");
  if (summary === s?.login_check_summary) return;
  const lines = (Object.keys(APPS) as AppKey[]).map((k) => {
    const v: any = (r as any)[k];
    return v?.ok
      ? `✅ ${APPS[k].label}: الدخول ناجح، وقسم عام 1448 ${v.years.some((y: string) => /1448/.test(y)) ? "موجود" : "غير موجود ⚠️"}، وخانة الإنجليزي ${v.twoNames ? "موجودة" : "غير موجودة (يُكتب العنوان كاملًا)"}`
      : `❌ ${APPS[k].label}: ${v?.error ?? "خطأ"}`;
  });
  await notifyTelegramAdminsGeneric({ title: "فحص الدخول في تطبيقات الأئمة (بلا أي حفظ)", lines, alertKey: `imam_app_login_check:${Date.now()}` }).catch(() => {});
  await db.execute(sql`UPDATE imam_app_settings SET login_check_summary = ${summary}, login_check_sent_at = now() WHERE id = 1`);
}
