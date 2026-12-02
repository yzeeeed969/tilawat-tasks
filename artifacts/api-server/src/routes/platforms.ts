import { Router } from "express";
import { db, membersTable, platformsTable, platformPagesTable, recitersTable, pageMembersTable } from "@workspace/db";
import { eq, inArray, sql } from "drizzle-orm";
import { ensureReciterSubstitutionSchema } from "../services/reciter-substitution-schema";
import { requireAdmin, requireEditorOrAbove } from "../middlewares/auth";
import { CreatePlatformBody, DeletePlatformParams, UpdatePlatformParams, UpdatePlatformBody, CreatePlatformPageBody, CreatePlatformPageParams } from "@workspace/api-zod";

const router = Router();
// الحذف للمدير فقط، والإضافة والتعديل للمحرر فما فوق (الإصدار 101) — القراءة لكل مستخدم مسجّل.
router.use(["/platforms", "/platforms-overview"], (req, res, next) =>
  req.method === "GET" ? next() : req.method === "DELETE" ? requireAdmin(req, res, next) : requireEditorOrAbove(req, res, next));
let platformsSchemaEnsured = false;
let platformsSchemaEnsurePromise: Promise<void> | null = null;

async function ensurePlatformsSchema() {
  if (platformsSchemaEnsured) return;
  if (!platformsSchemaEnsurePromise) {
    platformsSchemaEnsurePromise = db
      .execute(sql`ALTER TABLE platforms ADD COLUMN IF NOT EXISTS baseline_posts_count integer NOT NULL DEFAULT 0`)
      .then(() => ensureReciterSubstitutionSchema())
      .then(() => {
        platformsSchemaEnsured = true;
      })
      .finally(() => {
        platformsSchemaEnsurePromise = null;
      });
  }
  await platformsSchemaEnsurePromise;
}

function normalizeBaselinePostsCount(value: unknown) {
  if (value === undefined || value === null || value === "") return 0;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("الرقم التأسيسي للمنشورات يجب أن يكون رقمًا صحيحًا موجبًا");
  }
  return parsed;
}

router.get("/platforms", async (req, res) => {
  await ensurePlatformsSchema();
  const platforms = await db.select().from(platformsTable).orderBy(platformsTable.id);
  res.json(platforms);
});

router.post("/platforms", async (req, res) => {
  try {
    await ensurePlatformsSchema();
    const body = CreatePlatformBody.parse(req.body);
    const [platform] = await db.insert(platformsTable).values({
      ...body,
      baselinePostsCount: normalizeBaselinePostsCount((body as { baselinePostsCount?: unknown }).baselinePostsCount),
      coversAllReciters: (body as { coversAllReciters?: boolean }).coversAllReciters === true,
    }).returning();
    res.status(201).json(platform);
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "فشل إنشاء المنصة" });
  }
});

router.put("/platforms/:id", async (req, res) => {
  try {
    await ensurePlatformsSchema();
    const { id } = UpdatePlatformParams.parse({ id: Number(req.params.id) });
    const body = UpdatePlatformBody.parse(req.body);
    const updateData: {
      name: string;
      icon: string;
      color: string;
      isMain?: boolean;
      baselinePostsCount?: number;
      coversAllReciters?: boolean;
    } = {
      name: body.name,
      icon: body.icon,
      color: body.color,
      isMain: (body as { isMain?: boolean }).isMain,
    };
    if (typeof (body as { coversAllReciters?: unknown }).coversAllReciters === "boolean") {
      updateData.coversAllReciters = (body as { coversAllReciters: boolean }).coversAllReciters;
    }
    if (Object.prototype.hasOwnProperty.call(body, "baselinePostsCount")) {
      updateData.baselinePostsCount = normalizeBaselinePostsCount((body as { baselinePostsCount?: unknown }).baselinePostsCount);
    }
    const [platform] = await db
      .update(platformsTable)
      .set(updateData)
      .where(eq(platformsTable.id, id))
      .returning();
    if (!platform) {
      res.status(404).json({ error: "Platform not found" });
      return;
    }
    res.json(platform);
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "فشل تحديث المنصة" });
  }
});

