import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { useIsAdmin } from "@/lib/roles";

// «النشر الآلي: فيسبوك وتويتر» (الإصدار 98) — بديل صفحة «رفع يوتيوب ← فيسبوك» القديمة (وكيل الماك المتقاعد).
// المصدر: كل فيديو في قنوات المشايخ في تيليجرام ← فيسبوك (الأفقي فقط) + تويتر (الأفقي والعمودي).

type Upload = {
  id: number; chat_id: string; message_id: number; reciter_name: string | null; title: string | null; status: string; reason: string | null;
  fb_page_id: string | null; fb_page_name: string | null; fb_video_id: string | null; fb_reason: string | null;
  x_username: string | null; x_status: string | null; x_tweet_id: string | null; x_reason: string | null;
  width: number | null; height: number | null; created_at: string; uploaded_at: string | null;
};
type Channel = { chatId: string; title: string | null; username: string | null };
type Overview = { enabled: boolean; lastBridgeAt: string | null; channels: Channel[]; uploads: Upload[] };
type XAccount = { pageId: number; name: string; handle: string | null; reciterName: string | null; sourceChannel?: string | null; connectedAs: string | null; status: string; lastError: string | null };
type XState = { enabled: boolean; configured: boolean; accounts: XAccount[] };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "include", ...init });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.message ?? "تعذّر جلب البيانات");
  return body as T;
}
const when = (v: string | null) => (v ? new Date(v.replace(" ", "T") + (/[zZ]|\+/.test(v) ? "" : "Z")).toLocaleString("ar-SA-u-nu-latn-ca-gregory", { timeZone: "Asia/Riyadh", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "—");
const firstLine = (t: string | null) => (t ?? "").split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 90) || "(بلا نص)";

function Pill({ cls, children }: { cls: string; children: React.ReactNode }) {
  return <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}>{children}</span>;
}

function FbCell({ u }: { u: Upload }) {
  if (u.fb_video_id) return <a className="text-blue-700 underline" href={`https://www.facebook.com/${u.fb_video_id}`} target="_blank" rel="noreferrer">✅ نُشر</a>;
  if (u.fb_page_id && u.status === "uploading") return <Pill cls="bg-amber-100 text-amber-900">⏳ يُرفع</Pill>;
  if (u.fb_page_id && u.status === "failed") return <span className="text-red-700 text-xs">❌ {u.reason?.slice(0, 120)}</span>;
  const reason = u.fb_reason ?? (u.status === "skipped" ? u.reason : null);
  return <span className="text-muted-foreground text-xs">— {reason ? reason.replace(/^فيسبوك: /, "").slice(0, 90) : "لا يُنشر"}</span>;
}
function XCell({ u }: { u: Upload }) {
  if (u.x_tweet_id) return <a className="text-blue-700 underline" href={`https://x.com/${u.x_username}/status/${u.x_tweet_id}`} target="_blank" rel="noreferrer">✅ @{u.x_username}</a>;
  if (u.x_status === "pending") return <Pill cls="bg-amber-100 text-amber-900">⏳ يُنشر</Pill>;
  if (u.x_status === "failed") return <span className="text-red-700 text-xs">❌ {u.x_reason?.slice(0, 120)}</span>;
  return <span className="text-muted-foreground text-xs">— {u.x_reason ? u.x_reason.slice(0, 90) : "لا يُنشر"}</span>;
}

