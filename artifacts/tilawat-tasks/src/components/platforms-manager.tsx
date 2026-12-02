import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChevronDown, ChevronLeft, Link2, Loader2, MicVocal, Pencil, Plus, Trash2, Users, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { PlatformIcon } from "@/lib/platform-icon";
import { useIsAdmin } from "@/lib/roles";

// «المنصات والصفحات» (الإصدار 101، اعتماد المدير 2026-12-02):
// قائمة المنصات بأعداد واضحة ← جدول صفحات فيه الشيخ والرابط والمسؤولون ظاهرين، أزرار بكلمات،
// تنبيهات للنواقص، وحذف صفحة بنافذة تأكيد تذكر ما سيتأثر. لا حذف للمنصات ولا حذف جماعي ولا «رئيسية».

type Platform = { id: number; name: string; icon: string; color: string; baselinePostsCount?: number | null; coversAllReciters?: boolean | null };
type PageRow = {
  id: number; platformId: number; name: string | null; reciterId: number | null; reciterName: string | null; pageUrl: string | null;
  members: { id: number; name: string }[]; taskCount: number; automations: string[];
};
type Reciter = { id: number; name: string };
type Member = { id: number; name: string };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "include", headers: init?.body ? { "Content-Type": "application/json" } : undefined, ...init });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error ?? body?.message ?? "حدث خطأ");
  return body as T;
}
const listOf = <T,>(v: any, key: string): T[] => (Array.isArray(v) ? v : Array.isArray(v?.[key]) ? v[key] : []);
const clean = (s: string | null | undefined) => String(s ?? "").replace(/[‎‏‪-‮⁦-⁩]/g, "").trim();
const displayName = (p: PageRow) => clean(p.reciterName && (!p.name || clean(p.name) === clean(p.reciterName)) ? p.reciterName : p.name) || p.reciterName || "صفحة عامة";
const isAutomaticPlatform = (name: string) => /تويتر|twitter/i.test(name);

