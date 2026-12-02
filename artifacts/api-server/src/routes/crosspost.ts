import { Router, type Request, type Response, type NextFunction } from "express";
import { youtubePublishLog } from "../services/youtube-attribution";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { requireAdmin } from "../middlewares/auth";
import { ensureCrosspostSchema } from "../services/crosspost-schema";
import { setPageOverride, recoveryChatId, createPairCode, handlePrivateMessage, retryFailed, pendingTgRetries, requestTgRetry, bridgeHeartbeat, reciterTelegramHandles, checkTgVideo, ensureTgCrosspostSchema, performTgUpload, registerChannel, setTgCrosspostEnabled, tgCrosspostOverview, editTgFacebookVideo, handleTgCaptionEdit } from "../services/tg-crosspost";
import { imamAppsCheck, imamAppsOverview, setImamAppsEnabled, runImamAppsPublish } from "../services/imam-apps-publish";
import { fbPostsLog, pollFacebookPages } from "../services/fb-monitor";
import { fbFeedTest, broadcastChatsList, ackOutbox, redoFirstDay, setTrackChats, outboxLog, broadcastsOverview, buildDailyReport, uploadVideoRef, pageToken, rawVideoMetrics, renameTrack, startTracking, takeOutbox, testBroadcastViews } from "../services/tg-views";
import { broadcastCallback, newBroadcast, nextBroadcastItem, performBroadcastUpload } from "../services/tg-broadcast";
import { addManualLink, listManualLinks, removeManualLink, attachFacebookProofsToYoutubeTasks, checkMachineKey, claimUpload, crosspostOverview, listPendingVideos, machineKeyConfigured, performUpload, setCrosspostEnabled } from "../services/crosspost";

// ── جهاز التنزيل (الماك ميني): بمفتاح سري في ترويسة Authorization: Bearer <CROSSPOST_API_KEY> — لا جلسة ──
export const crosspostMachineRouter = Router();

function requireMachineKey(req: Request, res: Response, next: NextFunction) {
  if (!machineKeyConfigured()) {
    res.status(503).json({ ok: false, message: "المفتاح السري غير مضبوط على الخادم (CROSSPOST_API_KEY)" });
    return;
  }
  if (!checkMachineKey(req.headers.authorization)) {
    res.status(401).json({ ok: false, message: "Unauthorized" });
    return;
  }
  ensureCrosspostSchema().then(() => next(), next);
}

// الفيديوهات الجديدة غير المرفوعة.
crosspostMachineRouter.get("/crosspost/machine/pending", requireMachineKey, async (_req, res) => {
  try {
    res.json(await listPendingVideos());
    attachFacebookProofsToYoutubeTasks().catch(() => {}); // شاهد فيسبوك التكميلي لما وُثّق بعد الرفع
  } catch (err) {
    res.status(500).json({ ok: false, message: (err as Error).message });
  }
});

// رفع فيديو واحد: الجسم = ملف الفيديو (application/octet-stream)، و?videoId=… في الرابط.
crosspostMachineRouter.post("/crosspost/machine/upload", requireMachineKey, async (req, res) => {
  const videoId = String(req.query.videoId ?? "").trim();
  const claim = await claimUpload(videoId).catch((err) => ({ ok: false as const, status: 500, message: (err as Error).message }));
  if (!claim.ok) {
    req.resume(); // نتجاهل الملف المرسَل
    res.status(claim.status).json({ ok: false, videoId, message: claim.message });
    return;
  }
  const filePath = path.join(os.tmpdir(), `yt-fb-${videoId}-${Date.now()}.mp4`);
  try {
    await pipeline(req, fs.createWriteStream(filePath));
    const { size } = await fs.promises.stat(filePath);
    const result = await performUpload(claim, filePath, size);
    res.status(result.ok ? 200 : 502).json({ ...result, videoId, pageId: claim.pageId, pageName: claim.pageName, title: claim.title });
    if (result.ok) attachFacebookProofsToYoutubeTasks().catch(() => {});
  } catch (err) {
    const message = (err as Error).message;
    await performUpload(claim, filePath, 0).catch(() => {}); // يسجّل الإخفاق (ملف لم يكتمل)
    res.status(500).json({ ok: false, videoId, message });
  } finally {
    fs.promises.unlink(filePath).catch(() => {});
  }
});

// ── خدمة tg-bridge (مسار تيليجرام ← فيسبوك، الإصدار 76): نفس المفتاح السري CROSSPOST_API_KEY ──
function requireBridgeKey(req: Request, res: Response, next: NextFunction) {
  if (!machineKeyConfigured()) { res.status(503).json({ ok: false, message: "المفتاح السري غير مضبوط على الخادم (CROSSPOST_API_KEY)" }); return; }
  if (!checkMachineKey(req.headers.authorization)) { res.status(401).json({ ok: false, message: "Unauthorized" }); return; }
  ensureTgCrosspostSchema().then(() => next(), next);
}

