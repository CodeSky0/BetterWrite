import { randomUUID } from 'node:crypto';
import {
  achievements,
  competitionSubmissions,
  competitionVotes,
  competitions,
  db,
} from '@betterwrite/db';
import {
  AchievementTier,
  CompetitionStatus,
  CompetitionSubmissionStatus,
  UserRole,
  countWords,
  getScoreTierByStage,
} from '@betterwrite/shared';
import type {
  CompetitionLeaderboard,
  CompetitionLeaderboardEntry,
  CompetitionStatusValue,
  EducationStageValue,
} from '@betterwrite/shared';
import { logger } from '@betterwrite/shared/logger';
import { zValidator } from '@hono/zod-validator';
import { type SQL, and, count, desc, eq, not, or } from 'drizzle-orm';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { memoizeAsync } from './cache';
import { authMiddleware, requireRole } from './middleware';
import type { AuthVariables } from './middleware';
import { rateLimit } from './rate-limiter';

const competitionLogger = logger.child({ component: 'competition-routes' });

const studentApp = new Hono<{ Variables: AuthVariables }>();
const teacherApp = new Hono<{ Variables: AuthVariables }>();

function nowIso(): string {
  return new Date().toISOString();
}

function getCompetitionPhase(
  competition: typeof competitions.$inferSelect,
): CompetitionStatusValue {
  const now = Date.now();
  const start = new Date(competition.startTime).getTime();
  const end = new Date(competition.endTime).getTime();
  const votingStart = new Date(competition.votingStartTime).getTime();
  const votingEnd = new Date(competition.votingEndTime).getTime();

  if (competition.status === CompetitionStatus.CLOSED) return CompetitionStatus.CLOSED;
  if (competition.status === CompetitionStatus.DRAFT) return CompetitionStatus.DRAFT;
  if (now >= votingStart && now <= votingEnd) return CompetitionStatus.VOTING;
  if (now >= start && now <= end) return CompetitionStatus.PUBLISHED;
  return competition.status as CompetitionStatusValue;
}

async function canAccessCompetition(
  user: AuthVariables['user'],
  competition: typeof competitions.$inferSelect,
): Promise<boolean> {
  if (competition.isPublic) return true;
  if (competition.schoolId && user.schoolId === competition.schoolId) return true;
  if (
    user.role === UserRole.TEACHER ||
    user.role === UserRole.SCHOOL_ADMIN ||
    user.role === UserRole.SUPER_ADMIN
  ) {
    if (user.role === UserRole.SUPER_ADMIN) return true;
    if (user.role === UserRole.SCHOOL_ADMIN) return competition.schoolId === user.schoolId;
    return competition.createdBy === user.id;
  }
  return false;
}

const competitionListQuerySchema = z.object({
  status: z.enum(['draft', 'published', 'voting', 'closed']).optional(),
  stage: z.enum(['junior', 'senior']).optional(),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(50).default(10),
});

// ========== 学生端 ==========