function warningsOf(p: PageRow, platform: Platform, reciters: Reciter[]): string[] {
  const w: string[] = [];
  if (p.members.length === 0 && !isAutomaticPlatform(platform.name)) w.push("بلا مسؤول");
  if (/https?:\/\//i.test(p.name ?? "")) w.push("الاسم رابط");
  if (!p.reciterId && reciters.some((r) => clean(r.name) === clean(p.name))) w.push("صفحة عامة باسم شيخ — اختر الشيخ");
  return w;
}

export function PlatformsManager() {
  const isAdmin = useIsAdmin();
  const qc = useQueryClient();
  const { toast } = useToast();
  const platformsQ = useQuery({ queryKey: ["pm-platforms"], queryFn: () => api<any>("/api/platforms") });
  const pagesQ = useQuery({ queryKey: ["pm-pages"], queryFn: () => api<PageRow[]>("/api/platforms-overview") });
  const recitersQ = useQuery({ queryKey: ["pm-reciters"], queryFn: () => api<any>("/api/reciters") });
  const membersQ = useQuery({ queryKey: ["pm-members"], queryFn: () => api<any>("/api/members") });
  const platforms = listOf<Platform>(platformsQ.data, "platforms");
  const pages = pagesQ.data ?? [];
  const reciters = listOf<Reciter>(recitersQ.data, "reciters");
  const members = listOf<Member>(membersQ.data, "members");
  const [open, setOpen] = useState<number | null>(null);
  const [newPlatformOpen, setNewPlatformOpen] = useState(false);
  const [newPlatformName, setNewPlatformName] = useState("");
  const refresh = () => { qc.invalidateQueries({ queryKey: ["pm-pages"] }); qc.invalidateQueries({ queryKey: ["pm-platforms"] }); };

  const byPlatform = useMemo(() => {
    const m = new Map<number, PageRow[]>();
    for (const p of pages) m.set(p.platformId, [...(m.get(p.platformId) ?? []), p]);
    return m;
  }, [pages]);

  const addPlatform = async () => {
    const name = newPlatformName.trim();
    if (!name) return;
    try {
      await api("/api/platforms", { method: "POST", body: JSON.stringify({ name, icon: "FaYoutube", color: "#ff0000", baselinePostsCount: 0 }) });
      setNewPlatformName(""); setNewPlatformOpen(false); refresh();
      toast({ title: "أُضيفت المنصة" });
    } catch (e) { toast({ title: (e as Error).message, variant: "destructive" }); }
  };

  if (platformsQ.isLoading || pagesQ.isLoading) return <div className="flex justify-center p-8"><Loader2 className="h-6 w-6 animate-spin" /></div>;

  return (
    <div className="space-y-3" dir="rtl">
      {platforms.map((pl) => {
        const list = byPlatform.get(pl.id) ?? [];
        const warn = list.filter((p) => warningsOf(p, pl, reciters).length > 0).length;
        const noMembers = isAutomaticPlatform(pl.name) ? 0 : list.filter((p) => p.members.length === 0).length;
        const isOpen = open === pl.id;
        return (
          <div key={pl.id} className="rounded-xl border bg-card overflow-hidden">
            <button type="button" onClick={() => setOpen(isOpen ? null : pl.id)} className="w-full flex items-center justify-between gap-3 p-4 hover:bg-muted/30 text-right">
              <div className="flex items-center gap-3 min-w-0">
                <PlatformIcon name={pl.name} className="h-6 w-6 shrink-0" />
                <div className="min-w-0">
                  <div className="font-bold text-base">{pl.name}</div>
                  <div className="text-xs text-muted-foreground flex flex-wrap gap-x-3">
                    <span>{list.length} صفحة</span>
                    {noMembers > 0 && <span className="text-amber-700">{noMembers} بلا مسؤول</span>}
                    {warn > 0 && <span className="text-amber-700 inline-flex items-center gap-1"><AlertTriangle className="h-3 w-3" />{warn} تحتاج مراجعة</span>}
                    {pl.coversAllReciters && <span className="text-sky-700">تشمل كل القرّاء</span>}
                    {isAutomaticPlatform(pl.name) && <span className="text-teal-700">نشر آلي</span>}
                  </div>
                </div>
              </div>
              {isOpen ? <ChevronDown className="h-5 w-5 text-muted-foreground" /> : <ChevronLeft className="h-5 w-5 text-muted-foreground" />}
            </button>
            {isOpen && <PlatformPages platform={pl} pages={list} reciters={reciters} members={members} isAdmin={isAdmin} onChanged={refresh} />}
          </div>
        );
      })}

      <div className="rounded-xl border border-dashed p-3">
        {newPlatformOpen ? (
          <div className="flex gap-2">
            <Input value={newPlatformName} onChange={(e) => setNewPlatformName(e.target.value)} placeholder="اسم المنصة الجديدة (مثال: تيك توك)" className="h-9" autoFocus onKeyDown={(e) => { if (e.key === "Enter") addPlatform(); }} />
            <Button size="sm" className="h-9" onClick={addPlatform} disabled={!newPlatformName.trim()}>إضافة</Button>
            <Button size="sm" variant="outline" className="h-9" onClick={() => setNewPlatformOpen(false)}>إلغاء</Button>
          </div>
        ) : (
          <button type="button" className="text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1" onClick={() => setNewPlatformOpen(true)}>
            <Plus className="h-4 w-4" /> إضافة منصة جديدة
          </button>
        )}
      </div>
    </div>
  );
}

function PlatformPages({ platform, pages, reciters, members, isAdmin, onChanged }: {
  platform: Platform; pages: PageRow[]; reciters: Reciter[]; members: Member[]; isAdmin: boolean; onChanged: () => void;
}) {
  const { toast } = useToast();
  const [renaming, setRenaming] = useState(false);
  const [platformName, setPlatformName] = useState(platform.name);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState<{ name: string; url: string; reciterId: number | null }>({ name: "", url: "", reciterId: null });
  const [editing, setEditing] = useState<number | null>(null);
  const [editForm, setEditForm] = useState<{ name: string; url: string; reciterId: number | null }>({ name: "", url: "", reciterId: null });
  const [membersFor, setMembersFor] = useState<number | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<PageRow | null>(null);
  const [confirmText, setConfirmText] = useState("");

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast({ title: ok }); onChanged(); return true; }
    catch (e) { toast({ title: (e as Error).message, variant: "destructive" }); return false; }
    finally { setBusy(false); }
  };
  const savePlatformName = () => run(() => api(`/api/platforms/${platform.id}`, { method: "PUT", body: JSON.stringify({ name: platformName.trim(), icon: platform.icon, color: platform.color, baselinePostsCount: platform.baselinePostsCount ?? 0 }) }), "تم تغيير الاسم").then((ok) => ok && setRenaming(false));
  const toggleCovers = () => {
    const next = !platform.coversAllReciters;
    if (!confirm(next ? `تعيين «${platform.name}» منصة تشمل كل القرّاء؟\nعند النيابة لن تُحذف مهمة هذه المنصة بحجة عدم وجود صفحة للنائب.` : `إلغاء «تشمل كل القرّاء» عن «${platform.name}»؟\nعند النيابة ستُحذف مهمة هذه المنصة إن لم توجد صفحة للنائب.`)) return;
    run(() => api(`/api/platforms/${platform.id}`, { method: "PUT", body: JSON.stringify({ name: platform.name, icon: platform.icon, color: platform.color, baselinePostsCount: platform.baselinePostsCount ?? 0, coversAllReciters: next }) }), "تم التحديث");
  };
  const addPage = () => run(() => api(`/api/platforms/${platform.id}/pages`, { method: "POST", body: JSON.stringify({ name: form.name.trim() || undefined, pageUrl: form.url.trim() || undefined, reciterId: form.reciterId }) }), "أُضيفت الصفحة")
    .then((ok) => { if (ok) { setForm({ name: "", url: "", reciterId: null }); setAdding(false); } });
  const startEdit = (p: PageRow) => { setEditing(p.id); setMembersFor(null); setEditForm({ name: clean(p.name) === clean(p.reciterName) ? "" : clean(p.name), url: p.pageUrl ?? "", reciterId: p.reciterId }); };
  const saveEdit = (p: PageRow) => run(() => api(`/api/platforms/${platform.id}/pages/${p.id}`, { method: "PATCH", body: JSON.stringify({ name: editForm.name.trim() || null, pageUrl: editForm.url.trim() || null, reciterId: editForm.reciterId }) }), "تم الحفظ")
    .then((ok) => ok && setEditing(null));
  const openMembers = (p: PageRow) => { setMembersFor(membersFor === p.id ? null : p.id); setEditing(null); setSelected(p.members.map((m) => m.id)); };
  const saveMembers = (p: PageRow) => run(() => api(`/api/platforms/${platform.id}/pages/${p.id}/members`, { method: "PUT", body: JSON.stringify({ memberIds: selected }) }), "حُفظ المسؤولون")
    .then((ok) => ok && setMembersFor(null));
  const needsTyping = (p: PageRow) => p.automations.length > 0;
  const doDelete = () => {
    if (!deleting) return;
    const p = deleting;
    run(() => api(`/api/platforms/${platform.id}/pages/${p.id}`, { method: "DELETE" }), "حُذفت الصفحة").then((ok) => { if (ok) { setDeleting(null); setConfirmText(""); } });
  };

  const reciterSelect = (value: number | null, onChange: (v: number | null) => void) => (
    <Select value={value?.toString() ?? "none"} onValueChange={(v) => onChange(v === "none" ? null : Number(v))}>
      <SelectTrigger className="h-9 text-sm"><SelectValue placeholder="الشيخ" /></SelectTrigger>
      <SelectContent dir="rtl" className="max-h-60">
        <SelectItem value="none"><span className="text-muted-foreground">بدون شيخ (صفحة عامة)</span></SelectItem>
        {reciters.map((r) => <SelectItem key={r.id} value={r.id.toString()}><span className="inline-flex items-center gap-1"><MicVocal className="h-3 w-3" />{clean(r.name)}</span></SelectItem>)}
      </SelectContent>
    </Select>
  );

  return (
    <div className="border-t bg-muted/10 p-3 space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {renaming ? (
          <>
            <Input value={platformName} onChange={(e) => setPlatformName(e.target.value)} className="h-8 w-56" autoFocus />
            <Button size="sm" className="h-8" onClick={savePlatformName} disabled={busy || !platformName.trim()}>حفظ</Button>
            <Button size="sm" variant="outline" className="h-8" onClick={() => { setRenaming(false); setPlatformName(platform.name); }}>إلغاء</Button>
          </>
        ) : (
          <>
            <Button size="sm" variant="outline" className="h-8" onClick={() => setRenaming(true)}><Pencil className="h-3.5 w-3.5 ml-1" />تغيير اسم المنصة</Button>
            {isAdmin && <Button size="sm" variant="outline" className="h-8" onClick={toggleCovers}>{platform.coversAllReciters ? "إلغاء «تشمل كل القرّاء»" : "تعيين «تشمل كل القرّاء»"}</Button>}
          </>
        )}
      </div>

      <div className="overflow-x-auto rounded-lg border bg-background">
        <table className="w-full text-sm">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr className="text-right"><th className="p-2">الصفحة / الشيخ</th><th className="p-2">الرابط</th><th className="p-2">المسؤولون</th><th className="p-2 w-[1%]"></th></tr>
          </thead>
          <tbody className="divide-y">
            {pages.map((p) => {
              const w = warningsOf(p, platform, reciters);
              return (
                <tr key={p.id} className="align-top">
                  <td className="p-2 min-w-[160px]">
                    {editing === p.id ? (
                      <div className="space-y-2 min-w-[220px]">
                        {reciterSelect(editForm.reciterId, (v) => setEditForm((f) => ({ ...f, reciterId: v })))}
                        <Input value={editForm.name} onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))} placeholder="اسم الصفحة (اختياري — يُكتفى باسم الشيخ)" className="h-9" />
                        <Input value={editForm.url} onChange={(e) => setEditForm((f) => ({ ...f, url: e.target.value }))} placeholder="رابط الصفحة" dir="ltr" className="h-9" />
                        <div className="flex gap-2">
                          <Button size="sm" className="h-8" onClick={() => saveEdit(p)} disabled={busy}>حفظ</Button>
                          <Button size="sm" variant="outline" className="h-8" onClick={() => setEditing(null)}>إلغاء</Button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="font-medium">{displayName(p)}</div>
                        <div className="text-xs text-muted-foreground">{p.reciterId ? (clean(p.name) !== clean(p.reciterName) && p.reciterName ? `الشيخ: ${clean(p.reciterName)}` : "") : "صفحة عامة — تظهر مع أي شيخ"}</div>
                        {w.length > 0 && <div className="mt-1 flex flex-wrap gap-1">{w.map((x) => <span key={x} className="inline-flex items-center gap-1 rounded-full bg-amber-100 text-amber-900 px-2 py-0.5 text-[11px]"><AlertTriangle className="h-3 w-3" />{x}</span>)}</div>}
                        {p.automations.length > 0 && <div className="mt-1 text-[11px] text-teal-700">{p.automations.join(" · ")}</div>}
                      </>
                    )}
                  </td>
                  <td className="p-2 max-w-[220px]">
                    {p.pageUrl ? <a href={p.pageUrl} target="_blank" rel="noreferrer" dir="ltr" className="text-blue-700 hover:underline text-xs break-all inline-flex items-center gap-1"><Link2 className="h-3 w-3 shrink-0" />{p.pageUrl.replace(/^https?:\/\/(www\.)?/, "")}</a> : <span className="text-xs text-muted-foreground">—</span>}
                  </td>
                  <td className="p-2 min-w-[160px]">
                    {membersFor === p.id ? (
                      <div className="space-y-2 min-w-[240px]">
                        <div className="flex flex-wrap gap-1.5">
                          {members.map((m) => {
                            const on = selected.includes(m.id);
                            return <button key={m.id} type="button" onClick={() => setSelected((s) => (on ? s.filter((x) => x !== m.id) : [...s, m.id]))}
                              className={`px-2.5 py-1 rounded-md text-xs border ${on ? "bg-primary text-primary-foreground border-primary" : "bg-muted text-muted-foreground"}`}>{m.name}</button>;
                          })}
                        </div>
                        <div className="flex gap-2">
                          <Button size="sm" className="h-8" onClick={() => saveMembers(p)} disabled={busy}>حفظ المسؤولين</Button>
                          <Button size="sm" variant="outline" className="h-8" onClick={() => setMembersFor(null)}>إلغاء</Button>
                        </div>
                      </div>
                    ) : p.members.length > 0 ? (
                      <div className="flex flex-wrap gap-1">{p.members.map((m) => <span key={m.id} className="rounded-full bg-emerald-50 text-emerald-900 border border-emerald-200 px-2 py-0.5 text-xs">{m.name}</span>)}</div>
                    ) : <span className="text-xs text-muted-foreground">لا أحد</span>}
                  </td>
                  <td className="p-2">
                    <div className="flex gap-1 justify-end whitespace-nowrap">
                      <Button size="sm" variant="outline" className="h-8 px-2" onClick={() => openMembers(p)}><Users className="h-3.5 w-3.5 ml-1" />المسؤولون</Button>
                      <Button size="sm" variant="outline" className="h-8 px-2" onClick={() => startEdit(p)}><Pencil className="h-3.5 w-3.5 ml-1" />تعديل</Button>
                      {isAdmin && <Button size="sm" variant="outline" className="h-8 px-2 text-destructive hover:bg-destructive/10" onClick={() => { setDeleting(p); setConfirmText(""); }}><Trash2 className="h-3.5 w-3.5 ml-1" />حذف</Button>}
                    </div>
                  </td>
                </tr>
              );
            })}
            {pages.length === 0 && <tr><td colSpan={4} className="p-4 text-center text-sm text-muted-foreground">لا توجد صفحات بعد</td></tr>}
          </tbody>
        </table>
      </div>

      {adding ? (
        <div className="rounded-lg border bg-background p-3 space-y-2">
          <div className="font-medium text-sm">صفحة جديدة في {platform.name}</div>
          {reciterSelect(form.reciterId, (v) => setForm((f) => ({ ...f, reciterId: v })))}
          <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="اسم الصفحة (اختياري إذا اخترت الشيخ)" className="h-9" />
          <Input value={form.url} onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))} placeholder="رابط الصفحة" dir="ltr" className="h-9" />
          <div className="flex gap-2">
            <Button size="sm" className="h-8" onClick={addPage} disabled={busy || (!form.reciterId && !form.name.trim() && !form.url.trim())}>إضافة</Button>
            <Button size="sm" variant="outline" className="h-8" onClick={() => setAdding(false)}>إلغاء</Button>
          </div>
        </div>
      ) : (
        <Button size="sm" variant="outline" className="h-8" onClick={() => setAdding(true)}><Plus className="h-3.5 w-3.5 ml-1" />إضافة صفحة</Button>
      )}

      <Dialog open={Boolean(deleting)} onOpenChange={(o) => { if (!o) { setDeleting(null); setConfirmText(""); } }}>
        <DialogContent dir="rtl">
          {deleting && (
            <>
              <DialogHeader>
                <DialogTitle className="text-right">حذف صفحة «{displayName(deleting)}» من {platform.name}؟</DialogTitle>
                <DialogDescription className="text-right">الحذف نهائي ولا يمكن التراجع عنه. هذا ما سيتأثر:</DialogDescription>
              </DialogHeader>
              <ul className="text-sm space-y-1.5 list-disc pr-5">
                <li>{deleting.taskCount > 0 ? <><b>{deleting.taskCount}</b> مهمة مرتبطة بها تفقد ربطها بالصفحة (المهام نفسها لا تُحذف)</> : "لا مهام مرتبطة بها"}</li>
                <li>{deleting.members.length > 0 ? <>المسؤولون ({deleting.members.map((m) => m.name).join("، ")}) يُزالون منها</> : "لا مسؤولين"}</li>
                {deleting.automations.map((a) => <li key={a} className="text-red-700">يتوقف: {a}</li>)}
              </ul>
              {needsTyping(deleting) && (
                <div className="space-y-1">
                  <div className="text-sm">للتأكيد اكتب اسم الصفحة: <b>{displayName(deleting)}</b></div>
                  <Input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} className="h-9" />
                </div>
              )}
              <DialogFooter className="gap-2 sm:justify-start">
                <Button variant="destructive" onClick={doDelete} disabled={busy || (needsTyping(deleting) && clean(confirmText) !== clean(displayName(deleting)))}>
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4 ml-1" />}حذف نهائي
                </Button>
                <Button variant="outline" onClick={() => setDeleting(null)}><X className="h-4 w-4 ml-1" />إلغاء</Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
