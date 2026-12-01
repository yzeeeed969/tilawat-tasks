import { pgTable, serial, text, integer, timestamp, pgEnum, boolean, index, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { membersTable } from "./members";
import { platformsTable } from "./platforms";
import { platformPagesTable } from "./platform-pages";
import { recitersTable } from "./reciters";
import { taskSeriesTable } from "./task-series";
import { taskCreationGroupsTable } from "./task-creation-groups";
import { taskGenerationBatchesTable } from "./task-generation-batches";

export const taskStatusEnum = pgEnum("task_status", ["pending", "in_progress", "completed"]);
export const taskRecurrenceEnum = pgEnum("task_recurrence", ["none", "daily", "weekly", "monthly", "custom_days"]);
export const taskPriorityEnum = pgEnum("task_priority", ["urgent", "normal", "low"]);

export const tasksTable = pgTable("tasks", {
  id: serial("id").primaryKey(),
  seriesId: integer("series_id").references(() => taskSeriesTable.id, { onDelete: "set null" }),
  creationGroupId: integer("creation_group_id").references(() => taskCreationGroupsTable.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  description: text("description"),
  platformId: integer("platform_id").notNull().references(() => platformsTable.id, { onDelete: "cascade" }),
  memberId: integer("member_id").notNull().references(() => membersTable.id, { onDelete: "cascade" }),
  reciterId: integer("reciter_id").references(() => recitersTable.id, { onDelete: "set null" }),
  status: taskStatusEnum("status").notNull().default("pending"),
  priority: taskPriorityEnum("priority").notNull().default("normal"),
  progress: integer("progress").notNull().default(0),
  startDate: timestamp("start_date"),
  endDate: timestamp("end_date"),
  dueDate: timestamp("due_date"),
  completedAt: timestamp("completed_at"),
  recurrence: taskRecurrenceEnum("recurrence").notNull().default("none"),
  recurrenceIntervalDays: integer("recurrence_interval_days"),
  recurrenceDurationDays: integer("recurrence_duration_days"),
  recurrenceDays: text("recurrence_days"),
  weeklyQuotaRequired: integer("weekly_quota_required"),
  weeklyQuotaPeriodStart: timestamp("weekly_quota_period_start"),
  weeklyQuotaPeriodEnd: timestamp("weekly_quota_period_end"),
  source: text("source").notNull().default("admin_created"),
  generationBatchId: integer("generation_batch_id").references(() => taskGenerationBatchesTable.id, { onDelete: "set null" }),
  lastRecurredAt: timestamp("last_recurred_at"),
  submissionUrl: text("submission_url"),
  assigneeNote: text("assignee_note"),
  pageId: integer("page_id").references(() => platformPagesTable.id, { onDelete: "set null" }),
  // رمز الصلاة الداخلي (fajr / maghrib / isha / jumuah) — للتخزين والمطابقة فقط، لا يظهر للمستخدم.
  // NULL للمهام القديمة وأي مهمة لم تُحدَّد لها صلاة.
  prayer: text("prayer"),
  // النيابة: عملية النيابة التي غيّرت قارئ هذه المهمة، والقارئ المجدول أصلًا قبلها.
  // NULL لكل مهمة لم تمسّها نيابة. لا مفتاح أجنبي هنا تفاديًا لاستيراد دائري مع جداول النيابة.
  substitutionId: integer("substitution_id"),
  originalReciterId: integer("original_reciter_id"),
  // نوع التصوير لمهام يوتيوب/فيسبوك: "affairs" (تصوير الشؤون) / "tv" (تصوير التلفزيون). NULL لغيرها وللمهام القديمة.
  // مراقبة يوتيوب: علامة *توثيق* توثّق affairs (أو NULL للتوافق)، وعلامة *TV* توثّق tv.
  filmingType: text("filming_type"),
  // مسجد الصلاة: "haram" / "nabawi" / NULL. يُملأ تلقائيًا من مسجد القارئ عند وجوده، ويُختار يدويًا
  // للمهام العامة بلا قارئ (مثل مهام قناة تلقرام العامة). ثابت عند النيابة (مسجد الصلاة لا الإمام).
  mosque: text("mosque"),
  // عمل آلي (الإصدار 95): ينشره النظام بنفسه ⇐ يُوثَّق آليًا، لا يُنسب لعضو، بلا تذكير ولا «متأخرة».
  // app_channel (قناة تطبيق تلاوات الحرمين) / sheikh_channel (قناة الشيخ الخاصة) / imam_app (تطبيق الشيخ). NULL = يدوية.
  automaticKind: text("automatic_kind"),
  // المهمة اليدوية التي تفرّع عنها هذا العمل الآلي (نشر التلاوة في تطبيق تلاوات الحرمين).
  originTaskId: integer("origin_task_id"),
  // الناشر المعتمد من تيليجرام (الإصدار 96): من ضغط «أنا نشرته» تُحسب له المهمة في التقارير والمكتب.
  // NULL ⇐ تبقى لصاحبها في الجدول.
  creditedMemberId: integer("credited_member_id"),
  deletedAt: timestamp("deleted_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("idx_tasks_series_id").on(table.seriesId),
  index("idx_tasks_creation_group_id").on(table.creationGroupId),
  uniqueIndex("uq_tasks_series_due_date").on(table.seriesId, table.dueDate),
]);

export const insertTaskSchema = createInsertSchema(tasksTable).omit({ id: true, createdAt: true });
export type InsertTask = z.infer<typeof insertTaskSchema>;
export type Task = typeof tasksTable.$inferSelect;