studentApp.get(
  '/',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator('query', competitionListQuerySchema),
  async (c) => {
    const user = c.get('user');
    const { status, stage, page, pageSize } = c.req.valid('query');
    competitionLogger.info({ userId: user.id }, '[API /competitions]');

    const offset = (page - 1) * pageSize;
    const accessConditions: (SQL<unknown> | undefined)[] = [eq(competitions.isPublic, true)];
    if (user.schoolId) {
      accessConditions.push(eq(competitions.schoolId, user.schoolId));
    }
    const conditions: (SQL<unknown> | undefined)[] = [
      or(...accessConditions.filter(Boolean)),
      not(eq(competitions.status, CompetitionStatus.DRAFT)),
    ];
    if (status) conditions.push(eq(competitions.status, status));
    if (stage) conditions.push(eq(competitions.stage, stage));

    const whereClause = and(...conditions.filter(Boolean));

    const [list, totalRes] = await Promise.all([
      db.query.competitions.findMany({
        where: whereClause,
        orderBy: desc(competitions.startTime),
        limit: pageSize,
        offset,
      }),
      db.select({ count: count() }).from(competitions).where(whereClause),
    ]);

    const data = await Promise.all(
      list.map(async (item) => {
        const submissionCount = await db
          .select({ count: count() })
          .from(competitionSubmissions)
          .where(eq(competitionSubmissions.competitionId, item.id));
        const currentSubmission = await db.query.competitionSubmissions.findFirst({
          where: and(
            eq(competitionSubmissions.competitionId, item.id),
            eq(competitionSubmissions.studentId, user.id),
          ),
        });
        return {
          ...item,
          submissionCount: submissionCount[0]?.count ?? 0,
          currentUserSubmission: currentSubmission
            ? {
                id: currentSubmission.id,
                competitionId: currentSubmission.competitionId,
                studentId: currentSubmission.studentId,
                title: currentSubmission.title,
                content: currentSubmission.content,
                wordCount: currentSubmission.wordCount,
                score: currentSubmission.score,
                scoreTier: currentSubmission.scoreTier,
                votes: currentSubmission.votes,
                rank: currentSubmission.rank,
                status: currentSubmission.status,
                submittedAt: currentSubmission.submittedAt,
              }
            : null,
        };
      }),
    );

    return c.json({
      success: true,
      data: {
        list: data,
        total: totalRes[0]?.count ?? 0,
        page,
        pageSize,
      },
    });
  },
);

studentApp.get(
  '/:id',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    competitionLogger.info({ userId: user.id, competitionId: id }, '[API /competitions/:id]');

    const competition = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!competition) throw new HTTPException(404, { message: '竞赛不存在' });
    if (!(await canAccessCompetition(user, competition))) {
      throw new HTTPException(403, { message: '无权访问该竞赛' });
    }

    const submissionCount = await db
      .select({ count: count() })
      .from(competitionSubmissions)
      .where(eq(competitionSubmissions.competitionId, id));
    const currentSubmission = await db.query.competitionSubmissions.findFirst({
      where: and(
        eq(competitionSubmissions.competitionId, id),
        eq(competitionSubmissions.studentId, user.id),
      ),
    });

    return c.json({
      success: true,
      data: {
        ...competition,
        phase: getCompetitionPhase(competition),
        submissionCount: submissionCount[0]?.count ?? 0,
        currentUserSubmission: currentSubmission
          ? {
              id: currentSubmission.id,
              competitionId: currentSubmission.competitionId,
              studentId: currentSubmission.studentId,
              title: currentSubmission.title,
              content: currentSubmission.content,
              wordCount: currentSubmission.wordCount,
              score: currentSubmission.score,
              scoreTier: currentSubmission.scoreTier,
              votes: currentSubmission.votes,
              rank: currentSubmission.rank,
              status: currentSubmission.status,
              submittedAt: currentSubmission.submittedAt,
            }
          : null,
      },
    });
  },
);

const submitSchema = z.object({
  title: z.string().min(1).max(200),
  content: z.string().min(1).max(5000),
});

