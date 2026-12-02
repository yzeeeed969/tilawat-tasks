import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Bot, Building2, Clock, Crown, ExternalLink, Sparkles, Star } from "lucide-react";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { useIsAdmin } from "@/lib/roles";
import { formatHijriDate } from "@/lib/hijri-date";

// «المكتب» (الإصدار 104، قرار المدير 2026-12-02): مكتب فاخر في الدور 90 يطل على البحر.
// في الوسط «لوحة إنجازات اليوم»: كل عمل أُنجز اليوم بوقته ومرتّب بالوقت، ومعه الأعمال الآلية باسم «النظام الآلي».
// ولكل عضو طاولة بجانبها لوحته الصغيرة بإنجازات يومه. للمدير فقط.
// الضغط على الطاولة يفتح لوحة الموظف (اليوم، المهام الحالية، ما أنجزه في الفترة)؛ وجناح المدير يفتح ملخص الفريق.

type Item = { id: number; title: string; due: string | null; doneAt: string | null; platform: string | null; reciter: string | null; proof: string | null; shared: boolean; extra?: boolean };
type Member = {
  id: number; name: string; role: string; avatarUrl: string | null; lastLoginAt: string | null;
  doneCount: number; extraCount?: number; doneToday: number; openCount: number; overdueCount: number; light: "green" | "yellow" | "grey";
  open: Item[]; done: Item[]; gender: "m" | "f" | null;
};
type FeedItem = {
  key: string; at: number; title: string; kind: "member" | "auto"; autoKind: string | null;
  platform: string | null; reciter: string | null; memberIds: number[]; names: string[]; proof: string | null; extra: boolean;
};
type Manager = {
  id: number; name: string; avatarUrl: string | null;
  overdue: Array<{ id: number; name: string; count: number }>;
  idle: Array<{ id: number; name: string; days: number | null }>;
  stars: Array<{ id: number; name: string; count: number }>;
  compare: { current: number; previous: number; days: number };
  extras?: number;
};
type Office = { period: { kind: "week" | "month"; start: string; end: string; today: string }; members: Member[]; manager: Manager | null; today?: FeedItem[] };

async function api<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: "include" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.message ?? "تعذّر جلب البيانات");
  return body as T;
}