router.delete("/platforms/:id", async (req, res) => {
  await ensurePlatformsSchema();
  const { id } = DeletePlatformParams.parse({ id: Number(req.params.id) });
  // حذف المنصة يحذف مهامها نهائيًا (cascade) ⇐ يُرفض ما دامت لها مهام أو صفحات (الإصدار 101).
  const [{ n }] = (await db.execute(sql`SELECT (SELECT count(*) FROM tasks WHERE platform_id = ${id})::int + (SELECT count(*) FROM platform_pages WHERE platform_id = ${id})::int AS n`) as any).rows ?? [{ n: 0 }];
  if (Number(n) > 0) { res.status(409).json({ error: "لا تُحذف منصة لها مهام أو صفحات — حذفها يحذف كل مهامها نهائيًا" }); return; }
  await db.delete(platformsTable).where(eq(platformsTable.id, id));
  res.status(204).end();
});

// نظرة شاملة للصفحات (الإصدار 101): الشيخ، المسؤولون، عدد المهام، والأنظمة الآلية المعتمدة على الصفحة.
router.get("/platforms-overview", async (_req, res) => {
  const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? []);
  const pages = rowsOf(await db.execute(sql`
    SELECT pp.id, pp.platform_id, pp.name, pp.reciter_id, r.name AS reciter_name, pp.page_url, p.name AS platform_name,
      COALESCE((SELECT json_agg(json_build_object('id', m.id, 'name', m.name) ORDER BY m.name) FROM page_members pm JOIN members m ON m.id = pm.member_id WHERE pm.page_id = pp.id), '[]') AS members,
      (SELECT count(*) FROM tasks t WHERE t.page_id = pp.id AND t.deleted_at IS NULL)::int AS task_count
    FROM platform_pages pp JOIN platforms p ON p.id = pp.platform_id LEFT JOIN reciters r ON r.id = pp.reciter_id
    ORDER BY pp.platform_id, pp.id`));
  const xPages = new Set(rowsOf(await db.execute(sql`SELECT page_id FROM x_accounts WHERE status = 'connected'`).catch(() => [] as any)).map((r) => Number(r.page_id)));
  const channels = rowsOf(await db.execute(sql`SELECT lower(username) AS u, title, kind, telegram_platform_id FROM telegram_channels WHERE enabled = true`).catch(() => [] as any));
  const tgPlatform = channels.find((c) => c.telegram_platform_id != null)?.telegram_platform_id;
  const handle = (url: unknown) => String(url ?? "").toLowerCase().match(/(?:t|telegram)\.me\/([a-z0-9_]+)/)?.[1] ?? null;
  res.json(pages.map((p) => {
    const automations: string[] = [];
    if (xPages.has(Number(p.id))) automations.push("النشر الآلي في تويتر");
    if (tgPlatform != null && Number(p.platform_id) === Number(tgPlatform)) {
      const ch = channels.find((c) => c.u === handle(p.page_url));
      if (ch) automations.push(`مراقبة قناة «${ch.title ?? ch.u}»`);
      else if (p.reciter_id) automations.push("نسخ التلاوات والتصاميم إلى قناة الشيخ");
    }
    if (/يوتيوب/.test(String(p.platform_name))) automations.push("رسائل «من نشره؟» في يوتيوب");
    if (String(p.platform_name).trim() === "تطبيق تلاوات الحرمين") automations.push("رسائل «من نشره؟» في التطبيق");
    return {
      id: Number(p.id), platformId: Number(p.platform_id), name: p.name, reciterId: p.reciter_id == null ? null : Number(p.reciter_id), reciterName: p.reciter_name ?? null,
      pageUrl: p.page_url ?? null, members: p.members ?? [], taskCount: Number(p.task_count ?? 0), automations,
    };
  }));
});

router.get("/platforms/:platformId/pages", async (req, res) => {
  const platformId = Number(req.params.platformId);
  const pages = await db
    .select()
    .from(platformPagesTable)
    .where(eq(platformPagesTable.platformId, platformId))
    .orderBy(platformPagesTable.createdAt);
  res.json(pages);
});