// نبض العامل + قائمة قنوات المشايخ ليتحقق من وجود البوت فيها.
crosspostMachineRouter.post("/crosspost/tg/heartbeat", requireBridgeKey, async (_req, res) => {
  await bridgeHeartbeat();
  res.json({ ok: true, handles: await reciterTelegramHandles() });
});

// طلبات إعادة الرفع التي طلبها المدير (الإصدار 77).
crosspostMachineRouter.post("/crosspost/tg/retries", requireBridgeKey, async (_req, res) => {
  res.json({ ok: true, ...(await pendingTgRetries()) });
});
crosspostMachineRouter.post("/crosspost/tg/retry-failed", requireBridgeKey, async (req, res) => {
  await retryFailed(String(req.body?.chatId ?? ""), Number(req.body?.messageId), String(req.body?.reason ?? ""));
  res.json({ ok: true });
});
// رسالة خاصة للبوت (ربط محادثة الاسترجاع برمز).
crosspostMachineRouter.post("/crosspost/tg/private", requireBridgeKey, async (req, res) => {
  res.json(await handlePrivateMessage(String(req.body?.chatId ?? ""), String(req.body?.text ?? "")));
});

// نشر مقطع واحد في عدة صفحات (الإصدار 83): مقطع أُرسل للبوت في المحادثة المربوطة ← قائمة الصفحات للاختيار.
crosspostMachineRouter.post("/crosspost/tg/broadcast/new", requireBridgeKey, async (req, res) => {
  const b = req.body ?? {};
  const chatId = String(b.chatId ?? "").trim();
  if (!/^-?\d+$/.test(chatId) || !Number.isFinite(Number(b.messageId)) || typeof b.fileId !== "string") { res.status(400).json({ view: null }); return; }
  res.json({ view: await newBroadcast({ chatId, messageId: Number(b.messageId), fileId: b.fileId, caption: typeof b.caption === "string" ? b.caption : "",
    width: Number(b.width) || 0, height: Number(b.height) || 0, duration: Number(b.duration) || 0, fileSize: Number(b.fileSize) || 0,
    kind: b.kind === "photo" ? "photo" : "video", album: Boolean(b.album) }) });
});
crosspostMachineRouter.post("/crosspost/tg/broadcast/callback", requireBridgeKey, async (req, res) => {
  res.json(await broadcastCallback(String(req.body?.chatId ?? ""), String(req.body?.data ?? "")));
});
crosspostMachineRouter.post("/crosspost/tg/broadcast/next", requireBridgeKey, async (_req, res) => {
  res.json(await nextBroadcastItem());
});
crosspostMachineRouter.post("/crosspost/tg/broadcast/upload", requireBridgeKey, async (req, res) => {
  const itemId = Number(req.query.itemId);
  if (!Number.isFinite(itemId)) { req.resume(); res.status(400).json({ ok: false, message: "itemId مطلوب" }); return; }
  const filePath = path.join(os.tmpdir(), `tg-fb-b${itemId}-${Date.now()}.mp4`);
  try {
    await pipeline(req, fs.createWriteStream(filePath));
    const { size } = await fs.promises.stat(filePath);
    res.json(await performBroadcastUpload(itemId, filePath, size));
  } catch (err) {
    res.json(await performBroadcastUpload(itemId, filePath, 0).catch(() => ({ ok: false, done: false, message: (err as Error).message })));
  } finally {
    fs.promises.unlink(filePath).catch(() => {});
  }
});

// رسائل صادرة (تقارير المشاهدات اليومية…) يرسلها البوت «رفع فيسبوك» — الإصدار 86.
crosspostMachineRouter.post("/crosspost/tg/outbox", requireBridgeKey, async (_req, res) => {
  res.json(await takeOutbox());
});
crosspostMachineRouter.post("/crosspost/tg/outbox/ack", requireBridgeKey, async (req, res) => {
  res.json(await ackOutbox(Number(req.body?.id), Boolean(req.body?.ok), typeof req.body?.error === "string" ? req.body.error : null));
});

// البوت أُضيف لقناة/تغيّرت صلاحيته.
crosspostMachineRouter.post("/crosspost/tg/channel", requireBridgeKey, async (req, res) => {
  const chatId = String(req.body?.chatId ?? "").trim();
  if (!/^-?\d+$/.test(chatId)) { res.status(400).json({ ok: false, message: "chatId غير صالح" }); return; }
  await registerChannel({ chatId, title: req.body?.title ?? null, username: req.body?.username ?? null, botStatus: req.body?.botStatus ?? null });
  res.json({ ok: true });
});