export default function AutoPublishPage() {
  const isAdmin = useIsAdmin();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const flash = new URLSearchParams(window.location.search);
  const ok = flash.get("ok");
  const err = flash.get("err");
  const ov = useQuery({ queryKey: ["tg-overview"], queryFn: () => api<Overview>("/api/crosspost/tg/overview"), enabled: isAdmin, refetchInterval: 30_000 });
  const xs = useQuery({ queryKey: ["x-accounts"], queryFn: () => api<XState>("/api/x/accounts"), enabled: isAdmin });
  if (!isAdmin) return <div className="p-6">هذه الصفحة للمدير فقط.</div>;

  const toggleX = async () => {
    if (!xs.data) return;
    setBusy(true);
    try {
      await fetch("/api/x/enabled", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: xs.data.enabled ? "0" : "1" }) });
      await qc.invalidateQueries({ queryKey: ["x-accounts"] });
    } finally { setBusy(false); }
  };
  const uploads = (ov.data?.uploads ?? []).filter((u) => u.status !== "skipped" || u.x_reason || u.fb_reason || (u.width ?? 0) > 0);

  return (
    <div className="p-4 md:p-6 space-y-5 max-w-6xl mx-auto" dir="rtl">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-2xl md:text-3xl font-bold tracking-tight">النشر الآلي: فيسبوك وتويتر</h2>
          <p className="text-muted-foreground mt-1 text-sm">كل مقطع فيديو يُنشر في قناة الشيخ في تيليجرام يُنشر آليًا: في <b>فيسبوك</b> إن كان أفقيًا، وفي <b>تويتر</b> أفقيًا كان أو عموديًا. الصور والصوت والنصوص لا تُنشر.</p>
        </div>
        <button className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm" onClick={() => { ov.refetch(); xs.refetch(); }}>
          <RefreshCw className="h-4 w-4" /> تحديث
        </button>
      </div>

      {ok && <div className="rounded-lg bg-green-50 border border-green-200 p-3 text-green-900">✅ {ok}</div>}
      {err && <div className="rounded-lg bg-red-50 border border-red-200 p-3 text-red-900">⚠️ {err}</div>}

      <div className="grid gap-3 md:grid-cols-3">
        <div className="rounded-xl border bg-card p-4">
          <div className="text-sm text-muted-foreground">فيسبوك (الأفقي فقط)</div>
          <div className={`mt-1 font-semibold ${ov.data?.enabled ? "text-green-700" : "text-amber-700"}`}>{ov.data ? (ov.data.enabled ? "مفعّل" : "متوقف") : "…"}</div>
        </div>
        <div className="rounded-xl border bg-card p-4">
          <div className="text-sm text-muted-foreground">تويتر (الأفقي والعمودي)</div>
          <div className="mt-1 flex items-center gap-3">
            <span className={`font-semibold ${xs.data?.enabled ? "text-green-700" : "text-amber-700"}`}>{xs.data ? (xs.data.enabled ? "مفعّل" : "متوقف") : "…"}</span>
            {xs.data && <button disabled={busy} onClick={toggleX} className="rounded-md bg-primary text-primary-foreground px-3 py-1 text-sm disabled:opacity-50">{xs.data.enabled ? "إيقاف" : "تشغيل"}</button>}
          </div>
          {xs.data && !xs.data.configured && <div className="text-xs text-red-700 mt-1">مفاتيح تويتر غير مضبوطة في الخادم</div>}
        </div>
        <div className="rounded-xl border bg-card p-4">
          <div className="text-sm text-muted-foreground">آخر اتصال من بوت «رفع فيسبوك»</div>
          <div className="mt-1 font-semibold">{when(ov.data?.lastBridgeAt ?? null)}</div>
        </div>
      </div>

      <section className="rounded-xl border bg-card p-4">
        <h3 className="font-semibold text-lg">حسابات تويتر</h3>
        <p className="text-xs text-muted-foreground mt-1">قبل «ربط»: سجّل الدخول في x.com (في المتصفح نفسه) بحساب الشيخ، ثم اضغط «ربط» ووافق. الموقع يرفض الربط إن كان الحساب غير حساب الشيخ.</p>
        <div className="mt-3 divide-y">
          {(xs.data?.accounts ?? []).map((a) => (
            <div key={a.pageId} className="flex items-center justify-between gap-3 py-2.5">
              <div>
                <div className="font-medium">{a.reciterName ?? a.name}</div>
                <div className="text-xs text-muted-foreground" dir="ltr">@{a.handle}</div>
                {a.sourceChannel && <div className="text-xs text-sky-700">مصدره: قناة تيليجرام <span dir="ltr">@{a.sourceChannel}</span></div>}
              </div>
              <div className="flex items-center gap-3">
                {a.status === "connected" ? <Pill cls="bg-green-100 text-green-900">مربوط</Pill>
                  : a.status === "needs_reconnect" ? <Pill cls="bg-red-100 text-red-900">يحتاج إعادة ربط</Pill>
                  : <Pill cls="bg-amber-100 text-amber-900">غير مربوط</Pill>}
                {xs.data?.configured && (
                  <a href={`/api/x/connect?pageId=${a.pageId}`} className={`rounded-md px-3 py-1 text-sm ${a.status === "connected" ? "border" : "bg-primary text-primary-foreground"}`}>
                    {a.status === "connected" ? "إعادة ربط" : "ربط"}
                  </a>
                )}
              </div>
            </div>
          ))}
          {xs.data && xs.data.accounts.length === 0 && <div className="py-3 text-sm text-muted-foreground">لا توجد صفحات في منصة «تويتر» في «المنصات والصفحات».</div>}
        </div>
      </section>

      <section className="rounded-xl border bg-card p-4">
        <h3 className="font-semibold text-lg">آخر المقاطع</h3>
        {ov.isLoading && <div className="text-sm text-muted-foreground mt-2">جارٍ التحميل…</div>}
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-muted-foreground text-xs">
              <tr className="text-right"><th className="py-2 px-2">الوقت</th><th className="px-2">الشيخ والمقطع</th><th className="px-2">المقاس</th><th className="px-2">فيسبوك</th><th className="px-2">تويتر</th><th className="px-2">تيليجرام</th></tr>
            </thead>
            <tbody className="divide-y">
              {uploads.map((u) => {
                const ch = ov.data?.channels.find((c) => c.chatId === String(u.chat_id));
                const vertical = (u.height ?? 0) > (u.width ?? 0);
                return (
                  <tr key={u.id} className="align-top">
                    <td className="py-2 px-2 whitespace-nowrap text-xs">{when(u.created_at)}</td>
                    <td className="px-2"><div className="font-medium">{u.reciter_name ?? ch?.title ?? "—"}</div><div className="text-xs text-muted-foreground">{firstLine(u.title)}</div></td>
                    <td className="px-2 text-xs whitespace-nowrap">{u.width && u.height ? (vertical ? "عمودي" : "أفقي") : "—"}</td>
                    <td className="px-2"><FbCell u={u} /></td>
                    <td className="px-2"><XCell u={u} /></td>
                    <td className="px-2 text-xs">{ch?.username ? <a className="text-blue-700 underline" href={`https://t.me/${ch.username}/${u.message_id}`} target="_blank" rel="noreferrer">فتح</a> : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
