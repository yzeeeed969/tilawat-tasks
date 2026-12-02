import { PlatformsManager } from "@/components/platforms-manager";
import { ShowcaseManualValues } from "@/components/showcase-manual-values";
import { useIsAdmin } from "@/lib/roles";

export default function PlatformsPage() {
  const isAdmin = useIsAdmin();
  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div>
        <h2 className="text-3xl font-bold text-foreground tracking-tight">المنصات والصفحات</h2>
        <p className="text-muted-foreground mt-2">اضغط على المنصة لترى صفحاتها: الشيخ، والرابط، والمسؤولين.</p>
      </div>
      <PlatformsManager />
      {isAdmin && <ShowcaseManualValues />}
    </div>
  );
}