// فيديو جديد في قناة: هل يُرفع؟
// عُدّل نص منشور فيديو في القناة ⇐ تعديل فيسبوك وتويتر (الإصدار 100).
crosspostMachineRouter.post("/crosspost/tg/edited", requireBridgeKey, async (req, res) => {
  const b = req.body ?? {};
  const chatId = String(b.chatId ?? "").trim();
  const messageId = Number(b.messageId);
  if (!/^-?\d+$/.test(chatId) || !Number.isFinite(messageId)) { res.status(400).json({ lines: [] }); return; }
  try {
    res.json({ recoveryChatId: await recoveryChatId().catch(() => null), ...(await handleTgCaptionEdit({ chatId, messageId, caption: typeof b.caption === "string" ? b.caption : "" })) });
  } catch (err) {
    res.status(500).json({ lines: [], error: (err as Error).message });
  }
});
crosspostMachineRouter.post("/crosspost/tg/check", requireBridgeKey, async (req, res) => {
  const b = req.body ?? {};
  const chatId = String(b.chatId ?? "").trim();
  const messageId = Number(b.messageId);
  if (!/^-?\d+$/.test(chatId) || !Number.isFinite(messageId)) { res.status(400).json({ upload: false, reason: "chatId/messageId غير صالح" }); return; }
  try {
    res.json({ recoveryChatId: await recoveryChatId().catch(() => null), ...(await checkTgVideo({
      chatId, messageId, username: typeof b.username === "string" ? b.username : null, chatTitle: typeof b.chatTitle === "string" ? b.chatTitle : null,
      caption: typeof b.caption === "string" ? b.caption : "", fileId: typeof b.fileId === "string" ? b.fileId : null, width: Number(b.width) || 0, height: Number(b.height) || 0, duration: Number(b.duration) || 0, fileSize: Number(b.fileSize) || 0,
    })) });
  } catch (err) {
    res.status(500).json({ upload: false, reason: (err as Error).message });
  }
});

// الملف نفسه: الجسم = ملف الفيديو، و?uploadId=… من رد check.
crosspostMachineRouter.post("/crosspost/tg/upload", requireBridgeKey, async (req, res) => {
  const uploadId = Number(req.query.uploadId);
  if (!Number.isFinite(uploadId)) { req.resume(); res.status(400).json({ ok: false, message: "uploadId مطلوب" }); return; }
  const filePath = path.join(os.tmpdir(), `tg-fb-${uploadId}-${Date.now()}.mp4`);
  try {
    await pipeline(req, fs.createWriteStream(filePath));
    const { size } = await fs.promises.stat(filePath);
    const result = await performTgUpload(uploadId, filePath, size);
    res.status(result.ok ? 200 : 502).json(result);
  } catch (err) {
    await performTgUpload(uploadId, filePath, 0).catch(() => {});
    res.status(500).json({ ok: false, message: (err as Error).message });
  } finally {
    fs.promises.unlink(filePath).catch(() => {});
  }
});

// ── المدير: لوحة المتابعة ومفتاح التشغيل ─────────────────────────────────────────────────────────
const router = Router();
router.use("/crosspost", requireAdmin, (_req, _res, next) => { ensureCrosspostSchema().then(() => next(), next); });

router.get("/crosspost/overview", async (_req, res) => {
  res.json(await crosspostOverview());
});

// الربط اليدوي قناة ← صفحة (الإصدار 64): للقنوات العامة التي لا قارئ لها.
router.get("/crosspost/manual-links", async (_req, res) => {
  res.json(await listManualLinks());
});
router.post("/crosspost/manual-links", async (req, res) => {
  const channel = String(req.body?.channel ?? "").trim();
  const fbPageId = String(req.body?.fbPageId ?? "").trim();
  if (!channel || !/^\d+$/.test(fbPageId)) {
    res.status(400).json({ message: "اكتب رابط القناة واختر صفحة فيسبوك" });
    return;
  }
  try {
    res.json(await addManualLink(channel, fbPageId));
  } catch (err) {
    res.status(400).json({ message: (err as Error).message });
  }
});
router.delete("/crosspost/manual-links/:channelId", async (req, res) => {
  await removeManualLink(String(req.params.channelId));
  res.json({ ok: true });
});