studentApp.post(
  '/:id/submit',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator('json', submitSchema),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const { title, content } = c.req.valid('json');
    competitionLogger.info(
      { userId: user.id, competitionId: id },
      '[API /competitions/:id/submit]',
    );

    const competition = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!competition) throw new HTTPException(404, { message: '竞赛不存在' });
    if (!(await canAccessCompetition(user, competition))) {
      throw new HTTPException(403, { message: '无权访问该竞赛' });
    }

    const phase = getCompetitionPhase(competition);
    if (phase !== CompetitionStatus.PUBLISHED) {
      throw new HTTPException(400, { message: '当前不在提交阶段' });
    }

    if (competition.maxParticipants) {
      const [{ count: currentCount }] = await db
        .select({ count: count() })
        .from(competitionSubmissions)
        .where(eq(competitionSubmissions.competitionId, id));
      if ((currentCount ?? 0) >= competition.maxParticipants) {
        throw new HTTPException(400, { message: '参赛人数已满' });
      }
    }

    const wordCount = countWords(content);
    if (competition.wordLimitMin && wordCount < competition.wordLimitMin) {
      throw new HTTPException(400, {
        message: `字数不足，最少 ${competition.wordLimitMin} 词`,
      });
    }
    if (competition.wordLimitMax && wordCount > competition.wordLimitMax) {
      throw new HTTPException(400, {
        message: `字数超限，最多 ${competition.wordLimitMax} 词`,
      });
    }

    const now = nowIso();
    const existing = await db.query.competitionSubmissions.findFirst({
      where: and(
        eq(competitionSubmissions.competitionId, id),
        eq(competitionSubmissions.studentId, user.id),
      ),
    });

    if (existing) {
      const [record] = await db
        .update(competitionSubmissions)
        .set({
          title,
          content,
          wordCount,
          status: CompetitionSubmissionStatus.SUBMITTED,
          submittedAt: now,
          updatedAt: now,
        })
        .where(eq(competitionSubmissions.id, existing.id))
        .returning();
      return c.json({ success: true, data: record });
    }

    const [record] = await db
      .insert(competitionSubmissions)
      .values({
        id: randomUUID(),
        competitionId: id,
        studentId: user.id,
        title,
        content,
        wordCount,
        votes: 0,
        status: CompetitionSubmissionStatus.SUBMITTED,
        submittedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return c.json({ success: true, data: record });
  },
);

const voteSchema = z.object({
  submissionId: z.string().uuid(),
});

studentApp.post(
  '/:id/vote',
  rateLimit(20, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator('json', voteSchema),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const { submissionId } = c.req.valid('json');
    competitionLogger.info({ userId: user.id, competitionId: id }, '[API /competitions/:id/vote]');

    const competition = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!competition) throw new HTTPException(404, { message: '竞赛不存在' });

    const phase = getCompetitionPhase(competition);
    if (phase !== CompetitionStatus.VOTING) {
      throw new HTTPException(400, { message: '当前不在投票阶段' });
    }

    const submission = await db.query.competitionSubmissions.findFirst({
      where: and(
        eq(competitionSubmissions.id, submissionId),
        eq(competitionSubmissions.competitionId, id),
      ),
    });
    if (!submission) throw new HTTPException(404, { message: '参赛作品不存在' });
    if (submission.studentId === user.id) {
      throw new HTTPException(400, { message: '不能给自己投票' });
    }

    const existingVote = await db.query.competitionVotes.findFirst({
      where: and(
        eq(competitionVotes.submissionId, submissionId),
        eq(competitionVotes.voterId, user.id),
      ),
    });
    if (existingVote) {
      throw new HTTPException(409, { message: '已经投过票了' });
    }

    const now = nowIso();
    await db.insert(competitionVotes).values({
      id: randomUUID(),
      submissionId,
      voterId: user.id,
      createdAt: now,
    });
    await db
      .update(competitionSubmissions)
      .set({ votes: submission.votes + 1 })
      .where(eq(competitionSubmissions.id, submissionId));

    return c.json({ success: true, data: { votes: submission.votes + 1 } });
  },
);

async function buildLeaderboard(competitionId: string): Promise<CompetitionLeaderboard> {
  const competition = await db.query.competitions.findFirst({
    where: eq(competitions.id, competitionId),
  });
  if (!competition) throw new HTTPException(404, { message: '竞赛不存在' });

  const submissions = await db.query.competitionSubmissions.findMany({
    where: and(
      eq(competitionSubmissions.competitionId, competitionId),
      eq(competitionSubmissions.status, CompetitionSubmissionStatus.APPROVED),
    ),
    with: { student: true },
    orderBy: [desc(competitionSubmissions.score), desc(competitionSubmissions.votes)],
    limit: 100,
  });

  const entries: CompetitionLeaderboardEntry[] = submissions.map((s, index) => ({
    rank: index + 1,
    submissionId: s.id,
    studentId: s.studentId,
    studentName: s.student?.name ?? '匿名',
    title: s.title,
    score: s.score,
    votes: s.votes,
    wordCount: s.wordCount,
  }));

  return {
    competitionId,
    title: competition.title,
    entries,
    generatedAt: nowIso(),
  };
}

