import { Router } from "express";
import { requireAdmin } from "../middlewares/auth";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { editXPost, finishXConnect, getXConfig, getXPost, listXAccounts, setXEnabled, startXConnect, xEnabled, xTextOf } from "../services/x-client";
const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? []);

// ربط حسابات تويتر (الإصدار 97).
// عودة المتصفح من موافقة تويتر — محمية برمز state لمرة واحدة (لا بالجلسة).
export const xOauthRouter = Router();
const router = Router();

const origin = (req: any) => `https://${req.get("host")}`;
const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const page = (title: string, body: string) => `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
body{font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;background:#f6f5f0;color:#1d2b24;margin:0;padding:24px;line-height:1.7}
.card{max-width:760px;margin:0 auto;background:#fff;border:1px solid #e3e0d5;border-radius:14px;padding:20px 22px}
h1{font-size:20px;margin:0 0 6px;color:#17372b}.muted{color:#6b726d;font-size:13px}
table{width:100%;border-collapse:collapse;margin-top:14px;font-size:14px}td,th{padding:10px 6px;border-top:1px solid #eee;text-align:right;vertical-align:middle}
.ok{color:#137a3c;font-weight:600}.bad{color:#b4231b;font-weight:600}.wait{color:#8a6d00}
a.btn,button{display:inline-block;background:#17372b;color:#fff;border:0;border-radius:9px;padding:7px 14px;text-decoration:none;font-size:14px;cursor:pointer}
a.btn.light{background:#e9e6da;color:#17372b}.ltr{direction:ltr;unicode-bidi:embed}
.msg{padding:12px 14px;border-radius:10px;margin:0 0 14px}.msg.ok{background:#e8f5ec}.msg.bad{background:#fbeaea}
</style></head><body><div class="card">${body}</div></body></html>`;

xOauthRouter.get("/x/callback", async (req, res) => {
  const code = String(req.query.code ?? "");
  const state = String(req.query.state ?? "");
  let result: { ok: boolean; message: string };
  if (req.query.error) result = { ok: false, message: req.query.error === "access_denied" ? "ألغيتَ الموافقة في تويتر — لم يُربط شيء." : `تويتر: ${String(req.query.error)}` };
  else if (!code || !state) result = { ok: false, message: "رابط عودة ناقص" };
  else result = await finishXConnect(code, state, origin(req)).catch((e) => ({ ok: false, message: (e as Error).message }));
  res.redirect(`/auto-publish?${new URLSearchParams({ [result.ok ? "ok" : "err"]: result.message }).toString()}`);
});

router.use("/x", requireAdmin);

// الصفحة القديمة ← الصفحة الجديدة داخل الموقع (الإصدار 98).
router.get("/x/manage", (req, res) => {
  const q = new URLSearchParams(req.query as Record<string, string>).toString();
  res.redirect(`/auto-publish${q ? `?${q}` : ""}`);
});

router.get("/x/connect", async (req, res) => {
  const r = await startXConnect(Number(req.query.pageId), origin(req));
  if (!r.ok) { res.redirect(`/auto-publish?${new URLSearchParams({ err: r.message })}`); return; }
  res.redirect(r.url);
});

router.post("/x/enabled", async (req, res) => {
  const v = String(req.body?.enabled ?? "");
  await setXEnabled(v === "1" || v === "true");
  if (req.is("application/json")) { res.json({ ok: true, enabled: v === "1" || v === "true" }); return; }
  res.redirect("/auto-publish");
});

// تعديل تغريدة آلية (المدير): { uploadId, text } — نفس الفيديو، نص جديد.
router.post("/x/edit", async (req, res) => {
  try {
    const uploadId = Number(req.body?.uploadId);
    const text = String(req.body?.text ?? "").trim();
    if (!uploadId || !text) { res.status(400).json({ message: "uploadId و text مطلوبان" }); return; }
    const [row] = rowsOf(await db.execute(sql`SELECT x_page_id, x_tweet_id FROM tg_fb_uploads WHERE id = ${uploadId}`));
    if (!row?.x_tweet_id) { res.status(404).json({ message: "لا تغريدة لهذا المقطع" }); return; }
    const r = await editXPost({ pageId: Number(row.x_page_id), tweetId: String(row.x_tweet_id), text: xTextOf(text) });
    await db.execute(sql`UPDATE tg_fb_uploads SET x_tweet_id = ${r.newId}, title = ${text} WHERE id = ${uploadId}`);
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ message: (e as Error).message }); }
});
router.get("/x/post", async (req, res) => {
  try { res.json(await getXPost(Number(req.query.pageId), String(req.query.tweetId))); } catch (e) { res.status(500).json({ message: (e as Error).message }); }
});

router.get("/x/accounts", async (_req, res) => {
  res.json({ enabled: await xEnabled(), configured: Boolean(getXConfig()), accounts: await listXAccounts() });
});

export default router;