// مسار تيليجرام ← فيسبوك (الإصدار 76).
router.get("/crosspost/tg/overview", async (_req, res) => {
  res.json(await tgCrosspostOverview());
});
router.post("/crosspost/tg/page-override", async (req, res) => {
  res.json(await setPageOverride(Number(req.body?.reciterId), String(req.body?.fbPageId ?? "")));
});
router.post("/crosspost/tg/pair", async (req, res) => {
  res.json(await createPairCode(req.body?.kind === "broadcast" ? "broadcast" : "recovery"));
});
router.post("/crosspost/tg/fb-edit", async (req, res) => {
  const r = await editTgFacebookVideo(Number(req.body?.uploadId), String(req.body?.text ?? "")).catch((e) => ({ ok: false, message: (e as Error).message }));
  res.status(r.ok ? 200 : 400).json(r);
});
router.post("/crosspost/tg/retry/:id", async (req, res) => {
  res.json(await requestTgRetry(Number(req.params.id)));
});
// متابعة المشاهدات (الإصدار 86).
// مراقبة فيسبوك — سجل النشر (الإصدار 90).
// نشر صلوات اليوم في تطبيقات الأئمة (الإصدار 91).
router.get("/crosspost/imam-apps", async (_req, res) => { res.json(await imamAppsOverview()); });
router.get("/crosspost/imam-apps/check", async (_req, res) => { res.json(await imamAppsCheck()); });
router.post("/crosspost/imam-apps/enabled", async (req, res) => { res.json(await setImamAppsEnabled(Boolean(req.body?.enabled))); });
router.post("/crosspost/imam-apps/run", async (_req, res) => { res.json(await runImamAppsPublish()); });
router.get("/crosspost/yt-log", async (req, res) => {
  res.json(await youtubePublishLog(Number(req.query.days) || 7));
});
router.get("/crosspost/fb-log", async (req, res) => {
  res.json(await fbPostsLog({ source: typeof req.query.source === "string" && req.query.source ? req.query.source : undefined, unmatched: req.query.unmatched === "1", days: Number(req.query.days) || 7 }));
});
router.post("/crosspost/fb-poll-now", async (req, res) => {
  res.json(await pollFacebookPages({ backfillDays: Number(req.body?.backfillDays) || undefined }));
});
router.get("/crosspost/fb-feed-test", async (req, res) => {
  res.json(await fbFeedTest(Math.min(25, Number(req.query.limit) || 5)));
});
router.get("/crosspost/tg/broadcast-chats", async (_req, res) => {
  res.json(await broadcastChatsList());
});
router.get("/crosspost/tg/outbox-log", async (_req, res) => {
  res.json(await outboxLog());
});
router.get("/crosspost/tg/broadcasts", async (_req, res) => {
  res.json(await broadcastsOverview());
});
router.get("/crosspost/tg/broadcasts/:id/views-test", async (req, res) => {
  res.json(await testBroadcastViews(Number(req.params.id)));
});
router.get("/crosspost/tg/uploads/:id/views-test", async (req, res) => {
  const row = await uploadVideoRef(Number(req.params.id));
  if (!row) { res.status(404).json({ message: "لا يوجد فيديو منشور بهذا الرقم" }); return; }
  const token = await pageToken(String(row.fb_page_id));
  res.json({ videoId: row.fb_video_id, metrics: token ? await rawVideoMetrics(String(row.fb_video_id), token) : "لا رمز" });
});
router.post("/crosspost/tg/track", async (req, res) => {
  res.json(await startTracking(Number(req.body?.broadcastId), null, typeof req.body?.name === "string" ? req.body.name : null));
});
router.post("/crosspost/tg/track/:id/rename", async (req, res) => {
  res.json(await renameTrack(Number(req.params.id), String(req.body?.name ?? "")));
});
router.post("/crosspost/tg/track/:id/chats", async (req, res) => {
  res.json(await setTrackChats(Number(req.params.id), Array.isArray(req.body?.chatIds) ? req.body.chatIds : []));
});
router.post("/crosspost/tg/track/:id/redo-day1", async (req, res) => {
  res.json(await redoFirstDay(Number(req.params.id)));
});
router.get("/crosspost/tg/track/:id/preview", async (req, res) => {
  res.json(await buildDailyReport(Number(req.params.id), false));
});
router.patch("/crosspost/tg/settings", async (req, res) => {
  if (typeof req.body?.enabled !== "boolean") { res.status(400).json({ ok: false, message: "enabled مطلوب (true/false)" }); return; }
  res.json(await setTgCrosspostEnabled(req.body.enabled));
});

router.patch("/crosspost/settings", async (req, res) => {
  if (typeof req.body?.enabled !== "boolean") {
    res.status(400).json({ ok: false, message: "enabled مطلوب (true/false)" });
    return;
  }
  const result = await setCrosspostEnabled(req.body.enabled);
  res.status(result.ok ? 200 : 502).json(result);
});

export default router;
