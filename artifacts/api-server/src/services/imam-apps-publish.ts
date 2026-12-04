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
import { kickAutomaticTasks } from "./automatic-tasks";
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
          status text NOT NULL DEFAULT 'pending',  -- pending | working | published | skipped | failed | review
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
      await db.execute(sql`ALTER TABLE imam_app_publish ADD COLUMN IF NOT EXISTS posted_at timestamp`);
      // بعد حادثة 29-11 (إشعار بلا صلاة): كل ما أُدرج قبل الإصلاح لا يُنشر آليًا (عشاء المعيقلي نُشرت يدويًا، السجل 3231).
      await db.execute(sql`UPDATE imam_app_publish SET status = 'skipped', reason = 'أُوقف قبل إصلاح 29-11 — لا يُنشر آليًا', updated_at = now()
        WHERE status IN ('pending', 'failed', 'working') AND created_at < '2026-11-29 19:00:00'`);
      // حادثة 04-12 (قرار المدير): فجر الجمعة في تطبيق بليلة رفضتها اللوحة (لم يُحفظ شيء ولا إشعار) بسبب الفاصل —
      // تُعاد مرة واحدة بعد إصلاح splitTitle. لا تطابق إلا هذا السجل وهو في حالة «review».
      await db.execute(sql`UPDATE imam_app_publish SET status = 'pending', posted_at = NULL, attempts = 0,
          reason = 'أُعيدت بعد إصلاح الفاصل «|» (04-12)', updated_at = now()
        WHERE kind = 'prayer' AND source_id = 37342 AND app = 'balilah' AND status = 'review'
          AND reason LIKE 'رفضت اللوحة الحفظ%'`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// رابط السجل في لوحة تطبيق الشيخ (شاهد المهمة الآلية).
export function imamAppProofUrl(app: string, kind: "prayer" | "khutbah", remoteId: string): string {
  const site = APPS[app as AppKey]?.site ?? "";
  return `${site}/admin/${kind === "khutbah" ? "miscellanies" : "prayers"}/${remoteId}/edit`;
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
// الفاصل «|» يُقبل بمسافة أو بدونها (حادثة 04-12: «والإنسان |Fajr prayer» بلا مسافة بعده — بقيت خانة الإنجليزي
// فارغة فرفضت لوحة بليلة الحفظ).
export function splitTitle(raw: string): { ar: string; en: string | null } {
  const title = raw.replace(/[\s|]+$/, ""); // «... 30-11-2026 |» — فاصل زائد في آخر العنوان
  const i = title.lastIndexOf("|");
  if (i > 0) {
    const head = title.slice(0, i).trim();
    const tail = title.slice(i + 1).trim();
    if (head && /^[A-Za-z]/.test(tail)) return { ar: head, en: tail };
  }
  return { ar: title.trim(), en: null };
}

// ── لقطة من قائمة القسم: النص (لمنع التكرار بالعنوان) وأرقام السجلات (للتحقق بعد الحفظ) ───────────
async function listSnapshot(app: AppKey, base: "prayers" | "miscellanies"): Promise<{ text: string; ids: number[] }> {
  const first = await page(app, `/admin/${base}`);
  const pages = [...first.html.matchAll(/[?&]page=(\d+)/g)].map((m) => Number(m[1]));
  const last = Math.max(1, ...pages);
  const htmls = [first.html];
  for (const p of [last, last - 1].filter((n) => n > 1)) htmls.push((await page(app, `/admin/${base}?page=${p}`)).html);
  const ids = new Set<number>();
  for (const h of htmls) for (const m of h.matchAll(new RegExp(`/admin/${base}/(\\d+)/edit`, "g"))) ids.add(Number(m[1]));
  return { text: htmls.map((h) => decode(h.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ")).join(" "), ids: [...ids].sort((a, b) => b - a) };
}

// هل في التطبيق صلاة بنفس العنوان، أو بنفس التاريخ الهجري ونوع الصلاة (نشرها الفريق أو النظام)؟
function alreadyThere(listText: string, prayer: string | null, hijriKey: string | null, nameAr: string): boolean {
  if (listText.includes(nameAr.replace(/\s+/g, " ").trim())) return true;
  if (!prayer || !hijriKey) return false;
  const [d, m, y] = hijriKey.split("-");
  const re = new RegExp(`${prayer}[^|]{0,25}?\\b0?${d}\\s*-\\s*0?${m}\\s*-\\s*${y}`);
  return re.test(listText);
}

// صفحة تعديل سجل: null إن لم يوجد (404 أو تحويل) — لا تُعيد الدخول هنا.
async function editPage(app: AppKey, base: string, id: number): Promise<string | null> {
  const s = sessions.get(app);
  if (!s) return null;
  const r = await get(app, `/admin/${base}/${id}/edit`, s.cookie);
  return r.status === 200 && !/name="password"/.test(r.html) ? r.html : null;
}
const attrOf = (tag: string, a: string) => tag.match(new RegExp(`\\s${a}="([^"]*)"`))?.[1];
function fieldValue(html: string, name: string): string {
  const tag = [...html.matchAll(/<input\b[^>]*>/g)].map((m) => m[0]).find((t) => attrOf(t, "name") === name) ?? "";
  return decode(attrOf(tag, "value") ?? "").trim();
}

// خانات النموذج كما يرسلها المتصفح تمامًا: كل خانة نصية/مخفية/رقمية بقيمتها (ولو فارغة)، وكل قائمة بالمختار،
// ومربعات الاختيار المحددة فقط. (سبب حادثة 29-11: نقصُ خانة additional_videos[] يُسقط الحفظ بعد خروج الإشعار.)
function browserFields(form: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const m of form.matchAll(/<input\b[^>]*>/g)) {
    const tag = m[0];
    const name = attrOf(tag, "name");
    if (!name) continue;
    const type = (attrOf(tag, "type") ?? "text").toLowerCase();
    if (["submit", "button", "file", "image", "reset"].includes(type)) continue;
    if (type === "checkbox" || type === "radio") { if (/\schecked\b/.test(tag)) out.push([name, attrOf(tag, "value") ?? "on"]); continue; }
    out.push([name, decode(attrOf(tag, "value") ?? "")]);
  }
  for (const m of form.matchAll(/<select\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    out.push([m[1], decode(m[2].match(/<option[^>]*value="([^"]*)"[^>]*\sselected/)?.[1] ?? "")]);
  }
  for (const m of form.matchAll(/<textarea\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) out.push([m[1], decode(m[2])]);
  return out;
}
function setField(fields: Array<[string, string]>, name: string, value: string) {
  const i = fields.findIndex(([k]) => k === name);
  if (i >= 0) fields[i] = [name, value]; else fields.push([name, value]);
}
const dropField = (fields: Array<[string, string]>, name: string) => fields.filter(([k]) => k !== name);

// خطأ بعد إرسال الحفظ: لا يُعاد أبدًا (قد يكون الإشعار خرج) — يُعلَّم «للمراجعة» ويُنبَّه المدير.
class AfterPostError extends Error {}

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
  // منع التكرار (1): بالعنوان أو بنفس الصلاة والتاريخ في القائمة.
  const before = await listSnapshot(app, base);
  if (alreadyThere(before.text, row.prayer, row.hijri_key, ar)) return { status: "skipped", reason: "موجودة في التطبيق مسبقًا" };
  // منع التكرار (2): بنفس الرابط الصوتي في آخر 8 سجلات (حتى لو اختلف العنوان).
  for (const id of before.ids.slice(0, 8)) {
    const h = await editPage(app, base, id);
    if (h && fieldValue(h, "sound_url") === audioUrl) return { status: "skipped", reason: `موجودة في التطبيق مسبقًا (السجل ${id} بنفس الرابط)`, remoteId: String(id) };
  }
  const maxBefore = before.ids[0] ?? 0;

  const form = await page(app, `/admin/${base}/create`);
  const f = formOf(form.html, `/admin/${base}`);
  if (!f) throw new Error(`تعذّر قراءة نموذج الإضافة في ${APPS[app].label}`);
  let fields = browserFields(f);
  if (!fields.some(([k]) => k === "_token")) fields.unshift(["_token", tokenOf(form.html)]);

  if (base === "prayers") {
    const [, hm, hy] = String(row.hijri_key ?? "").split("-");
    const cat = selectOptions(f, "category").find((o) => o.value && new RegExp(`(^|\\D)${hy}(\\D|$)`).test(o.text.replace(/[٠-٩]/g, (c) => String("٠١٢٣٤٥٦٧٨٩".indexOf(c)))));
    if (!cat) throw new Error(`لا يوجد قسم لعام ${hy} في ${APPS[app].label}`);
    const positionsJson = form.html.match(/var positions\s*=\s*(\{[\s\S]*?\});/)?.[1];
    const position = positionsJson ? JSON.parse(positionsJson)?.[cat.value]?.[String(Number(hm))] : null;
    if (!position) throw new Error(`تعذّر تحديد الترتيب في ${APPS[app].label}`);
    setField(fields, "category", cat.value); setField(fields, "month", String(Number(hm))); setField(fields, "position", String(position));
  } else {
    const cat = selectOptions(f, "category").find((o) => o.value && /خطب/.test(o.text));
    if (!cat) return { status: "skipped", reason: `لا يوجد قسم للخطب في ${APPS[app].label}` };
    setField(fields, "category", cat.value);
  }
  // الاسم: خانتان (عربي/إنجليزي) إن وُجدتا، وإلا خانة واحدة بالعنوان كاملًا.
  const twoNames = hasField(f, "name_ar");
  if (twoNames) { setField(fields, "name_ar", ar); setField(fields, "name_en", en ?? ""); }
  else setField(fields, "name", String(row.title));
  setField(fields, "sound_url", audioUrl);
  if (hasField(f, "youtube_id")) setField(fields, "youtube_id", "");
  fields = dropField(fields, "is_featured"); // بلا «مميزة»
  setField(fields, "status", "1");
  setField(fields, "send_push_notification", "1"); // بإشعار (قرار المدير 2026-11-29)
  // يجب أن تكون كل خانات النموذج حاضرة (ما عدا مربعات الاختيار غير المحددة).
  for (const m of f.matchAll(/<(?:input|select|textarea)\b[^>]*\sname="([^"]+)"[^>]*>/g)) {
    const tag = m[0];
    const type = (attrOf(tag, "type") ?? "").toLowerCase();
    if (type === "checkbox" || type === "file" || type === "submit") continue;
    if (!fields.some(([k]) => k === m[1])) throw new Error(`خانة «${m[1]}» ناقصة في طلب الحفظ — لم يُرسل شيء`);
  }

  // من هنا: لا إعادة أبدًا. يُسجَّل وقت الإرسال قبل الإرسال نفسه.
  await db.execute(sql`UPDATE imam_app_publish SET posted_at = now() WHERE id = ${row.id}`);
  let location = "";
  try {
    location = await post(app, `/admin/${base}`, form.cookie, fields);
  } catch (e) {
    throw new AfterPostError(`أُرسل طلب الحفظ ولم يكتمل الرد: ${(e as Error).message}`);
  }
  if (/\/create|\/login/.test(location)) throw new AfterPostError(`رفضت اللوحة الحفظ (حُوّل الطلب إلى ${location.replace(/^https?:\/\/[^/]+/, "")}) — غالبًا بلا إشعار`);

  // التحقق الفعلي: نبحث في السجلات الجديدة (بعد آخر رقم قبل الحفظ) عن نفس الرابط الصوتي، ثم نتحقق من الخانات.
  let remoteId: number | null = null;
  let ef = "";
  for (let id = maxBefore + 1; id <= maxBefore + 12 && !remoteId; id++) {
    const h = await editPage(app, base, id);
    if (h && fieldValue(h, "sound_url") === audioUrl) { remoteId = id; ef = h; }
  }
  if (!remoteId) {
    const after = await listSnapshot(app, base).catch(() => null);
    for (const id of (after?.ids ?? []).filter((i) => i > maxBefore)) {
      const h = await editPage(app, base, id);
      if (h && fieldValue(h, "sound_url") === audioUrl) { remoteId = id; ef = h; break; }
    }
  }
  if (!remoteId) throw new AfterPostError("قالت اللوحة «تم الحفظ» لكن الصلاة غير موجودة بعد الحفظ (قد يكون خرج إشعار بلا صلاة)");
  const statusChecked = /name="status"[^>]*checked|checked[^>]*name="status"/.test(ef);
  const nameOk = twoNames ? fieldValue(ef, "name_ar") === ar && (!en || fieldValue(ef, "name_en") === en) : fieldValue(ef, "name") === String(row.title).trim();
  if (!nameOk || !statusChecked) {
    throw new AfterPostError(`حُفظت الصلاة (السجل ${remoteId}) لكن التحقق فشل في: ${[!nameOk && "الاسم", !statusChecked && "الحالة"].filter(Boolean).join("، ")}`);
  }
  return { status: "published", remoteId: String(remoteId) };
}

// ── المعالجة الدورية ─────────────────────────────────────────────────────────────────────────
let running = false;
export async function runImamAppsPublish(): Promise<{ published: number }> {
  if (running) return { published: 0 };
  running = true;
  try {
    await ensureSchema();
    const [s] = rowsOf(await db.execute(sql`SELECT enabled FROM imam_app_settings WHERE id = 1`));
    if (s && s.enabled === false) return { published: 0 };
    if (!credentials().email || !credentials().password) return { published: 0 };
    // لا يُلتقط أبدًا صف أُرسل حفظه (posted_at)، ولا صف «working» إلا إن لم يُرسل بعد.
    const due = rowsOf(await db.execute(sql`
      UPDATE imam_app_publish SET status = 'working', attempts = attempts + 1, updated_at = now()
      WHERE id IN (SELECT id FROM imam_app_publish
        WHERE posted_at IS NULL
          AND (status = 'pending' OR (status = 'failed' AND attempts < ${MAX_ATTEMPTS}) OR (status = 'working' AND updated_at < now() - interval '15 minutes'))
          AND created_at > now() - interval '30 hours'
        ORDER BY id LIMIT 8 FOR UPDATE SKIP LOCKED)
      RETURNING *`));
    let published = 0;
    for (const row of due) {
      try {
        const r = await publishOne(row);
        await db.execute(sql`UPDATE imam_app_publish SET status = ${r.status}, reason = ${r.reason ?? null}, remote_id = ${r.remoteId ?? null}, updated_at = now() WHERE id = ${row.id}`);
        if (r.status === "published") published++;
        if (r.remoteId) kickAutomaticTasks();
      } catch (e) {
        const reason = (e as Error).message.slice(0, 400);
        if (e instanceof AfterPostError) {
          await db.execute(sql`UPDATE imam_app_publish SET status = 'review', reason = ${reason}, updated_at = now() WHERE id = ${row.id}`);
          await notifyTelegramAdminsGeneric({
            title: `⚠️ راجع ${APPS[row.app as AppKey]?.label ?? row.app} بنفسك`,
            lines: [`العنوان: ${row.title}`, `ما حدث: ${reason}`, "", "لن يعيد النظام المحاولة لهذه الصلاة إطلاقًا (منعًا لتكرار الإشعار). انظر في اللوحة وانشرها يدويًا إن لم تكن موجودة."],
            alertKey: `imam_app_review:${row.id}`,
          }).catch(() => {});
          continue;
        }
        // الحساب لم يُنشأ بعد في هذه اللوحة: تبقى الصلاة منتظرة (لا تُحتسب محاولة ولا تنبيه)، وتسقط وحدها إن لم تعد «صلاة اليوم».
        if (/رفضت لوحة .* الدخول/.test(reason)) {
          await db.execute(sql`UPDATE imam_app_publish SET status = 'pending', attempts = GREATEST(attempts - 1, 0), reason = ${reason}, updated_at = now() WHERE id = ${row.id}`);
          continue;
        }
        // خطأ قبل إرسال الحفظ (لم يُرسل شيء): إعادة المحاولة آمنة.
        await db.execute(sql`UPDATE imam_app_publish SET status = 'failed', reason = ${reason}, updated_at = now() WHERE id = ${row.id}`);
        if (Number(row.attempts) >= MAX_ATTEMPTS) {
          await notifyTelegramAdminsGeneric({
            title: `لم تُنشر في ${APPS[row.app as AppKey]?.label ?? row.app}`,
            lines: [`العنوان: ${row.title}`, `السبب: ${reason}`, "", "لم يُرسل أي حفظ إلى اللوحة (لا إشعار). انشرها يدويًا إن لزم."],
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