studentApp.get(
  '/:id/leaderboard',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    competitionLogger.info(
      { userId: user.id, competitionId: id },
      '[API /competitions/:id/leaderboard]',
    );

    const competition = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!competition) throw new HTTPException(404, { message: '竞赛不存在' });
    if (!(await canAccessCompetition(user, competition))) {
      throw new HTTPException(403, { message: '无权访问该竞赛' });
    }

    const leaderboard = await memoizeAsync(`competition:leaderboard:${id}`, 60_000, () =>
      buildLeaderboard(id),
    );
    return c.json({ success: true, data: leaderboard });
  },
);

// ========== 教师/管理员端 ==========

const teacherListQuerySchema = z.object({
  status: z.enum(['draft', 'published', 'voting', 'closed']).optional(),
  stage: z.enum(['junior', 'senior']).optional(),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(50).default(10),
});

teacherApp.get(
  '/',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('query', teacherListQuerySchema),
  async (c) => {
    const user = c.get('user');
    const { status, stage, page, pageSize } = c.req.valid('query');
    competitionLogger.info({ userId: user.id }, '[API /teacher/competitions]');

    const offset = (page - 1) * pageSize;
    const conditions: (SQL<unknown> | undefined)[] = [];

    if (user.role === UserRole.TEACHER) {
      conditions.push(eq(competitions.createdBy, user.id));
    } else if (user.role === UserRole.SCHOOL_ADMIN && user.schoolId) {
      conditions.push(
        or(eq(competitions.schoolId, user.schoolId), eq(competitions.createdBy, user.id)),
      );
    }
    // SUPER_ADMIN 可查看全部

    if (status) conditions.push(eq(competitions.status, status));
    if (stage) conditions.push(eq(competitions.stage, stage));

    const whereClause = conditions.length > 0 ? and(...conditions.filter(Boolean)) : undefined;

    const [list, totalRes] = await Promise.all([
      db.query.competitions.findMany({
        where: whereClause,
        orderBy: desc(competitions.createdAt),
        limit: pageSize,
        offset,
      }),
      db.select({ count: count() }).from(competitions).where(whereClause),
    ]);

    return c.json({
      success: true,
      data: {
        list,
        total: totalRes[0]?.count ?? 0,
        page,
        pageSize,
      },
    });
  },
);

const createCompetitionSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  coverImageUrl: z.string().url().optional(),
  stage: z.enum(['junior', 'senior']),
  topicType: z.string().min(1),
  topicCategory: z.string().optional(),
  requirements: z.string().min(1).max(5000),
  wordLimitMin: z.number().int().min(0).default(80),
  wordLimitMax: z.number().int().min(1).default(125),
  startTime: z.string().datetime(),
  endTime: z.string().datetime(),
  votingStartTime: z.string().datetime(),
  votingEndTime: z.string().datetime(),
  isPublic: z.boolean().default(false),
  minParticipants: z.number().int().min(1).optional(),
  maxParticipants: z.number().int().min(1).optional(),
});

