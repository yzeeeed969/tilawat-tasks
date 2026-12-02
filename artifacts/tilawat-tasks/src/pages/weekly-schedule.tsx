import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CalendarPlus, CheckCircle2, ChevronLeft, ChevronRight, Copy, History, Loader2, Eraser } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { formatHijriDate } from "@/lib/hijri-date";
import { cn } from "@/lib/utils";

// «إنشاء الجدول الأسبوعي» (للمدير): إمام واحد لكل صلاة × مسجد للأسبوع كامل (الأحد → السبت)،
// والنظام يطبّق قالب النشر وينشئ كل المهام. للإنشاء فقط — لا تعديل لأي مهمة قائمة هنا
// (تعديل المهام وتغيير القارئ يبقيان حصريًا عبر «النيابة»).

type Mosque = "haram" | "nabawi";
type Prayer = "fajr" | "maghrib" | "isha" | "jumuah";
type Setup = {
  settings: { previewEnabled: boolean; templateImportedAt: string | null };
  defaultWeekStart: string;
  reciters: Array<{ id: number; name: string; mosque: Mosque; templateRows: number }>;
  recentBatches: Batch[];
};
type BatchAssignment = { mosque: Mosque; prayer: Prayer; reciterId: number; reciterName?: string; createdTasks?: number };
type Batch = { id: number; weekStart: string; weekEnd: string; createdTasks: number; skippedDuplicates: number; assignments: BatchAssignment[] | null; createdAt: string };
type CountRow = { label: string; total: number; toCreate: number };
type Preview = {
  weekStart: string;
  weekEnd: string;
  summary: { total: number; toCreate: number; duplicates: number; byPrayer: CountRow[]; byPlatform: CountRow[]; byMember: CountRow[] };
  warnings: string[];
};

const PRAYERS: Array<{ key: Prayer; label: string }> = [
  { key: "fajr", label: "الفجر" },
  { key: "maghrib", label: "المغرب" },
  { key: "isha", label: "العشاء" },
];
// الجمعة (خطبة وصلاة، نفس الإمام) لها قسم مستقل: تُنشأ وحدها لأن إمامها يُعلن متأخرًا.
const MOSQUES: Array<{ key: Mosque; label: string }> = [
  { key: "haram", label: "🕋 المسجد الحرام" },
  { key: "nabawi", label: "🕌 المسجد النبوي" },
];
const NONE = "none";

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "include", headers: { "Content-Type": "application/json" }, ...init });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(payload?.message ?? "حدث خطأ");
  return payload as T;
}

