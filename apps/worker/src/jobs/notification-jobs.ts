import { randomUUID } from 'node:crypto';
import {
  challengeSubmissions,
  classEnrollments,
  dailyChallenges,
  db,
  deviceTokens,
  errorBooks,
  essayTasks,
  essays,
  notificationLogs,
  users,
} from '@betterwrite/db';
import { logger } from '@betterwrite/shared/logger';
import { and, eq, gte, lte } from 'drizzle-orm';

const notificationLogger = logger.child({ component: 'notification-jobs' });

interface ExpoPushMessage {
  to: string;
  title: string;
  body: string;
  sound?: 'default';
  data?: Record<string, string>;
}

async function sendExpoPush(
  messages: ExpoPushMessage[],
): Promise<{ sent: number; failed: number }> {
  const expoAccessToken = process.env.EXPO_ACCESS_TOKEN;
  if (!expoAccessToken || messages.length === 0) {
    return { sent: 0, failed: messages.length };
  }
  try {
    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${expoAccessToken}`,
      },
      body: JSON.stringify(messages),
    });
    if (!res.ok) {
      notificationLogger.error({ status: res.status }, 'Expo push request failed');
      return { sent: 0, failed: messages.length };
    }
    // Expo 返回数组，每项有 status；为简化统计，按请求成功计数。
    return { sent: messages.length, failed: 0 };
  } catch (err) {
    notificationLogger.error({ err }, 'Expo push request error');
    return { sent: 0, failed: messages.length };
  }
}

async function createNotification(
  userId: string,
  type: string,
  title: string,
  body: string,
  referenceId?: string,
): Promise<string> {
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.insert(notificationLogs).values({
    id,
    userId,
    type,
    title,
    body,
    referenceId,
    channel: 'in_app',
    status: 'sent',
    sentAt: now,
    createdAt: now,
  });
  return id;
}

async function wasNotifiedRecently(
  userId: string,
  type: string,
  referenceId: string | undefined,
  withinMinutes: number,
): Promise<boolean> {
  const cutoff = new Date(Date.now() - withinMinutes * 60_000).toISOString();
  const conditions = [
    eq(notificationLogs.userId, userId),
    eq(notificationLogs.type, type),
    gte(notificationLogs.createdAt, cutoff),
  ];
  if (referenceId) {
    conditions.push(eq(notificationLogs.referenceId, referenceId));
  }
  const existing = await db.query.notificationLogs.findFirst({
    where: and(...conditions),
  });
  return !!existing;
}

async function sendNotificationToUser(
  userId: string,
  type: string,
  title: string,
  body: string,
  referenceId?: string,
  options?: { dedupMinutes?: number },
): Promise<void> {
  if (options?.dedupMinutes) {
    const recently = await wasNotifiedRecently(userId, type, referenceId, options.dedupMinutes);
    if (recently) {
      notificationLogger.debug({ userId, type, referenceId }, 'Skipping duplicate notification');
      return;
    }
  }

  const notificationId = await createNotification(userId, type, title, body, referenceId);
  const tokens = await db.query.deviceTokens.findMany({
    where: eq(deviceTokens.userId, userId),
  });
  if (tokens.length === 0) return;

  const messages: ExpoPushMessage[] = tokens.map((t) => ({
    to: t.token,
    title,
    body,
    sound: 'default',
    data: { type, referenceId: referenceId ?? '', notificationId },
  }));

  const { sent, failed } = await sendExpoPush(messages);
  if (failed > 0) {
    await db
      .update(notificationLogs)
      .set({ status: 'failed', errorMessage: `push failed: ${failed}/${messages.length}` })
      .where(eq(notificationLogs.id, notificationId));
  }
  notificationLogger.info({ userId, type, sent, failed }, 'Notification sent');
}

async function notifyTaskDueReminder(
  task: typeof essayTasks.$inferSelect & { class: { teacherId: string | null } | null },
  minutesBefore: number,
): Promise<void> {
  if (!task.class) return;
  const enrollments = await db.query.classEnrollments.findMany({
    where: and(eq(classEnrollments.classId, task.classId), eq(classEnrollments.role, 'student')),
    with: { user: true },
  });
  for (const enrollment of enrollments) {
    const student = enrollment.user;
    if (!student) continue;
    const submitted = await db.query.essays.findFirst({
      where: and(eq(essays.taskId, task.id), eq(essays.studentId, student.id)),
    });
    if (submitted) continue;

    const timeLabel = minutesBefore >= 60 ? `${minutesBefore / 60} 小时` : `${minutesBefore} 分钟`;
    await sendNotificationToUser(
      student.id,
      'task_due',
      '任务即将截止',
      `「${task.title}」将在 ${timeLabel}后截止，请及时完成。`,
      task.id,
      { dedupMinutes: 12 * 60 },
    );
  }
}

async function notifyTaskOverdue(task: typeof essayTasks.$inferSelect): Promise<void> {
  const enrollments = await db.query.classEnrollments.findMany({
    where: and(eq(classEnrollments.classId, task.classId), eq(classEnrollments.role, 'student')),
    with: { user: true },
  });
  for (const enrollment of enrollments) {
    const student = enrollment.user;
    if (!student) continue;
    const submitted = await db.query.essays.findFirst({
      where: and(eq(essays.taskId, task.id), eq(essays.studentId, student.id)),
    });
    if (submitted) continue;
    await sendNotificationToUser(
      student.id,
      'task_overdue',
      '任务已逾期',
      `「${task.title}」已经截止，请尽快补交。`,
      task.id,
      { dedupMinutes: 24 * 60 },
    );
  }
}

export async function runNotificationScheduler(): Promise<void> {
  const now = new Date();
  const nowStr = now.toISOString();
  notificationLogger.info({ now: nowStr }, 'Running notification scheduler');

  try {
    // 1. 任务截止提醒（24 小时前 + 1 小时前）
    const oneHourWindowStart = new Date(now.getTime() + 55 * 60 * 1000).toISOString();
    const oneHourWindowEnd = new Date(now.getTime() + 65 * 60 * 1000).toISOString();
    const oneDayWindowStart = new Date(now.getTime() + 23 * 60 * 60 * 1000).toISOString();
    const oneDayWindowEnd = new Date(now.getTime() + 25 * 60 * 60 * 1000).toISOString();

    const [dueInOneHour, dueInOneDay] = await Promise.all([
      db.query.essayTasks.findMany({
        where: and(
          gte(essayTasks.dueDate, oneHourWindowStart),
          lte(essayTasks.dueDate, oneHourWindowEnd),
          eq(essayTasks.status, 'published'),
        ),
        with: { class: true },
      }),
      db.query.essayTasks.findMany({
        where: and(
          gte(essayTasks.dueDate, oneDayWindowStart),
          lte(essayTasks.dueDate, oneDayWindowEnd),
          eq(essayTasks.status, 'published'),
        ),
        with: { class: true },
      }),
    ]);

    for (const task of dueInOneHour) {
      await notifyTaskDueReminder(task, 60);
    }
    for (const task of dueInOneDay) {
      await notifyTaskDueReminder(task, 24 * 60);
    }

    // 2. 任务逾期提醒（截止后 5-15 分钟内触发一次）
    const overdueWindowStart = new Date(now.getTime() - 15 * 60 * 1000).toISOString();
    const overdueWindowEnd = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
    const overdueTasks = await db.query.essayTasks.findMany({
      where: and(
        gte(essayTasks.dueDate, overdueWindowStart),
        lte(essayTasks.dueDate, overdueWindowEnd),
        eq(essayTasks.status, 'published'),
      ),
    });
    for (const task of overdueTasks) {
      await notifyTaskOverdue(task);
    }

    // 3. 教师待批改提醒（每天早上 9 点触发一次，避免每 10 分钟重复打扰）
    const hour = now.getHours();
    if (hour === 9) {
      const pendingEssays = await db.query.essays.findMany({
        where: eq(essays.status, 'pending'),
        with: { task: { with: { class: true } } },
      });
      const teacherPendingMap = new Map<string, number>();
      for (const essay of pendingEssays) {
        const teacherId = essay.task?.class?.teacherId;
        if (!teacherId) continue;
        teacherPendingMap.set(teacherId, (teacherPendingMap.get(teacherId) ?? 0) + 1);
      }
      for (const [teacherId, count] of teacherPendingMap) {
        const recently = await wasNotifiedRecently(
          teacherId,
          'teacher_pending',
          undefined,
          20 * 60,
        );
        if (recently) continue;
        await sendNotificationToUser(
          teacherId,
          'teacher_pending',
          '有待批改作文',
          `您有 ${count} 篇学生作文待批改，请及时处理。`,
        );
      }
    }

    // 4. 错题复习提醒（每天 20 点提醒有 3 天以上未解决错题的学生）
    if (hour === 20) {
      const reviewCutoff = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();
      const staleErrors = await db.query.errorBooks.findMany({
        where: and(eq(errorBooks.status, 'unresolved'), lte(errorBooks.updatedAt, reviewCutoff)),
      });
      const studentErrorCount = new Map<string, number>();
      for (const error of staleErrors) {
        studentErrorCount.set(error.studentId, (studentErrorCount.get(error.studentId) ?? 0) + 1);
      }
      for (const [studentId, count] of studentErrorCount) {
        await sendNotificationToUser(
          studentId,
          'error_review',
          '错题该复习了',
          `你有 ${count} 条错题已经超过 3 天未巩固，去错题本复习一下吧。`,
          undefined,
          { dedupMinutes: 7 * 24 * 60 },
        );
      }
    }

    // 5. 每日挑战提醒（每天早上 8 点触发）
    if (hour === 8) {
      const todayStr = nowStr.slice(0, 10);
      const todayChallenge = await db.query.dailyChallenges.findFirst({
        where: and(eq(dailyChallenges.challengeDate, todayStr), eq(dailyChallenges.isActive, true)),
      });
      if (todayChallenge) {
        const students = await db.query.users.findMany({
          where: eq(users.role, 'student'),
        });
        for (const student of students) {
          const submitted = await db.query.challengeSubmissions.findFirst({
            where: and(
              eq(challengeSubmissions.challengeId, todayChallenge.id),
              eq(challengeSubmissions.studentId, student.id),
            ),
          });
          if (submitted) continue;
          await sendNotificationToUser(
            student.id,
            'daily_challenge',
            '每日写作挑战',
            `今天的挑战「${todayChallenge.title}」已发布，快来参加吧！`,
            todayChallenge.id,
            { dedupMinutes: 12 * 60 },
          );
        }
      }
    }
  } catch (err) {
    notificationLogger.error({ err }, 'Notification scheduler failed');
  }
}