teacherApp.post(
  '/',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', createCompetitionSchema),
  async (c) => {
    const user = c.get('user');
    const data = c.req.valid('json');
    competitionLogger.info({ userId: user.id }, '[API /teacher/competitions POST]');

    if (new Date(data.startTime) >= new Date(data.endTime)) {
      throw new HTTPException(400, { message: '结束时间必须晚于开始时间' });
    }
    if (new Date(data.votingStartTime) >= new Date(data.votingEndTime)) {
      throw new HTTPException(400, { message: '投票结束时间必须晚于投票开始时间' });
    }
    if (new Date(data.votingStartTime) < new Date(data.endTime)) {
      throw new HTTPException(400, { message: '投票开始时间不能早于作品提交结束时间' });
    }

    const now = nowIso();
    const [record] = await db
      .insert(competitions)
      .values({
        id: randomUUID(),
        ...data,
        description: data.description ?? null,
        coverImageUrl: data.coverImageUrl ?? null,
        topicCategory: data.topicCategory ?? null,
        minParticipants: data.minParticipants ?? 1,
        maxParticipants: data.maxParticipants ?? null,
        schoolId: user.role === UserRole.SCHOOL_ADMIN ? user.schoolId : null,
        status: CompetitionStatus.DRAFT,
        createdBy: user.id,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return c.json({ success: true, data: record });
  },
);

teacherApp.get(
  '/:id',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    competitionLogger.info(
      { userId: user.id, competitionId: id },
      '[API /teacher/competitions/:id]',
    );

    const competition = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!competition) throw new HTTPException(404, { message: '竞赛不存在' });
    if (competition.createdBy !== user.id && user.role === UserRole.TEACHER) {
      throw new HTTPException(403, { message: '无权访问该竞赛' });
    }
    if (
      user.role === UserRole.SCHOOL_ADMIN &&
      user.schoolId &&
      competition.schoolId &&
      competition.schoolId !== user.schoolId
    ) {
      throw new HTTPException(403, { message: '无权访问该竞赛' });
    }

    const submissionCount = await db
      .select({ count: count() })
      .from(competitionSubmissions)
      .where(eq(competitionSubmissions.competitionId, id));

    return c.json({
      success: true,
      data: {
        ...competition,
        phase: getCompetitionPhase(competition),
        submissionCount: submissionCount[0]?.count ?? 0,
      },
    });
  },
);

teacherApp.put(
  '/:id',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', createCompetitionSchema.partial()),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const data = c.req.valid('json');
    competitionLogger.info(
      { userId: user.id, competitionId: id },
      '[API /teacher/competitions/:id PUT]',
    );

    const existing = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!existing) throw new HTTPException(404, { message: '竞赛不存在' });
    if (existing.createdBy !== user.id && user.role === UserRole.TEACHER) {
      throw new HTTPException(403, { message: '无权修改该竞赛' });
    }
    if (existing.status === CompetitionStatus.CLOSED) {
      throw new HTTPException(400, { message: '已结束的竞赛不能修改' });
    }

    const now = nowIso();
    const [record] = await db
      .update(competitions)
      .set({
        ...(data.title !== undefined && { title: data.title }),
        ...(data.description !== undefined && { description: data.description }),
        ...(data.coverImageUrl !== undefined && { coverImageUrl: data.coverImageUrl }),
        ...(data.stage !== undefined && { stage: data.stage }),
        ...(data.topicType !== undefined && { topicType: data.topicType }),
        ...(data.topicCategory !== undefined && { topicCategory: data.topicCategory }),
        ...(data.requirements !== undefined && { requirements: data.requirements }),
        ...(data.wordLimitMin !== undefined && { wordLimitMin: data.wordLimitMin }),
        ...(data.wordLimitMax !== undefined && { wordLimitMax: data.wordLimitMax }),
        ...(data.startTime !== undefined && { startTime: data.startTime }),
        ...(data.endTime !== undefined && { endTime: data.endTime }),
        ...(data.votingStartTime !== undefined && { votingStartTime: data.votingStartTime }),
        ...(data.votingEndTime !== undefined && { votingEndTime: data.votingEndTime }),
        ...(data.isPublic !== undefined && { isPublic: data.isPublic }),
        ...(data.minParticipants !== undefined && { minParticipants: data.minParticipants }),
        ...(data.maxParticipants !== undefined && { maxParticipants: data.maxParticipants }),
        updatedAt: now,
      })
      .where(eq(competitions.id, id))
      .returning();

    return c.json({ success: true, data: record });
  },
);

teacherApp.delete(
  '/:id',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    competitionLogger.info(
      { userId: user.id, competitionId: id },
      '[API /teacher/competitions/:id DELETE]',
    );

    const existing = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!existing) throw new HTTPException(404, { message: '竞赛不存在' });
    if (existing.createdBy !== user.id && user.role === UserRole.TEACHER) {
      throw new HTTPException(403, { message: '无权删除该竞赛' });
    }

    await db.delete(competitions).where(eq(competitions.id, id));
    return c.json({ success: true });
  },
);