function addDays(key: string, days: number) {
  const d = new Date(`${key}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return key; // تاريخ فارغ أو غير صالح (قبل التحميل أو عند مسح الخانة)
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const anchorOf = (key: string) => new Date(`${key}T12:00:00Z`);

// «٦ ديسمبر» — تاريخ ميلادي قصير.
function gregShort(key: string) {
  return new Intl.DateTimeFormat("ar-SA-u-ca-gregory-nu-latn", { timeZone: "UTC", day: "numeric", month: "long" }).format(anchorOf(key));
}

// «٢٦ جمادى الآخرة» — بلا سنة.
function hijriShort(key: string) {
  return formatHijriDate(anchorOf(key), { year: undefined });
}

function weekRangeText(start: string) {
  return `${gregShort(start)} – ${gregShort(addDays(start, 6))}`;
}

// تاريخ اليوم بتوقيت الرياض «YYYY-MM-DD».
function riyadhToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

// أيام الجمعة القادمة (بدءًا من جمعة هذا الأسبوع إن لم تمضِ).
function upcomingFridays(count: number) {
  let d = riyadhToday();
  while (anchorOf(d).getUTCDay() !== 5) d = addDays(d, 1);
  return Array.from({ length: count }, (_, i) => addDays(d, i * 7));
}

const fridayText = (key: string) => `الجمعة ${gregShort(key)} — ${hijriShort(key)}`;

const PRAYER_LABEL: Record<Prayer, string> = { fajr: "الفجر", maghrib: "المغرب", isha: "العشاء", jumuah: "الجمعة" };

function CountTable({ title, rows }: { title: string; rows: CountRow[] }) {
  return (
    <div className="rounded-md border">
      <div className="border-b bg-muted/30 px-3 py-1.5 text-xs font-semibold">{title}</div>
      <div className="divide-y text-xs">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between px-3 py-1.5">
            <span>{row.label}</span>
            <span className="font-medium">
              {row.toCreate}
              {row.toCreate !== row.total && <span className="text-muted-foreground"> / {row.total}</span>}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function WeeklySchedulePage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: setup, isLoading } = useQuery({ queryKey: ["weekly-schedule-setup"], queryFn: () => api<Setup>("/api/weekly-schedule/setup") });
  const [weekStart, setWeekStart] = useState("");
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  // نص الطلب الذي بُنيت عليه المعاينة (أسبوع أو جمعة) — التأكيد يرسل نفسه.
  const [previewBody, setPreviewBody] = useState<string | null>(null);
  const [friday, setFriday] = useState(() => upcomingFridays(1)[0]);
  const [fridayPicks, setFridayPicks] = useState<Record<Mosque, string>>({ haram: NONE, nabawi: NONE });

  useEffect(() => {
    if (setup && !weekStart) setWeekStart(setup.defaultWeekStart);
  }, [setup, weekStart]);

  // أي تغيير في المدخلات يُبطل المعاينة السابقة.
  useEffect(() => setPreview(null), [weekStart, picks, friday, fridayPicks]);

  const isSunday = useMemo(() => Boolean(weekStart) && anchorOf(weekStart).getUTCDay() === 0, [weekStart]);
  const assignments = useMemo(
    () => Object.entries(picks)
      .filter(([, value]) => value && value !== NONE)
      .map(([key, value]) => {
        const [mosque, prayer] = key.split("|") as [Mosque, Prayer];
        return { mosque, prayer, reciterId: Number(value) };
      }),
    [picks],
  );
  const body = () => JSON.stringify({ weekStart, assignments });
  const fridayAssignments = MOSQUES.filter((m) => fridayPicks[m.key] !== NONE).map((m) => ({ mosque: m.key, prayer: "jumuah" as Prayer, reciterId: Number(fridayPicks[m.key]) }));
  // الخادم يستقبل بداية الأسبوع (الأحد) — الجمعة = الأحد + 5.
  const fridayBody = () => JSON.stringify({ weekStart: addDays(friday, -5), assignments: fridayAssignments });

  // الأسابيع المُنشأة (الفجر والمغرب والعشاء): دمج الدفعات المتعددة لنفس الأسبوع (الأحدث يغلب لكل خانة).
  // والجُمَع المُنشأة: لكل تاريخ جمعة أئمتها. الدفعات مرتبة من الأحدث.
  const { weeks, fridays } = useMemo(() => {
    const byWeek = new Map<string, Batch>();
    const byFriday = new Map<string, { date: string; createdTasks: number; assignments: BatchAssignment[] }>();
    for (const b of setup?.recentBatches ?? []) {
      for (const a of b.assignments ?? []) {
        if (a.prayer === "jumuah") {
          const date = addDays(b.weekStart, 5);
          const f = byFriday.get(date) ?? { date, createdTasks: 0, assignments: [] };
          f.createdTasks += a.createdTasks ?? 0;
          if (!f.assignments.some((x) => x.mosque === a.mosque)) f.assignments.push(a);
          byFriday.set(date, f);
          continue;
        }
        const w = byWeek.get(b.weekStart) ?? { ...b, createdTasks: 0, skippedDuplicates: 0, assignments: [] };
        w.createdTasks += a.createdTasks ?? 0;
        if (!w.assignments!.some((x) => x.mosque === a.mosque && x.prayer === a.prayer)) w.assignments!.push(a);
        byWeek.set(b.weekStart, w);
      }
    }
    const order = (a: BatchAssignment) => MOSQUES.findIndex((m) => m.key === a.mosque) * 10 + PRAYERS.findIndex((p) => p.key === a.prayer);
    for (const w of byWeek.values()) w.assignments!.sort((x, y) => order(x) - order(y));
    for (const f of byFriday.values()) f.assignments.sort((x, y) => order(x) - order(y));
    return {
      weeks: [...byWeek.values()],
      fridays: [...byFriday.values()].sort((x, y) => y.date.localeCompare(x.date)),
    };
  }, [setup]);
  const thisWeek = weeks.find((w) => w.weekStart === weekStart) ?? null;
  const createdHere = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of thisWeek?.assignments ?? []) map.set(`${a.mosque}|${a.prayer}`, a.reciterName ?? "");
    return map;
  }, [thisWeek]);
  // مصدر «نفس أئمة الأسبوع السابق»: الأسبوع الذي قبله، وإلا آخر أسبوع مُنشأ.
  const copySource = weeks.find((w) => w.weekStart === addDays(weekStart, -7)) ?? weeks.find((w) => w.weekStart !== weekStart) ?? null;
  const thisFriday = fridays.find((f) => f.date === friday) ?? null;
  const fridayOptions = useMemo(() => {
    const list = upcomingFridays(8);
    return list.includes(friday) ? list : [friday, ...list];
  }, [friday]);

  const previewMutation = useMutation({
    mutationFn: (payload: string) => api<Preview>("/api/weekly-schedule/preview", { method: "POST", body: payload }),
    onSuccess: (data, payload) => { setPreview(data); setPreviewBody(payload); },
    onError: (err: Error) => toast({ title: err.message, variant: "destructive" }),
  });
  const createMutation = useMutation({
    mutationFn: (payload: string) => api<{ createdTasks: number; skippedDuplicates: number; warnings: string[] }>("/api/weekly-schedule/create", { method: "POST", body: payload }),
    onSuccess: (result) => {
      toast({
        title: result.createdTasks > 0 ? `تم إنشاء ${result.createdTasks} مهمة` : "لم تُنشأ مهام جديدة",
        description: result.skippedDuplicates > 0 ? `تُخطّيت ${result.skippedDuplicates} مهمة موجودة مسبقًا (منع التكرار).` : undefined,
      });
      setPreview(null);
      setPreviewBody(null);
      queryClient.invalidateQueries({ queryKey: ["weekly-schedule-setup"] });
      queryClient.invalidateQueries({ queryKey: ["/api/tasks"] });
    },
    onError: (err: Error) => toast({ title: err.message, variant: "destructive" }),
  });
  const settingsMutation = useMutation({
    mutationFn: (value: boolean) => api("/api/weekly-schedule/settings", { method: "PATCH", body: JSON.stringify({ previewEnabled: value }) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["weekly-schedule-setup"] }),
    onError: (err: Error) => toast({ title: err.message, variant: "destructive" }),
  });

  if (isLoading || !setup) {
    return <div className="flex justify-center p-10"><Loader2 className="h-6 w-6 animate-spin text-sidebar-primary" /></div>;
  }

  const reciterIds = new Set(setup.reciters.map((r) => r.id));
  const applyBatch = (batch: Batch) => {
    const next: Record<string, string> = {};
    let missing = 0;
    for (const a of batch.assignments ?? []) {
      if (a.prayer === "jumuah") continue;
      if (reciterIds.has(a.reciterId)) next[`${a.mosque}|${a.prayer}`] = String(a.reciterId);
      else missing += 1;
    }
    setPicks(next);
    toast({
      title: `نُسخ أئمة أسبوع ${weekRangeText(batch.weekStart)}`,
      description: missing > 0 ? `${missing} إمام لم يعد موجودًا في قائمة القراء.` : "راجعها ثم أنشئ.",
    });
  };

  const previewEnabled = setup.settings.previewEnabled;
  const totalSlots = PRAYERS.length * MOSQUES.length;
  const canSubmit = isSunday && assignments.length > 0;
  const blockReason = !isSunday ? "اختر يوم أحد بداية للأسبوع." : assignments.length === 0 ? "اختر إمامًا لصلاة واحدة على الأقل." : null;
  const createDirect = () => {
    if (!confirm(`إنشاء مهام أسبوع ${weekRangeText(weekStart)} لـ ${assignments.length} صلاة؟\nالمهام الموجودة مسبقًا لن تُنشأ مرة أخرى.`)) return;
    createMutation.mutate(body());
  };
  const fridayReady = fridayAssignments.length > 0;
  const createFridayDirect = () => {
    if (!confirm(`إنشاء مهام ${fridayText(friday)}؟\nالمهام الموجودة مسبقًا لن تُنشأ مرة أخرى.`)) return;
    createMutation.mutate(fridayBody());
  };
  const isDefaultWeek = weekStart === setup.defaultWeekStart;

  return (
    <div className="mx-auto max-w-6xl space-y-4 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div>
        <h2 className="text-2xl font-bold text-foreground tracking-tight">إنشاء الجدول الأسبوعي</h2>
        <p className="mt-1 text-sm text-muted-foreground">اختر إمام كل صلاة، وينشئ النظام المهام حسب <Link href="/publishing-template" className="text-sidebar-primary underline">قالب النشر</Link>. لتغيير قارئ مهمة قائمة استخدم «النيابة».</p>
      </div>

      {!setup.settings.templateImportedAt && setup.reciters.every((r) => r.templateRows === 0) && (
        <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
          لا يوجد قالب نشر بعد. ابدأ من صفحة <Link href="/publishing-template" className="underline font-medium">قالب النشر</Link> واستورد القالب الأولي.
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px] lg:items-start">
        <div className="space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-lg"><CalendarPlus className="h-5 w-5 text-sidebar-primary" />الفروض الجهرية: الفجر والمغرب والعشاء</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* اختيار الأسبوع: أزرار سابق/تالٍ مع التاريخ */}
              <div className="rounded-lg border bg-muted/30 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => setWeekStart(addDays(weekStart, -7))} disabled={!isSunday}>
                    <ChevronRight className="ml-1 h-4 w-4" />السابق
                  </Button>
                  <div className="min-w-0 flex-1 text-center">
                    {isSunday ? (
                      <>
                        <div className="font-semibold">{weekRangeText(weekStart)}</div>
                        <div className="text-xs text-muted-foreground">من الأحد {hijriShort(weekStart)} إلى السبت {hijriShort(addDays(weekStart, 6))}</div>
                      </>
                    ) : (
                      <div className="text-sm text-red-600">التاريخ المختار ليس يوم أحد — الأسبوع يبدأ الأحد.</div>
                    )}
                  </div>
                  <Button variant="outline" size="sm" onClick={() => setWeekStart(addDays(weekStart, 7))} disabled={!isSunday}>
                    التالي<ChevronLeft className="mr-1 h-4 w-4" />
                  </Button>
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground">
                  <span>أو اختر تاريخ الأحد:</span>
                  <Input type="date" value={weekStart} onChange={(e) => setWeekStart(e.target.value)} className="h-8 w-40 text-xs" dir="ltr" />
                  {!isDefaultWeek && (
                    <button type="button" className="text-sidebar-primary underline" onClick={() => setWeekStart(setup.defaultWeekStart)}>العودة للأسبوع القادم</button>
                  )}
                </div>
              </div>

              {thisWeek && (
                <div className="flex gap-2 rounded-md border border-sky-200 bg-sky-50 p-2.5 text-xs text-sky-900">
                  <History className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>سبق إنشاء هذا الأسبوع ({thisWeek.createdTasks} مهمة). الصلوات المُنشأة لن تتكرر — المكتوب تحت كل خانة هو الإمام الذي أُنشئ سابقًا.</span>
                </div>
              )}

              {/* أدوات سريعة */}
              <div className="flex flex-wrap items-center gap-2">
                {copySource && (
                  <Button variant="secondary" size="sm" onClick={() => applyBatch(copySource)}>
                    <Copy className="ml-1.5 h-4 w-4" />نفس أئمة أسبوع {weekRangeText(copySource.weekStart)}
                  </Button>
                )}
                {assignments.length > 0 && (
                  <Button variant="ghost" size="sm" onClick={() => setPicks({})}>
                    <Eraser className="ml-1.5 h-4 w-4" />مسح الاختيارات
                  </Button>
                )}
                <span className="mr-auto text-xs text-muted-foreground">اخترت {assignments.length} من {totalSlots}</span>
              </div>

              {/* جدول الصلوات: عمود الصلاة ضيق، والقوائم تأخذ الباقي */}
              <div className="overflow-hidden rounded-lg border">
                <div className="grid grid-cols-[88px_1fr_1fr] gap-2 border-b bg-muted/40 px-3 py-2 text-xs font-medium text-muted-foreground">
                  <span>الصلاة</span>
                  {MOSQUES.map((m) => <span key={m.key}>{m.label}</span>)}
                </div>
                {PRAYERS.map((prayer) => (
                  <div key={prayer.key} className="grid grid-cols-[88px_1fr_1fr] items-start gap-2 border-b px-3 py-2 last:border-b-0">
                    <div className="pt-2 text-sm font-medium">{prayer.label}</div>
                    {MOSQUES.map((mosque) => {
                      const key = `${mosque.key}|${prayer.key}`;
                      const options = setup.reciters.filter((r) => r.mosque === mosque.key);
                      const value = picks[key] ?? NONE;
                      const before = createdHere.get(key);
                      return (
                        <div key={key} className="min-w-0">
                          <Select value={value} onValueChange={(v) => setPicks((prev) => ({ ...prev, [key]: v }))}>
                            <SelectTrigger className={cn("h-9", value !== NONE && "border-sidebar-primary/60 bg-sidebar-primary/5 font-medium")}><SelectValue /></SelectTrigger>
                            <SelectContent dir="rtl" className="max-h-72 overflow-y-auto">
                              <SelectItem value={NONE}><span className="text-muted-foreground">— بلا —</span></SelectItem>
                              {options.map((r) => (
                                <SelectItem key={r.id} value={String(r.id)}>
                                  {r.name}{r.templateRows === 0 ? " (بلا قالب)" : ` · ${r.templateRows} منصة`}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {before && <div className="mt-1 truncate text-[11px] text-sky-700">أُنشئ: {before}</div>}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="flex items-center gap-2 text-sm">
                  <Switch checked={previewEnabled} onCheckedChange={(v) => settingsMutation.mutate(v)} disabled={settingsMutation.isPending} />
                  المعاينة قبل الإنشاء
                </label>
                <div className="flex items-center gap-3">
                  {blockReason && <span className="text-xs text-muted-foreground">{blockReason}</span>}
                  {previewEnabled ? (
                    <Button onClick={() => previewMutation.mutate(body())} disabled={!canSubmit || previewMutation.isPending}>
                      {previewMutation.isPending && <Loader2 className="ml-2 h-4 w-4 animate-spin" />}معاينة
                    </Button>
                  ) : (
                    <Button onClick={createDirect} disabled={!canSubmit || createMutation.isPending}>
                      {createMutation.isPending && <Loader2 className="ml-2 h-4 w-4 animate-spin" />}إنشاء المهام
                    </Button>
                  )}
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-lg"><CalendarPlus className="h-5 w-5 text-sidebar-primary" />خطبة وصلاة الجمعة</CardTitle>
              <CardDescription>تُنشأ وحدها لكل جمعة بعد إعلان الإمام.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid gap-2 sm:grid-cols-[88px_1fr] sm:items-center">
                <span className="text-sm font-medium">الجمعة</span>
                <Select value={friday} onValueChange={setFriday}>
                  <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                  <SelectContent dir="rtl" className="max-h-72 overflow-y-auto">
                    {fridayOptions.map((d) => (
                      <SelectItem key={d} value={d}>
                        {fridayText(d)}{fridays.some((f) => f.date === d) ? " · ✓ أُنشئت" : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {thisFriday && (
                <div className="flex gap-2 rounded-md border border-sky-200 bg-sky-50 p-2.5 text-xs text-sky-900">
                  <History className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>سبق إنشاء هذه الجمعة ({thisFriday.createdTasks} مهمة): {thisFriday.assignments.map((a) => `${a.mosque === "haram" ? "الحرم" : "النبوي"}: ${a.reciterName ?? "—"}`).join(" · ")}. المُنشأ لن يتكرر.</span>
                </div>
              )}

              <div className="grid gap-2 sm:grid-cols-2">
                {MOSQUES.map((mosque) => {
                  const value = fridayPicks[mosque.key];
                  return (
                    <div key={mosque.key} className="space-y-1">
                      <span className="text-xs font-medium text-muted-foreground">{mosque.label}</span>
                      <Select value={value} onValueChange={(v) => setFridayPicks((prev) => ({ ...prev, [mosque.key]: v }))}>
                        <SelectTrigger className={cn("h-9", value !== NONE && "border-sidebar-primary/60 bg-sidebar-primary/5 font-medium")}><SelectValue /></SelectTrigger>
                        <SelectContent dir="rtl" className="max-h-72 overflow-y-auto">
                          <SelectItem value={NONE}><span className="text-muted-foreground">— بلا —</span></SelectItem>
                          {setup.reciters.filter((r) => r.mosque === mosque.key).map((r) => (
                            <SelectItem key={r.id} value={String(r.id)}>
                              {r.name}{r.templateRows === 0 ? " (بلا قالب)" : ` · ${r.templateRows} منصة`}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-3">
                {!fridayReady && <span className="text-xs text-muted-foreground">اختر إمام الحرم أو النبوي أو كليهما.</span>}
                {previewEnabled ? (
                  <Button onClick={() => previewMutation.mutate(fridayBody())} disabled={!fridayReady || previewMutation.isPending}>
                    {previewMutation.isPending && <Loader2 className="ml-2 h-4 w-4 animate-spin" />}معاينة الجمعة
                  </Button>
                ) : (
                  <Button onClick={createFridayDirect} disabled={!fridayReady || createMutation.isPending}>
                    {createMutation.isPending && <Loader2 className="ml-2 h-4 w-4 animate-spin" />}إنشاء مهام الجمعة
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>

          {preview && (
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-lg">المعاينة</CardTitle>
                <CardDescription>{preview.summary.byPrayer.every((r) => r.label.includes("الجمعة")) ? fridayText(addDays(preview.weekStart, 5)) : `أسبوع ${weekRangeText(preview.weekStart)}`}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-3 gap-2 text-center text-sm">
                  <div className="rounded-md border border-emerald-200 bg-emerald-50 p-2">ستُنشأ<br /><b className="text-lg">{preview.summary.toCreate}</b></div>
                  <div className="rounded-md border bg-muted/40 p-2">موجودة مسبقًا<br /><b className="text-lg">{preview.summary.duplicates}</b></div>
                  <div className="rounded-md border p-2">الإجمالي<br /><b className="text-lg">{preview.summary.total}</b></div>
                </div>
                {preview.warnings.length > 0 && (
                  <div className="space-y-1 rounded-md border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-800">
                    {preview.warnings.map((w) => <p key={w} className="flex gap-1"><AlertTriangle className="h-3.5 w-3.5 shrink-0" />{w}</p>)}
                  </div>
                )}
                <div className="grid gap-3 md:grid-cols-3">
                  <CountTable title="حسب الصلاة والإمام" rows={preview.summary.byPrayer} />
                  <CountTable title="حسب المنصة" rows={preview.summary.byPlatform} />
                  <CountTable title="حسب العضو" rows={preview.summary.byMember} />
                </div>
                <p className="text-xs text-muted-foreground">الرقم «ستُنشأ / الإجمالي» يظهر حين توجد مهام مسبقة لا تُكرَّر. سيصل لكل عضو إشعار واحد بمهام أسبوعه.</p>
                <div className="flex justify-end">
                  <Button onClick={() => previewBody && createMutation.mutate(previewBody)} disabled={createMutation.isPending || !previewBody || preview.summary.toCreate === 0}>
                    {createMutation.isPending ? <Loader2 className="ml-2 h-4 w-4 animate-spin" /> : <CheckCircle2 className="ml-2 h-4 w-4" />}
                    تأكيد وإنشاء {preview.summary.toCreate} مهمة
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}
        </div>

        {/* العمود الجانبي: آخر الأسابيع ثم آخر الجُمَع */}
        <div className="space-y-4">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base"><History className="h-4 w-4 text-sidebar-primary" />آخر الأسابيع المُنشأة</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {weeks.length === 0 && <p className="text-sm text-muted-foreground">لم يُنشأ أي أسبوع بعد.</p>}
            {weeks.map((batch) => (
              <div key={batch.weekStart} className={cn("rounded-md border p-2.5 text-sm", batch.weekStart === weekStart && "border-sky-300 bg-sky-50/60")}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{weekRangeText(batch.weekStart)}</span>
                  <Badge variant="secondary" className="shrink-0">{batch.createdTasks} مهمة</Badge>
                </div>
                {(batch.assignments?.length ?? 0) > 0 && (
                  <ul className="mt-1.5 space-y-0.5 text-xs text-muted-foreground">
                    {(batch.assignments ?? []).map((a) => (
                      <li key={`${a.mosque}|${a.prayer}`} className="truncate">
                        {a.mosque === "haram" ? "🕋" : "🕌"} {PRAYER_LABEL[a.prayer]}: <span className="text-foreground">{a.reciterName ?? "—"}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span>{new Date(batch.createdAt).toLocaleDateString("ar-SA-u-ca-gregory-nu-latn", { day: "numeric", month: "short" })}{batch.skippedDuplicates > 0 ? ` · تُخطّي ${batch.skippedDuplicates}` : ""}</span>
                  {(batch.assignments?.length ?? 0) > 0 && (
                    <button type="button" className="text-sidebar-primary underline" onClick={() => applyBatch(batch)}>استخدم أئمته</button>
                  )}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base"><History className="h-4 w-4 text-sidebar-primary" />آخر الجُمَع المُنشأة</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {fridays.length === 0 && <p className="text-sm text-muted-foreground">لم تُنشأ أي جمعة بعد.</p>}
            {fridays.map((f) => (
              <div key={f.date} className={cn("rounded-md border p-2.5 text-sm", f.date === friday && "border-sky-300 bg-sky-50/60")}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{fridayText(f.date)}</span>
                  <Badge variant="secondary" className="shrink-0">{f.createdTasks} مهمة</Badge>
                </div>
                <ul className="mt-1.5 space-y-0.5 text-xs text-muted-foreground">
                  {f.assignments.map((a) => (
                    <li key={a.mosque} className="truncate">{a.mosque === "haram" ? "🕋 الحرم" : "🕌 النبوي"}: <span className="text-foreground">{a.reciterName ?? "—"}</span></li>
                  ))}
                </ul>
              </div>
            ))}
          </CardContent>
        </Card>
        </div>
      </div>
    </div>
  );
}