const GOLD = "#d4af37";
const LIGHT = { green: "#34d399", yellow: "#fbbf24", grey: "#64748b" } as const;
const LIGHT_LABEL = { green: "أنجز اليوم", yellow: "عنده مهام متأخرة", grey: "لم ينجز اليوم" } as const;
const AUTO_LABEL: Record<string, string> = {
  sheikh_channel: "قناة الشيخ", imam_app: "تطبيق الشيخ", app_channel: "قناة التطبيق", facebook: "فيسبوك", x: "تويتر",
};
const dayLabel = (key: string) => new Date(`${key}T12:00:00Z`).toLocaleDateString("ar-SA-u-nu-latn-ca-gregory", { weekday: "long", day: "numeric", month: "long" });
const when = (v: string) => new Date(v.replace(" ", "T") + (v.includes("Z") ? "" : "Z")).toLocaleString("ar-SA-u-nu-latn-ca-gregory", { timeZone: "Asia/Riyadh", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const clock = (ms: number) => new Date(ms).toLocaleTimeString("ar-SA-u-nu-latn", { timeZone: "Asia/Riyadh", hour: "numeric", minute: "2-digit" });
const initials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join(" ");

// ── الإطلالة: نافذة بانورامية على البحر من الدور 90 ──────────────────────────
function SeaView() {
  // أبراج ثابتة الشكل (لا عشوائية بين التحديثات).
  const towers = [
    [20, 70], [55, 95], [80, 60], [110, 120], [150, 80], [185, 140], [225, 90], [260, 110], [300, 70],
    [900, 85], [935, 130], [975, 95], [1010, 150], [1050, 100], [1090, 75], [1125, 120], [1160, 90],
  ];
  return (
    <svg viewBox="0 0 1200 220" preserveAspectRatio="xMidYMid slice" className="absolute inset-0 h-full w-full" aria-hidden="true">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#0b1830" />
          <stop offset="0.55" stopColor="#1e3a5f" />
          <stop offset="1" stopColor="#c9874a" />
        </linearGradient>
        <linearGradient id="sea" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#174a6b" />
          <stop offset="1" stopColor="#06182a" />
        </linearGradient>
        <radialGradient id="sun" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#ffe3a3" />
          <stop offset="1" stopColor="#ffe3a3" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect width="1200" height="150" fill="url(#sky)" />
      <circle cx="600" cy="150" r="90" fill="url(#sun)" opacity="0.7" />
      <circle cx="600" cy="150" r="26" fill="#ffd27a" opacity="0.9" />
      {towers.map(([x, h], i) => (
        <g key={i}>
          <rect x={x} y={150 - h} width={28} height={h} fill="#0a1424" opacity={0.92} />
          {Array.from({ length: Math.floor(h / 16) }).map((_, j) => (
            <rect key={j} x={x + 6 + (j % 2) * 10} y={150 - h + 8 + j * 14} width={5} height={4} fill={GOLD} opacity={(i + j) % 3 === 0 ? 0.75 : 0.25} />
          ))}
        </g>
      ))}
      <rect y="150" width="1200" height="70" fill="url(#sea)" />
      {Array.from({ length: 14 }).map((_, i) => (
        <rect key={i} x={540 + ((i * 37) % 120) - 20} y={156 + i * 4.5} width={40 + (i % 4) * 18} height={1.6} rx={1} fill="#ffd27a" opacity={0.5 - i * 0.03} />
      ))}
      {/* إطارات النافذة */}
      {[200, 400, 600, 800, 1000].map((x) => <rect key={x} x={x - 3} y={0} width={6} height={220} fill="#0a1220" opacity={0.85} />)}
      <rect x={0} y={0} width={1200} height={5} fill="#0a1220" />
    </svg>
  );
}

function LiveClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 30_000); return () => clearInterval(t); }, []);
  return <span className="tabular-nums">{now.toLocaleTimeString("ar-SA-u-nu-latn", { timeZone: "Asia/Riyadh", hour: "numeric", minute: "2-digit" })}</span>;
}

function Avatar({ m, size = 40, ring }: { m: { name: string; avatarUrl: string | null }; size?: number; ring?: string }) {
  const style = { width: size, height: size, boxShadow: ring ? `0 0 0 2px ${ring}` : undefined };
  return m.avatarUrl
    ? <img src={m.avatarUrl} alt="" className="shrink-0 rounded-full object-cover" style={style} />
    : <div className="flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#e9d18a] to-[#a8842a] font-bold text-[#1a1406]" style={{ ...style, fontSize: size * 0.34 }}>{initials(m.name)}</div>;
}