teacherApp.post(
  '/:id/publish',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    competitionLogger.info(
      { userId: user.id, competitionId: id },
      '[API /teacher/competitions/:id/publish]',
    );

    const existing = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!existing) throw new HTTPException(404, { message: '竞赛不存在' });
    if (existing.createdBy !== user.id && user.role === UserRole.TEACHER) {
      throw new HTTPException(403, { message: '无权操作该竞赛' });
    }
    if (existing.status !== CompetitionStatus.DRAFT) {
      throw new HTTPException(400, { message: '只能发布草稿状态的竞赛' });
    }

    const [record] = await db
      .update(competitions)
      .set({ status: CompetitionStatus.PUBLISHED, updatedAt: nowIso() })
      .where(eq(competitions.id, id))
      .returning();
    return c.json({ success: true, data: record });
  },
);

teacherApp.post(
  '/:id/start-voting',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    competitionLogger.info(
      { userId: user.id, competitionId: id },
      '[API /teacher/competitions/:id/start-voting]',
    );

    const existing = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!existing) throw new HTTPException(404, { message: '竞赛不存在' });
    if (existing.createdBy !== user.id && user.role === UserRole.TEACHER) {
      throw new HTTPException(403, { message: '无权操作该竞赛' });
    }
    if (existing.status !== CompetitionStatus.PUBLISHED) {
      throw new HTTPException(400, { message: '只能从开始中的竞赛进入投票阶段' });
    }

    // 自动通过所有已提交作品
    await db
      .update(competitionSubmissions)
      .set({ status: CompetitionSubmissionStatus.APPROVED })
      .where(
        and(
          eq(competitionSubmissions.competitionId, id),
          eq(competitionSubmissions.status, CompetitionSubmissionStatus.SUBMITTED),
        ),
      );

    const [record] = await db
      .update(competitions)
      .set({ status: CompetitionStatus.VOTING, updatedAt: nowIso() })
      .where(eq(competitions.id, id))
      .returning();
    return c.json({ success: true, data: record });
  },
);

teacherApp.post(
  '/:id/close',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    competitionLogger.info(
      { userId: user.id, competitionId: id },
      '[API /teacher/competitions/:id/close]',
    );

    const existing = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!existing) throw new HTTPException(404, { message: '竞赛不存在' });
    if (existing.createdBy !== user.id && user.role === UserRole.TEACHER) {
      throw new HTTPException(403, { message: '无权操作该竞赛' });
    }
    if (existing.status !== CompetitionStatus.VOTING) {
      throw new HTTPException(400, { message: '只能从投票中的竞赛进入结束阶段' });
    }

    // 计算排名：按分数降序，同分按票数降序
    const submissions = await db.query.competitionSubmissions.findMany({
      where: and(
        eq(competitionSubmissions.competitionId, id),
        eq(competitionSubmissions.status, CompetitionSubmissionStatus.APPROVED),
      ),
      orderBy: [desc(competitionSubmissions.score), desc(competitionSubmissions.votes)],
    });

    let currentRank = 0;
    let lastScore: number | null = null;
    let lastVotes = 0;
    for (let i = 0; i < submissions.length; i++) {
      const s = submissions[i];
      if (s.score !== lastScore || s.votes !== lastVotes) {
        currentRank = i + 1;
        lastScore = s.score;
        lastVotes = s.votes;
      }
      await db
        .update(competitionSubmissions)
        .set({ rank: currentRank })
        .where(eq(competitionSubmissions.id, s.id));
    }

    // 给前三名颁发成就
    const topSubmissions = submissions.slice(0, 3);
    const now = nowIso();
    for (let i = 0; i < topSubmissions.length; i++) {
      const s = topSubmissions[i];
      const tier =
        i === 0 ? AchievementTier.GOLD : i === 1 ? AchievementTier.SILVER : AchievementTier.BRONZE;
      const title = i === 0 ? '竞赛冠军' : i === 1 ? '竞赛亚军' : '竞赛季军';
      try {
        await db.insert(achievements).values({
          id: randomUUID(),
          studentId: s.studentId,
          code: `competition_winner_${tier}`,
          tier,
          title,
          description: `在「${existing.title}」中获得第 ${i + 1} 名`,
          icon: '🏆',
          earnedAt: now,
          createdAt: now,
        });
      } catch {
        // 忽略重复成就
      }
    }

    const [record] = await db
      .update(competitions)
      .set({ status: CompetitionStatus.CLOSED, updatedAt: nowIso() })
      .where(eq(competitions.id, id))
      .returning();

    return c.json({ success: true, data: record });
  },
);

