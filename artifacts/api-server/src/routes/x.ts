import { Router } from "express";
import { requireAdmin } from "../middlewares/auth";
import { finishXConnect, getXConfig, listXAccounts, setXEnabled, startXConnect, xEnabled } from "../services/x-client";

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
  res.redirect(`/api/x/manage?${new URLSearchParams({ [result.ok ? "ok" : "err"]: result.message }).toString()}`);
});

router.use("/x", requireAdmin);

router.get("/x/manage", async (req, res) => {
  const accounts = await listXAccounts();
  const on = await xEnabled();
  const cfg = Boolean(getXConfig());
  const flash = req.query.ok ? `<div class="msg ok">✅ ${esc(req.query.ok)}</div>` : req.query.err ? `<div class="msg bad">⚠️ ${esc(req.query.err)}</div>` : "";
  const rows = accounts.map((a) => {
    const state = a.status === "connected" ? `<span class="ok">مربوط</span> <span class="ltr">@${esc(a.connectedAs)}</span>`
      : a.status === "needs_reconnect" ? `<span class="bad">يحتاج إعادة ربط</span>` : `<span class="wait">غير مربوط</span>`;
    return `<tr><td><b>${esc(a.reciterName ?? a.name)}</b><div class="muted ltr">@${esc(a.handle ?? "؟")}</div></td><td>${state}</td>
      <td>${cfg ? `<a class="btn ${a.status === "connected" ? "light" : ""}" href="/api/x/connect?pageId=${a.pageId}">${a.status === "connected" ? "إعادة ربط" : "ربط"}</a>` : ""}</td></tr>`;
  }).join("");
  res.type("html").send(page("حسابات تويتر", `${flash}<h1>حسابات تويتر — النشر الآلي</h1>
    <div class="muted">كل مقطع فيديو يُنشر في قناة الشيخ في تيليجرام يُنشر آليًا في حساب الشيخ في تويتر (والأفقي في فيسبوك أيضًا).</div>
    ${cfg ? "" : `<div class="msg bad">⚠️ مفاتيح تويتر غير مضبوطة في الخادم بعد (X_CLIENT_ID و X_CLIENT_SECRET).</div>`}
    <p>الحالة: ${on ? `<span class="ok">النشر في تويتر مفعّل</span>` : `<span class="wait">النشر في تويتر متوقف</span>`}
    <form method="post" action="/api/x/enabled" style="display:inline;margin-inline-start:8px"><input type="hidden" name="enabled" value="${on ? "0" : "1"}"><button>${on ? "إيقاف" : "تشغيل"}</button></form></p>
    <div class="muted">قبل الضغط على «ربط»: افتح x.com في نفس المتصفح وسجّل الدخول بحساب الشيخ نفسه، وإلا يرفض الموقع الربط.</div>
    <table><tr><th>الحساب</th><th>الحالة</th><th></th></tr>${rows || `<tr><td colspan="3">لا توجد صفحات في منصة «تويتر»</td></tr>`}</table>`));
});

router.get("/x/connect", async (req, res) => {
  const r = await startXConnect(Number(req.query.pageId), origin(req));
  if (!r.ok) { res.redirect(`/api/x/manage?${new URLSearchParams({ err: r.message })}`); return; }
  res.redirect(r.url);
});

router.post("/x/enabled", async (req, res) => {
  const v = String(req.body?.enabled ?? "");
  await setXEnabled(v === "1" || v === "true");
  res.redirect("/api/x/manage");
});

router.get("/x/accounts", async (_req, res) => {
  res.json({ enabled: await xEnabled(), configured: Boolean(getXConfig()), accounts: await listXAccounts() });
});

export default router;