// ── لوحة إنجازات اليوم ───────────────────────────────────────────────────────
function AchievementsBoard({ feed, onPickMember }: { feed: FeedItem[]; onPickMember: (id: number) => void }) {
  const [filter, setFilter] = useState<"all" | "member" | "auto">("all");
  const listRef = useRef<HTMLDivElement>(null);
  const shown = filter === "all" ? feed : feed.filter((f) => f.kind === filter);
  const memberCount = feed.filter((f) => f.kind === "member").length;
  const autoCount = feed.length - memberCount;
  // تنزل اللوحة إلى آخر إنجاز عند كل تحديث.
  const lastKey = shown[shown.length - 1]?.key;
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [lastKey, filter]);

  return (
    <section className="relative overflow-hidden rounded-2xl border border-[#d4af37]/60 bg-[#0a1624]/95 shadow-[0_20px_60px_-20px_rgba(0,0,0,0.8)]">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-l from-transparent via-[#d4af37] to-transparent" />
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-white/10 px-5 pb-4 pt-5">
        <div>
          <div className="flex items-center gap-2 text-xs tracking-wide text-[#d4af37]"><Sparkles className="h-4 w-4" />سجل الإنجاز</div>
          <h2 className="mt-1 text-2xl font-bold text-[#f6ecd0]">لوحة إنجازات اليوم</h2>
        </div>
        <div className="flex items-end gap-5">
          <div className="text-center">
            <div className="text-4xl font-bold tabular-nums text-[#d4af37]">{feed.length}</div>
            <div className="text-[11px] text-slate-400">إنجازًا اليوم</div>
          </div>
          <div className="text-center">
            <div className="text-xl font-semibold tabular-nums text-[#f6ecd0]">{memberCount}</div>
            <div className="text-[11px] text-slate-400">للأعضاء</div>
          </div>
          <div className="text-center">
            <div className="text-xl font-semibold tabular-nums text-sky-300">{autoCount}</div>
            <div className="text-[11px] text-slate-400">آلي</div>
          </div>
        </div>
      </div>
      <div className="flex gap-1 px-5 pt-3">
        {([["all", "الكل"], ["member", "الأعضاء"], ["auto", "النظام الآلي"]] as const).map(([k, label]) => (
          <button key={k} onClick={() => setFilter(k)}
            className={`rounded-full px-3 py-1 text-xs transition ${filter === k ? "bg-[#d4af37] font-semibold text-[#1a1406]" : "text-slate-300 hover:bg-white/10"}`}>
            {label}
          </button>
        ))}
      </div>
      <div ref={listRef} className="max-h-[440px] space-y-1.5 overflow-y-auto px-5 py-3 [scrollbar-color:#d4af37_transparent] [scrollbar-width:thin]">
        {shown.length === 0 && (
          <div className="py-10 text-center text-sm text-slate-400">لم يُسجَّل إنجاز بعد اليوم — أول إنجاز سيظهر هنا بوقته.</div>
        )}
        {shown.map((f) => (
          <div key={f.key} className="group grid grid-cols-[74px_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 sm:grid-cols-[80px_minmax(0,1fr)_auto] rounded-xl border border-white/5 bg-white/[0.03] px-3 py-2 transition hover:border-[#d4af37]/40 hover:bg-white/[0.06]">
            <div className="flex items-center gap-1.5 text-sm font-semibold tabular-nums text-[#d4af37]">
              <Clock className="h-3.5 w-3.5 opacity-70" />{clock(f.at)}
            </div>
            <div className="min-w-0">
              <div className="truncate text-sm text-slate-100">
                {f.title}
                {f.extra && <span className="mr-2 rounded bg-violet-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-violet-200">إضافية</span>}
              </div>
              <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-slate-400">
                {f.platform && <span>{f.platform}</span>}
                {f.reciter && <span>· {f.reciter}</span>}
                {f.proof && (
                  <a href={f.proof} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-sky-300 opacity-0 transition group-hover:opacity-100" onClick={(e) => e.stopPropagation()}>
                    فتح <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            </div>
            <div className="col-start-2 sm:col-start-auto sm:text-left">
              {f.kind === "auto" ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-sky-400/30 bg-sky-400/10 px-2 py-0.5 text-[11px] text-sky-200">
                  <Bot className="h-3 w-3" />النظام الآلي{f.autoKind && AUTO_LABEL[f.autoKind] ? ` · ${AUTO_LABEL[f.autoKind]}` : ""}
                </span>
              ) : (
                <div className="flex flex-wrap gap-1 sm:justify-end">
                  {f.memberIds.map((id, i) => (
                    <button key={id} onClick={() => onPickMember(id)}
                      className="rounded-full border border-[#d4af37]/40 bg-[#d4af37]/10 px-2 py-0.5 text-[11px] text-[#f6ecd0] hover:bg-[#d4af37]/25">
                      {f.names[i]}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

// ── طاولة العضو ولوحته الصغيرة ───────────────────────────────────────────────
function Desk({ m, today, star, onPick }: { m: Member; today: FeedItem[]; star: boolean; onPick: () => void }) {
  const active = today.length > 0;
  const last = today.slice(-4);
  return (
    <button onClick={onPick}
      className={`group relative flex flex-col overflow-hidden rounded-2xl border text-right transition duration-300 hover:-translate-y-0.5 ${active ? "border-[#d4af37]/40 bg-gradient-to-b from-[#16283d] to-[#0e1b2b] hover:border-[#d4af37]/80" : "border-white/10 bg-[#101c2b]/80 hover:border-white/25"}`}>
      {/* سطح الطاولة */}
      <div className="flex items-center gap-3 px-4 pb-3 pt-4">
        <div className="relative">
          <Avatar m={m} size={44} ring={active ? GOLD : "#334155"} />
          <span className="absolute -bottom-0.5 -left-0.5 h-3.5 w-3.5 rounded-full border-2 border-[#0e1b2b]" style={{ background: LIGHT[m.light] }} title={LIGHT_LABEL[m.light]} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1 truncate font-semibold text-[#f6ecd0]">
            {m.name}{star && <Star className="h-3.5 w-3.5 shrink-0 fill-[#d4af37] text-[#d4af37]" />}
          </div>
          <div className="text-[11px] text-slate-400">
            {m.openCount} حالية{m.overdueCount ? <span className="text-amber-300"> · {m.overdueCount} متأخرة</span> : null} · ✓{m.doneCount} في الفترة
          </div>
        </div>
        <div className={`text-center ${active ? "text-[#d4af37]" : "text-slate-500"}`}>
          <div className="text-2xl font-bold leading-none tabular-nums">{today.length}</div>
          <div className="text-[10px]">اليوم</div>
        </div>
      </div>
      {/* لوحته الصغيرة */}
      <div className="mx-3 mb-3 min-h-[86px] rounded-xl border border-white/5 bg-black/25 px-3 py-2">
        {today.length === 0 ? (
          <div className="flex h-[70px] items-center justify-center text-xs text-slate-500">لوحته فارغة اليوم</div>
        ) : (
          <ul className="space-y-1">
            {today.length > last.length && <li className="text-[10px] text-slate-500">+{today.length - last.length} قبلها</li>}
            {last.map((f) => (
              <li key={f.key} className="flex gap-2 text-[12px] leading-5">
                <span className="shrink-0 tabular-nums text-[#d4af37]">{clock(f.at)}</span>
                <span className="truncate text-slate-200">{f.title}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </button>
  );
}

function Wing({ title, members, todayOf, starId, onPick }: { title: string; members: Member[]; todayOf: (id: number) => FeedItem[]; starId: number | null; onPick: (m: Member) => void }) {
  if (members.length === 0) return null;
  const sorted = [...members].sort((a, b) => todayOf(b.id).length - todayOf(a.id).length || b.doneCount - a.doneCount);
  const active = members.filter((m) => todayOf(m.id).length > 0).length;
  return (
    <section>
      <div className="mb-3 flex items-center gap-3">
        <h3 className="text-lg font-bold text-[#f6ecd0]">{title}</h3>
        <span className="text-xs text-slate-400">{active} من {members.length} أنجزوا اليوم</span>
        <div className="h-px flex-1 bg-gradient-to-l from-transparent to-[#d4af37]/40" />
      </div>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
        {sorted.map((m) => <Desk key={m.id} m={m} today={todayOf(m.id)} star={m.id === starId} onPick={() => onPick(m)} />)}
      </div>
    </section>
  );
}

function TaskRow({ t, today, done }: { t: Item; today: string; done: boolean }) {
  const late = !done && t.due && t.due < today;
  return (
    <li className={`rounded-lg border p-3 ${late ? "border-amber-400 bg-amber-50 dark:bg-amber-950/30" : "border-border"}`}>
      <div className="font-medium leading-snug">{t.title}{t.extra && <span className="mr-2 rounded bg-violet-100 px-1.5 py-0.5 text-[11px] font-semibold text-violet-800">إضافية</span>}</div>
      <div className="mt-1 text-xs text-muted-foreground flex flex-wrap gap-x-3 gap-y-1">
        {t.platform && <span>{t.platform}</span>}
        {t.reciter && <span>{t.reciter}</span>}
        {done && t.doneAt && <span>أُنجزت: {when(t.doneAt)}</span>}
        {!done && t.due && <span className={late ? "text-amber-700 font-semibold" : ""}>{late ? "متأخرة — " : "موعدها: "}{dayLabel(t.due)}</span>}
        {t.shared && <span className="rounded bg-muted px-1.5">مشتركة</span>}
      </div>
      {t.proof && (
        <a href={t.proof} target="_blank" rel="noreferrer" className="mt-2 inline-block text-sm text-primary underline underline-offset-2">فتح العمل ↗</a>
      )}
    </li>
  );
}

export default function OfficePage() {
  const isAdmin = useIsAdmin();
  const [period, setPeriod] = useState<"week" | "month">("week");
  const [pickedId, setPickedId] = useState<number | null>(null);
  const [tab, setTab] = useState<"today" | "open" | "done">("today");
  const [mgrOpen, setMgrOpen] = useState(false);
  const { data, isLoading, error } = useQuery({ queryKey: ["office", period], queryFn: () => api<Office>(`/api/office?period=${period}`), enabled: isAdmin, refetchInterval: 60_000 });

  const members = data?.members ?? [];
  const feed = data?.today ?? [];
  const todayByMember = useMemo(() => {
    const map = new Map<number, FeedItem[]>();
    for (const f of feed) for (const id of f.memberIds) map.set(id, [...(map.get(id) ?? []), f]);
    return map;
  }, [feed]);
  const todayOf = (id: number) => todayByMember.get(id) ?? [];
  // نجم اليوم: الأكثر إنجازًا اليوم، وإلا الأكثر في الفترة.
  const star = useMemo(() => {
    const byToday = [...members].sort((a, b) => (todayByMember.get(b.id)?.length ?? 0) - (todayByMember.get(a.id)?.length ?? 0))[0];
    if (byToday && (todayByMember.get(byToday.id)?.length ?? 0) > 0) return byToday.id;
    const best = [...members].sort((a, b) => b.doneCount - a.doneCount)[0];
    return best && best.doneCount > 0 ? best.id : null;
  }, [members, todayByMember]);
  const totals = useMemo(() => ({
    done: members.reduce((s, m) => s + m.doneCount, 0),
    overdue: members.reduce((s, m) => s + m.overdueCount, 0),
    activeToday: members.filter((m) => (todayByMember.get(m.id)?.length ?? 0) > 0).length,
  }), [members, todayByMember]);
  const current = pickedId != null ? members.find((m) => m.id === pickedId) ?? null : null;
  const pick = (id: number) => { setPickedId(id); setTab("today"); };

  if (!isAdmin) return <div className="p-6 text-muted-foreground">هذه الصفحة للمدير فقط.</div>;

  const todayKey = data?.period.today;
  const women = members.filter((m) => m.gender !== "m");
  const men = members.filter((m) => m.gender === "m");
  const g = data?.manager ?? null;

  return (
    <div dir="rtl">
      <div className="overflow-hidden rounded-3xl bg-[#08111d] text-slate-100 shadow-2xl ring-1 ring-[#d4af37]/20">
        {/* ── الإطلالة ── */}
        <header className="relative h-[260px] sm:h-[220px] md:h-[240px]">
          <SeaView />
          <div className="absolute inset-0 bg-gradient-to-t from-[#08111d] via-[#08111d]/30 to-transparent" />
          <div className="relative flex h-full flex-col justify-between p-5 md:p-7">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="inline-flex items-center gap-2 rounded-full border border-[#d4af37]/50 bg-black/40 px-3 py-1 text-xs text-[#f6ecd0] backdrop-blur">
                <Building2 className="h-3.5 w-3.5 text-[#d4af37]" />برج تلاوات الحرمين · الدور 90
              </div>
              <div className="inline-flex rounded-full border border-white/15 bg-black/40 p-1 backdrop-blur">
                {(["week", "month"] as const).map((k) => (
                  <button key={k} onClick={() => setPeriod(k)}
                    className={`rounded-full px-4 py-1 text-xs transition ${period === k ? "bg-[#d4af37] font-semibold text-[#1a1406]" : "text-slate-200"}`}>
                    {k === "week" ? "الأسبوع" : "الشهر"}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <h1 className="text-3xl font-bold tracking-tight text-[#f6ecd0] md:text-4xl">مكتب تلاوات الحرمين</h1>
                <p className="mt-1 text-sm text-slate-300">
                  {todayKey ? `${dayLabel(todayKey)} · ${formatHijriDate(new Date(`${todayKey}T12:00:00Z`))}` : "…"}
                </p>
              </div>
              <div className="text-left">
                <div className="text-3xl font-light text-[#f6ecd0] md:text-4xl"><LiveClock /></div>
                <div className="text-[11px] text-slate-400">بتوقيت مكة المكرمة</div>
              </div>
            </div>
          </div>
        </header>

        <div className="space-y-8 px-4 pb-8 pt-2 md:px-7">
          {isLoading && <div className="py-10 text-center text-slate-400">جارٍ تجهيز المكتب…</div>}
          {error && <div className="text-red-400">{(error as Error).message}</div>}

          {data && (
            <>
              <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
                <AchievementsBoard feed={feed} onPickMember={pick} />

                {/* ── جناح المدير ── */}
                <aside className="flex flex-col gap-3">
                  <button onClick={() => setMgrOpen(true)}
                    className="group rounded-2xl border border-sky-300/30 bg-gradient-to-br from-sky-300/10 to-white/[0.02] p-5 text-right backdrop-blur transition hover:border-sky-300/60">
                    <div className="flex items-center gap-2 text-xs text-sky-200"><Crown className="h-4 w-4 text-[#d4af37]" />جناح المدير</div>
                    {g && (
                      <div className="mt-3 flex items-center gap-3">
                        <Avatar m={g} size={48} ring={GOLD} />
                        <div>
                          <div className="font-semibold text-[#f6ecd0]">{g.name}</div>
                          <div className="text-[11px] text-slate-400">اضغط لملخص الفريق</div>
                        </div>
                      </div>
                    )}
                    {g && (
                      <div className="mt-4 text-xs leading-6 text-slate-300">
                        {period === "week" ? "هذا الأسبوع" : "هذا الشهر"}: <b className="text-[#f6ecd0]">{g.compare.current}</b> مهمة
                        {" "}<span className={g.compare.current - g.compare.previous >= 0 ? "text-emerald-300" : "text-rose-300"}>
                          ({g.compare.current - g.compare.previous >= 0 ? "+" : ""}{g.compare.current - g.compare.previous} عن السابق)
                        </span>
                      </div>
                    )}
                  </button>
                  <div className="grid grid-cols-3 gap-2 lg:grid-cols-1">
                    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
                      <div className="text-[11px] text-slate-400">عملوا اليوم</div>
                      <div className="text-2xl font-bold text-[#f6ecd0]">{totals.activeToday} <span className="text-sm font-normal text-slate-400">من {members.length}</span></div>
                    </div>
                    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
                      <div className="text-[11px] text-slate-400">أُنجز {period === "week" ? "هذا الأسبوع" : "هذا الشهر"}</div>
                      <div className="text-2xl font-bold text-emerald-300">{totals.done}</div>
                    </div>
                    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
                      <div className="text-[11px] text-slate-400">مهام متأخرة</div>
                      <div className="text-2xl font-bold text-amber-300">{totals.overdue}</div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 px-1 text-[11px] text-slate-400">
                    {(Object.keys(LIGHT) as Array<keyof typeof LIGHT>).map((k) => (
                      <span key={k} className="inline-flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-full" style={{ background: LIGHT[k] }} />{LIGHT_LABEL[k]}</span>
                    ))}
                    <span className="inline-flex items-center gap-1"><Star className="h-3 w-3 fill-[#d4af37] text-[#d4af37]" />نجم اليوم</span>
                  </div>
                </aside>
              </div>

              <Wing title="قسم النساء" members={women} todayOf={todayOf} starId={star} onPick={(m) => pick(m.id)} />
              <Wing title="قسم الرجال" members={men} todayOf={todayOf} starId={star} onPick={(m) => pick(m.id)} />
            </>
          )}
        </div>
      </div>

      <Sheet open={mgrOpen} onOpenChange={setMgrOpen}>
        <SheetContent side="left" className="w-full sm:max-w-md overflow-y-auto" dir="rtl">
          {g && (() => {
            const diff = g.compare.current - g.compare.previous;
            const go = (id: number) => { setMgrOpen(false); pick(id); };
            return (
              <>
                <SheetHeader className="text-right">
                  <SheetTitle className="text-right">جناح المدير</SheetTitle>
                  <SheetDescription className="text-right">{g.name} · {period === "week" ? "هذا الأسبوع" : "هذا الشهر"}</SheetDescription>
                </SheetHeader>
                <section className="mt-5 rounded-xl border p-4">
                  <h3 className="font-bold mb-2">📈 مقارنة بالفترة السابقة</h3>
                  <p className="text-sm leading-7">
                    أُنجز <b>{g.compare.current}</b> مهمة، مقابل <b>{g.compare.previous}</b> في نفس الأيام ({g.compare.days}) من {period === "week" ? "الأسبوع الماضي" : "الشهر الماضي"}.
                    {g.extras ? <> منها <b className="text-violet-700">{g.extras}</b> مهمة إضافية (مقاطع بلا مهمة اعتمدها الأعضاء).</> : null}
                    {" "}<span className={diff >= 0 ? "text-green-600 font-semibold" : "text-red-600 font-semibold"}>{diff >= 0 ? `زيادة ${diff}` : `نقص ${-diff}`}</span>
                  </p>
                </section>
                <section className="mt-4 rounded-xl border p-4">
                  <h3 className="font-bold mb-2">⭐ نجوم {period === "week" ? "الأسبوع" : "الشهر"}</h3>
                  {g.stars.length === 0 ? <p className="text-sm text-muted-foreground">لا إنجاز بعد.</p> : (
                    <ol className="space-y-1 text-sm">{g.stars.map((s, i) => (
                      <li key={s.id}><button className="hover:underline" onClick={() => go(s.id)}>{["🥇", "🥈", "🥉"][i]} {s.name} — {s.count} مهمة</button></li>
                    ))}</ol>
                  )}
                </section>
                <section className="mt-4 rounded-xl border border-amber-300 p-4">
                  <h3 className="font-bold mb-2">⚠️ عندهم مهام متأخرة</h3>
                  {g.overdue.length === 0 ? <p className="text-sm text-muted-foreground">لا أحد. ممتاز.</p> : (
                    <ul className="space-y-1 text-sm">{g.overdue.map((o) => (
                      <li key={o.id}><button className="hover:underline" onClick={() => go(o.id)}>{o.name} — {o.count} متأخرة</button></li>
                    ))}</ul>
                  )}
                </section>
                <section className="mt-4 rounded-xl border p-4">
                  <h3 className="font-bold mb-2">💤 لم يُنجزوا شيئًا منذ 3 أيام أو أكثر</h3>
                  {g.idle.length === 0 ? <p className="text-sm text-muted-foreground">الكل يعمل.</p> : (
                    <ul className="space-y-1 text-sm">{g.idle.map((o) => (
                      <li key={o.id}><button className="hover:underline" onClick={() => go(o.id)}>{o.name} — {o.days === null ? "لا إنجاز منذ أكثر من شهرين" : `منذ ${o.days} أيام`}</button></li>
                    ))}</ul>
                  )}
                </section>
              </>
            );
          })()}
        </SheetContent>
      </Sheet>

      <Sheet open={!!current} onOpenChange={(o) => !o && setPickedId(null)}>
        <SheetContent side="left" className="w-full sm:max-w-md overflow-y-auto" dir="rtl">
          {current && data && (() => {
            const mine = todayOf(current.id);
            const list = tab === "open" ? current.open : current.done;
            return (
              <>
                <SheetHeader className="text-right">
                  <div className="flex items-center gap-3">
                    <div className="relative">
                      <Avatar m={current} size={56} />
                      <span className="absolute -top-0.5 -left-0.5 h-4 w-4 rounded-full border-2 border-background" style={{ background: LIGHT[current.light] }} />
                    </div>
                    <div>
                      <SheetTitle className="text-right">{current.name}{current.id === star ? " ⭐" : ""}</SheetTitle>
                      <SheetDescription className="text-right">
                        {LIGHT_LABEL[current.light]}{current.lastLoginAt ? ` · آخر دخول: ${when(current.lastLoginAt)}` : ""}
                      </SheetDescription>
                    </div>
                  </div>
                </SheetHeader>
                <div className="grid grid-cols-4 gap-2 my-4 text-center">
                  <div className="rounded-lg border p-2"><div className="text-xl font-bold text-[#a8842a]">{mine.length}</div><div className="text-xs text-muted-foreground">اليوم</div></div>
                  <div className="rounded-lg border p-2"><div className="text-xl font-bold text-green-600">{current.doneCount}</div><div className="text-xs text-muted-foreground">في الفترة{current.extraCount ? ` (${current.extraCount} إضافية)` : ""}</div></div>
                  <div className="rounded-lg border p-2"><div className="text-xl font-bold">{current.openCount}</div><div className="text-xs text-muted-foreground">حالية</div></div>
                  <div className="rounded-lg border p-2"><div className="text-xl font-bold text-amber-600">{current.overdueCount}</div><div className="text-xs text-muted-foreground">متأخرة</div></div>
                </div>
                <div className="inline-flex rounded-lg border bg-muted p-1 mb-3">
                  {([["today", "إنجازات اليوم"], ["open", "المهام الحالية"], ["done", "ما أنجزه في الفترة"]] as const).map(([k, label]) => (
                    <button key={k} onClick={() => setTab(k)} className={`px-3 py-1 text-sm rounded-md ${tab === k ? "bg-background shadow font-semibold" : "text-muted-foreground"}`}>{label}</button>
                  ))}
                </div>
                {tab === "today" ? (
                  <ol className="space-y-2">
                    {mine.map((f) => (
                      <li key={f.key} className="flex gap-3 rounded-lg border p-3">
                        <span className="shrink-0 font-semibold tabular-nums text-[#a8842a]">{clock(f.at)}</span>
                        <div className="min-w-0">
                          <div className="font-medium leading-snug">{f.title}</div>
                          <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                            {f.platform && <span>{f.platform}</span>}
                            {f.reciter && <span>{f.reciter}</span>}
                            {f.proof && <a href={f.proof} target="_blank" rel="noreferrer" className="text-primary underline underline-offset-2">فتح العمل ↗</a>}
                          </div>
                        </div>
                      </li>
                    ))}
                    {mine.length === 0 && <li className="text-sm text-muted-foreground">لم ينجز شيئًا اليوم بعد.</li>}
                  </ol>
                ) : (
                  <>
                    <ul className="space-y-2">
                      {list.map((t) => <TaskRow key={t.id} t={t} today={data.period.today} done={tab === "done"} />)}
                      {list.length === 0 && <li className="text-sm text-muted-foreground">{tab === "open" ? "لا مهام حالية." : "لم ينجز شيئًا في هذه الفترة بعد."}</li>}
                    </ul>
                    {(tab === "open" ? current.openCount : current.doneCount) > 25 && <p className="mt-2 text-xs text-muted-foreground">تظهر أول 25 مهمة فقط.</p>}
                  </>
                )}
              </>
            );
          })()}
        </SheetContent>
      </Sheet>
    </div>
  );
}