teacherApp.get(
  '/:id/submissions',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const status = c.req.query('status');
    competitionLogger.info(
      { userId: user.id, competitionId: id },
      '[API /teacher/competitions/:id/submissions]',
    );

    const competition = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!competition) throw new HTTPException(404, { message: '竞赛不存在' });
    if (competition.createdBy !== user.id && user.role === UserRole.TEACHER) {
      throw new HTTPException(403, { message: '无权访问该竞赛' });
    }

    const conditions: (SQL<unknown> | undefined)[] = [eq(competitionSubmissions.competitionId, id)];
    if (status) conditions.push(eq(competitionSubmissions.status, status));

    const list = await db.query.competitionSubmissions.findMany({
      where: and(...conditions.filter(Boolean)),
      with: { student: { columns: { id: true, name: true } } },
      orderBy: desc(competitionSubmissions.submittedAt),
    });

    return c.json({ success: true, data: list });
  },
);

const scoreSubmissionSchema = z.object({
  submissionId: z.string().uuid(),
  score: z.number().min(0).max(100),
});

teacherApp.post(
  '/:id/score',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', scoreSubmissionSchema),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const { submissionId, score } = c.req.valid('json');
    competitionLogger.info(
      { userId: user.id, competitionId: id, submissionId },
      '[API /teacher/competitions/:id/score]',
    );

    const competition = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!competition) throw new HTTPException(404, { message: '竞赛不存在' });
    if (competition.createdBy !== user.id && user.role === UserRole.TEACHER) {
      throw new HTTPException(403, { message: '无权操作该竞赛' });
    }
    if (competition.status === CompetitionStatus.CLOSED) {
      throw new HTTPException(400, { message: '已结束的竞赛不能评分' });
    }

    const submission = await db.query.competitionSubmissions.findFirst({
      where: and(
        eq(competitionSubmissions.id, submissionId),
        eq(competitionSubmissions.competitionId, id),
      ),
    });
    if (!submission) throw new HTTPException(404, { message: '参赛作品不存在' });

    const [record] = await db
      .update(competitionSubmissions)
      .set({
        score,
        scoreTier: getScoreTierByStage(score, competition.stage as EducationStageValue).tier,
        updatedAt: nowIso(),
      })
      .where(eq(competitionSubmissions.id, submissionId))
      .returning();

    return c.json({ success: true, data: record });
  },
);

const approveSubmissionSchema = z.object({
  submissionId: z.string().uuid(),
  status: z.enum(['approved', 'disqualified']),
});

teacherApp.post(
  '/:id/approve-submission',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', approveSubmissionSchema),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const { submissionId, status } = c.req.valid('json');
    competitionLogger.info(
      { userId: user.id, competitionId: id, submissionId },
      '[API /teacher/competitions/:id/approve-submission]',
    );

    const competition = await db.query.competitions.findFirst({
      where: eq(competitions.id, id),
    });
    if (!competition) throw new HTTPException(404, { message: '竞赛不存在' });
    if (competition.createdBy !== user.id && user.role === UserRole.TEACHER) {
      throw new HTTPException(403, { message: '无权操作该竞赛' });
    }

    const submission = await db.query.competitionSubmissions.findFirst({
      where: and(
        eq(competitionSubmissions.id, submissionId),
        eq(competitionSubmissions.competitionId, id),
      ),
    });
    if (!submission) throw new HTTPException(404, { message: '参赛作品不存在' });

    const [record] = await db
      .update(competitionSubmissions)
      .set({ status, updatedAt: nowIso() })
      .where(eq(competitionSubmissions.id, submissionId))
      .returning();

    return c.json({ success: true, data: record });
  },
);

export { studentApp, teacherApp };