router.post("/platforms/:platformId/pages", async (req, res) => {
  const { platformId } = CreatePlatformPageParams.parse({ platformId: Number(req.params.platformId) });
  const { name, reciterId, pageUrl } = CreatePlatformPageBody.parse(req.body) as { name?: string; reciterId?: number | null; pageUrl?: string | null };
  const cleanPageUrl = typeof pageUrl === "string" && pageUrl.trim() ? pageUrl.trim() : null;
  // Auto-generate name from reciter if not provided
  let pageName = name?.trim() ?? "";
  if (!pageName && reciterId) {
    const [reciter] = await db.select().from(recitersTable).where(eq(recitersTable.id, reciterId));
    pageName = reciter?.name ?? "";
  }
  if (!pageName) pageName = cleanPageUrl ?? "صفحة";
  const [page] = await db
    .insert(platformPagesTable)
    .values({ platformId, name: pageName, reciterId: reciterId ?? null, pageUrl: cleanPageUrl })
    .returning();
  res.status(201).json(page);
});

router.patch("/platforms/:platformId/pages/:id", async (req, res) => {
  const platformId = Number(req.params.platformId);
  const id = Number(req.params.id);
  const { name, reciterId, pageUrl } = req.body as { name?: string | null; reciterId?: number | null; pageUrl?: string | null };
  const cleanPageUrl = typeof pageUrl === "string" && pageUrl.trim() ? pageUrl.trim() : null;
  let pageName = typeof name === "string" ? name.trim() : "";
  if (!pageName && reciterId) {
    const [reciter] = await db.select().from(recitersTable).where(eq(recitersTable.id, reciterId));
    pageName = reciter?.name ?? "";
  }
  if (!pageName && cleanPageUrl) pageName = cleanPageUrl;
  const updateData: Record<string, unknown> = {};
  if (reciterId !== undefined) updateData.reciterId = reciterId ?? null;
  if (pageUrl !== undefined) updateData.pageUrl = cleanPageUrl;
  if (name !== undefined || reciterId !== undefined || pageUrl !== undefined) {
    if (pageName) updateData.name = pageName;
  }
  const [page] = await db
    .update(platformPagesTable)
    .set(updateData)
    .where(eq(platformPagesTable.id, id))
    .returning();
  if (!page) { res.status(404).json({ error: "Page not found" }); return; }
  res.json(page);
});

router.delete("/platforms/:platformId/pages/:id", async (req, res) => {
  const id = Number(req.params.id);
  await db.delete(platformPagesTable).where(eq(platformPagesTable.id, id));
  res.status(204).end();
});

// GET /platforms/:platformId/pages/:id/members
router.get("/platforms/:platformId/pages/:id/members", async (req, res) => {
  const id = Number(req.params.id);
  const rows = await db
    .select({ memberId: pageMembersTable.memberId })
    .from(pageMembersTable)
    .where(eq(pageMembersTable.pageId, id));
  res.json(rows.map((r) => r.memberId));
});

// PUT /platforms/:platformId/pages/:id/members
router.put("/platforms/:platformId/pages/:id/members", async (req, res) => {
  const id = Number(req.params.id);
  const { memberIds: rawMemberIds } = req.body as { memberIds: unknown };
  if (!Number.isInteger(id) || id <= 0 || !Array.isArray(rawMemberIds)) {
    res.status(400).json({ error: "memberIds must be an array" });
    return;
  }
  // بلا تكرار، وأعضاء موجودون فعلًا فقط؛ والاستبدال في معاملة واحدة كي لا تُفقد القائمة القديمة إن فشل الإدراج.
  const requested = [...new Set(rawMemberIds.map(Number).filter((value) => Number.isInteger(value) && value > 0))];
  const existing = requested.length === 0 ? [] : await db
    .select({ id: membersTable.id })
    .from(membersTable)
    .where(inArray(membersTable.id, requested));
  const memberIds = existing.map((row) => row.id);
  await db.transaction(async (tx) => {
    await tx.delete(pageMembersTable).where(eq(pageMembersTable.pageId, id));
    if (memberIds.length > 0) {
      await tx.insert(pageMembersTable).values(memberIds.map((memberId) => ({ pageId: id, memberId })));
    }
  });
  res.json(memberIds);
});

export default router;
