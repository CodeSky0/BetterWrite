import { randomUUID } from 'node:crypto';
import { lucia } from '@/lib/auth';
import { decrypt, encrypt, maskKey } from '@/lib/crypto';
import {
  type GrammarResult,
  analyzeModelEssay,
  checkGrammar,
  getSynonyms,
  polishEssay,
  recommendTopics,
  scoreChallenge,
  upgradeSentences,
} from '@betterwrite/ai';
import {
  achievements,
  aiConversations,
  announcements,
  apiCallLogs,
  apiConfigs,
  apiTokens,
  challengeSubmissions,
  classEnrollments,
  classes,
  corrections,
  dailyChallenges,
  db,
  deviceTokens,
  errorBooks,
  essayDrafts,
  essayPeerReviewConfigs,
  essayTasks,
  essayVersions,
  essays,
  examHistory,
  learningPaths,
  microExerciseAttempts,
  microExercises,
  microSkillProgress,
  microSkills,
  modelEssayImitations,
  modelRoutes,
  notificationLogs,
  parentStudentBindings,
  peerReviews,
  practiceExercises,
  questionBank,
  resourceComments,
  resourceRatings,
  schools,
  sessions,
  similarityChecks,
  studentMaterialFavorites,
  studentTags,
  teachingResources,
  users,
  weeklyReports,
  writingMaterials,
  writingSessions,
} from '@betterwrite/db';
import {
  AchievementTier,
  AiAssistantMode,
  DailyChallengeType,
  DefaultPeerReviewQuestions,
  EducationStage,
  ExerciseType,
  PeerReviewStatus,
  StudentTag,
  TeachingResourceType,
  UserRole,
  WritingMaterialDifficulty,
  WritingMaterialType,
  calculateAbilityRadar,
  calculateClassRank,
  calculateErrorStats,
  calculateProgressCurve,
  calculateScoreDistribution,
  calculateWeightedScore,
  checkAchievements,
  countWords,
  getMaxScoreByStage,
  parsePeerReviewWeights,
} from '@betterwrite/shared';
import type { AiAssistantModeValue } from '@betterwrite/shared';
import type {
  Achievement,
  AdminDashboardStats,
  AiAssistantResult,
  AiConversation,
  AnnouncementItem,
  ApiCallLogItem,
  ApiConfigItem,
  CorrectionStage,
  DailyQuote,
  EducationStageValue,
  ErrorBookGroup,
  EssayDraft,
  ModelRouteItem,
  ParentBoundStudent,
  ParentDashboardStudent,
  ParentDashboardSummary,
  PeerReviewStatusValue,
  PracticeExercise,
  QuestionBankItem,
  SchoolStats,
  SchoolWithStats,
  StudentProgress,
  WritingMaterial,
  WritingMaterialDifficultyValue,
  WritingMaterialTypeValue,
} from '@betterwrite/shared';
import { DEDUCTION_RULES, SCORE_TIERS, SCORING_WEIGHTS } from '@betterwrite/shared';
import { CORRECTION_STAGES } from '@betterwrite/shared';
import { env } from '@betterwrite/shared/env';
import { logger } from '@betterwrite/shared/logger';
import { API_CONFIG_UPDATED_CHANNEL } from '@betterwrite/shared/queue';
import { performOcr } from '@betterwrite/worker';
import { zValidator } from '@hono/zod-validator';
import bcrypt from 'bcryptjs';
import {
  type SQL,
  and,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  sql,
} from 'drizzle-orm';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { getAiRouter, invalidateAiRouterCache } from '../ai/router';
import { memoizeAsync } from './cache';
import {
  studentApp as competitionStudentApp,
  teacherApp as competitionTeacherApp,
} from './competition-routes';
import { authMiddleware, hashToken, requireRole } from './middleware';
import type { AuthVariables } from './middleware';
import { addCorrectionJob, addModelEssayImitationCorrectionJob, correctionQueue } from './queue';
import { resolveClientIp as _resolveClientIp, rateLimit } from './rate-limiter';
import { getRedis, pingRedis } from './redis';

const app = new Hono<{ Variables: AuthVariables }>().basePath('/api');

const routesLogger = logger.child({ component: 'routes' });

// ========== CORS ==========
const allowedOrigins = env.CORS_ORIGIN
  ? env.CORS_ORIGIN.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : [];

app.use(
  '*',
  cors({
    origin: (origin) => {
      // 浏览器同域请求不携带 Origin 头，返回 null 表示不设置 CORS 头，不会拦截同域请求。
      if (!origin) return null;
      return allowedOrigins.includes(origin) ? origin : null;
    },
    credentials: true,
  }),
);

// ========== Error Handling ==========
app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return c.json({ success: false, error: err.message }, err.status);
  }
  routesLogger.error({ err }, 'API Error:');
  return c.json({ success: false, error: '服务器内部错误' }, 500);
});

app.notFound((c) => c.json({ success: false, error: '接口不存在' }, 404));

// ========== Access Control Helpers ==========
// 防止 IDOR：教师只能访问自己所教班级/学生，学校管理员只能访问本校数据。
type AuthUser = AuthVariables['user'];

async function assertClassAccess(user: AuthUser, classId: string): Promise<boolean> {
  if (user.role === UserRole.SUPER_ADMIN) return true;
  const cls = await db.query.classes.findFirst({ where: eq(classes.id, classId) });
  if (!cls) return false;
  if (user.role === UserRole.SCHOOL_ADMIN) return cls.schoolId === user.schoolId;
  if (user.role === UserRole.TEACHER) return cls.teacherId === user.id;
  return false;
}

async function assertStudentAccess(user: AuthUser, studentId: string): Promise<boolean> {
  if (user.role === UserRole.SUPER_ADMIN) return true;
  const student = await db.query.users.findFirst({ where: eq(users.id, studentId) });
  if (!student) return false;
  if (user.role === UserRole.SCHOOL_ADMIN) return student.schoolId === user.schoolId;
  if (user.role === UserRole.TEACHER) {
    const enrollments = await db.query.classEnrollments.findMany({
      where: and(eq(classEnrollments.userId, studentId), eq(classEnrollments.role, 'student')),
      with: { class: true },
    });
    return enrollments.some((en) => en.class?.teacherId === user.id);
  }
  return false;
}

// Bug #109: 多个 endpoint 直接 Number(query ?? '50') 在传入 ?limit=abc 时得到 NaN，
// 会导致 DB 报错或被 LIMIT NaN 静默忽略。这里集中处理并兜底。
function parsePositiveInt(value: string | undefined, fallback: number, max: number): number {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}
function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

// ========== Health ==========
app.get('/health', async (c) => {
  const timestamp = new Date().toISOString();
  let database: 'ok' | 'error' = 'ok';
  let redis: 'ok' | 'error' | 'disabled' = 'disabled';
  let queue: 'ok' | 'error' | 'disabled' = 'disabled';

  try {
    await db.query.users.findFirst({ columns: { id: true } });
  } catch (err) {
    logger.error({ err }, '[Health] Database check failed');
    database = 'error';
  }

  if (env.REDIS_URL) {
    const redisOk = await pingRedis();
    redis = redisOk ? 'ok' : 'error';

    if (correctionQueue && redis === 'ok') {
      try {
        await correctionQueue.count();
        queue = 'ok';
      } catch (err) {
        logger.error({ err }, '[Health] Queue check failed');
        queue = 'error';
      }
    } else if (correctionQueue) {
      queue = 'error';
    }
  }

  const ok =
    database === 'ok' &&
    (redis === 'ok' || redis === 'disabled') &&
    (queue === 'ok' || queue === 'disabled');
  return c.json({ status: ok ? 'ok' : 'error', timestamp, database, redis, queue }, ok ? 200 : 503);
});

// ========== Auth ==========
const loginSchema = z.object({
  email: z.string().email('请输入有效邮箱'),
  password: z.string().min(1, '请输入密码'),
});

// Bug #123: 渐进式登录失败锁定 —— 同一 email 在 15 分钟窗口内连续失败 5 次，
// 锁定 15 分钟，防止攻击者无限次尝试常见密码。
const LOGIN_FAIL_WINDOW_MS = 15 * 60_000;
const LOGIN_FAIL_THRESHOLD = 5;
const LOGIN_LOCKOUT_MS = 15 * 60_000;
// Bug #225: IP 维度辅助限流。email 锁定只能让"同 email"被攻击者锁，但攻击者知道
// 真实用户 email 后可以故意输错 5 次 → 真实用户被锁 15 分钟（DoS）。增加 IP 维度
// "短时间内大量 email 失败" 阈值（5 分钟内 30 次失败 → 锁该 IP 30 分钟），挡掉
// 这种针对性 DoS 流量；正常用户登录不会触发（无论对错都低频）。
const LOGIN_IP_FAIL_WINDOW_MS = 5 * 60_000;
const LOGIN_IP_FAIL_THRESHOLD = 30;
const LOGIN_IP_LOCKOUT_MS = 30 * 60_000;
interface LoginFailEntry {
  count: number;
  windowStart: number;
  lockedUntil: number;
}
const loginFailStore = new Map<string, LoginFailEntry>();

// Bug #PERF-3.2: 优化清理逻辑 —— 原逻辑只在 lockedUntil 过期且窗口过期时才清理，
// 但实际应该清理所有过期的条目（包括仅窗口过期但未锁定的），避免内存泄漏。
// 同时缩短清理间隔为 1 分钟，更快释放内存。
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of loginFailStore) {
    // 清理条件：窗口已过期 且 (未锁定 或 锁定已过期)
    const windowExpired = now - entry.windowStart > LOGIN_FAIL_WINDOW_MS;
    const lockExpired = entry.lockedUntil === 0 || entry.lockedUntil <= now;
    if (windowExpired && lockExpired) {
      loginFailStore.delete(key);
    }
  }
}, 60_000).unref();

function getLoginFailEntry(key: string, windowMs: number): LoginFailEntry {
  const now = Date.now();
  let entry = loginFailStore.get(key);
  if (!entry || now - entry.windowStart > windowMs) {
    entry = { count: 0, windowStart: now, lockedUntil: 0 };
    loginFailStore.set(key, entry);
  }
  return entry;
}

function isLoginLocked(key: string): { locked: true; retryAfterSec: number } | { locked: false } {
  const entry = loginFailStore.get(key);
  if (!entry || entry.lockedUntil === 0) return { locked: false };
  const now = Date.now();
  if (entry.lockedUntil > now) {
    return { locked: true, retryAfterSec: Math.ceil((entry.lockedUntil - now) / 1000) };
  }
  return { locked: false };
}

function recordLoginFailure(emailKey: string, ipKey: string): void {
  const emailEntry = getLoginFailEntry(emailKey, LOGIN_FAIL_WINDOW_MS);
  emailEntry.count += 1;
  if (emailEntry.count >= LOGIN_FAIL_THRESHOLD) {
    emailEntry.lockedUntil = Date.now() + LOGIN_LOCKOUT_MS;
  }
  // Bug #225: IP 维度也累计次数（共用 fail counter），阈值更高、窗口更短。
  const ipEntry = getLoginFailEntry(ipKey, LOGIN_IP_FAIL_WINDOW_MS);
  ipEntry.count += 1;
  if (ipEntry.count >= LOGIN_IP_FAIL_THRESHOLD) {
    ipEntry.lockedUntil = Date.now() + LOGIN_IP_LOCKOUT_MS;
  }
}

function clearLoginFailures(emailKey: string, _ipKey: string): void {
  // Bug #225: 成功登录只清 email 维度；IP 维度保留累计避免攻击者换 email 继续刷。
  loginFailStore.delete(emailKey);
}

// Bug #SEC-1.3: 使用 rate-limiter 导出的安全版本，受 TRUST_PROXY 环境变量控制。
function resolveClientIp(c: { req: { header: (k: string) => string | undefined } }): string {
  return _resolveClientIp({
    'x-real-ip': c.req.header('x-real-ip'),
    'x-forwarded-for': c.req.header('x-forwarded-for'),
  });
}

app.post(
  '/auth/login',
  // Bug #213: 之前只有 10/min，无 day-level 限流。攻击者通过多 IP 轮换可日尝试
  // 数万次；10/min × 1440 分钟 = 14,400/day 不够。叠加 200/day 抑制长期暴力破解。
  rateLimit(10, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  zValidator('json', loginSchema),
  async (c) => {
    // Bug #55: 邮箱小写规范化；Bug #49: 在 db 查询前先做一次 bcrypt 假比对，保证
    // 即便用户不存在也走过一次 bcrypt cost，规避攻击者通过响应时差枚举有效邮箱。
    const raw = c.req.valid('json');
    const email = raw.email.toLowerCase().trim();
    const password = raw.password;

    // Bug #225: 同时检查 email 维度（保护真实用户）和 IP 维度（防 DoS 流量）。
    const clientIp = resolveClientIp(c);
    const lockKey = `login:email:${email}`;
    const ipLockKey = `login:ip:${clientIp}`;
    // IP 维度被锁时优先于 email 检查（避免攻击者用 IP 锁把真实用户也拖下水，
    // 因为 IP 锁的触发条件是 30 次失败，远超正常使用模式）。
    const ipLock = isLoginLocked(ipLockKey);
    if (ipLock.locked) {
      return c.json(
        {
          success: false,
          error: `登录失败次数过多，请 ${Math.ceil(ipLock.retryAfterSec / 60)} 分钟后再试`,
        },
        429,
        { 'Retry-After': String(ipLock.retryAfterSec) },
      );
    }
    const lockState = isLoginLocked(lockKey);
    if (lockState.locked) {
      return c.json(
        {
          success: false,
          error: `登录失败次数过多，请 ${Math.ceil(lockState.retryAfterSec / 60)} 分钟后再试`,
        },
        429,
        { 'Retry-After': String(lockState.retryAfterSec) },
      );
    }

    const DUMMY_HASH = '$2a$10$CwTycUXWue0Thq9StjUM0uJ8jG4dNiQB2nCsjC/9o7RXh2v7Z8g6u';
    const user = await db.query.users.findFirst({ where: eq(users.email, email) });
    const hashToCompare = user?.passwordHash ?? DUMMY_HASH;
    const passwordValid = await bcrypt.compare(password, hashToCompare);

    if (!user || !user.isActive || !passwordValid) {
      // Bug #123: 同样记录失败次数，无论用户是否存在（让 attacker 无法用
      // "邮箱不存在" 与 "密码错误" 的差异推断有效账户）。
      // Bug #225: 同步累计 IP 维度。
      recordLoginFailure(lockKey, ipLockKey);
      return c.json({ success: false, error: '邮箱或密码错误' }, 401);
    }

    // 登录成功，清除失败计数（仅 email 维度；IP 维度保留累计防刷）。
    clearLoginFailures(lockKey, ipLockKey);

    const session = await lucia.createSession(user.id, {});
    const sessionCookie = lucia.createSessionCookie(session.id);

    await db
      .update(users)
      .set({ lastLoginAt: new Date().toISOString() })
      .where(eq(users.id, user.id));

    return c.json(
      {
        success: true,
        data: {
          userId: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          schoolId: user.schoolId,
        },
      },
      200,
      {
        'Set-Cookie': sessionCookie.serialize(),
      },
    );
  },
);

// Bug #126: 弱密码黑名单，常见弱密码必须拒绝（即便长度合规）。
const WEAK_PASSWORDS = new Set([
  'password',
  'password1',
  '12345678',
  '123456789',
  '1234567890',
  'qwerty12',
  'qwerty123',
  'abc12345',
  'iloveyou1',
  'admin123',
  'welcome1',
  'monkey123',
  'football1',
  'letmein12',
  '1q2w3e4r',
  'sunshine1',
  'princess1',
  'betterwrite',
  'betterwrite1',
  'better1234',
]);

function assertNotWeakPassword(password: string): string | null {
  if (WEAK_PASSWORDS.has(password.toLowerCase())) {
    return '密码过于简单，请使用包含字母与数字的更强组合';
  }
  // 必须同时包含字母与数字
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) {
    return '密码必须同时包含字母与数字';
  }
  return null;
}

const registerSchema = z.object({
  email: z.string().email('请输入有效邮箱'),
  password: z.string().min(8, '密码至少8位'),
  // Bug #121: 限长 + 过滤控制字符，避免 XSS 向量与排版错乱。
  name: z
    .string()
    .min(1, '请输入姓名')
    .max(100, '姓名过长')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 有意过滤 C0/DEL 控制字符，防止注入与排版错乱
    .regex(/^[^\u0000-\u001f\u007f]+$/, '姓名包含非法控制字符'),
  // Bug #44: 仅允许注册学生角色；教师/学校管理员必须由 super_admin 后台创建，
  // 防止任何人通过公开注册接口越权获取教师身份。
  role: z.literal(UserRole.STUDENT).default(UserRole.STUDENT),
  schoolCode: z.string().optional(),
  classCode: z.string().optional(),
});

app.post('/auth/register', rateLimit(5, 60_000), zValidator('json', registerSchema), async (c) => {
  // Bug #55: 邮箱小写规范化，避免 "User@x.com" 和 "user@x.com" 视为不同账号。
  const raw = c.req.valid('json');
  const { password, name, role, schoolCode, classCode } = raw;
  const email = raw.email.toLowerCase().trim();

  // Bug #126: 弱密码黑名单
  const weakErr = assertNotWeakPassword(password);
  if (weakErr) {
    return c.json({ success: false, error: weakErr }, 400);
  }

  // Bug #200: findFirst+insert 是 TOCTOU 竞态，两个并发请求都读到 null → 都 INSERT
  // → 第二次被 users.email UNIQUE 拦截抛 500。改为先尝试 INSERT 并捕获 UNIQUE 冲突
  // 转为 409。
  const existing = await db.query.users.findFirst({ where: eq(users.email, email) });
  if (existing) {
    return c.json({ success: false, error: '该邮箱已被注册' }, 409);
  }

  const now = new Date().toISOString();
  const userId = randomUUID();
  const passwordHash = await bcrypt.hash(password, 10);

  let schoolId: string | null = null;
  if (schoolCode) {
    // Bug #128 + #129: 之前 schoolCode 任意值都被静默忽略，导致：
    // 1) 用户以为已加入学校，实际孤儿用户
    // 2) 停用学校（isActive=false）仍能被人注册进去
    // 改为：先按 code（统一大写）查学校；不存在/停用/未传 classCode 但 class 找不到都返回 400。
    const normalizedCode = schoolCode.trim().toUpperCase();
    const school = await db.query.schools.findFirst({
      where: eq(schools.code, normalizedCode),
      columns: { id: true, isActive: true },
    });
    if (!school) {
      return c.json({ success: false, error: '学校代码不存在' }, 400);
    }
    if (!school.isActive) {
      return c.json({ success: false, error: '学校已停用，无法注册' }, 400);
    }
    schoolId = school.id;
  }

  try {
    await db.insert(users).values({
      id: userId,
      email,
      passwordHash,
      name,
      role,
      schoolId,
      createdAt: now,
      updatedAt: now,
    });
  } catch (insertErr) {
    const msg = insertErr instanceof Error ? insertErr.message : String(insertErr);
    if (/UNIQUE.*users_email|users\.email/i.test(msg) || /UNIQUE.*constraint/i.test(msg)) {
      routesLogger.warn({ email: email }, '[API /auth/register] duplicate email race');
      return c.json({ success: false, error: '该邮箱已被注册' }, 409);
    }
    throw insertErr;
  }

  if (classCode && schoolId) {
    const classRecord = await db.query.classes.findFirst({
      where: and(eq(classes.code, classCode), eq(classes.schoolId, schoolId)),
    });
    // Bug #UX-4.3: classCode 无效时返回 400 而非静默忽略，避免用户误以为已加入班级。
    if (!classRecord) {
      return c.json({ success: false, error: '班级代码无效，请检查后重试' }, 400);
    }
    await db.insert(classEnrollments).values({
      id: randomUUID(),
      classId: classRecord.id,
      userId,
      // 注册 schema 已强制 role=STUDENT（防越权），此处恒为 'student'
      role: 'student',
      createdAt: now,
    });
  }

  const session = await lucia.createSession(userId, {});
  const sessionCookie = lucia.createSessionCookie(session.id);

  return c.json(
    {
      success: true,
      data: {
        userId,
        name,
        email,
        role,
        schoolId,
      },
    },
    201,
    {
      'Set-Cookie': sessionCookie.serialize(),
    },
  );
});

// Bug #192: /auth/logout 无 rateLimit，被登录状态可被刷废 DB session 表 + 写日志风暴。
// 限制 10/min + 50/day（正常用户不会一天登出 50 次）。
app.post(
  '/auth/logout',
  rateLimit(10, 60_000),
  rateLimit(50, 24 * 60 * 60_000),
  authMiddleware,
  async (c) => {
    // Bug #53: 用 lucia.readSessionCookie 解析 cookie header，避免自己写 regex 漏掉
    // URL 编码、引号、空格等边界情况。
    const cookieHeader = c.req.header('cookie');
    const sessionId = lucia.readSessionCookie(cookieHeader ?? '');
    if (sessionId) {
      await lucia.invalidateSession(sessionId);
    }
    const sessionCookie = lucia.createBlankSessionCookie();
    return c.json({ success: true }, 200, {
      'Set-Cookie': sessionCookie.serialize(),
    });
  },
);

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1, '请输入当前密码'),
  newPassword: z.string().min(8, '新密码至少8位'),
});

app.put(
  '/auth/password',
  authMiddleware,
  rateLimit(5, 60_000),
  zValidator('json', passwordChangeSchema),
  async (c) => {
    const user = c.get('user');
    const { currentPassword, newPassword } = c.req.valid('json');
    routesLogger.info({ userId: user.id }, '[API PUT /auth/password]');

    // Bug #158: 改密路径在三种情况下响应时长差异巨大（无 record 立即返 / 记录存在但旧密码错 / 旧密码对），
    // 攻击者通过响应时差可推断"旧密码是否正确"，进而把改密端点当成"密码验证"端点爆破。
    // 修复：统一走一次 DUMMY_HASH bcrypt（不存在/禁用时）+ 不匹配时再做一次假 hash 抵消 hash(newPassword) 的耗时，
    // 使三条分支的响应时长大致一致。
    const DUMMY_HASH = '$2a$10$CwTycUXWue0Thq9StjUM0uJ8jG4dNiQB2nCsjC/9o7RXh2v7Z8g6u';

    const record = await db.query.users.findFirst({
      where: eq(users.id, user.id),
      columns: { id: true, passwordHash: true, isActive: true },
    });
    const hashToCompare = record?.isActive ? record.passwordHash : DUMMY_HASH;
    const valid = await bcrypt.compare(currentPassword, hashToCompare);
    if (!record || !record.isActive) {
      return c.json({ success: false, error: '用户不存在或已禁用' }, 401);
    }
    if (!valid) {
      routesLogger.warn({ userId: user.id }, '[API PUT /auth/password] current password mismatch');
      // 与成功路径对齐：成功后会有一次 bcrypt.hash(newPassword)，此处做一次假 hash 抵消时差。
      await bcrypt.compare(currentPassword, DUMMY_HASH);
      return c.json({ success: false, error: '当前密码错误' }, 401);
    }

    if (currentPassword === newPassword) {
      return c.json({ success: false, error: '新密码不能与当前密码相同' }, 400);
    }

    // Bug #126: 改密也走弱密码校验
    const weakErr = assertNotWeakPassword(newPassword);
    if (weakErr) {
      return c.json({ success: false, error: weakErr }, 400);
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    const now = new Date().toISOString();
    await db.update(users).set({ passwordHash, updatedAt: now }).where(eq(users.id, user.id));

    // Bug #45: 改密后立刻失效该用户的所有 session（保留当前 session），
    // 避免旧密码仍在其它设备/浏览器生效时被中间人/盗号利用。
    await lucia.invalidateUserSessions(user.id);
    // 当前 session 被上面的方法一并失效，重新创建一个新的 session。
    const newSession = await lucia.createSession(user.id, {});
    const sessionCookie = lucia.createSessionCookie(newSession.id);

    routesLogger.info({ userId: user.id }, '[API PUT /auth/password] password updated');
    return c.json({ success: true }, 200, { 'Set-Cookie': sessionCookie.serialize() });
  },
);

app.get(
  '/auth/me',
  // Bug #226: /auth/me 无 rateLimit；移动端轮询（每 30s 拉一次 user info）会被放大
  // 拖慢 DB。限制 60/min + 1000/day（高频读取，宽松一些）。
  rateLimit(60, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  async (c) => {
    const user = c.get('user');
    return c.json({
      success: true,
      data: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        schoolId: user.schoolId,
      },
    });
  },
);

// ========== Mobile Auth (Bearer Token) ==========
const tokenLoginSchema = z.object({
  email: z.string().email('请输入有效邮箱'),
  password: z.string().min(1, '请输入密码'),
  platform: z.enum(['ios', 'android']),
  deviceName: z.string().optional(),
});

app.post(
  '/auth/token',
  // Bug #131: 移动端 token 登录的限流比 /auth/login 宽松（10/min），对移动端
  // 攻击者相当于绕过；收紧到 5/min + 30/day，与 /auth/login 一致。
  rateLimit(5, 60_000),
  rateLimit(30, 24 * 60 * 60_000),
  zValidator('json', tokenLoginSchema),
  async (c) => {
    // Bug #55: 邮箱小写规范化；Bug #49: 假用户不存在时也走一次 bcrypt 假比对，
    // 让响应时长不可用于枚举有效邮箱。
    const raw = c.req.valid('json');
    const { platform, deviceName } = raw;
    const email = raw.email.toLowerCase().trim();
    const password = raw.password;
    routesLogger.info({ email: email, platform: platform }, '[API /auth/token]');

    // Bug #225: 与 /auth/login 共享锁定存储（同一 email 5 次失败 → 锁 15 分钟），
    // 防止攻击者通过 /auth/token 端点绕过 /auth/login 的失败计数。同时检查 IP 维度。
    const clientIp = resolveClientIp(c);
    const lockKey = `login:email:${email}`;
    const ipLockKey = `login:ip:${clientIp}`;
    const ipLock = isLoginLocked(ipLockKey);
    if (ipLock.locked) {
      return c.json(
        {
          success: false,
          error: `登录失败次数过多，请 ${Math.ceil(ipLock.retryAfterSec / 60)} 分钟后再试`,
        },
        429,
        { 'Retry-After': String(ipLock.retryAfterSec) },
      );
    }
    const lockState = isLoginLocked(lockKey);
    if (lockState.locked) {
      return c.json(
        {
          success: false,
          error: `登录失败次数过多，请 ${Math.ceil(lockState.retryAfterSec / 60)} 分钟后再试`,
        },
        429,
        { 'Retry-After': String(lockState.retryAfterSec) },
      );
    }

    const DUMMY_HASH = '$2a$10$CwTycUXWue0Thq9StjUM0uJ8jG4dNiQB2nCsjC/9o7RXh2v7Z8g6u';
    const user = await db.query.users.findFirst({ where: eq(users.email, email) });
    const hashToCompare = user?.passwordHash ?? DUMMY_HASH;
    const passwordValid = await bcrypt.compare(password, hashToCompare);

    if (!user || !user.isActive || !passwordValid) {
      // Bug #130 + #225: 同样记录失败次数（email + IP 双维度），统一与 /auth/login 合并。
      recordLoginFailure(lockKey, ipLockKey);
      return c.json({ success: false, error: '邮箱或密码错误' }, 401);
    }
    clearLoginFailures(lockKey, ipLockKey);

    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
    const token = randomUUID();

    // Bug #SEC-1.2: 存储 SHA-256 哈希而非明文，DB 泄露不暴露可用 token。
    await db.insert(apiTokens).values({
      id: randomUUID(),
      userId: user.id,
      token: hashToken(token),
      platform,
      deviceName: deviceName ?? null,
      expiresAt,
      lastUsedAt: now,
      createdAt: now,
    });

    await db.update(users).set({ lastLoginAt: now }).where(eq(users.id, user.id));

    routesLogger.info({ userId: user.id }, '[API /auth/token] login success');
    return c.json({
      success: true,
      data: {
        token,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          schoolId: user.schoolId,
        },
      },
    });
  },
);

// Bug #255: 设备列表无 rateLimit；移动端高频轮询会被放大。
app.get(
  '/auth/tokens',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id }, '[API /auth/tokens]');
    const list = await db.query.apiTokens.findMany({
      where: and(eq(apiTokens.userId, user.id), gt(apiTokens.expiresAt, new Date().toISOString())),
      columns: {
        id: true,
        platform: true,
        deviceName: true,
        lastUsedAt: true,
        createdAt: true,
        expiresAt: true,
      },
      orderBy: desc(apiTokens.createdAt),
    });
    return c.json({ success: true, data: list });
  },
);

// Bug #161: /auth/tokens 只读，无法注销。设备丢失/离职时用户必须能撤销自己的 token。
// 仅允许撤销自己 userId 下的 token，避免越权。
// Bug #220: 加 rateLimit，撤销 token 失败会返 404，被登录用户可被脚本狂点造成 DB IO。
app.delete(
  '/auth/tokens/:id',
  rateLimit(10, 60_000),
  rateLimit(50, 24 * 60 * 60_000),
  authMiddleware,
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, id: id }, '[API DELETE /auth/tokens/:id]');
    const deleted = await db
      .delete(apiTokens)
      .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, user.id)))
      .returning({ id: apiTokens.id });
    if (deleted.length === 0) {
      return c.json({ success: false, error: 'Token 不存在或无权操作' }, 404);
    }
    return c.json({ success: true });
  },
);

const deviceTokenSchema = z.object({
  token: z.string().min(1),
  platform: z.enum(['ios', 'android']),
});

app.post(
  '/auth/device-token',
  // Bug #202: 注册设备无 rateLimit + 之前 findFirst+insert 是 TOCTOU 竞态。
  // 限制 10/min + 50/day（每用户绑定设备数量本就有限）。
  rateLimit(10, 60_000),
  rateLimit(50, 24 * 60 * 60_000),
  authMiddleware,
  zValidator('json', deviceTokenSchema),
  async (c) => {
    const user = c.get('user');
    const { token, platform } = c.req.valid('json');
    routesLogger.info({ userId: user.id, platform: platform }, '[API /auth/device-token]');
    const now = new Date().toISOString();

    // Bug #202 续: 改用 onConflictDoUpdate 原子 upsert，避免并发注册同 token
    // 触发两个 INSERT（device_tokens 已有 uniqueIndex(userId, token) 约束）。
    await db
      .insert(deviceTokens)
      .values({
        id: randomUUID(),
        userId: user.id,
        token,
        platform,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [deviceTokens.userId, deviceTokens.token],
        set: { updatedAt: now },
      });

    return c.json({ success: true });
  },
);

// ========== OCR ==========
// Next.js App Router API route body 上限 ~4.5MB；base64 膨胀约 4/3，限制为 4MB base64 ≈ 3MB 原图。
const MAX_OCR_BASE64_BYTES = 4 * 1024 * 1024;
const ocrSchema = z.object({
  imageBase64: z.string().min(1).max(MAX_OCR_BASE64_BYTES, '图片过大，请小于 4MB（base64 编码后）'),
  taskId: z.string().optional(),
});

app.post(
  '/essays/ocr',
  // Bug #54: 学生无限制调用 OCR 会消耗 Google Vision 配额/触发额外费用，
  // 加一层 10/min + 200/day 的 rate limit。
  rateLimit(10, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator('json', ocrSchema),
  async (c) => {
    const user = c.get('user');
    const { imageBase64, taskId } = c.req.valid('json');
    routesLogger.info({ userId: user.id, taskId: taskId ?? 'none' }, '[API /essays/ocr]');

    try {
      const result = await performOcr(imageBase64);
      routesLogger.info(
        { userId: user.id, confidence: result.confidence, contentLength: result.content.length },
        '[API /essays/ocr]',
      );
      return c.json({ success: true, data: result });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown';
      routesLogger.error({ userId: user.id, err: message }, '[API /essays/ocr] error');
      // Bug #7: OCR 未配置时返回 503，让前端能区分"服务未配置"和"调用失败"
      if (message.includes('OCR 服务未配置')) {
        return c.json({ success: false, error: 'OCR 服务暂未配置，请联系管理员' }, 503);
      }
      return c.json({ success: false, error: 'OCR 识别失败' }, 500);
    }
  },
);

// ========== Notifications ==========
app.post(
  '/notifications/test',
  // Bug #133: 测试推送无 rateLimit，攻击者可点爆 Expo 推送配额/被计费。
  // 限制 3/min + 20/day。
  rateLimit(3, 60_000),
  rateLimit(20, 24 * 60 * 60_000),
  authMiddleware,
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id }, '[API /notifications/test]');

    const tokens = await db.query.deviceTokens.findMany({
      where: eq(deviceTokens.userId, user.id),
    });

    if (tokens.length === 0) {
      return c.json({ success: false, error: '未注册推送设备' }, 400);
    }

    const expoAccessToken = process.env.EXPO_ACCESS_TOKEN;
    if (!expoAccessToken) {
      return c.json({ success: false, error: '推送服务未配置' }, 503);
    }

    const messages = tokens.map((t) => ({
      to: t.token,
      title: 'BetterWrite 测试推送',
      body: '这是一条测试推送通知',
      sound: 'default' as const,
    }));

    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${expoAccessToken}`,
      },
      body: JSON.stringify(messages),
    });

    if (!res.ok) {
      routesLogger.error({ status: res.status }, '[API /notifications/test] push failed');
      return c.json({ success: false, error: '推送发送失败' }, 500);
    }

    routesLogger.info({ userId: user.id, sent: messages.length }, '[API /notifications/test]');
    return c.json({ success: true, data: { sent: messages.length } });
  },
);

// ========== Essays ==========
// 作文内容最大 50KB（远超过正常 200 词作文的 1KB 上限，足够覆盖附件/格式但拦截 DoS）。
const MAX_ESSAY_CONTENT_BYTES = 50 * 1024;
const essaySchema = z.object({
  content: z
    .string()
    .min(1, '作文内容不能为空')
    .max(MAX_ESSAY_CONTENT_BYTES, '作文内容过长，请控制在 50KB 以内'),
  taskId: z.string().optional(),
  title: z.string().max(200, '标题过长').optional(),
});

app.post(
  '/essays',
  // Bug #156: 作文提交无 rateLimit；学生可短时间刷大量作文挤爆 BullMQ + OpenAI 配额 + DB。
  // 限制 10/min + 50/day（每篇都触发 AI 批改，开销大）。
  rateLimit(10, 60_000),
  rateLimit(50, 24 * 60 * 60_000),
  authMiddleware,
  zValidator('json', essaySchema),
  async (c) => {
    const user = c.get('user');
    const { content, taskId, title } = c.req.valid('json');
    const wordCount = countWords(content);
    const now = new Date().toISOString();
    const essayId = randomUUID();

    let essayStage: 'junior' | 'senior' = 'junior';
    if (taskId) {
      const task = await db.query.essayTasks.findFirst({ where: eq(essayTasks.id, taskId) });
      if (!task) {
        return c.json({ success: false, error: '作文任务不存在' }, 404);
      }
      essayStage = (task.stage as 'junior' | 'senior') ?? 'junior';
      const enrolled = await db.query.classEnrollments.findFirst({
        where: and(
          eq(classEnrollments.classId, task.classId),
          eq(classEnrollments.userId, user.id),
        ),
      });
      if (!enrolled) {
        return c.json({ success: false, error: '无权提交该任务' }, 403);
      }
      // 服务端字数范围校验（Bug #3 修复）：未达下限或超出上限均拒绝提交，避免无效批改。
      if (wordCount < task.wordLimitMin) {
        return c.json(
          { success: false, error: `作文字数不足，最少需要 ${task.wordLimitMin} 词` },
          400,
        );
      }
      if (wordCount > task.wordLimitMax) {
        return c.json(
          { success: false, error: `作文超出字数上限，最多 ${task.wordLimitMax} 词` },
          400,
        );
      }
    }

    const [essay] = await db
      .insert(essays)
      .values({
        id: essayId,
        studentId: user.id,
        taskId: taskId ?? null,
        title: title ?? null,
        content,
        wordCount,
        status: 'pending',
        // 冗余存储学段信息（从 task 继承，无 task 时默认 junior）
        stage: essayStage,
        submittedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    // Bug #SEC-3.1: 入队失败时将 essay 标记为 failed，避免永远 pending 的孤儿记录。
    // 用户可通过 /essays/:id/retry 重新触发批改。
    try {
      await addCorrectionJob(essayId);
    } catch (enqueueErr) {
      routesLogger.error({ essayId, err: enqueueErr }, '[API /essays] addCorrectionJob failed');
      await db
        .update(essays)
        .set({ status: 'failed', updatedAt: new Date().toISOString() })
        .where(eq(essays.id, essayId));
      return c.json({ success: false, error: '作文已保存，但批改队列暂不可用，请稍后重试' }, 503);
    }

    return c.json({ success: true, data: essay });
  },
);

// 失败作文重试接口（Bug #6 修复）：允许学生 / 老师对 status='failed' 的作文重新入队。
app.post(
  '/essays/:id/retry',
  // Bug #57: 之前无 rateLimit，学生可以反复点 retry 把 worker 队列塞满；
  // 限制每用户 5/min + 30/day，避免滥用。
  rateLimit(5, 60_000),
  rateLimit(30, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT, UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const start = Date.now();
    routesLogger.info({ userId: user.id, essayId: id }, '[API /essays/:id/retry]');

    const essay = await db.query.essays.findFirst({
      where: eq(essays.id, id),
      with: { student: { columns: { id: true, schoolId: true } } },
    });
    if (!essay) return c.json({ success: false, error: '作文不存在' }, 404);

    // Bug #162: 之前对 SCHOOL_ADMIN 走无条件 `user.role === UserRole.SCHOOL_ADMIN` 分支，
    // 跨校可重试任意作文。改为统一走"owner OR super_admin OR (school_admin && same school) OR (teacher && has class)"。
    const canAccess =
      essay.studentId === user.id ||
      user.role === UserRole.SUPER_ADMIN ||
      (user.role === UserRole.SCHOOL_ADMIN && essay.student?.schoolId === user.schoolId) ||
      (user.role === UserRole.TEACHER && (await assertStudentAccess(user, essay.studentId)));
    if (!canAccess) {
      return c.json({ success: false, error: '无权操作该作文' }, 403);
    }

    if (essay.status !== 'failed') {
      return c.json({ success: false, error: `仅失败作文可重试，当前状态：${essay.status}` }, 400);
    }

    // Bug #141: 之前先 read 再 write 无原子保证，并发两次 retry 都会读到 'failed'
    // 然后都入队，导致同一篇作文在 worker 队列里出现两次。
    // 改为：UPDATE 仅在 status='failed' 时才落 status='pending'，影响 0 行说明
    // 被并发抢占，立即放弃入队。
    const now = new Date().toISOString();
    const claim = await db
      .update(essays)
      .set({ status: 'pending', updatedAt: now, correctedAt: null })
      .where(and(eq(essays.id, id), eq(essays.status, 'failed')))
      .returning({ id: essays.id });

    if (claim.length === 0) {
      return c.json({ success: false, error: '该作文已被其他操作重试或状态已变更' }, 409);
    }

    await addCorrectionJob(id);

    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, essayId: id, duration: duration },
      '[API /essays/:id/retry]',
    );
    return c.json({ success: true });
  },
);

// Bug #248: 学生"我的作文"无 rateLimit。
// Bug #PERF-3.3: 添加 60s 缓存，避免频繁加载全量作文 + correction JOIN。
app.get(
  '/essays/my',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  async (c) => {
    const user = c.get('user');
    const list = await memoizeAsync(`essays_my:${user.id}`, 60_000, async () => {
      return db.query.essays.findMany({
        where: eq(essays.studentId, user.id),
        orderBy: desc(essays.createdAt),
        limit: 50,
        with: { correction: true },
      });
    });
    return c.json({ success: true, data: list });
  },
);

// Bug #249: 作文详情无 rateLimit；带 correction JOIN。
// Bug #PERF-3.4: 添加 60s 缓存，避免重复查询同一篇作文详情。
app.get(
  '/essays/:id',
  rateLimit(60, 60_000),
  rateLimit(2000, 24 * 60 * 60_000),
  authMiddleware,
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, role: user.role, essayId: id }, '[API /essays/:id]');
    const essay = await memoizeAsync(`essay:${id}`, 60_000, async () => {
      return db.query.essays.findFirst({
        where: eq(essays.id, id),
        with: { correction: true, student: { columns: { id: true, schoolId: true } }, task: true },
      });
    });
    if (!essay) return c.json({ success: false, error: 'Not found' }, 404);

    // Bug #162: 之前对 SCHOOL_ADMIN 走无条件 `user.role === UserRole.SCHOOL_ADMIN` 分支，
    // 跨校可查看任意学生的作文（含批改内容）。改为与 /essays/:id/review 一致：
    // SCHOOL_ADMIN 必须同校。Teacher 走 assertStudentAccess（校验所教班级）。
    const canAccess =
      essay.studentId === user.id ||
      user.role === UserRole.SUPER_ADMIN ||
      (user.role === UserRole.SCHOOL_ADMIN && essay.student?.schoolId === user.schoolId) ||
      (user.role === UserRole.TEACHER && (await assertStudentAccess(user, essay.studentId)));

    if (!canAccess) {
      routesLogger.warn({ userId: user.id, essayId: id }, '[API /essays/:id] access denied');
      return c.json({ success: false, error: '无权查看' }, 403);
    }

    routesLogger.info({ userId: user.id, essayId: id }, '[API /essays/:id] access granted');
    return c.json({ success: true, data: essay });
  },
);

// Bug #250: 批改结果详情无 rateLimit。
app.get(
  '/essays/:id/correction',
  rateLimit(60, 60_000),
  rateLimit(2000, 24 * 60 * 60_000),
  authMiddleware,
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info(
      { userId: user.id, role: user.role, essayId: id },
      '[API /essays/:id/correction]',
    );
    const essay = await db.query.essays.findFirst({
      where: eq(essays.id, id),
      with: { correction: true, student: { columns: { id: true, schoolId: true } } },
    });
    if (!essay) {
      routesLogger.warn({ id: id }, '[API /essays/:id/correction] essay not found');
      return c.json({ success: false, error: 'Not found' }, 404);
    }

    // Bug #162: 同样的跨校 IDOR 修复，与 /essays/:id 一致。
    const canAccess =
      essay.studentId === user.id ||
      user.role === UserRole.SUPER_ADMIN ||
      (user.role === UserRole.SCHOOL_ADMIN && essay.student?.schoolId === user.schoolId) ||
      (user.role === UserRole.TEACHER && (await assertStudentAccess(user, essay.studentId)));

    if (!canAccess) {
      routesLogger.warn(
        { userId: user.id, essayId: id },
        '[API /essays/:id/correction] access denied',
      );
      return c.json({ success: false, error: '无权查看' }, 403);
    }

    if (!essay.correction) {
      routesLogger.info({ essayId: id }, '[API /essays/:id/correction] no correction yet');
      return c.json({ success: false, error: '批改结果尚未生成' }, 404);
    }

    routesLogger.info({ essayId: id }, '[API /essays/:id/correction] returning correction');
    return c.json({ success: true, data: essay.correction });
  },
);

const essayReviewSchema = z
  .object({
    teacherReview: z.string().min(1, '评语不能为空').max(2000, '评语过长').optional(),
    // 教师评分使用百分制，后端按学段满分归一化后参与加权。
    teacherScore: z.number().min(0, '分数不能小于0').max(100, '分数不能大于100').optional(),
  })
  .refine((d) => d.teacherReview !== undefined || d.teacherScore !== undefined, {
    message: '至少需要提供评语或分数',
  });

app.put(
  '/essays/:id/review',
  // Bug #199: 教师复核作文无 rateLimit，可被脚本反复触发写库。
  rateLimit(30, 60_000),
  rateLimit(500, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', essayReviewSchema),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const { teacherReview, teacherScore } = c.req.valid('json');
    routesLogger.info(
      {
        userId: user.id,
        role: user.role,
        essayId: id,
        hasReview: teacherReview !== undefined,
        hasScore: teacherScore !== undefined,
      },
      '[API PUT /essays/:id/review]',
    );

    const essay = await db.query.essays.findFirst({
      where: eq(essays.id, id),
      with: { student: { columns: { id: true, schoolId: true } } },
    });
    if (!essay) {
      routesLogger.warn({ essayId: id }, '[API PUT /essays/:id/review] essay not found');
      return c.json({ success: false, error: '作文不存在' }, 404);
    }

    const canAccess =
      user.role === UserRole.SUPER_ADMIN ||
      (user.role === UserRole.SCHOOL_ADMIN && essay.student?.schoolId === user.schoolId) ||
      (user.role === UserRole.TEACHER && (await assertStudentAccess(user, essay.studentId)));

    if (!canAccess) {
      routesLogger.warn(
        { userId: user.id, essayId: id, role: user.role },
        '[API PUT /essays/:id/review] access denied',
      );
      return c.json({ success: false, error: '无权复核该作文' }, 403);
    }

    const now = new Date().toISOString();
    const [updated] = await db
      .update(essays)
      .set({
        ...(teacherReview !== undefined ? { teacherReview } : {}),
        ...(teacherScore !== undefined ? { teacherScore } : {}),
        updatedAt: now,
      })
      .where(eq(essays.id, id))
      .returning();

    await recalculateEssayTotalScore(id);

    const finalEssay = await db.query.essays.findFirst({
      where: eq(essays.id, id),
      with: { task: true, student: { columns: { id: true, schoolId: true } } },
    });

    routesLogger.info(
      { essayId: id, totalScore: finalEssay?.totalScore ?? null },
      '[API PUT /essays/:id/review] review saved and score recalculated',
    );
    return c.json({ success: true, data: finalEssay ?? updated });
  },
);

// Bug #251: 教师"全部作文"列表无 rateLimit；多表 JOIN 跑全表。
app.get(
  '/essays',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id, role: user.role }, '[API /essays]');
    let conditions: SQL[] = [];

    if (user.role === UserRole.TEACHER && user.schoolId) {
      const classIds = await db.query.classes.findMany({
        where: eq(classes.teacherId, user.id),
        columns: { id: true },
      });
      const ids = classIds.map((c) => c.id);
      if (ids.length === 0) {
        return c.json({ success: true, data: [] });
      }
      const enrollments = await db.query.classEnrollments.findMany({
        where: inArray(classEnrollments.classId, ids),
        columns: { userId: true },
      });
      const studentIds = enrollments.map((e) => e.userId);
      if (studentIds.length === 0) {
        return c.json({ success: true, data: [] });
      }
      conditions = studentIds.map((id) => eq(essays.studentId, id));
    } else if (user.role === UserRole.SCHOOL_ADMIN && user.schoolId) {
      // Bug #47: 之前 SCHOOL_ADMIN 完全没有范围过滤，会读到全校/所有学校的作文；
      // 改为通过 schoolId 过滤 users → essays。
      const schoolStudents = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.schoolId, user.schoolId), eq(users.role, UserRole.STUDENT)));
      const studentIds = schoolStudents.map((s) => s.id);
      if (studentIds.length === 0) {
        return c.json({ success: true, data: [] });
      }
      conditions = [inArray(essays.studentId, studentIds)];
    }

    const all = await db.query.essays.findMany({
      where: conditions ? and(...conditions) : undefined,
      orderBy: desc(essays.createdAt),
      limit: 100,
      with: { student: { columns: { id: true, name: true, studentNo: true } }, correction: true },
    });
    routesLogger.info({ userId: user.id, returning: all.length }, '[API /essays]');
    return c.json({ success: true, data: all });
  },
);

// ========== Tasks ==========
// Bug #227: 任务列表无 rateLimit；教师/学生可被脚本高频拉全表（典型 P1 读端点）。
// 限制 30/min + 1000/day。
app.get(
  '/tasks',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id, role: user.role }, '[API /tasks]');
    let list: (typeof essayTasks.$inferSelect)[];

    if (user.role === UserRole.STUDENT) {
      const enrollments = await db.query.classEnrollments.findMany({
        where: eq(classEnrollments.userId, user.id),
        columns: { classId: true },
      });
      const classIds = enrollments.map((e) => e.classId);
      list = await db.query.essayTasks.findMany({
        where:
          classIds.length > 0
            ? and(inArray(essayTasks.classId, classIds), eq(essayTasks.status, 'published'))
            : undefined,
        orderBy: desc(essayTasks.createdAt),
        limit: 50,
      });
    } else {
      list = await db.query.essayTasks.findMany({
        orderBy: desc(essayTasks.createdAt),
        limit: 50,
      });
    }

    routesLogger.info({ userId: user.id, returning: list.length }, '[API /tasks]');
    return c.json({ success: true, data: list });
  },
);

// Bug #228: 任务详情无 rateLimit；脚本可刷 ID 枚举。
app.get(
  '/tasks/:id',
  rateLimit(60, 60_000),
  rateLimit(2000, 24 * 60 * 60_000),
  authMiddleware,
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const task = await db.query.essayTasks.findFirst({ where: eq(essayTasks.id, id) });
    if (!task) return c.json({ success: false, error: 'Not found' }, 404);
    // 学生只能查看自己所在班级的任务；教师/管理员需有该班级访问权。
    if (user.role === UserRole.STUDENT) {
      const enrolled = await db.query.classEnrollments.findFirst({
        where: and(
          eq(classEnrollments.classId, task.classId),
          eq(classEnrollments.userId, user.id),
        ),
      });
      if (!enrolled) return c.json({ success: false, error: '无权访问' }, 403);
    } else if (!(await assertClassAccess(user, task.classId))) {
      return c.json({ success: false, error: '无权访问' }, 403);
    }
    return c.json({ success: true, data: task });
  },
);

const taskSchema = z
  .object({
    title: z.string().min(1, '请输入标题'),
    topicType: z.string().min(1, '请选择体裁'),
    requirements: z.string().min(1, '请输入要求'),
    keyPoints: z.array(z.string()).default([]),
    classId: z.string().min(1, '请选择班级'),
    wordLimitMin: z.number().int().min(20).max(500).default(80),
    wordLimitMax: z.number().int().min(20).max(500).default(125),
    dueDate: z.string().optional(),
    // 学段：junior=初中（默认），senior=高中
    stage: z.enum(['junior', 'senior']).default('junior'),
    // 高中题型：applied_writing=应用文写作，continuation_writing=读后续写（仅高中使用）
    seniorEssayType: z.enum(['applied_writing', 'continuation_writing']).optional(),
    // 读后续写专用：阅读原文
    readingPassage: z.string().optional(),
    // 读后续写专用：段首句
    continuationParagraphStarts: z.array(z.string()).optional(),
  })
  .refine((d) => d.wordLimitMin <= d.wordLimitMax, {
    // Bug #51: 创建/更新 task 时若 min > max，DB 会写入脏数据；前端/服务端字数校验
    // 会一直触发但后端又接受，这里强制 min <= max 拒绝。
    path: ['wordLimitMax'],
    message: '字数上限不能小于下限',
  });

app.post(
  '/tasks',
  // Bug #168: 创建作文任务无 rateLimit，teacher 可批量刷任务。
  rateLimit(20, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', taskSchema),
  async (c) => {
    const user = c.get('user');
    const data = c.req.valid('json');
    routesLogger.info(
      { userId: user.id, title: data.title, classId: data.classId },
      '[API POST /tasks]',
    );

    if (!(await assertClassAccess(user, data.classId))) {
      return c.json({ success: false, error: '无权为该班级创建任务' }, 403);
    }

    const now = new Date().toISOString();
    const id = randomUUID();

    const [task] = await db
      .insert(essayTasks)
      .values({
        id,
        ...data,
        keyPoints: JSON.stringify(data.keyPoints),
        continuationParagraphStarts: data.continuationParagraphStarts
          ? JSON.stringify(data.continuationParagraphStarts)
          : undefined,
        createdBy: user.id,
        status: 'draft',
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    routesLogger.info({ id: task.id, title: task.title }, '[API POST /tasks] task created');
    return c.json({ success: true, data: task });
  },
);

const aiTopicGenerateSchema = z.object({
  topic: z.string().min(1, '请输入主题').max(200, '主题过长'),
  topicType: z.string().optional(),
  gradeLevel: z.string().optional(),
  wordLimitMin: z.number().int().min(20).max(500).optional(),
  wordLimitMax: z.number().int().min(20).max(500).optional(),
});

const aiTopicResultSchema = z.object({
  title: z.string(),
  topicType: z.string(),
  topicCategory: z.string(),
  requirements: z.string(),
  keyPoints: z.array(z.string()),
  referenceEssay: z.string(),
});

app.post(
  '/tasks/ai-generate',
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  rateLimit(5, 60_000),
  // Bug #134: AI 生成题目单次成本高（≥1k tokens），加 50/day 防止误用/滥用把预算打光。
  rateLimit(50, 24 * 60 * 60_000),
  zValidator('json', aiTopicGenerateSchema),
  async (c) => {
    const user = c.get('user');
    const { topic, topicType, gradeLevel, wordLimitMin, wordLimitMax } = c.req.valid('json');
    const start = Date.now();
    routesLogger.info(
      { userId: user.id, topic: topic, topicType: topicType },
      '[API POST /tasks/ai-generate]',
    );

    const router = await getAiRouter();
    if (router.availableNames().length === 0) {
      return c.json({ success: false, error: 'AI 服务未配置，请联系管理员' }, 503);
    }

    const wlMin = wordLimitMin ?? 80;
    const wlMax = wordLimitMax ?? 125;
    const grade = gradeLevel ?? 'Grade 7-9 (Chinese middle school)';
    const typeHint = topicType
      ? `Suggested topic type: ${topicType}.`
      : 'Choose an appropriate topic type (narrative/argumentative/descriptive/practical).';

    const prompt = `You are an English writing teacher for Chinese middle school students. Generate a writing task based on the given topic. ${typeHint} The task must be suitable for ${grade} students with a target word count of ${wlMin}-${wlMax} words. Return JSON with: title (concise English title), topicType (one of narrative/argumentative/descriptive/practical), topicCategory (sub-category in English), requirements (detailed requirements in English, 2-4 sentences), keyPoints (3-5 bullet points students should cover, as string array), referenceEssay (a short model essay within the word limit). Topic: ${topic}`;

    try {
      const generated = await router.executeWithFallback('content', (provider) =>
        provider.completeStructured(prompt, aiTopicResultSchema, { maxOutputTokens: 1024 }),
      );
      const duration = Date.now() - start;
      routesLogger.info(
        { userId: user.id, title: generated.title, duration: duration },
        '[API POST /tasks/ai-generate] generated',
      );
      return c.json({ success: true, data: generated });
    } catch (err) {
      routesLogger.warn(
        { userId: user.id, error: err instanceof Error ? err.message : 'unknown' },
        '[API POST /tasks/ai-generate] AI call failed',
      );
      return c.json({ success: false, error: 'AI 生成失败，请稍后重试' }, 500);
    }
  },
);

app.put(
  '/tasks/:id/publish',
  // Bug #198: publish/close 缺限流；教师脚本失控可反复切状态。
  rateLimit(20, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, taskId: id }, '[API PUT /tasks/:id/publish]');

    const task = await db.query.essayTasks.findFirst({ where: eq(essayTasks.id, id) });
    if (!task) {
      return c.json({ success: false, error: '任务不存在' }, 404);
    }
    if (!(await assertClassAccess(user, task.classId))) {
      routesLogger.warn(
        { userId: user.id, taskId: id },
        '[API PUT /tasks/:id/publish] access denied',
      );
      return c.json({ success: false, error: '无权操作该任务' }, 403);
    }
    if (task.status === 'published') {
      return c.json({ success: false, error: '任务已发布' }, 400);
    }

    const now = new Date().toISOString();
    const [updated] = await db
      .update(essayTasks)
      .set({ status: 'published', updatedAt: now })
      .where(eq(essayTasks.id, id))
      .returning();

    routesLogger.info(
      { taskId: id, prevStatus: task.status },
      '[API PUT /tasks/:id/publish] published',
    );
    return c.json({ success: true, data: updated });
  },
);

app.put(
  '/tasks/:id/close',
  // Bug #198: 同 publish，加 20/min + 200/day。
  rateLimit(20, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, taskId: id }, '[API PUT /tasks/:id/close]');

    const task = await db.query.essayTasks.findFirst({ where: eq(essayTasks.id, id) });
    if (!task) {
      return c.json({ success: false, error: '任务不存在' }, 404);
    }
    if (!(await assertClassAccess(user, task.classId))) {
      routesLogger.warn(
        { userId: user.id, taskId: id },
        '[API PUT /tasks/:id/close] access denied',
      );
      return c.json({ success: false, error: '无权操作该任务' }, 403);
    }
    if (task.status === 'draft') {
      return c.json({ success: false, error: '草稿任务请先发布' }, 400);
    }
    if (task.status === 'closed') {
      return c.json({ success: false, error: '任务已结束' }, 400);
    }

    const now = new Date().toISOString();
    const [updated] = await db
      .update(essayTasks)
      .set({ status: 'closed', updatedAt: now })
      .where(eq(essayTasks.id, id))
      .returning();

    routesLogger.info({ taskId: id, prevStatus: task.status }, '[API PUT /tasks/:id/close] closed');
    return c.json({ success: true, data: updated });
  },
);

// ========== Teacher Classes ==========
// Bug #229: 教师班级列表无 rateLimit。
// Bug #PERF-5.1: 添加 60s 缓存，避免频繁加载班级列表 + enrollments JOIN。
app.get(
  '/teacher/classes',
  rateLimit(60, 60_000),
  rateLimit(2000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER),
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id }, '[API /teacher/classes]');

    const classStats = await memoizeAsync(`teacher_classes:${user.id}`, 60_000, async () => {
      const myClasses = await db.query.classes.findMany({
        where: eq(classes.teacherId, user.id),
        with: { enrollments: true },
      });

      return myClasses.map((cls) => ({
        id: cls.id,
        name: cls.name,
        grade: cls.grade,
        studentCount: (cls.enrollments ?? []).filter((e) => e.role === 'student').length,
      }));
    });

    routesLogger.info({ userId: user.id, returning: classStats.length }, '[API /teacher/classes]');
    return c.json({ success: true, data: classStats });
  },
);

// ========== Teacher Dashboard ==========
// Bug #230: 教师 dashboard 已有 60s memoize 缓存，但首次命中仍是多表 JOIN，限流防刷。
app.get(
  '/teacher/dashboard',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER),
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id }, '[API /teacher/dashboard]');

    const data = await memoizeAsync(`teacher_dash:${user.id}`, 60_000, async () => {
      const myClasses = await db.query.classes.findMany({
        where: eq(classes.teacherId, user.id),
        with: { enrollments: true },
      });

      const classIds = myClasses.map((cls) => cls.id);
      const allEnrollments = myClasses.flatMap((cls) => cls.enrollments ?? []);
      const studentIds = allEnrollments.filter((e) => e.role === 'student').map((e) => e.userId);

      const [recentTasks, recentEssays] = await Promise.all([
        db.query.essayTasks.findMany({
          where: classIds.length > 0 ? inArray(essayTasks.classId, classIds) : undefined,
          orderBy: desc(essayTasks.createdAt),
          limit: 5,
        }),
        studentIds.length > 0
          ? db.query.essays.findMany({
              where: inArray(essays.studentId, studentIds),
              orderBy: desc(essays.createdAt),
              limit: 10,
              with: {
                student: { columns: { id: true, name: true, studentNo: true } },
                task: true,
                correction: true,
              },
            })
          : Promise.resolve([]),
      ]);

      const pendingEssays = recentEssays.filter(
        (e) => e.status === 'pending' || e.status === 'correcting',
      ).length;
      const completedEssays = recentEssays.filter((e) => e.status === 'completed');
      const averageScore =
        completedEssays.length > 0
          ? completedEssays.reduce((sum, e) => sum + (e.totalScore ?? 0), 0) /
            completedEssays.length
          : null;

      const classStats = myClasses.map((cls) => ({
        id: cls.id,
        name: cls.name,
        grade: cls.grade,
        studentCount: (cls.enrollments ?? []).filter((e) => e.role === 'student').length,
      }));

      routesLogger.info(
        {
          userId: user.id,
          classes: myClasses.length,
          students: studentIds.length,
          pending: pendingEssays,
        },
        '[API /teacher/dashboard]',
      );

      return {
        stats: {
          totalClasses: myClasses.length,
          totalStudents: studentIds.length,
          pendingEssays,
          averageScore,
        },
        classes: classStats,
        recentTasks,
        recentEssays,
      };
    });

    return c.json({ success: true, data });
  },
);

// ========== Teacher Analytics ==========
app.get(
  '/teacher/analytics/class/:classId',
  // Bug #215: 班级分析无 rateLimit；教师脚本可定时拉全表做报表脱库。
  // 限制 20/min + 500/day。
  rateLimit(20, 60_000),
  rateLimit(500, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const classId = c.req.param('classId');
    const start = Date.now();
    routesLogger.info({ userId: user.id, classId: classId }, '[API /teacher/analytics/class]');

    // 1. 校验班级存在
    const cls = await db.query.classes.findFirst({ where: eq(classes.id, classId) });
    if (!cls) return c.json({ success: false, error: '班级不存在' }, 404);
    if (!(await assertClassAccess(user, classId))) {
      return c.json({ success: false, error: '无权访问该班级' }, 403);
    }

    // 2. 获取班级学生 IDs
    const enrollments = await db.query.classEnrollments.findMany({
      where: and(eq(classEnrollments.classId, classId), eq(classEnrollments.role, 'student')),
      columns: { userId: true },
    });
    const studentIds = enrollments.map((e) => e.userId);

    // Bug #PERF-2.3: 60s 缓存，避免教师频繁切换页面时重复加载全量作文 + correction。
    const data = await memoizeAsync(`teacher_analytics:${classId}`, 60_000, async () => {
      // 3. 获取班级所有已批改作文
      const allEssays =
        studentIds.length > 0
          ? await db.query.essays.findMany({
              where: inArray(essays.studentId, studentIds),
              with: { correction: true, task: true },
            })
          : [];
      const completedEssays = allEssays.filter((e) => e.status === 'completed' && e.correction);

      // 4. 平均分趋势：按 task 分组
      const taskMap = new Map<string, { taskTitle: string; scores: number[] }>();
      for (const e of completedEssays) {
        const taskId = e.taskId ?? 'no-task';
        const taskTitle = e.task?.title ?? '未命名任务';
        if (!taskMap.has(taskId)) taskMap.set(taskId, { taskTitle, scores: [] });
        if (e.totalScore !== null) taskMap.get(taskId)?.scores.push(e.totalScore);
      }
      const scoreTrend = Array.from(taskMap.entries())
        .map(([taskId, { taskTitle, scores }]) => ({
          taskId,
          taskTitle,
          averageScore: scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0,
          essayCount: scores.length,
        }))
        .sort((a, b) => b.essayCount - a.essayCount)
        .slice(0, 10);

      // 5. 分数分布
      const allScores = completedEssays
        .map((e) => e.totalScore)
        .filter((s): s is number => s !== null);
      const scoreDistribution = calculateScoreDistribution(allScores);

      // 6. 高频错误 Top10
      const allErrors: Array<{ type: string }> = [];
      for (const e of completedEssays) {
        try {
          const errs = JSON.parse(e.correction?.errors ?? '[]');
          if (Array.isArray(errs)) {
            for (const err of errs) {
              if (err.type) allErrors.push({ type: err.type });
            }
          }
        } catch {}
      }
      const topErrors = calculateErrorStats(allErrors).slice(0, 10);

      // 7. 体裁对比
      const topicTypeMap = new Map<string, { scores: number[]; count: number }>();
      for (const e of completedEssays) {
        const tt = e.task?.topicType ?? 'unknown';
        let entry = topicTypeMap.get(tt);
        if (!entry) {
          entry = { scores: [], count: 0 };
          topicTypeMap.set(tt, entry);
        }
        entry.count++;
        if (e.totalScore !== null) entry.scores.push(e.totalScore);
      }
      const topicTypeComparison = Array.from(topicTypeMap.entries()).map(
        ([topicType, { scores, count }]) => ({
          topicType,
          averageScore: scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0,
          essayCount: count,
        }),
      );

      const averageScore =
        allScores.length > 0 ? allScores.reduce((a, b) => a + b, 0) / allScores.length : null;

      return {
        totalEssays: completedEssays.length,
        averageScore,
        scoreTrend,
        scoreDistribution,
        topErrors,
        topicTypeComparison,
      };
    });

    const duration = Date.now() - start;

    routesLogger.info(
      { userId: user.id, classId: classId, essays: data.totalEssays, duration: duration },
      '[API /teacher/analytics/class]',
    );

    return c.json({
      success: true,
      data: {
        classId,
        className: cls.name,
        totalStudents: studentIds.length,
        ...data,
      },
    });
  },
);

app.get(
  '/teacher/analytics/student/:studentId',
  // Bug #215 续: 学生分析加 20/min + 500/day。
  rateLimit(20, 60_000),
  rateLimit(500, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const studentId = c.req.param('studentId');
    const start = Date.now();
    routesLogger.info(
      { userId: user.id, studentId: studentId },
      '[API /teacher/analytics/student]',
    );

    const student = await db.query.users.findFirst({ where: eq(users.id, studentId) });
    if (!student) return c.json({ success: false, error: '学生不存在' }, 404);
    if (!(await assertStudentAccess(user, studentId))) {
      return c.json({ success: false, error: '无权访问该学生' }, 403);
    }

    const studentEssays = await db.query.essays.findMany({
      where: eq(essays.studentId, studentId),
      orderBy: desc(essays.createdAt),
      limit: 20,
      with: { correction: true, task: true },
    });
    const completedEssays = studentEssays.filter((e) => e.status === 'completed' && e.correction);

    // 五维能力平均
    const abilities = { topicAdherence: 0, content: 0, language: 0, structure: 0, presentation: 0 };
    let abilityCount = 0;
    for (const e of completedEssays) {
      if (e.correction) {
        abilities.topicAdherence += e.correction.topicAdherenceScore ?? 0;
        abilities.content += e.correction.contentScore ?? 0;
        abilities.language += e.correction.languageScore ?? 0;
        abilities.structure += e.correction.structureScore ?? 0;
        abilities.presentation += e.correction.presentationScore ?? 0;
        abilityCount++;
      }
    }
    if (abilityCount > 0) {
      abilities.topicAdherence /= abilityCount;
      abilities.content /= abilityCount;
      abilities.language /= abilityCount;
      abilities.structure /= abilityCount;
      abilities.presentation /= abilityCount;
    }

    // 分数趋势
    const scoreTrend = completedEssays
      .slice()
      .reverse()
      .map((e) => ({
        essayId: e.id,
        title: e.title ?? e.task?.title ?? '未命名',
        score: e.totalScore ?? 0,
        submittedAt: e.submittedAt,
      }));

    // 错误分布
    const allErrors: Array<{ type: string }> = [];
    for (const e of completedEssays) {
      try {
        const errs = JSON.parse(e.correction?.errors ?? '[]');
        if (Array.isArray(errs))
          for (const err of errs) if (err.type) allErrors.push({ type: err.type });
      } catch {}
    }
    const errorDistribution = calculateErrorStats(allErrors);

    const allScores = completedEssays
      .map((e) => e.totalScore)
      .filter((s): s is number => s !== null);
    const averageScore =
      allScores.length > 0 ? allScores.reduce((a, b) => a + b, 0) / allScores.length : null;
    const duration = Date.now() - start;

    routesLogger.info(
      { userId: user.id, studentId: studentId, essays: completedEssays.length, duration: duration },
      '[API /teacher/analytics/student]',
    );

    return c.json({
      success: true,
      data: {
        studentId,
        studentName: student.name,
        totalEssays: completedEssays.length,
        averageScore,
        abilities,
        scoreTrend,
        errorDistribution,
        recentEssays: studentEssays.slice(0, 5).map((e) => ({
          id: e.id,
          title: e.title ?? e.task?.title ?? '未命名作文',
          status: e.status,
          totalScore: e.totalScore,
          wordCount: e.wordCount,
          submittedAt: e.submittedAt,
        })),
      },
    });
  },
);

app.get(
  '/teacher/analytics/class/:classId/export',
  // Bug #214: CSV 导出无 rateLimit + 班级作文全表查询，单班 1000+ 作文时响应体
  // 巨大。限制 5/min + 50/day。
  rateLimit(5, 60_000),
  rateLimit(50, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const classId = c.req.param('classId');
    const start = Date.now();
    routesLogger.info(
      { userId: user.id, classId: classId },
      '[API /teacher/analytics/class/export]',
    );

    const cls = await db.query.classes.findFirst({ where: eq(classes.id, classId) });
    if (!cls) return c.json({ success: false, error: '班级不存在' }, 404);
    if (!(await assertClassAccess(user, classId))) {
      return c.json({ success: false, error: '无权访问该班级' }, 403);
    }

    const enrollments = await db.query.classEnrollments.findMany({
      where: and(eq(classEnrollments.classId, classId), eq(classEnrollments.role, 'student')),
      columns: { userId: true },
    });
    const studentIds = enrollments.map((e) => e.userId);

    const allEssays =
      studentIds.length > 0
        ? await db.query.essays.findMany({
            where: inArray(essays.studentId, studentIds),
            with: {
              student: { columns: { id: true, name: true, studentNo: true } },
              task: true,
              correction: true,
            },
            orderBy: desc(essays.createdAt),
            // Bug #214 续: 加 limit 防止响应体过大；超出截断并加注释提示。
            limit: 5000,
          })
        : [];

    const escapeCSV = (val: string | number | null | undefined): string => {
      const s = String(val ?? '');
      if (/^[=@+\-]/.test(s)) {
        return `"'${s}"`;
      }
      if (/[",\n\r]/.test(s)) {
        return `"${s.replace(/"/g, '""')}"`;
      }
      return s;
    };
    const header = '学生姓名,学号,作文标题,体裁,词数,状态,总分,提交时间\n';
    const rows = allEssays
      .map((e) =>
        [
          escapeCSV(e.student?.name),
          escapeCSV(e.student?.studentNo),
          escapeCSV(e.title ?? e.task?.title),
          escapeCSV(e.task?.topicType),
          e.wordCount,
          e.status,
          e.totalScore ?? '',
          e.submittedAt,
        ].join(','),
      )
      .join('\n');
    const csv = `\uFEFF${header}${rows}`;
    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, classId: classId, rows: allEssays.length, duration: duration },
      '[API /teacher/analytics/class/export]',
    );

    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="class-${classId}-essays.csv"`,
      },
    });
  },
);

// ========== Teacher Students ==========
// Bug #231: 教师学生列表无 rateLimit；多表 JOIN（users + classEnrollments + essays）。
// Bug #PERF-5.2: 添加 60s 缓存，避免频繁加载学生列表 + 多表 JOIN。
// 注意：含 keyword 查询时不使用缓存，因为关键词变化频繁且个性化强。
app.get(
  '/teacher/students',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const classId = c.req.query('classId');
    const keyword = c.req.query('keyword')?.trim().toLowerCase();
    const start = Date.now();
    routesLogger.info(
      { userId: user.id, classId: classId ?? 'all', keyword: keyword ?? '' },
      '[API /teacher/students]',
    );

    // 含 keyword 查询不缓存，直接执行
    if (keyword) {
      // 确定查询的班级范围（按角色隔离，防止跨校/跨班 IDOR）
      let targetClassIds: string[] = [];
      if (classId) {
        if (!(await assertClassAccess(user, classId))) {
          return c.json({ success: false, error: '无权访问该班级' }, 403);
        }
        targetClassIds = [classId];
      } else if (user.role === UserRole.TEACHER) {
        const myClasses = await db.query.classes.findMany({
          where: eq(classes.teacherId, user.id),
          columns: { id: true },
        });
        targetClassIds = myClasses.map((c) => c.id);
      } else if (user.role === UserRole.SCHOOL_ADMIN && user.schoolId) {
        const schoolClasses = await db.query.classes.findMany({
          where: eq(classes.schoolId, user.schoolId),
          columns: { id: true },
        });
        targetClassIds = schoolClasses.map((c) => c.id);
      }
      // SUPER_ADMIN 且未指定 classId 时 targetClassIds 为空，下方查询全部学生。

      // 获取 enrollments
      const enrollments =
        targetClassIds.length > 0
          ? await db.query.classEnrollments.findMany({
              where: and(
                inArray(classEnrollments.classId, targetClassIds),
                eq(classEnrollments.role, 'student'),
              ),
              with: { class: { columns: { id: true, name: true, grade: true } } },
            })
          : user.role === UserRole.SUPER_ADMIN
            ? await db.query.classEnrollments.findMany({
                where: eq(classEnrollments.role, 'student'),
                with: { class: { columns: { id: true, name: true, grade: true } } },
                limit: 200,
              })
            : [];

      // 获取学生用户信息
      const studentIds = enrollments.map((e) => e.userId);
      const students =
        studentIds.length > 0
          ? await db.query.users.findMany({ where: inArray(users.id, studentIds) })
          : [];

      // 获取标签
      const tags =
        studentIds.length > 0
          ? await db.query.studentTags.findMany({
              where: inArray(studentTags.studentId, studentIds),
            })
          : [];
      const tagMap = new Map(tags.map((t) => [t.studentId, t.tag]));

      // Bug #PERF-2.1: 改用 SQL GROUP BY 聚合，避免加载所有学生全部作文到内存。
      const essayStats = new Map<string, { count: number; avgScore: number | null }>();
      if (studentIds.length > 0) {
        const statsRows = await db
          .select({
            studentId: essays.studentId,
            count: count(essays.id),
            avgScore: sql<number | null>`avg(${essays.totalScore})`,
          })
          .from(essays)
          .where(inArray(essays.studentId, studentIds))
          .groupBy(essays.studentId);
        for (const row of statsRows) {
          essayStats.set(row.studentId, {
            count: row.count,
            avgScore: row.avgScore !== null ? Number(row.avgScore) : null,
          });
        }
      }

      // 组装结果并过滤关键词
      let result = enrollments.map((en) => {
        const stu = students.find((s) => s.id === en.userId);
        const stat = essayStats.get(en.userId);
        return {
          id: en.userId,
          name: stu?.name ?? '',
          email: stu?.email ?? '',
          studentNo: stu?.studentNo ?? null,
          classId: en.classId,
          className: en.class?.name ?? '',
          grade: en.class?.grade ?? '',
          tag: tagMap.get(en.userId) ?? null,
          essayCount: stat?.count ?? 0,
          averageScore: stat?.avgScore ?? null,
        };
      });

      result = result.filter(
        (r) =>
          r.name.toLowerCase().includes(keyword) ||
          (r.studentNo ?? '').toLowerCase().includes(keyword) ||
          r.email.toLowerCase().includes(keyword),
      );

      const duration = Date.now() - start;
      routesLogger.info(
        { userId: user.id, returning: result.length, duration: duration },
        '[API /teacher/students] (with keyword)',
      );
      return c.json({ success: true, data: result });
    }

    // 无 keyword 时使用缓存
    const cacheKey = `teacher_students:${user.id}:${classId ?? 'all'}`;
    const result = await memoizeAsync(cacheKey, 60_000, async () => {
      // 确定查询的班级范围（按角色隔离，防止跨校/跨班 IDOR）
      let targetClassIds: string[] = [];
      if (classId) {
        if (!(await assertClassAccess(user, classId))) {
          throw new Error('无权访问该班级');
        }
        targetClassIds = [classId];
      } else if (user.role === UserRole.TEACHER) {
        const myClasses = await db.query.classes.findMany({
          where: eq(classes.teacherId, user.id),
          columns: { id: true },
        });
        targetClassIds = myClasses.map((c) => c.id);
      } else if (user.role === UserRole.SCHOOL_ADMIN && user.schoolId) {
        const schoolClasses = await db.query.classes.findMany({
          where: eq(classes.schoolId, user.schoolId),
          columns: { id: true },
        });
        targetClassIds = schoolClasses.map((c) => c.id);
      }
      // SUPER_ADMIN 且未指定 classId 时 targetClassIds 为空，下方查询全部学生。

      // 获取 enrollments
      const enrollments =
        targetClassIds.length > 0
          ? await db.query.classEnrollments.findMany({
              where: and(
                inArray(classEnrollments.classId, targetClassIds),
                eq(classEnrollments.role, 'student'),
              ),
              with: { class: { columns: { id: true, name: true, grade: true } } },
            })
          : user.role === UserRole.SUPER_ADMIN
            ? await db.query.classEnrollments.findMany({
                where: eq(classEnrollments.role, 'student'),
                with: { class: { columns: { id: true, name: true, grade: true } } },
                limit: 200,
              })
            : [];

      // 获取学生用户信息
      const studentIds = enrollments.map((e) => e.userId);
      const students =
        studentIds.length > 0
          ? await db.query.users.findMany({ where: inArray(users.id, studentIds) })
          : [];

      // 获取标签
      const tags =
        studentIds.length > 0
          ? await db.query.studentTags.findMany({
              where: inArray(studentTags.studentId, studentIds),
            })
          : [];
      const tagMap = new Map(tags.map((t) => [t.studentId, t.tag]));

      // Bug #PERF-2.1: 改用 SQL GROUP BY 聚合，避免加载所有学生全部作文到内存。
      const essayStats = new Map<string, { count: number; avgScore: number | null }>();
      if (studentIds.length > 0) {
        const statsRows = await db
          .select({
            studentId: essays.studentId,
            count: count(essays.id),
            avgScore: sql<number | null>`avg(${essays.totalScore})`,
          })
          .from(essays)
          .where(inArray(essays.studentId, studentIds))
          .groupBy(essays.studentId);
        for (const row of statsRows) {
          essayStats.set(row.studentId, {
            count: row.count,
            avgScore: row.avgScore !== null ? Number(row.avgScore) : null,
          });
        }
      }

      // 组装结果
      return enrollments.map((en) => {
        const stu = students.find((s) => s.id === en.userId);
        const stat = essayStats.get(en.userId);
        return {
          id: en.userId,
          name: stu?.name ?? '',
          email: stu?.email ?? '',
          studentNo: stu?.studentNo ?? null,
          classId: en.classId,
          className: en.class?.name ?? '',
          grade: en.class?.grade ?? '',
          tag: tagMap.get(en.userId) ?? null,
          essayCount: stat?.count ?? 0,
          averageScore: stat?.avgScore ?? null,
        };
      });
    });

    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, returning: result.length, duration: duration },
      '[API /teacher/students] (cached)',
    );
    return c.json({ success: true, data: result });
  },
);

// Bug #232: 教师学生详情无 rateLimit。
app.get(
  '/teacher/students/:id',
  rateLimit(60, 60_000),
  rateLimit(2000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const studentId = c.req.param('id');
    const start = Date.now();
    routesLogger.info({ userId: user.id, studentId: studentId }, '[API /teacher/students/:id]');

    const student = await db.query.users.findFirst({ where: eq(users.id, studentId) });
    if (!student) return c.json({ success: false, error: '学生不存在' }, 404);
    if (!(await assertStudentAccess(user, studentId))) {
      return c.json({ success: false, error: '无权访问该学生' }, 403);
    }

    const enrollments = await db.query.classEnrollments.findMany({
      where: eq(classEnrollments.userId, studentId),
      with: { class: true },
    });

    const tag = await db.query.studentTags.findFirst({
      where: eq(studentTags.studentId, studentId),
    });

    const recentEssays = await db.query.essays.findMany({
      where: eq(essays.studentId, studentId),
      orderBy: desc(essays.createdAt),
      limit: 10,
      with: { task: true, correction: true },
    });

    const completedEssays = recentEssays.filter((e) => e.status === 'completed');
    const allScores = completedEssays
      .map((e) => e.totalScore)
      .filter((s): s is number => s !== null);
    const averageScore =
      allScores.length > 0 ? allScores.reduce((a, b) => a + b, 0) / allScores.length : null;

    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, studentId: studentId, essays: recentEssays.length, duration: duration },
      '[API /teacher/students/:id]',
    );

    return c.json({
      success: true,
      data: {
        id: student.id,
        name: student.name,
        email: student.email,
        studentNo: student.studentNo,
        classes: enrollments.map((en) => ({
          id: en.classId,
          name: en.class?.name,
          grade: en.class?.grade,
        })),
        tag: tag?.tag ?? null,
        averageScore,
        essayCount: recentEssays.length,
        recentEssays: recentEssays.map((e) => ({
          id: e.id,
          title: e.title ?? e.task?.title ?? '未命名',
          status: e.status,
          totalScore: e.totalScore,
          wordCount: e.wordCount,
          submittedAt: e.submittedAt,
          topicType: e.task?.topicType ?? null,
        })),
      },
    });
  },
);

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (inQuotes) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      fields.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields.map((f) => f.trim());
}

const importSchema = z.object({
  classId: z.string().min(1, '请选择班级'),
  csv: z.string().min(1, 'CSV 内容不能为空'),
});

app.post(
  '/teacher/students/import',
  // Bug #166: CSV 导入无 rateLimit，teacher 失误可塞 10MB CSV 反复提交。
  rateLimit(5, 60_000),
  rateLimit(50, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', importSchema),
  async (c) => {
    const user = c.get('user');
    const { classId, csv } = c.req.valid('json');
    const start = Date.now();
    routesLogger.info({ userId: user.id, classId: classId }, '[API /teacher/students/import]');

    // Bug #167: 限制单次导入最大行数 + CSV 字节数，避免一个请求塞 10 万行
    // 把 DB + bcrypt 写满整分钟。
    if (csv.length > 1_000_000) {
      return c.json({ success: false, error: 'CSV 过大，请拆成多次导入（单次 ≤ 1MB）' }, 400);
    }
    const lines = csv.trim().split(/\r?\n/);
    if (lines.length > 1001) {
      return c.json({ success: false, error: '单次最多导入 1000 名学生，请拆成多次' }, 400);
    }

    const cls = await db.query.classes.findFirst({ where: eq(classes.id, classId) });
    if (!cls) return c.json({ success: false, error: '班级不存在' }, 404);
    if (!(await assertClassAccess(user, classId))) {
      return c.json({ success: false, error: '无权操作该班级' }, 403);
    }

    if (lines.length === 0) return c.json({ success: false, error: 'CSV 为空' }, 400);

    const header = lines[0].toLowerCase().trim();
    const expectedHeader = 'name,email,studentno';
    if (header !== expectedHeader) {
      return c.json(
        {
          success: false,
          error: `CSV 表头应为 "${expectedHeader}"，实际为 "${header}"`,
        },
        400,
      );
    }

    const results: Array<{
      line: number;
      name: string;
      email: string;
      success: boolean;
      password?: string;
      error?: string;
    }> = [];
    let successCount = 0;
    const now = new Date().toISOString();

    // 为每个学生生成 8 位随机密码（避免共享默认密码 123456 的安全风险）。
    const generateRandomPassword = (): string =>
      Array.from({ length: 8 }, () => {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
        return chars[Math.floor(Math.random() * chars.length)];
      }).join('');

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = parseCsvLine(line);
      if (parts.length < 2) {
        results.push({ line: i + 1, name: '', email: '', success: false, error: '字段不足' });
        continue;
      }
      const [rawName, rawEmail, rawStudentNo] = parts;
      // Bug #120: 邮箱做小写 + trim 规范化；Bug #121: name 限长防止 XSS 攻击向量/排版错乱。
      const name = (rawName ?? '').slice(0, 100);
      const email = (rawEmail ?? '').toLowerCase().trim();
      const studentNo = (rawStudentNo ?? '').slice(0, 50);
      if (!name || !email) {
        results.push({
          line: i + 1,
          name,
          email,
          success: false,
          error: '姓名和邮箱必填',
        });
        continue;
      }

      try {
        // Bug #122: 之前只查 users.findFirst 做软去重，并发导入同邮箱会双写；
        // 改为先尝试 INSERT 并捕获 users.email UNIQUE 冲突转为"邮箱已存在"错误。
        const userId = randomUUID();
        const password = generateRandomPassword();
        const passwordHash = await bcrypt.hash(password, 10);
        // Bug #SEC-3.2: 将 user INSERT + enrollment INSERT 包裹在事务中，
        // 避免 user 创建成功但 enrollment 失败时留下未分班的孤儿用户。
        try {
          await db.transaction(async (tx) => {
            await tx.insert(users).values({
              id: userId,
              email,
              passwordHash,
              name,
              role: UserRole.STUDENT,
              schoolId: cls.schoolId,
              studentNo: studentNo || null,
              createdAt: now,
              updatedAt: now,
            });
            await tx.insert(classEnrollments).values({
              id: randomUUID(),
              classId,
              userId,
              role: 'student',
              createdAt: now,
            });
          });
        } catch (insertErr) {
          const msg = insertErr instanceof Error ? insertErr.message : String(insertErr);
          if (/UNIQUE.*users_email|users\.email/i.test(msg) || msg.includes('UNIQUE')) {
            results.push({
              line: i + 1,
              name,
              email,
              success: false,
              error: '邮箱已存在',
            });
            continue;
          }
          throw insertErr;
        }
        results.push({ line: i + 1, name, email, success: true, password });
        successCount++;
      } catch (err) {
        results.push({
          line: i + 1,
          name,
          email,
          success: false,
          error: err instanceof Error ? err.message : '未知错误',
        });
      }
    }

    const duration = Date.now() - start;
    routesLogger.info(
      {
        userId: user.id,
        classId: classId,
        success: successCount,
        total: lines.length - 1,
        duration: duration,
      },
      '[API /teacher/students/import]',
    );

    return c.json({
      success: true,
      data: { successCount, totalCount: lines.length - 1, results },
    });
  },
);

const tagSchema = z.object({
  tag: z.enum([StudentTag.EXCELLENT, StudentTag.GOOD, StudentTag.IMPROVING, StudentTag.ATTENTION]),
});

app.patch(
  '/teacher/students/:id/tags',
  // Bug #203: 打标无 rateLimit + 之前 findFirst+insert 是 TOCTOU 竞态。
  // 限制 30/min + 500/day（一个班 30-50 人，频繁调重也不应超 500）。
  rateLimit(30, 60_000),
  rateLimit(500, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', tagSchema),
  async (c) => {
    const user = c.get('user');
    const studentId = c.req.param('id');
    const { tag } = c.req.valid('json');
    const start = Date.now();
    routesLogger.info(
      { userId: user.id, studentId: studentId, tag: tag },
      '[API /teacher/students/:id/tags]',
    );

    const student = await db.query.users.findFirst({ where: eq(users.id, studentId) });
    if (!student) return c.json({ success: false, error: '学生不存在' }, 404);
    if (!(await assertStudentAccess(user, studentId))) {
      return c.json({ success: false, error: '无权操作该学生' }, 403);
    }

    const now = new Date().toISOString();
    // Bug #203 续: 改用 onConflictDoUpdate 原子 upsert（student_tags.studentId
    // 有 unique 约束），避免并发打标触发 UNIQUE 冲突。
    await db
      .insert(studentTags)
      .values({
        id: randomUUID(),
        studentId,
        tag,
        updatedBy: user.id,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: studentTags.studentId,
        set: { tag, updatedBy: user.id, updatedAt: now },
      });

    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, studentId: studentId, tag: tag, duration: duration },
      '[API /teacher/students/:id/tags]',
    );
    return c.json({ success: true, data: { studentId, tag } });
  },
);

// ========== Teacher Resources ==========
// Bug #234: 教师资源列表无 rateLimit；带 creator JOIN。
app.get(
  '/teacher/resources',
  rateLimit(60, 60_000),
  rateLimit(2000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const type = c.req.query('type');
    const topicType = c.req.query('topicType');
    const difficulty = c.req.query('difficulty');
    const limit = parsePositiveInt(c.req.query('limit'), 50, 200);
    const start = Date.now();
    routesLogger.info(
      {
        userId: user.id,
        type: type ?? 'all',
        topicType: topicType ?? 'all',
        difficulty: difficulty ?? 'all',
      },
      '[API /teacher/resources]',
    );

    const conditions: ReturnType<typeof eq>[] = [];
    if (type) conditions.push(eq(teachingResources.type, type));
    if (topicType) conditions.push(eq(teachingResources.topicType, topicType));
    if (difficulty) conditions.push(eq(teachingResources.difficulty, difficulty));

    const list = await db.query.teachingResources.findMany({
      where: conditions.length > 0 ? and(...conditions) : undefined,
      orderBy: desc(teachingResources.createdAt),
      limit: Math.min(limit, 200),
      with: { creator: { columns: { id: true, name: true } } },
    });
    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, returning: list.length, duration: duration },
      '[API /teacher/resources]',
    );
    return c.json({ success: true, data: list });
  },
);

const resourceSchema = z.object({
  type: z.enum([
    TeachingResourceType.SAMPLE,
    TeachingResourceType.SENTENCE,
    TeachingResourceType.CONNECTOR,
    TeachingResourceType.ERROR_CASE,
  ]),
  title: z.string().min(1, '请输入标题'),
  topicType: z.string().optional(),
  difficulty: z.enum(['easy', 'medium', 'hard']).default('medium'),
  content: z.string().min(1, '请输入内容'),
  highlights: z.string().default(''),
  tags: z.array(z.string()).default([]),
});

app.post(
  '/teacher/resources',
  // Bug #201: 资源创建无 rateLimit；teacher 脚本失控或前端 bug 可批量刷资源。
  rateLimit(20, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', resourceSchema),
  async (c) => {
    const user = c.get('user');
    const data = c.req.valid('json');
    const start = Date.now();
    routesLogger.info(
      { userId: user.id, type: data.type, title: data.title },
      '[API POST /teacher/resources]',
    );

    const now = new Date().toISOString();
    const id = randomUUID();
    // Bug #201 续: 之前 findFirst+insert 是 TOCTOU 竞态——两个并发请求都通过
    // findFirst 检查，又都成功 INSERT。teaching_resources 表目前没有 (type, title)
    // 的 UNIQUE 约束（加 unique index 需要 DB 迁移），所以必须在事务里包住。
    // better-sqlite3 同一进程事务是串行的（SQLite 写锁），所以事务内 findFirst
    // 之后另一个并发请求会被阻塞直到本次提交，第二次进入事务时 findFirst 就能
    // 看到上一笔记录，从而返回 409。
    type ResourceRow = typeof teachingResources.$inferSelect;
    let resource: ResourceRow | null = null;
    let duplicate: { id: string } | null = null;
    try {
      const result = await db.transaction(async (tx) => {
        // 用 tx.select 而非 tx.query，兼容 Drizzle 0.38 中 tx 对象的 query API 行为。
        const existingRows = await tx
          .select({ id: teachingResources.id })
          .from(teachingResources)
          .where(
            and(eq(teachingResources.type, data.type), eq(teachingResources.title, data.title)),
          )
          .limit(1);
        if (existingRows.length > 0) {
          return { resource: null, duplicate: { id: existingRows[0]?.id } } as const;
        }
        const [row] = await tx
          .insert(teachingResources)
          .values({
            id,
            type: data.type,
            title: data.title,
            topicType: data.topicType ?? null,
            difficulty: data.difficulty,
            content: data.content,
            highlights: data.highlights,
            tags: JSON.stringify(data.tags),
            createdBy: user.id,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        return { resource: row, duplicate: null } as const;
      });
      resource = result.resource;
      duplicate = result.duplicate;
    } catch (txErr) {
      // 事务回滚后抛出统一 500，避免泄漏内部错误。
      routesLogger.error(
        { err: txErr instanceof Error ? txErr.message : 'unknown' },
        '[API POST /teacher/resources] transaction error',
      );
      return c.json({ success: false, error: '创建资源失败' }, 500);
    }

    if (duplicate) {
      routesLogger.warn(
        { userId: user.id, type: data.type, title: data.title },
        '[API POST /teacher/resources] duplicate title',
      );
      return c.json({ success: false, error: '该类型下已存在同名资源' }, 409);
    }
    if (!resource) {
      return c.json({ success: false, error: '创建资源失败' }, 500);
    }
    const duration = Date.now() - start;
    routesLogger.info(
      { id: resource.id, duration: duration },
      '[API POST /teacher/resources] created',
    );
    return c.json({ success: true, data: resource });
  },
);

// Bug #235: 资源详情无 rateLimit。
app.get(
  '/teacher/resources/:id',
  rateLimit(60, 60_000),
  rateLimit(2000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const start = Date.now();
    routesLogger.info({ userId: user.id, id: id }, '[API /teacher/resources/:id]');

    const resource = await db.query.teachingResources.findFirst({
      where: eq(teachingResources.id, id),
      with: { creator: { columns: { id: true, name: true } } },
    });
    if (!resource) return c.json({ success: false, error: '资源不存在' }, 404);

    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, id: id, duration: duration },
      '[API /teacher/resources/:id]',
    );
    return c.json({ success: true, data: resource });
  },
);

const updateResourceSchema = z.object({
  title: z.string().min(1).optional(),
  topicType: z.string().optional(),
  difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
  content: z.string().min(1).optional(),
  highlights: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

// Bug #236: 资源编辑无 rateLimit。
app.patch(
  '/teacher/resources/:id',
  rateLimit(30, 60_000),
  rateLimit(500, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', updateResourceSchema),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const data = c.req.valid('json');
    const start = Date.now();
    routesLogger.info({ userId: user.id, id: id }, '[API PATCH /teacher/resources/:id]');

    const existing = await db.query.teachingResources.findFirst({
      where: eq(teachingResources.id, id),
    });
    if (!existing) return c.json({ success: false, error: '资源不存在' }, 404);

    // Bug #159: 之前只对 TEACHER 校验 createdBy，SCHOOL_ADMIN 可以改/删任意学校的资源（IDOR）。
    // 改为：教师必须是创建者；学校管理员必须是创建者所在学校的 admin；超级管理员允许所有。
    if (user.role === UserRole.TEACHER && existing.createdBy !== user.id) {
      return c.json({ success: false, error: '无权修改他人的资源' }, 403);
    }
    if (user.role === UserRole.SCHOOL_ADMIN) {
      const creator = await db.query.users.findFirst({
        where: eq(users.id, existing.createdBy),
        columns: { schoolId: true },
      });
      if (!creator || creator.schoolId !== user.schoolId) {
        return c.json({ success: false, error: '无权修改其他学校的资源' }, 403);
      }
    }

    const now = new Date().toISOString();
    const updateData: Record<string, unknown> = { updatedAt: now };
    if (data.title !== undefined) updateData.title = data.title;
    if (data.topicType !== undefined) updateData.topicType = data.topicType;
    if (data.difficulty !== undefined) updateData.difficulty = data.difficulty;
    if (data.content !== undefined) updateData.content = data.content;
    if (data.highlights !== undefined) updateData.highlights = data.highlights;
    if (data.tags !== undefined) updateData.tags = JSON.stringify(data.tags);

    const [updated] = await db
      .update(teachingResources)
      .set(updateData)
      .where(eq(teachingResources.id, id))
      .returning();
    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, id: id, duration: duration },
      '[API PATCH /teacher/resources/:id]',
    );
    return c.json({ success: true, data: updated });
  },
);

// Bug #237: 资源删除无 rateLimit。
app.delete(
  '/teacher/resources/:id',
  rateLimit(30, 60_000),
  rateLimit(500, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const start = Date.now();
    routesLogger.info({ userId: user.id, id: id }, '[API DELETE /teacher/resources/:id]');

    const existing = await db.query.teachingResources.findFirst({
      where: eq(teachingResources.id, id),
    });
    if (!existing) return c.json({ success: false, error: '资源不存在' }, 404);

    // Bug #159: 同样的 IDOR 修复，与 PATCH 路径一致。
    if (user.role === UserRole.TEACHER && existing.createdBy !== user.id) {
      return c.json({ success: false, error: '无权删除他人的资源' }, 403);
    }
    if (user.role === UserRole.SCHOOL_ADMIN) {
      const creator = await db.query.users.findFirst({
        where: eq(users.id, existing.createdBy),
        columns: { schoolId: true },
      });
      if (!creator || creator.schoolId !== user.schoolId) {
        return c.json({ success: false, error: '无权删除其他学校的资源' }, 403);
      }
    }

    await db.delete(teachingResources).where(eq(teachingResources.id, id));
    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, id: id, duration: duration },
      '[API DELETE /teacher/resources/:id]',
    );
    return c.json({ success: true });
  },
);

// ========== Model Essay Close Reading & Imitation ==========

function parseModelEssayAnalysis(value: string | null | undefined) {
  try {
    const parsed = JSON.parse(value ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return null;
}

function toTeachingResourceWithAnalysis(
  r: typeof teachingResources.$inferSelect,
): Record<string, unknown> {
  return {
    ...r,
    tags: safeJsonArray(r.tags),
    analysis: parseModelEssayAnalysis(r.analysis),
  };
}

// POST /teacher/resources/:id/analyze - 教师触发 AI 范文解析
app.post(
  '/teacher/resources/:id/analyze',
  rateLimit(10, 60_000),
  rateLimit(100, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const start = Date.now();
    routesLogger.info({ userId: user.id, id }, '[API POST /teacher/resources/:id/analyze]');

    const existing = await db.query.teachingResources.findFirst({
      where: eq(teachingResources.id, id),
    });
    if (!existing) return c.json({ success: false, error: '资源不存在' }, 404);
    if (existing.type !== TeachingResourceType.SAMPLE) {
      return c.json({ success: false, error: '仅范文类型资源支持解析' }, 400);
    }

    if (user.role === UserRole.TEACHER && existing.createdBy !== user.id) {
      return c.json({ success: false, error: '无权解析他人的资源' }, 403);
    }
    if (user.role === UserRole.SCHOOL_ADMIN) {
      const creator = await db.query.users.findFirst({
        where: eq(users.id, existing.createdBy),
        columns: { schoolId: true },
      });
      if (!creator || creator.schoolId !== user.schoolId) {
        return c.json({ success: false, error: '无权解析其他学校的资源' }, 403);
      }
    }

    const router = await getAiRouter();
    try {
      const analysis = await analyzeModelEssay(
        router,
        existing.content,
        existing.title,
        existing.topicType,
        (existing.stage as EducationStageValue) ?? 'junior',
      );
      const now = new Date().toISOString();
      const [updated] = await db
        .update(teachingResources)
        .set({ analysis: JSON.stringify(analysis), updatedAt: now })
        .where(eq(teachingResources.id, id))
        .returning();
      const duration = Date.now() - start;
      routesLogger.info({ userId: user.id, id, duration }, '[API analyze model essay] done');
      return c.json({ success: true, data: toTeachingResourceWithAnalysis(updated) });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown', userId: user.id, id },
        '[API analyze model essay] failed',
      );
      return c.json({ success: false, error: 'AI 解析失败，请稍后重试' }, 500);
    }
  },
);

// GET /student/model-essays - 学生范文列表
app.get(
  '/student/model-essays',
  rateLimit(60, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const topicType = c.req.query('topicType');
    const difficulty = c.req.query('difficulty');
    const limit = parsePositiveInt(c.req.query('limit'), 50, 200);
    routesLogger.info({ userId: user.id }, '[API /student/model-essays]');

    const conditions: ReturnType<typeof eq>[] = [
      eq(teachingResources.type, TeachingResourceType.SAMPLE),
    ];
    if (topicType) conditions.push(eq(teachingResources.topicType, topicType));
    if (difficulty) conditions.push(eq(teachingResources.difficulty, difficulty));

    const list = await db.query.teachingResources.findMany({
      where: and(...conditions),
      orderBy: desc(teachingResources.createdAt),
      limit: Math.min(limit, 200),
      with: { creator: { columns: { id: true, name: true } } },
    });

    return c.json({
      success: true,
      data: list.map((r) => toTeachingResourceWithAnalysis(r)),
    });
  },
);

// GET /student/model-essays/:id - 学生范文详情（含解析）
app.get(
  '/student/model-essays/:id',
  rateLimit(60, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, id }, '[API /student/model-essays/:id]');

    const resource = await db.query.teachingResources.findFirst({
      where: and(
        eq(teachingResources.id, id),
        eq(teachingResources.type, TeachingResourceType.SAMPLE),
      ),
      with: { creator: { columns: { id: true, name: true } } },
    });
    if (!resource) return c.json({ success: false, error: '范文不存在' }, 404);

    const imitations = await db.query.modelEssayImitations.findMany({
      where: and(
        eq(modelEssayImitations.resourceId, id),
        eq(modelEssayImitations.studentId, user.id),
      ),
      orderBy: desc(modelEssayImitations.createdAt),
      limit: 10,
    });

    return c.json({
      success: true,
      data: {
        resource: toTeachingResourceWithAnalysis(resource),
        myImitations: imitations.map((i) => ({
          ...i,
          feedback: safeJsonObject(i.feedback),
        })),
      },
    });
  },
);

// POST /student/model-essays/:id/imitate - 提交仿写
app.post(
  '/student/model-essays/:id/imitate',
  rateLimit(20, 60_000),
  rateLimit(100, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator(
    'json',
    z.object({
      title: z.string().optional(),
      content: z.string().min(1, '请输入仿写内容'),
    }),
  ),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const data = c.req.valid('json');
    const start = Date.now();
    routesLogger.info({ userId: user.id, id }, '[API POST /student/model-essays/:id/imitate]');

    const resource = await db.query.teachingResources.findFirst({
      where: and(
        eq(teachingResources.id, id),
        eq(teachingResources.type, TeachingResourceType.SAMPLE),
      ),
    });
    if (!resource) return c.json({ success: false, error: '范文不存在' }, 404);

    const wordCount = countWords(data.content);
    const now = new Date().toISOString();
    const imitationId = randomUUID();
    const [imitation] = await db
      .insert(modelEssayImitations)
      .values({
        id: imitationId,
        resourceId: id,
        studentId: user.id,
        title: data.title ?? null,
        content: data.content,
        wordCount,
        status: 'pending',
        score: null,
        feedback: JSON.stringify({}),
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    // 异步 AI 批改通过 BullMQ 队列投递，避免 serverless 进程退出导致任务丢失
    try {
      await addModelEssayImitationCorrectionJob(imitationId);
    } catch (enqueueErr) {
      routesLogger.error(
        { err: enqueueErr instanceof Error ? enqueueErr.message : 'unknown', imitationId },
        '[API imitate] failed to enqueue correction job',
      );
      // 入队失败时保持 pending，让前端可手动重试或后台自动重试
    }

    const duration = Date.now() - start;
    routesLogger.info({ userId: user.id, id, imitationId, duration }, '[API imitate] submitted');
    return c.json({
      success: true,
      data: {
        ...imitation,
        feedback: safeJsonObject(imitation.feedback),
      },
    });
  },
);

// GET /student/model-essays/:id/imitations - 查询我的仿写
app.get(
  '/student/model-essays/:id/imitations',
  rateLimit(60, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, id }, '[API /student/model-essays/:id/imitations]');

    const list = await db.query.modelEssayImitations.findMany({
      where: and(
        eq(modelEssayImitations.resourceId, id),
        eq(modelEssayImitations.studentId, user.id),
      ),
      orderBy: desc(modelEssayImitations.createdAt),
      limit: 50,
    });

    return c.json({
      success: true,
      data: list.map((i) => ({ ...i, feedback: safeJsonObject(i.feedback) })),
    });
  },
);

// GET /teacher/model-essays/:id/statistics - 教师查看某范文的学生仿写统计
app.get(
  '/teacher/model-essays/:id/statistics',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, id }, '[API /teacher/model-essays/:id/statistics]');

    const resource = await db.query.teachingResources.findFirst({
      where: eq(teachingResources.id, id),
    });
    if (!resource) return c.json({ success: false, error: '范文不存在' }, 404);
    if (resource.type !== TeachingResourceType.SAMPLE) {
      return c.json({ success: false, error: '仅范文类型资源支持统计' }, 400);
    }

    if (user.role === UserRole.TEACHER && resource.createdBy !== user.id) {
      return c.json({ success: false, error: '无权查看他人的资源统计' }, 403);
    }
    if (user.role === UserRole.SCHOOL_ADMIN) {
      const creator = await db.query.users.findFirst({
        where: eq(users.id, resource.createdBy),
        columns: { schoolId: true },
      });
      if (!creator || creator.schoolId !== user.schoolId) {
        return c.json({ success: false, error: '无权查看其他学校的资源统计' }, 403);
      }
    }

    const imitations = await db.query.modelEssayImitations.findMany({
      where: eq(modelEssayImitations.resourceId, id),
      with: { student: { columns: { id: true, name: true, studentNo: true } } },
      orderBy: desc(modelEssayImitations.createdAt),
      limit: 500,
    });

    const completed = imitations.filter((i) => i.status === 'completed');
    const avgScore =
      completed.length > 0
        ? Math.round(completed.reduce((sum, i) => sum + (i.score ?? 0), 0) / completed.length)
        : null;

    return c.json({
      success: true,
      data: {
        resource: toTeachingResourceWithAnalysis(resource),
        total: imitations.length,
        completed: completed.length,
        correcting: imitations.filter((i) => i.status === 'correcting').length,
        failed: imitations.filter((i) => i.status === 'failed').length,
        averageScore: avgScore,
        submissions: imitations.map((i) => ({
          ...i,
          feedback: safeJsonObject(i.feedback),
          student: i.student ?? undefined,
        })),
      },
    });
  },
);

// ========== Student Helpers ==========
function safeJsonArray(s: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(s ?? '[]');
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function safeJsonObject(s: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(s ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

// Helper to map questionBank DB row to QuestionBankItem type
function toQuestionBankItem(r: typeof questionBank.$inferSelect): QuestionBankItem {
  return {
    id: r.id,
    topicType: r.topicType,
    topicCategory: r.topicCategory,
    title: r.title,
    requirements: r.requirements,
    keyPoints: safeJsonArray(r.keyPoints),
    referenceEssay: r.referenceEssay,
    wordLimitMin: r.wordLimitMin,
    wordLimitMax: r.wordLimitMax,
    timeLimitMinutes: r.timeLimitMinutes,
    difficulty: r.difficulty as QuestionBankItem['difficulty'],
    source: r.source,
    stage: (r.stage as QuestionBankItem['stage']) ?? 'junior',
    seniorEssayType: (r.seniorEssayType as QuestionBankItem['seniorEssayType']) ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

// Helper for AI assistant routes - reduces duplication across polish/upgrade/synonym/grammar
async function handleAiAssistantRequest<T>(
  userId: string,
  mode: AiAssistantModeValue,
  inputText: string,
  aiCall: (router: Awaited<ReturnType<typeof getAiRouter>>) => Promise<T>,
  transformResult: (result: T) => {
    outputText: string;
    metadata: Record<string, unknown>;
    details: Record<string, unknown>;
  },
): Promise<{ success: boolean; data?: AiAssistantResult; error?: string; status?: 500 | 503 }> {
  const router = await getAiRouter();
  if (router.availableNames().length === 0) {
    return { success: false, error: 'AI 服务未配置', status: 503 };
  }
  let result: T;
  try {
    result = await aiCall(router);
  } catch (err) {
    routesLogger.warn(
      { userId, error: err instanceof Error ? err.message : 'unknown' },
      `[AI ${mode}]`,
    );
    return { success: false, error: 'AI 调用失败，请稍后重试', status: 500 };
  }
  const { outputText, metadata, details } = transformResult(result);
  const now = new Date().toISOString();
  await db.insert(aiConversations).values({
    id: randomUUID(),
    studentId: userId,
    mode,
    inputText,
    outputText,
    metadata: JSON.stringify(metadata),
    aiProvider: null,
    aiModel: null,
    tokensUsed: null,
    createdAt: now,
  });
  const data: AiAssistantResult = {
    mode,
    input: inputText,
    output: outputText,
    details,
    provider: null,
    model: null,
  };
  return { success: true, data };
}

async function syncStudentErrorBook(studentId: string): Promise<number> {
  // Bug #PERF-2.5: 增量同步 — 仅加载尚未出现在 errorBooks 中的 correction 对应的作文，
  // 避免每次全量扫描学生所有 completed 作文 + correction。
  const syncedCorrectionIds = await db
    .selectDistinct({ correctionId: errorBooks.correctionId })
    .from(errorBooks)
    .where(eq(errorBooks.studentId, studentId));
  const syncedSet = new Set(syncedCorrectionIds.map((r) => r.correctionId));

  const completedEssays = await db.query.essays.findMany({
    where: and(eq(essays.studentId, studentId), eq(essays.status, 'completed')),
    with: { correction: true },
  });

  const existing = await db.query.errorBooks.findMany({
    where: eq(errorBooks.studentId, studentId),
    columns: { correctionId: true, original: true },
  });
  // Bug #114: 原用 `${correctionId}::${original}` 字符串拼接，original 包含 `::` 会冲突；
  // 改为键以 JSON 字符串作为 set key，规避拼接碰撞。
  const seen = new Set<string>(existing.map((e) => JSON.stringify([e.correctionId, e.original])));
  const now = new Date().toISOString();
  const newRows: Array<{
    id: string;
    studentId: string;
    essayId: string;
    correctionId: string;
    errorType: string;
    original: string;
    corrected: string;
    explanation: string | null;
    status: 'unresolved';
    createdAt: string;
    updatedAt: string;
  }> = [];
  for (const essay of completedEssays) {
    const correction = essay.correction;
    if (!correction) continue;
    // 跳过已完全同步的 correction（增量优化核心）
    if (syncedSet.has(correction.id)) continue;
    let errors: unknown[] = [];
    try {
      const parsed = JSON.parse(correction.errors ?? '[]');
      if (Array.isArray(parsed)) errors = parsed;
    } catch {
      continue;
    }
    for (const raw of errors) {
      const err = raw as {
        type?: string;
        original?: string;
        corrected?: string;
        explanation?: string;
      };
      if (!err.type || !err.original || !err.corrected) continue;
      const key = JSON.stringify([correction.id, err.original]);
      if (seen.has(key)) continue;
      seen.add(key);
      newRows.push({
        id: randomUUID(),
        studentId,
        essayId: essay.id,
        correctionId: correction.id,
        errorType: String(err.type),
        original: String(err.original),
        corrected: String(err.corrected),
        explanation: err.explanation ? String(err.explanation) : null,
        status: 'unresolved',
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  // Bug #94: 之前每条 error 一次 INSERT，100 个错误就是 100 次 round-trip；
  // 改为单次 batch insert（支持 SQLite 多值 VALUES）。
  if (newRows.length > 0) {
    await db.insert(errorBooks).values(newRows);
  }
  return newRows.length;
}

const ACHIEVEMENT_CATALOG = [
  {
    code: 'essay_10',
    tier: AchievementTier.BRONZE,
    title: '初出茅庐',
    description: '完成10篇作文',
    icon: 'medal-bronze',
  },
  {
    code: 'essay_50',
    tier: AchievementTier.SILVER,
    title: '笔耕不辍',
    description: '完成50篇作文',
    icon: 'medal-silver',
  },
  {
    code: 'essay_100',
    tier: AchievementTier.GOLD,
    title: '百篇达人',
    description: '完成100篇作文',
    icon: 'medal-gold',
  },
  {
    code: 'perfect_score',
    tier: AchievementTier.GOLD,
    title: '满分佳作',
    description: '获得一篇满分作文',
    icon: 'star',
  },
  {
    code: 'progress_streak',
    tier: AchievementTier.SILVER,
    title: '稳步提升',
    description: '连续3次作文进步',
    icon: 'trend-up',
  },
  {
    code: 'first_tier_regular',
    tier: AchievementTier.PLATINUM,
    title: '一等常客',
    description: '平均分达到13分',
    icon: 'crown',
  },
  {
    code: 'grammar_master',
    tier: AchievementTier.GOLD,
    title: '语法大师',
    description: '5篇作文无语法错误',
    icon: 'shield',
  },
  {
    code: 'challenge_streak_7',
    tier: AchievementTier.BRONZE,
    title: '挑战坚持者',
    description: '连续7天完成每日写作挑战',
    icon: 'flame',
  },
  {
    code: 'challenge_streak_30',
    tier: AchievementTier.SILVER,
    title: '挑战达人',
    description: '连续30天完成每日写作挑战',
    icon: 'flame',
  },
  {
    code: 'challenge_master',
    tier: AchievementTier.GOLD,
    title: '百炼成钢',
    description: '累计完成50次每日写作挑战',
    icon: 'trophy',
  },
];

// ========== Student Error Book ==========
// Bug #124: 之前 /student/errors 每次 list 都会调一次 syncStudentErrorBook 跑全量 JOIN
// + JSON 解析 + N+1 INSERT（已优化为 batch insert，见 Bug #94）。但即便这样，每次
// 列表仍会触发整张 corrections × errorBooks 扫描。改为：30s 内的重复请求跳过 sync。
const studentErrorSyncCache = new Map<string, number>(); // studentId -> lastSyncedAt(ms)
const STUDENT_ERROR_SYNC_TTL_MS = 30_000;

// Bug #224: 原实现只 set 不 delete。Map 在长寿命进程里会随在线学生增长缓慢膨胀。
// 加一个低频 setInterval 清理 STUDENT_ERROR_SYNC_TTL_MS 之后无访问的条目；
// 选择 TTL×4（2 分钟）作为清理阈值，远超 sync 跳过窗口，避免误清活条目。
setInterval(() => {
  const now = Date.now();
  for (const [key, lastSync] of studentErrorSyncCache) {
    if (now - lastSync > STUDENT_ERROR_SYNC_TTL_MS * 4) {
      studentErrorSyncCache.delete(key);
    }
  }
}, 5 * 60_000).unref();

// Bug #238: 学生错题本列表无 rateLimit；每次触发 syncStudentErrorBook 跑全量。
app.get(
  '/student/errors',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const start = Date.now();
    routesLogger.info({ userId: user.id }, '[API /student/errors]');
    const now = Date.now();
    const lastSync = studentErrorSyncCache.get(user.id) ?? 0;
    if (now - lastSync >= STUDENT_ERROR_SYNC_TTL_MS) {
      await syncStudentErrorBook(user.id);
      studentErrorSyncCache.set(user.id, now);
    }
    const all = await db.query.errorBooks.findMany({
      where: eq(errorBooks.studentId, user.id),
      orderBy: desc(errorBooks.createdAt),
    });
    const groupMap = new Map<
      string,
      {
        total: number;
        unresolved: number;
        mastered: number;
        latestOriginal: string;
        latestCorrected: string;
        latestCreatedAt: string;
      }
    >();
    for (const e of all) {
      let g = groupMap.get(e.errorType);
      if (!g) {
        g = {
          total: 0,
          unresolved: 0,
          mastered: 0,
          latestOriginal: '',
          latestCorrected: '',
          latestCreatedAt: '',
        };
        groupMap.set(e.errorType, g);
      }
      g.total++;
      if (e.status === 'mastered') g.mastered++;
      else g.unresolved++;
      if (e.createdAt > g.latestCreatedAt) {
        g.latestCreatedAt = e.createdAt;
        g.latestOriginal = e.original;
        g.latestCorrected = e.corrected;
      }
    }
    const groups: ErrorBookGroup[] = Array.from(groupMap.entries()).map(([errorType, g]) => ({
      errorType,
      total: g.total,
      unresolved: g.unresolved,
      mastered: g.mastered,
      latestOriginal: g.latestOriginal,
      latestCorrected: g.latestCorrected,
    }));
    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, groups: groups.length, duration: duration },
      '[API /student/errors]',
    );
    return c.json({ success: true, data: groups });
  },
);

app.post(
  '/student/errors/sync',
  // Bug #169: 同步错题本无 rateLimit；syncStudentErrorBook 要扫所有 correction 行
  // + 重新聚合 stats，频繁调用会拖慢 DB。限制 1/min + 10/day。
  rateLimit(1, 60_000),
  rateLimit(10, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const start = Date.now();
    routesLogger.info({ userId: user.id }, '[API /student/errors/sync]');
    const synced = await syncStudentErrorBook(user.id);
    // Bug #124: 主动 sync 也要刷新缓存，避免下一次 list 又走一遍。
    studentErrorSyncCache.set(user.id, Date.now());
    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, synced: synced, duration: duration },
      '[API /student/errors/sync]',
    );
    return c.json({ success: true, data: { synced } });
  },
);

const errorPracticeBodySchema = z.object({ errorType: z.string().min(1).max(50) });

app.post(
  '/student/errors/practice',
  // Bug #127: 学生可无限调用 AI 生成练习，限制 5/min + 30/day 防滥用/超预算。
  rateLimit(5, 60_000),
  rateLimit(30, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator('json', errorPracticeBodySchema),
  async (c) => {
    const user = c.get('user');
    const { errorType } = c.req.valid('json');
    const start = Date.now();
    routesLogger.info({ userId: user.id, errorType: errorType }, '[API /student/errors/practice]');
    const router = await getAiRouter();
    if (router.availableNames().length === 0) {
      return c.json({ success: false, error: 'AI 服务未配置' }, 503);
    }
    try {
      const prompt = `You are an English writing tutor for Chinese middle school students. Generate 3 targeted grammar practice exercises for the error type "${errorType}". Each exercise must be a single line starting with a number (1. 2. 3.) containing a short sentence with a gap or an error to fix. Return ONLY the 3 lines, no preamble.`;
      const raw = await router.executeWithFallback('language', (provider) =>
        provider.complete(prompt, { maxOutputTokens: 512 }),
      );
      const exercises = raw
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .slice(0, 3);
      const duration = Date.now() - start;
      routesLogger.info(
        { userId: user.id, generated: exercises.length, duration: duration },
        '[API /student/errors/practice]',
      );
      return c.json({ success: true, data: { exercises } });
    } catch (err) {
      routesLogger.warn(
        { userId: user.id, error: err instanceof Error ? err.message : 'unknown' },
        '[API /student/errors/practice]',
      );
      return c.json({ success: false, error: 'AI 调用失败，请稍后重试' }, 500);
    }
  },
);

// Bug #239: 学生错题按类型列表无 rateLimit。
app.get(
  '/student/errors/:type',
  rateLimit(60, 60_000),
  rateLimit(2000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const type = c.req.param('type');
    const offset = parseNonNegativeInt(c.req.query('offset'), 0);
    const limit = parsePositiveInt(c.req.query('limit'), 20, 100);
    routesLogger.info(
      { userId: user.id, type: type, offset: offset, limit: limit },
      '[API /student/errors/:type]',
    );
    const list = await db.query.errorBooks.findMany({
      where: and(eq(errorBooks.studentId, user.id), eq(errorBooks.errorType, type)),
      orderBy: desc(errorBooks.createdAt),
      offset,
      limit,
    });
    return c.json({ success: true, data: list });
  },
);

// Bug #191: 标"掌握"无 rateLimit，脚本可无限点击错题本制造 update 风暴。
// 限制 10/min + 200/day（与 /student/drafts 一致）。
app.post(
  '/student/errors/:id/master',
  rateLimit(10, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const now = new Date().toISOString();
    routesLogger.info({ userId: user.id, id: id }, '[API /student/errors/:id/master]');
    const existing = await db.query.errorBooks.findFirst({
      where: and(eq(errorBooks.id, id), eq(errorBooks.studentId, user.id)),
    });
    if (!existing) return c.json({ success: false, error: '错题不存在' }, 404);
    await db
      .update(errorBooks)
      .set({ status: 'mastered', masteredAt: now, updatedAt: now })
      .where(eq(errorBooks.id, id));
    return c.json({ success: true, data: { studentId: user.id, id, status: 'mastered' } });
  },
);

// ========== Student AI Assistant ==========
const aiPolishBodySchema = z.object({
  text: z.string().min(1).max(5000, '文本过长，请控制在 5000 字符以内'),
});

app.post(
  '/student/ai/polish',
  authMiddleware,
  requireRole(UserRole.STUDENT),
  // Bug #173: 只有 5/min 没有 day-level 限流，学生可日调用 7200 次（5*60*24），
  // AI 单次成本高（≥1k tokens）。加 30/day 与 /student/errors/practice 对齐。
  rateLimit(5, 60_000),
  rateLimit(30, 24 * 60 * 60_000),
  zValidator('json', aiPolishBodySchema),
  async (c) => {
    const user = c.get('user');
    const { text } = c.req.valid('json');
    const start = Date.now();
    routesLogger.info({ userId: user.id }, '[API /student/ai/polish]');
    const result = await handleAiAssistantRequest(
      user.id,
      AiAssistantMode.POLISH,
      text,
      (router) => polishEssay(router, text),
      (res) => ({
        outputText: res.polished,
        metadata: { changes: res.changes },
        details: { changes: res.changes },
      }),
    );
    const duration = Date.now() - start;
    routesLogger.info({ userId: user.id, duration: duration }, '[API /student/ai/polish]');
    if (!result.success) return c.json({ success: false, error: result.error }, result.status);
    return c.json({ success: true, data: result.data });
  },
);

const aiUpgradeBodySchema = z.object({
  text: z.string().min(1).max(5000, '文本过长，请控制在 5000 字符以内'),
});

app.post(
  '/student/ai/upgrade',
  authMiddleware,
  requireRole(UserRole.STUDENT),
  // Bug #173: 同 polish，5/min 缺 day-level 限流；加 30/day。
  rateLimit(5, 60_000),
  rateLimit(30, 24 * 60 * 60_000),
  zValidator('json', aiUpgradeBodySchema),
  async (c) => {
    const user = c.get('user');
    const { text } = c.req.valid('json');
    const start = Date.now();
    routesLogger.info({ userId: user.id }, '[API /student/ai/upgrade]');
    const result = await handleAiAssistantRequest(
      user.id,
      AiAssistantMode.UPGRADE,
      text,
      (router) => upgradeSentences(router, text),
      (res) => {
        const outputText = res.sentences.map((s) => s.upgraded).join('\n');
        return {
          outputText,
          metadata: { sentences: res.sentences },
          details: { sentences: res.sentences },
        };
      },
    );
    const duration = Date.now() - start;
    routesLogger.info({ userId: user.id, duration: duration }, '[API /student/ai/upgrade]');
    if (!result.success) return c.json({ success: false, error: result.error }, result.status);
    return c.json({ success: true, data: result.data });
  },
);

const aiSynonymBodySchema = z.object({
  word: z.string().min(1).max(100, '单词过长'),
  context: z.string().max(1000, '上下文过长，请控制在 1000 字符以内').default(''),
});

app.post(
  '/student/ai/synonym',
  authMiddleware,
  requireRole(UserRole.STUDENT),
  // Bug #173: 同 polish/upgrade，加 30/day。
  rateLimit(5, 60_000),
  rateLimit(30, 24 * 60 * 60_000),
  zValidator('json', aiSynonymBodySchema),
  async (c) => {
    const user = c.get('user');
    const { word, context } = c.req.valid('json');
    const start = Date.now();
    routesLogger.info({ userId: user.id, word: word }, '[API /student/ai/synonym]');
    const inputText = `${word}\n${context}`;
    const result = await handleAiAssistantRequest(
      user.id,
      AiAssistantMode.SYNONYM,
      inputText,
      (router) => getSynonyms(router, word, context),
      (res) => {
        const outputText = res.synonyms.map((s) => s.word).join(', ');
        return {
          outputText,
          metadata: { word, synonyms: res.synonyms },
          details: { word, synonyms: res.synonyms },
        };
      },
    );
    const duration = Date.now() - start;
    routesLogger.info({ userId: user.id, duration: duration }, '[API /student/ai/synonym]');
    if (!result.success) return c.json({ success: false, error: result.error }, result.status);
    return c.json({ success: true, data: result.data });
  },
);

const aiGrammarBodySchema = z.object({
  text: z.string().min(1).max(5000, '文本过长，请控制在 5000 字符以内'),
});

app.post(
  '/student/ai/grammar',
  authMiddleware,
  requireRole(UserRole.STUDENT),
  // Bug #173: 同其他 AI 助手，5/min 缺 day-level 限流；加 30/day。
  rateLimit(5, 60_000),
  rateLimit(30, 24 * 60 * 60_000),
  zValidator('json', aiGrammarBodySchema),
  async (c) => {
    const user = c.get('user');
    const { text } = c.req.valid('json');
    const start = Date.now();
    routesLogger.info({ userId: user.id }, '[API /student/ai/grammar]');
    const result = await handleAiAssistantRequest(
      user.id,
      AiAssistantMode.GRAMMAR,
      text,
      (router) => checkGrammar(router, text),
      (res) => ({
        outputText: `${res.errors.length} errors found`,
        metadata: { errors: res.errors },
        details: { errors: res.errors },
      }),
    );
    const duration = Date.now() - start;
    routesLogger.info({ userId: user.id, duration: duration }, '[API /student/ai/grammar]');
    if (!result.success) return c.json({ success: false, error: result.error }, result.status);
    return c.json({ success: true, data: result.data });
  },
);

// Bug #240: 学生 AI 历史无 rateLimit。
app.get(
  '/student/ai/history',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const offset = parseNonNegativeInt(c.req.query('offset'), 0);
    const limit = parsePositiveInt(c.req.query('limit'), 20, 100);
    const mode = c.req.query('mode');
    routesLogger.info(
      { userId: user.id, offset: offset, limit: limit, mode: mode ?? 'all' },
      '[API /student/ai/history]',
    );
    const conditions = [eq(aiConversations.studentId, user.id)];
    if (mode) conditions.push(eq(aiConversations.mode, mode));
    const rows = await db.query.aiConversations.findMany({
      where: and(...conditions),
      orderBy: desc(aiConversations.createdAt),
      offset,
      limit,
    });
    const data: AiConversation[] = rows.map((r) => ({
      id: r.id,
      studentId: r.studentId,
      mode: r.mode as AiConversation['mode'],
      inputText: r.inputText,
      outputText: r.outputText,
      metadata: safeJsonObject(r.metadata),
      aiProvider: r.aiProvider,
      aiModel: r.aiModel,
      tokensUsed: r.tokensUsed,
      createdAt: r.createdAt,
    }));
    return c.json({ success: true, data });
  },
);

// ========== Student Practice ==========
// Bug #241: 题库列表无 rateLimit。
app.get(
  '/student/question-bank',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const topicType = c.req.query('topicType');
    const difficulty = c.req.query('difficulty');
    const offset = parseNonNegativeInt(c.req.query('offset'), 0);
    const limit = parsePositiveInt(c.req.query('limit'), 20, 100);
    routesLogger.info(
      { userId: user.id, topicType: topicType ?? 'all', difficulty: difficulty ?? 'all' },
      '[API /student/question-bank]',
    );
    const conditions = [eq(questionBank.isPublic, 1)];
    if (topicType) conditions.push(eq(questionBank.topicType, topicType));
    if (difficulty) conditions.push(eq(questionBank.difficulty, difficulty));
    const rows = await db.query.questionBank.findMany({
      where: and(...conditions),
      orderBy: desc(questionBank.createdAt),
      offset,
      limit,
    });
    const data: QuestionBankItem[] = rows.map(toQuestionBankItem);
    return c.json({ success: true, data });
  },
);

// Bug #242: 题库详情无 rateLimit。
app.get(
  '/student/question-bank/:id',
  rateLimit(60, 60_000),
  rateLimit(2000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, id: id }, '[API /student/question-bank/:id]');
    // Bug #160: 之前不校验 isPublic，未来若 admin 创建私有题目（题库编辑权限），
    // 学生可直接 GET 私有题。防御性加上 isPublic=1 过滤。
    const r = await db.query.questionBank.findFirst({
      where: and(eq(questionBank.id, id), eq(questionBank.isPublic, 1)),
    });
    if (!r) return c.json({ success: false, error: '题目不存在' }, 404);
    return c.json({ success: true, data: toQuestionBankItem(r) });
  },
);

const practiceBodySchema = z.object({
  questionId: z.string().optional(),
  content: z.string().min(1).max(10000, '练习内容过长，请控制在 10000 字符以内'),
  durationMs: z.number().optional(),
  exerciseType: z.string().default(ExerciseType.QUESTION_BANK),
});

app.post(
  '/student/practice',
  // Bug #93: 学生可无限提交 practice 触发 AI 调用（语法检查），加 10/min + 100/day 限制。
  rateLimit(10, 60_000),
  rateLimit(100, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator('json', practiceBodySchema),
  async (c) => {
    const user = c.get('user');
    const { questionId, content, durationMs, exerciseType } = c.req.valid('json');
    const start = Date.now();
    routesLogger.info(
      { userId: user.id, questionId: questionId ?? 'none' },
      '[API /student/practice]',
    );
    const wordCount = countWords(content);
    const now = new Date().toISOString();
    let question = null;
    if (questionId) {
      // Bug #171: 之前不校验 isPublic，若 admin 后续创建私有题目，学生可直接用其 ID
      // 触发 AI 批改并把 questionId 写入 practice_exercises，未来 admin 查学生历史
      // 时私有题会通过 questionId 泄露。防御性加 isPublic=1。
      question = await db.query.questionBank.findFirst({
        where: and(eq(questionBank.id, questionId), eq(questionBank.isPublic, 1)),
      });
      if (!question) {
        return c.json({ success: false, error: '题目不存在' }, 404);
      }
    }
    const router = await getAiRouter();
    let feedback: GrammarResult = { errors: [] };
    if (router.availableNames().length > 0) {
      try {
        feedback = await checkGrammar(router, content);
      } catch (err) {
        routesLogger.warn(
          { userId: user.id, error: err instanceof Error ? err.message : 'unknown' },
          '[API /student/practice] grammar check failed',
        );
      }
    }
    const [exercise] = await db
      .insert(practiceExercises)
      .values({
        id: randomUUID(),
        studentId: user.id,
        exerciseType,
        questionId: questionId ?? null,
        topicType: question?.topicType ?? null,
        title: question?.title ?? null,
        content,
        wordCount,
        score: null,
        scoreTier: null,
        aiFeedback: JSON.stringify({ errors: feedback.errors }),
        durationMs: durationMs ?? null,
        status: 'completed',
        submittedAt: now,
        createdAt: now,
      })
      .returning();
    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, exerciseId: exercise.id, duration: duration },
      '[API /student/practice]',
    );
    return c.json({ success: true, data: { exercise, feedback } });
  },
);

app.post(
  '/student/practice/deep',
  // Bug #93: deep practice 直接入队 essay 批改，限制 3/min + 20/day 防滥用。
  rateLimit(3, 60_000),
  rateLimit(20, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator('json', practiceBodySchema),
  async (c) => {
    const user = c.get('user');
    const { content } = c.req.valid('json');
    const start = Date.now();
    routesLogger.info({ userId: user.id }, '[API /student/practice/deep]');
    const wordCount = countWords(content);
    const now = new Date().toISOString();
    const essayId = randomUUID();
    await db.insert(essays).values({
      id: essayId,
      studentId: user.id,
      taskId: null,
      title: null,
      content,
      wordCount,
      status: 'pending',
      submittedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    await addCorrectionJob(essayId);
    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, essayId: essayId, duration: duration },
      '[API /student/practice/deep]',
    );
    return c.json({ success: true, data: { essayId } });
  },
);

// Bug #243: 学生练习历史无 rateLimit。
app.get(
  '/student/practice/history',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const offset = parseNonNegativeInt(c.req.query('offset'), 0);
    const limit = parsePositiveInt(c.req.query('limit'), 20, 100);
    routesLogger.info(
      { userId: user.id, offset: offset, limit: limit },
      '[API /student/practice/history]',
    );
    const rows = await db.query.practiceExercises.findMany({
      where: eq(practiceExercises.studentId, user.id),
      orderBy: desc(practiceExercises.createdAt),
      offset,
      limit,
    });
    const data: PracticeExercise[] = rows.map((r) => ({
      id: r.id,
      studentId: r.studentId,
      exerciseType: r.exerciseType as PracticeExercise['exerciseType'],
      questionId: r.questionId,
      topicType: r.topicType,
      title: r.title,
      content: r.content,
      wordCount: r.wordCount,
      score: r.score,
      scoreTier: r.scoreTier,
      aiFeedback: safeJsonObject(r.aiFeedback),
      durationMs: r.durationMs,
      status: r.status,
      startedAt: r.startedAt,
      submittedAt: r.submittedAt,
      createdAt: r.createdAt,
    }));
    return c.json({ success: true, data });
  },
);

// ========== Student Progress ==========
// Bug #244: 学生进度无 rateLimit；多表 JOIN 跑全量作文。
app.get(
  '/student/progress',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const start = Date.now();
    routesLogger.info({ userId: user.id }, '[API /student/progress]');
    // Bug #119: 之前硬编码 limit:200，活跃学生单次拉满 200 条作文会触发深 N+1（每条带
    // correction JOIN），且响应体过大。这里维持 200 上限（满足进度曲线/雷达图的统计
    // 需求），但加上明确注释并按 completedAt 倒序；后续可改为分页 / 物化视图。
    const studentEssays = await db.query.essays.findMany({
      where: eq(essays.studentId, user.id),
      with: { correction: true },
      orderBy: desc(essays.createdAt),
      limit: 200,
    });
    const completedEssays = studentEssays.filter((e) => e.status === 'completed');
    const allScores = completedEssays
      .map((e) => e.totalScore)
      .filter((s): s is number => s !== null);
    const averageScore =
      allScores.length > 0 ? allScores.reduce((a, b) => a + b, 0) / allScores.length : null;
    const radarData = calculateAbilityRadar(
      completedEssays.map((e) => ({
        topicAdherenceScore: e.correction?.topicAdherenceScore ?? null,
        contentScore: e.correction?.contentScore ?? null,
        languageScore: e.correction?.languageScore ?? null,
        structureScore: e.correction?.structureScore ?? null,
        presentationScore: e.correction?.presentationScore ?? null,
      })),
    );
    const progressCurve = calculateProgressCurve(
      completedEssays.map((e) => ({
        totalScore: e.totalScore,
        submittedAt: e.submittedAt,
      })),
    );
    const earnedAchievements = await db.query.achievements.findMany({
      where: eq(achievements.studentId, user.id),
    });
    let rank: { classRank: number; total: number; percentile: number } | null = null;
    const myEnrollments = await db.query.classEnrollments.findMany({
      where: and(eq(classEnrollments.userId, user.id), eq(classEnrollments.role, 'student')),
      columns: { classId: true },
    });
    if (myEnrollments.length > 0 && averageScore !== null) {
      const classId = myEnrollments[0].classId;
      const peerEnrollments = await db.query.classEnrollments.findMany({
        where: and(eq(classEnrollments.classId, classId), eq(classEnrollments.role, 'student')),
        columns: { userId: true },
      });
      const peerIds = peerEnrollments.map((e) => e.userId).filter((id) => id !== user.id);
      if (peerIds.length > 0) {
        // Bug #PERF-2.2: 用 SQL GROUP BY + AVG 替代加载所有同学作文到内存。
        const peerAvgRows = await db
          .select({
            studentId: essays.studentId,
            avgScore: sql<number>`avg(${essays.totalScore})`,
          })
          .from(essays)
          .where(and(inArray(essays.studentId, peerIds), eq(essays.status, 'completed')))
          .groupBy(essays.studentId);
        const peerAverages = peerAvgRows.map((r) => Number(r.avgScore));
        rank = calculateClassRank(averageScore, peerAverages);
      }
    }
    const level: StudentProgress['level'] =
      averageScore === null
        ? 'basic'
        : averageScore < 9
          ? 'basic'
          : averageScore < 12
            ? 'improving'
            : 'advanced';
    const data: StudentProgress = {
      studentId: user.id,
      totalEssays: completedEssays.length,
      averageScore,
      radarData,
      progressCurve,
      achievements: earnedAchievements.map((a) => ({
        id: a.id,
        studentId: a.studentId,
        code: a.code,
        tier: a.tier as Achievement['tier'],
        title: a.title,
        description: a.description,
        icon: a.icon,
        earnedAt: a.earnedAt,
        isUnlocked: true,
      })),
      rank,
      level,
    };
    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, essays: completedEssays.length, duration: duration },
      '[API /student/progress]',
    );
    return c.json({ success: true, data });
  },
);

// Bug #245: 学生成就无 rateLimit；每次跑全量作文 + 解析 corrections JSON。
app.get(
  '/student/achievements',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const start = Date.now();
    routesLogger.info({ userId: user.id }, '[API /student/achievements]');
    const earned = await db.query.achievements.findMany({
      where: eq(achievements.studentId, user.id),
    });
    const earnedMap = new Map(earned.map((a) => [a.code, a]));
    const earnedCodes = new Set(earned.map((a) => a.code));
    // Bug #119: 硬编码 limit:200 与 /student/progress 同样的考量 —— 满足成就统计的近因
    // 窗口即可，无需分页；显式注释后续可切换为物化视图或按需增量。
    const studentEssays = await db.query.essays.findMany({
      where: eq(essays.studentId, user.id),
      with: { correction: true },
      orderBy: desc(essays.createdAt),
      limit: 200,
    });
    const completedEssays = studentEssays.filter((e) => e.status === 'completed');
    const allScores = completedEssays
      .map((e) => e.totalScore)
      .filter((s): s is number => s !== null);
    const averageScore =
      allScores.length > 0 ? allScores.reduce((a, b) => a + b, 0) / allScores.length : null;
    const perfectScores = allScores.filter((s) => s >= 15).length;
    const asc = completedEssays.slice().sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
    let streak = 0;
    let maxStreak = 0;
    let prev: number | null = null;
    for (const e of asc) {
      if (e.totalScore === null) {
        streak = 0;
        prev = null;
        continue;
      }
      if (prev !== null && e.totalScore > prev) {
        streak++;
        if (streak > maxStreak) maxStreak = streak;
      } else {
        streak = 0;
      }
      prev = e.totalScore;
    }
    let errorFreeEssays = 0;
    for (const e of completedEssays) {
      try {
        const errs = JSON.parse(e.correction?.errors ?? '[]');
        if (Array.isArray(errs) && errs.length === 0) errorFreeEssays++;
      } catch {}
    }

    // 计算每日挑战相关成就数据
    const challengeList = await db.query.challengeSubmissions.findMany({
      where: eq(challengeSubmissions.studentId, user.id),
      orderBy: desc(challengeSubmissions.submittedAt),
    });
    const totalChallenges = challengeList.length;
    const challengeDates = Array.from(
      new Set(challengeList.map((c) => c.submittedAt.slice(0, 10))),
    ).sort((a, b) => b.localeCompare(a));
    let challengeStreak = 0;
    const todayStr = new Date().toISOString().slice(0, 10);
    const yesterdayStr = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    if (
      challengeDates.length > 0 &&
      (challengeDates[0] === todayStr || challengeDates[0] === yesterdayStr)
    ) {
      challengeStreak = 1;
      // challengeDates 按降序排列，challengeDates[i - 1] 比 challengeDates[i] 更新，
      // 因此 diffDays 为正数，连续两天提交时 diffDays === 1。
      for (let i = 1; i < challengeDates.length; i++) {
        const newerDate = new Date(challengeDates[i - 1]);
        const olderDate = new Date(challengeDates[i]);
        const diffDays = (newerDate.getTime() - olderDate.getTime()) / 86400000;
        if (diffDays === 1) {
          challengeStreak++;
        } else {
          break;
        }
      }
    }

    const expectedCodes = checkAchievements({
      totalEssays: completedEssays.length,
      averageScore,
      perfectScores,
      consecutiveProgress: maxStreak,
      errorFreeEssays,
      challengeStreak,
      totalChallenges,
    });
    const now = new Date().toISOString();
    const unlockedNotRecorded = expectedCodes.filter((code) => !earnedCodes.has(code));
    if (unlockedNotRecorded.length > 0) {
      const newRecords = unlockedNotRecorded
        .map((code) => {
          const item = ACHIEVEMENT_CATALOG.find((c) => c.code === code);
          if (!item) return null;
          return {
            id: randomUUID(),
            studentId: user.id,
            code,
            tier: item.tier,
            title: item.title,
            description: item.description,
            icon: item.icon,
            earnedAt: now,
            createdAt: now,
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null);
      await db.insert(achievements).values(newRecords).onConflictDoNothing();
      for (const rec of newRecords) {
        earnedMap.set(rec.code, rec);
      }
      routesLogger.info(
        { userId: user.id, unlockedButNotRecorded: unlockedNotRecorded.join(',') },
        '[API /student/achievements]',
      );
    }
    const list: Achievement[] = ACHIEVEMENT_CATALOG.map((item) => {
      const rec = earnedMap.get(item.code);
      if (rec) {
        return {
          id: rec.id,
          studentId: rec.studentId,
          code: rec.code,
          tier: rec.tier as Achievement['tier'],
          title: rec.title,
          description: rec.description,
          icon: rec.icon,
          earnedAt: rec.earnedAt,
          isUnlocked: true,
        };
      }
      return {
        id: '',
        studentId: user.id,
        code: item.code,
        tier: item.tier,
        title: item.title,
        description: item.description,
        icon: item.icon,
        earnedAt: '',
        isUnlocked: false,
      };
    });
    const duration = Date.now() - start;
    routesLogger.info(
      { userId: user.id, earned: earned.length, duration: duration },
      '[API /student/achievements]',
    );
    return c.json({ success: true, data: list });
  },
);

// ========== Student Dashboard & Drafts ==========
// Bug #246: 学生 dashboard 已有 60s memoize 缓存，但首次命中仍是多表 JOIN，限流防刷。
app.get(
  '/student/dashboard',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const start = Date.now();
    routesLogger.info({ userId: user.id }, '[API /student/dashboard]');

    const data = await memoizeAsync(`student_dash:${user.id}`, 60_000, async () => {
      const enrollments = await db.query.classEnrollments.findMany({
        where: and(eq(classEnrollments.userId, user.id), eq(classEnrollments.role, 'student')),
        columns: { classId: true },
      });
      const classIds = enrollments.map((e) => e.classId);
      // Bug #151: 之前 teachingResources 拉 limit:100 全部到内存再随机选 1 条，
      // 资源表大时浪费 IO；改为 COUNT 一下总数后用 OFFSET 随机偏移，仅取 1 条。
      const sentenceCount = await db
        .select({ value: count() })
        .from(teachingResources)
        .where(eq(teachingResources.type, TeachingResourceType.SENTENCE));
      const total = Number(sentenceCount[0]?.value ?? 0);
      let sentenceResource: { id: string; title: string; content: string } | undefined;
      if (total > 0) {
        const offset = Math.floor(Math.random() * total);
        const [pick] = await db
          .select({
            id: teachingResources.id,
            title: teachingResources.title,
            content: teachingResources.content,
          })
          .from(teachingResources)
          .where(eq(teachingResources.type, TeachingResourceType.SENTENCE))
          .limit(1)
          .offset(offset);
        sentenceResource = pick;
      }
      const [pendingTasksRows, studentEssays] = await Promise.all([
        classIds.length > 0
          ? db.query.essayTasks.findMany({
              where: and(inArray(essayTasks.classId, classIds), eq(essayTasks.status, 'published')),
              columns: { id: true },
            })
          : Promise.resolve([]),
        db.query.essays.findMany({
          where: eq(essays.studentId, user.id),
          columns: { status: true, totalScore: true },
        }),
      ]);
      const pendingTasks = pendingTasksRows.length;
      const completedEssays = studentEssays.filter((e) => e.status === 'completed');
      const correctedEssays = completedEssays.length;
      const allScores = completedEssays
        .map((e) => e.totalScore)
        .filter((s): s is number => s !== null);
      const averageScore =
        allScores.length > 0 ? allScores.reduce((a, b) => a + b, 0) / allScores.length : null;
      let quote: DailyQuote | null = null;
      if (sentenceResource) {
        quote = {
          id: sentenceResource.id,
          text: sentenceResource.content,
          translation: null,
          source: sentenceResource.title,
        };
      }
      return { pendingTasks, correctedEssays, averageScore, quote };
    });

    const duration = Date.now() - start;
    routesLogger.info(
      {
        userId: user.id,
        pending: data.pendingTasks,
        corrected: data.correctedEssays,
        duration: duration,
      },
      '[API /student/dashboard]',
    );
    return c.json({ success: true, data });
  },
);

// Bug #247: 学生草稿读无 rateLimit；前端高频自动保存对应"读最近草稿"轮询。
app.get(
  '/student/drafts/:taskId',
  rateLimit(60, 60_000),
  rateLimit(2000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const taskId = c.req.param('taskId');
    routesLogger.info({ userId: user.id, taskId: taskId }, '[API /student/drafts/:taskId GET]');
    // Bug #132 续: 读取草稿同样需要校验学生在该 task 所属班级。
    // 任务不存在/学生未在班级 → 返回空草稿（与未写过草稿一致），避免泄露任务存在性。
    const task = await db.query.essayTasks.findFirst({
      where: eq(essayTasks.id, taskId),
      columns: { id: true, classId: true },
    });
    if (!task) return c.json({ success: true, data: null });
    const enrolled = await db.query.classEnrollments.findFirst({
      where: and(eq(classEnrollments.classId, task.classId), eq(classEnrollments.userId, user.id)),
    });
    if (!enrolled) return c.json({ success: true, data: null });
    const draft = await db.query.essayDrafts.findFirst({
      where: and(eq(essayDrafts.studentId, user.id), eq(essayDrafts.taskId, taskId)),
    });
    if (!draft) return c.json({ success: true, data: null });
    const data: EssayDraft = {
      id: draft.id,
      studentId: draft.studentId,
      taskId: draft.taskId,
      content: draft.content,
      wordCount: draft.wordCount,
      durationMs: draft.durationMs,
      updatedAt: draft.updatedAt,
    };
    return c.json({ success: true, data });
  },
);

const draftBodySchema = z.object({
  // Bug #170: 草稿内容原 schema 仅有 min(1) 无 max，学生可塞 1MB 文本反复写入。
  // 限制 50KB 与正式 essay 提交的 5000 字符（≈ 5KB）相比留足余量（学生可能粘贴长引文）。
  content: z.string().min(1).max(50_000),
  wordCount: z.number().optional(),
  durationMs: z.number().optional(),
});

app.post(
  '/student/drafts/:taskId',
  // Bug #170 续: 草稿自动保存可能高频触发，但 30/min + 200/day 足够（每 2 秒 1 次），
  // 再快就属于滥用（批量扫或脚本）。
  rateLimit(30, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator('json', draftBodySchema),
  async (c) => {
    const user = c.get('user');
    const taskId = c.req.param('taskId');
    const { content, wordCount, durationMs } = c.req.valid('json');
    const now = new Date().toISOString();
    routesLogger.info({ userId: user.id, taskId: taskId }, '[API /student/drafts/:taskId POST]');

    // Bug #132: 之前没有校验学生是否在 task 所属班级。学生可以传入任意 taskId
    // 写一篇"草稿"（也可能成为以后 getDraft 时的越权读取向量）；
    // 改为：必须先存在该 task 且学生在其 classId 中已 enrollment。
    const task = await db.query.essayTasks.findFirst({
      where: eq(essayTasks.id, taskId),
      columns: { id: true, classId: true },
    });
    if (!task) {
      return c.json({ success: false, error: '作文任务不存在' }, 404);
    }
    const enrolled = await db.query.classEnrollments.findFirst({
      where: and(eq(classEnrollments.classId, task.classId), eq(classEnrollments.userId, user.id)),
    });
    if (!enrolled) {
      return c.json({ success: false, error: '无权保存该任务的草稿' }, 403);
    }

    // Bug #172: 之前 findFirst → insert/update 存在 TOCTOU 竞态：两个并发请求
    // 都读到空 existing → 都尝试 INSERT → 第二次被 UNIQUE(studentId, taskId) 拦截抛
    // 500 错误。改为基于 uniqueIndex 的 INSERT ... ON CONFLICT DO UPDATE 原子 upsert。
    const [row] = await db
      .insert(essayDrafts)
      .values({
        id: randomUUID(),
        studentId: user.id,
        taskId,
        content,
        wordCount: wordCount ?? null,
        durationMs: durationMs ?? null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [essayDrafts.studentId, essayDrafts.taskId],
        set: {
          content,
          wordCount: wordCount ?? null,
          durationMs: durationMs ?? null,
          updatedAt: now,
        },
      })
      .returning();
    const data: EssayDraft = {
      id: row.id,
      studentId: row.studentId,
      taskId: row.taskId,
      content: row.content,
      wordCount: row.wordCount,
      durationMs: row.durationMs,
      updatedAt: row.updatedAt,
    };
    return c.json({ success: true, data });
  },
);

app.delete(
  '/student/drafts/:taskId',
  // Bug #204: 删草稿无 rateLimit + 不存在也返 success，导致脚本可狂点接口浪费
  // DB 资源并让前端无法区分。限制 10/min + 50/day。
  rateLimit(10, 60_000),
  rateLimit(50, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const taskId = c.req.param('taskId');
    routesLogger.info({ userId: user.id, taskId: taskId }, '[API /student/drafts/:taskId DELETE]');
    // 先校验存在性，避免"删了不存在的草稿"也返 success 的问题。
    const existing = await db.query.essayDrafts.findFirst({
      where: and(eq(essayDrafts.studentId, user.id), eq(essayDrafts.taskId, taskId)),
      columns: { id: true },
    });
    if (!existing) {
      return c.json({ success: false, error: '草稿不存在' }, 404);
    }
    await db
      .delete(essayDrafts)
      .where(and(eq(essayDrafts.studentId, user.id), eq(essayDrafts.taskId, taskId)));
    return c.json({ success: true });
  },
);

// ========== Admin: Dashboard ==========
app.get(
  '/admin/dashboard/stats',
  // Bug #222: 仪表盘统计无 rateLimit；admin 仪表盘通常 10 个 count + 1 个 AVG 慢查询。
  // 脚本可高频调（虽然有 60s memoize 缓存，但首次失效瞬间的 11 条并发查也会爆 DB）。
  // 限制 10/min + 200/day。
  rateLimit(10, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    routesLogger.info({ userId: user.id }, '[API /admin/dashboard/stats]');

    try {
      const data = await memoizeAsync(`admin_dash:${user.id}`, 60_000, async () => {
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const todayIso = todayStart.toISOString();

        const [
          schoolCount,
          teacherCount,
          studentCount,
          essayCount,
          todayEssayCount,
          activeStudentCount,
          apiCallsToday,
          apiCallsTotal,
          apiSuccessCount,
          latencyRow,
        ] = await Promise.all([
          db.select({ value: count() }).from(schools),
          db.select({ value: count() }).from(users).where(eq(users.role, UserRole.TEACHER)),
          db.select({ value: count() }).from(users).where(eq(users.role, UserRole.STUDENT)),
          db.select({ value: count() }).from(essays),
          db.select({ value: count() }).from(essays).where(gte(essays.submittedAt, todayIso)),
          db
            .select({ value: count() })
            .from(users)
            .where(and(eq(users.role, UserRole.STUDENT), eq(users.isActive, true))),
          db
            .select({ value: count() })
            .from(apiCallLogs)
            .where(gte(apiCallLogs.createdAt, todayIso)),
          db.select({ value: count() }).from(apiCallLogs),
          db.select({ value: count() }).from(apiCallLogs).where(eq(apiCallLogs.status, 'success')),
          db.select({ avg: sql<number>`AVG(${apiCallLogs.latencyMs})` }).from(apiCallLogs),
        ]);

        const totalApi = Number(apiCallsTotal[0]?.value ?? 0);
        const successApi = Number(apiSuccessCount[0]?.value ?? 0);
        const totalStudents = Number(studentCount[0]?.value ?? 0);
        return {
          totalSchools: Number(schoolCount[0]?.value ?? 0),
          totalTeachers: Number(teacherCount[0]?.value ?? 0),
          totalStudents,
          totalEssays: Number(essayCount[0]?.value ?? 0),
          todayEssays: Number(todayEssayCount[0]?.value ?? 0),
          activeRate:
            totalStudents === 0
              ? 0
              : Math.round((Number(activeStudentCount[0]?.value ?? 0) / totalStudents) * 100),
          apiCallsToday: Number(apiCallsToday[0]?.value ?? 0),
          apiCallsTotal: totalApi,
          apiSuccessRate: totalApi === 0 ? 0 : Math.round((successApi / totalApi) * 100),
          apiAvgLatencyMs: Math.round(Number(latencyRow[0]?.avg ?? 0)),
        } satisfies AdminDashboardStats;
      });

      routesLogger.info(
        { duration: Date.now() - startedAt, schools: data.totalSchools },
        '[API /admin/dashboard/stats] exit',
      );
      return c.json({ success: true, data });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/dashboard/stats] error:',
      );
      return c.json({ success: false, error: '获取仪表盘统计失败' }, 500);
    }
  },
);

// ========== Admin: Schools ==========
const schoolCreateSchema = z.object({
  code: z.string().min(1, '学校代码不能为空'),
  name: z.string().min(1, '学校名称不能为空'),
  region: z.string().min(1, '所属区域不能为空'),
  // 学段：junior=初中（默认），senior=高中
  stage: z.enum(['junior', 'senior']).default('junior'),
  contactName: z.string().optional(),
  contactPhone: z.string().optional(),
});

const schoolUpdateSchema = schoolCreateSchema.partial().extend({
  isActive: z.boolean().optional(),
});

// Bug #252: 学校列表无 rateLimit；带多表 JOIN（teacherCounts/studentCounts/classCounts/essayCounts/scoreAverages）。
app.get(
  '/admin/schools',
  rateLimit(20, 60_000),
  rateLimit(500, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const region = c.req.query('region');
    const offset = parseNonNegativeInt(c.req.query('offset'), 0);
    const limit = parsePositiveInt(c.req.query('limit'), 50, 200);
    routesLogger.info(
      { userId: user.id, region: region ?? 'all', offset: offset, limit: limit },
      '[API /admin/schools]',
    );

    try {
      const where = region ? eq(schools.region, region) : undefined;
      const rows = await db.query.schools.findMany({
        where,
        orderBy: desc(schools.createdAt),
        limit,
        offset,
      });

      const schoolIds = rows.map((s) => s.id);

      const [teacherCounts, studentCounts, classCounts, essayCounts, scoreAverages] =
        await Promise.all([
          db
            .select({ schoolId: users.schoolId, value: count() })
            .from(users)
            .where(and(inArray(users.schoolId, schoolIds), eq(users.role, UserRole.TEACHER)))
            .groupBy(users.schoolId),
          db
            .select({ schoolId: users.schoolId, value: count() })
            .from(users)
            .where(and(inArray(users.schoolId, schoolIds), eq(users.role, UserRole.STUDENT)))
            .groupBy(users.schoolId),
          db
            .select({ schoolId: classes.schoolId, value: count() })
            .from(classes)
            .where(inArray(classes.schoolId, schoolIds))
            .groupBy(classes.schoolId),
          db
            .select({ schoolId: users.schoolId, value: count() })
            .from(essays)
            .innerJoin(users, eq(essays.studentId, users.id))
            .where(inArray(users.schoolId, schoolIds))
            .groupBy(users.schoolId),
          db
            .select({ schoolId: users.schoolId, avg: sql<number>`AVG(${essays.totalScore})` })
            .from(essays)
            .innerJoin(users, eq(essays.studentId, users.id))
            .where(and(inArray(users.schoolId, schoolIds), sql`${essays.totalScore} IS NOT NULL`))
            .groupBy(users.schoolId),
        ]);

      const teacherMap = new Map(teacherCounts.map((r) => [r.schoolId, Number(r.value)]));
      const studentMap = new Map(studentCounts.map((r) => [r.schoolId, Number(r.value)]));
      const classMap = new Map(classCounts.map((r) => [r.schoolId, Number(r.value)]));
      const essayMap = new Map(essayCounts.map((r) => [r.schoolId, Number(r.value)]));
      const scoreMap = new Map(scoreAverages.map((r) => [r.schoolId, r.avg]));

      const stats: SchoolWithStats[] = rows.map((s) => {
        const avg = scoreMap.get(s.id);
        return {
          id: s.id,
          code: s.code,
          name: s.name,
          region: s.region,
          stage: (s.stage as 'junior' | 'senior') ?? 'junior',
          contactName: s.contactName,
          contactPhone: s.contactPhone,
          isActive: s.isActive,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          totalTeachers: teacherMap.get(s.id) ?? 0,
          totalStudents: studentMap.get(s.id) ?? 0,
          totalClasses: classMap.get(s.id) ?? 0,
          totalEssays: essayMap.get(s.id) ?? 0,
          averageScore: avg != null ? Math.round(Number(avg) * 10) / 10 : null,
        };
      });

      routesLogger.info(
        { duration: Date.now() - startedAt, count: stats.length },
        '[API /admin/schools] exit',
      );
      return c.json({ success: true, data: stats });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/schools] error:',
      );
      return c.json({ success: false, error: '获取学校列表失败' }, 500);
    }
  },
);

app.post(
  '/admin/schools',
  // Bug #136: 学校创建无 rateLimit；admin 失误可瞬间塞几百条。
  rateLimit(10, 60_000),
  rateLimit(100, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  zValidator('json', schoolCreateSchema),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const body = c.req.valid('json');
    routesLogger.info(
      { userId: user.id, code: body.code, name: body.name },
      '[API /admin/schools POST]',
    );

    try {
      // Bug #95: 规范化 code（trim + 大写），避免同一所学校因大小写重复或前后空格产生重复记录。
      const code = body.code.trim().toUpperCase();
      const now = new Date().toISOString();
      const id = randomUUID();
      // Bug #200 续: schools.code 有 UNIQUE 约束，findFirst+insert 仍可能并发双写
      // （两个 admin 同时提交都通过 findFirst 检查，第二次 INSERT 抛 UNIQUE 5xx）。
      // 改为直接 INSERT 并捕获 UNIQUE 冲突，错误转 409。
      try {
        await db.insert(schools).values({
          id,
          code,
          name: body.name,
          region: body.region,
          stage: body.stage ?? 'junior',
          contactName: body.contactName ?? null,
          contactPhone: body.contactPhone ?? null,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        });
      } catch (insertErr) {
        const msg = insertErr instanceof Error ? insertErr.message : String(insertErr);
        if (/UNIQUE.*schools_code|schools\.code/i.test(msg) || /UNIQUE.*constraint/i.test(msg)) {
          routesLogger.warn({ code: code }, '[API /admin/schools POST] duplicate code race');
          return c.json({ success: false, error: '学校代码已存在' }, 409);
        }
        throw insertErr;
      }
      routesLogger.info(
        { duration: Date.now() - startedAt, id: id },
        '[API /admin/schools POST] exit',
      );
      return c.json({ success: true, data: { id } }, 201);
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/schools POST] error:',
      );
      return c.json({ success: false, error: '创建学校失败' }, 500);
    }
  },
);

app.put(
  '/admin/schools/:id',
  // Bug #136: 编辑学校也限流，与 POST 对齐。
  rateLimit(10, 60_000),
  rateLimit(100, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  zValidator('json', schoolUpdateSchema),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const id = c.req.param('id');
    const body = c.req.valid('json');
    routesLogger.info({ userId: user.id, id: id }, '[API /admin/schools/:id PUT]');

    try {
      const existing = await db.query.schools.findFirst({ where: eq(schools.id, id) });
      if (!existing) {
        return c.json({ success: false, error: '学校不存在' }, 404);
      }
      // Bug #106: 改 code 时未做唯一性校验，两所学校可拥有相同 code，违反业务唯一性。
      if (body.code !== undefined && body.code !== existing.code) {
        // Bug #95: 同样的规范化规则，保证 POST/PUT 的 code 形态一致。
        const code = body.code.trim().toUpperCase();
        if (code !== existing.code) {
          const dup = await db.query.schools.findFirst({ where: eq(schools.code, code) });
          if (dup && dup.id !== id) {
            return c.json({ success: false, error: '学校代码已存在' }, 409);
          }
        }
      }
      const normalizedCode = body.code !== undefined ? body.code.trim().toUpperCase() : undefined;
      const now = new Date().toISOString();
      // Bug #200 续: 同样可能并发两 admin 都通过 findFirst 检查（dup 查不到），
      // 然后都 UPDATE，第二次抛 UNIQUE 5xx。捕获并转 409。
      try {
        await db
          .update(schools)
          .set({
            ...(normalizedCode !== undefined && { code: normalizedCode }),
            ...(body.name !== undefined && { name: body.name }),
            ...(body.region !== undefined && { region: body.region }),
            ...(body.contactName !== undefined && { contactName: body.contactName }),
            ...(body.contactPhone !== undefined && { contactPhone: body.contactPhone }),
            ...(body.isActive !== undefined && { isActive: body.isActive }),
            updatedAt: now,
          })
          .where(eq(schools.id, id));
      } catch (updateErr) {
        const msg = updateErr instanceof Error ? updateErr.message : String(updateErr);
        if (/UNIQUE.*schools_code|schools\.code/i.test(msg) || /UNIQUE.*constraint/i.test(msg)) {
          routesLogger.warn(
            { id: id, code: normalizedCode },
            '[API /admin/schools/:id PUT] duplicate code race',
          );
          return c.json({ success: false, error: '学校代码已存在' }, 409);
        }
        throw updateErr;
      }
      routesLogger.info({ duration: Date.now() - startedAt }, '[API /admin/schools/:id PUT] exit');
      return c.json({ success: true });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/schools/:id PUT] error:',
      );
      return c.json({ success: false, error: '更新学校失败' }, 500);
    }
  },
);

app.delete(
  '/admin/schools/:id',
  // Bug #136: 关停学校涉及级联禁用师生+失效 session，开销大，限流。
  rateLimit(5, 60_000),
  rateLimit(50, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, id: id }, '[API /admin/schools/:id DELETE]');

    try {
      const existing = await db.query.schools.findFirst({ where: eq(schools.id, id) });
      if (!existing) {
        return c.json({ success: false, error: '学校不存在' }, 404);
      }
      const now = new Date().toISOString();
      await db.update(schools).set({ isActive: false, updatedAt: now }).where(eq(schools.id, id));
      // Bug #50: 学校软删除后，关联的教师/学生仍能用旧 session 登录、读写数据；
      // 改为在关停学校的同时级联禁用其下所有用户，并清空其 active sessions。
      const schoolUsers = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.schoolId, id));
      const userIds = schoolUsers.map((u) => u.id);
      if (userIds.length > 0) {
        await db
          .update(users)
          .set({ isActive: false, updatedAt: now })
          .where(inArray(users.id, userIds));
        // Bug #SEC-3.3: 批量 DELETE 替代逐条循环 invalidateUserSessions，
        // 500 用户从 500 次 DB 写降为 1 次。
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
      }
      routesLogger.info(
        { duration: Date.now() - startedAt },
        '[API /admin/schools/:id DELETE] exit',
      );
      return c.json({ success: true });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/schools/:id DELETE] error:',
      );
      return c.json({ success: false, error: '删除学校失败' }, 500);
    }
  },
);

app.get(
  '/admin/schools/:id/stats',
  // Bug #221: 学校统计无 rateLimit；脚本可疯狂调 5 条 GROUP BY 把 DB 跑满。
  // 限制 10/min + 200/day。已有 60s memoizeAsync 缓存做软保护，但失效后第一次
  // 仍可能命中慢查询；rateLimit 是兜底。
  rateLimit(10, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, id: id }, '[API /admin/schools/:id/stats]');

    try {
      const school = await db.query.schools.findFirst({ where: eq(schools.id, id) });
      if (!school) {
        return c.json({ success: false, error: '学校不存在' }, 404);
      }
      const [teacherRow] = await db
        .select({ value: count() })
        .from(users)
        .where(and(eq(users.schoolId, id), eq(users.role, UserRole.TEACHER)));
      const [studentRow] = await db
        .select({ value: count() })
        .from(users)
        .where(and(eq(users.schoolId, id), eq(users.role, UserRole.STUDENT)));
      const [classRow] = await db
        .select({ value: count() })
        .from(classes)
        .where(eq(classes.schoolId, id));
      const studentIds = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.schoolId, id), eq(users.role, UserRole.STUDENT)));
      const studentIdList = studentIds.map((r) => r.id);
      let totalEssays = 0;
      let averageScore: number | null = null;
      if (studentIdList.length > 0) {
        const [essayRow] = await db
          .select({ value: count() })
          .from(essays)
          .where(inArray(essays.studentId, studentIdList));
        totalEssays = Number(essayRow?.value ?? 0);
        const scoreRow = await db
          .select({ avg: sql<number>`AVG(${essays.totalScore})` })
          .from(essays)
          .where(
            and(inArray(essays.studentId, studentIdList), sql`${essays.totalScore} IS NOT NULL`),
          );
        averageScore =
          scoreRow[0]?.avg != null ? Math.round(Number(scoreRow[0].avg) * 10) / 10 : null;
      }
      const [activeStudentRow] = await db
        .select({ value: count() })
        .from(users)
        .where(
          and(eq(users.schoolId, id), eq(users.role, UserRole.STUDENT), eq(users.isActive, true)),
        );

      const data: SchoolStats = {
        schoolId: school.id,
        schoolName: school.name,
        totalTeachers: Number(teacherRow?.value ?? 0),
        totalStudents: Number(studentRow?.value ?? 0),
        totalClasses: Number(classRow?.value ?? 0),
        totalEssays,
        averageScore,
        activeRate:
          Number(studentRow?.value ?? 0) === 0
            ? 0
            : Math.round(
                (Number(activeStudentRow?.value ?? 0) / Number(studentRow?.value ?? 0)) * 100,
              ),
      };
      routesLogger.info(
        { duration: Date.now() - startedAt },
        '[API /admin/schools/:id/stats] exit',
      );
      return c.json({ success: true, data });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/schools/:id/stats] error:',
      );
      return c.json({ success: false, error: '获取学校统计失败' }, 500);
    }
  },
);

// ========== Admin: API Configs ==========
const apiConfigCreateSchema = z.object({
  provider: z.string().min(1, 'provider 不能为空'),
  apiKey: z.string().min(1, 'apiKey 不能为空'),
  baseUrl: z.string().optional(),
  model: z.string().optional(),
  isActive: z.boolean().optional(),
  priority: z.number().optional(),
  maxTokens: z.number().optional(),
  temperature: z.number().optional(),
  rateLimitPerMin: z.number().optional(),
});

const apiConfigUpdateSchema = apiConfigCreateSchema.partial().omit({ apiKey: true }).extend({
  apiKey: z.string().optional(),
});

// Bug #56 后续：AI 配置变更后不再要求重启 worker。这里做两件事：
// 1) 失效本进程的 AI 路由器缓存（web 端 AI 助手立即生效）；
// 2) 向 Redis 频道 publish 通知，worker 订阅后重新从 DB 加载配置（热更新）。
// Redis 不可用时不报错：worker 还有 60s 轮询兑底，最终一致。
async function notifyApiConfigUpdated(): Promise<void> {
  invalidateAiRouterCache();
  try {
    await getRedis()?.publish(API_CONFIG_UPDATED_CHANNEL, JSON.stringify({ at: Date.now() }));
  } catch (err) {
    routesLogger.warn(
      { err: err instanceof Error ? err.message : 'unknown' },
      '[API notifyApiConfigUpdated] publish failed, worker will pick up via polling',
    );
  }
}

// Bug #SEC-1.5: 补充限流，防止 admin 读端点被脚本高频刷。
app.get(
  '/admin/api-configs',
  rateLimit(20, 60_000),
  rateLimit(500, 86_400_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    routesLogger.info({ userId: user.id }, '[API /admin/api-configs]');

    try {
      const rows = await db.query.apiConfigs.findMany({ orderBy: desc(apiConfigs.priority) });
      const data: ApiConfigItem[] = rows.map((r) => ({
        id: r.id,
        provider: r.provider,
        apiKeyMasked: (() => {
          try {
            return maskKey(decrypt(r.apiKeyEncrypted));
          } catch {
            return '****';
          }
        })(),
        baseUrl: r.baseUrl,
        model: r.model,
        isActive: r.isActive,
        priority: r.priority,
        maxTokens: r.maxTokens,
        temperature: r.temperature,
        rateLimitPerMin: r.rateLimitPerMin,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      }));
      routesLogger.info(
        { duration: Date.now() - startedAt, count: data.length },
        '[API /admin/api-configs] exit',
      );
      return c.json({ success: true, data });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/api-configs] error:',
      );
      return c.json({ success: false, error: '获取 API 配置失败' }, 500);
    }
  },
);

app.post(
  '/admin/api-configs',
  // Bug #153: API 配置写入无 rateLimit；admin 失误或脚本失控可能刷大量密钥记录。
  rateLimit(10, 60_000),
  rateLimit(100, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  zValidator('json', apiConfigCreateSchema),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const body = c.req.valid('json');
    routesLogger.info(
      { userId: user.id, provider: body.provider },
      '[API /admin/api-configs POST]',
    );

    try {
      const now = new Date().toISOString();
      const id = randomUUID();
      await db.insert(apiConfigs).values({
        id,
        provider: body.provider,
        apiKeyEncrypted: encrypt(body.apiKey),
        baseUrl: body.baseUrl ?? null,
        model: body.model ?? null,
        isActive: body.isActive ?? true,
        priority: body.priority ?? 0,
        maxTokens: body.maxTokens ?? 4096,
        temperature: body.temperature ?? 0.3,
        rateLimitPerMin: body.rateLimitPerMin ?? 60,
        createdAt: now,
        updatedAt: now,
      });
      routesLogger.info(
        { duration: Date.now() - startedAt, id: id },
        '[API /admin/api-configs POST] exit',
      );
      // Bug #56 已解决：通过 Redis 通知 + 轮询兑底实现热更新，无需重启 worker。
      await notifyApiConfigUpdated();
      return c.json({ success: true, data: { id, hotReload: true } }, 201);
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/api-configs POST] error:',
      );
      return c.json({ success: false, error: '创建 API 配置失败' }, 500);
    }
  },
);

app.put(
  '/admin/api-configs/:id',
  // Bug #164: 与 POST 路径保持同样的限流节奏。
  rateLimit(10, 60_000),
  rateLimit(100, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  zValidator('json', apiConfigUpdateSchema),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const id = c.req.param('id');
    const body = c.req.valid('json');
    routesLogger.info({ userId: user.id, id: id }, '[API /admin/api-configs/:id PUT]');

    try {
      const existing = await db.query.apiConfigs.findFirst({ where: eq(apiConfigs.id, id) });
      if (!existing) {
        return c.json({ success: false, error: 'API 配置不存在' }, 404);
      }
      const now = new Date().toISOString();
      await db
        .update(apiConfigs)
        .set({
          ...(body.provider !== undefined && { provider: body.provider }),
          ...(body.apiKey !== undefined && { apiKeyEncrypted: encrypt(body.apiKey) }),
          ...(body.baseUrl !== undefined && { baseUrl: body.baseUrl }),
          ...(body.model !== undefined && { model: body.model }),
          ...(body.isActive !== undefined && { isActive: body.isActive }),
          ...(body.priority !== undefined && { priority: body.priority }),
          ...(body.maxTokens !== undefined && { maxTokens: body.maxTokens }),
          ...(body.temperature !== undefined && { temperature: body.temperature }),
          ...(body.rateLimitPerMin !== undefined && { rateLimitPerMin: body.rateLimitPerMin }),
          updatedAt: now,
        })
        .where(eq(apiConfigs.id, id));
      routesLogger.info(
        { duration: Date.now() - startedAt },
        '[API /admin/api-configs/:id PUT] exit',
      );
      // Bug #56 已解决：配置变更后热更新，无需重启 worker。
      await notifyApiConfigUpdated();
      return c.json({ success: true, data: { hotReload: true } });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/api-configs/:id PUT] error:',
      );
      return c.json({ success: false, error: '更新 API 配置失败' }, 500);
    }
  },
);

app.delete(
  '/admin/api-configs/:id',
  // Bug #164: 删除路径同样限流，避免脚本扫 id 删光所有 provider。
  rateLimit(10, 60_000),
  rateLimit(100, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, id: id }, '[API /admin/api-configs/:id DELETE]');

    try {
      // Bug #165: 之前不存在也返回 success，前端无法区分；改为先校验存在性。
      const existing = await db.query.apiConfigs.findFirst({
        where: eq(apiConfigs.id, id),
        columns: { id: true },
      });
      if (!existing) {
        return c.json({ success: false, error: 'API 配置不存在' }, 404);
      }
      await db.delete(apiConfigs).where(eq(apiConfigs.id, id));
      routesLogger.info(
        { duration: Date.now() - startedAt },
        '[API /admin/api-configs/:id DELETE] exit',
      );
      // Bug #56 已解决：删除后同样触发热更新，worker 不会继续使用旧 provider。
      await notifyApiConfigUpdated();
      return c.json({ success: true, data: { hotReload: true } });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/api-configs/:id DELETE] error:',
      );
      return c.json({ success: false, error: '删除 API 配置失败' }, 500);
    }
  },
);

// ========== Admin: Model Routes ==========
// 每个批改环节（stage）固定一个首选 API 配置；未配置时按全局优先级选择。
const modelRouteStageValues = CORRECTION_STAGES.map((s) => s.value) as [
  CorrectionStage,
  ...CorrectionStage[],
];

const modelRoutesUpdateSchema = z.object({
  routes: z
    .array(
      z.object({
        stage: z.enum(modelRouteStageValues),
        // null 表示清除该环节的路由（回退到全局优先级）
        apiConfigId: z.string().min(1).nullable(),
      }),
    )
    .min(1)
    .max(CORRECTION_STAGES.length),
});

app.get(
  '/admin/model-routes',
  rateLimit(20, 60_000),
  rateLimit(500, 86_400_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    routesLogger.info({ userId: user.id }, '[API /admin/model-routes]');

    try {
      const rows = await db
        .select({
          stage: modelRoutes.stage,
          routeStage: modelRoutes.routeStage,
          seniorEssayType: modelRoutes.seniorEssayType,
          apiConfigId: modelRoutes.apiConfigId,
          provider: apiConfigs.provider,
          model: apiConfigs.model,
          updatedAt: modelRoutes.updatedAt,
        })
        .from(modelRoutes)
        .leftJoin(apiConfigs, eq(modelRoutes.apiConfigId, apiConfigs.id));
      const byStage = new Map(rows.map((r) => [r.stage, r]));
      // 未配置的环节以 apiConfigId=null 补全，保证前端始终拿到全部环节
      const data: ModelRouteItem[] = CORRECTION_STAGES.map(({ value }) => {
        const row = byStage.get(value);
        return {
          routeStage: (row?.routeStage as 'junior' | 'senior' | null) ?? null,
          seniorEssayType:
            (row?.seniorEssayType as 'applied_writing' | 'continuation_writing' | null) ?? null,
          stage: value,
          apiConfigId: row?.apiConfigId ?? null,
          provider: row?.provider ?? null,
          model: row?.model ?? null,
          updatedAt: row?.updatedAt ?? null,
        };
      });
      routesLogger.info(
        { duration: Date.now() - startedAt, count: data.length },
        '[API /admin/model-routes] exit',
      );
      return c.json({ success: true, data });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/model-routes] error:',
      );
      return c.json({ success: false, error: '获取模型路由失败' }, 500);
    }
  },
);

app.put(
  '/admin/model-routes',
  // 与 api-configs 写路径保持同样的限流节奏
  rateLimit(10, 60_000),
  rateLimit(100, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  zValidator('json', modelRoutesUpdateSchema),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const body = c.req.valid('json');
    routesLogger.info(
      { userId: user.id, count: body.routes.length },
      '[API /admin/model-routes PUT]',
    );

    try {
      // 引用的 API 配置必须存在，避免写入悬空路由
      const configIds = [
        ...new Set(body.routes.map((r) => r.apiConfigId).filter((v): v is string => v !== null)),
      ];
      if (configIds.length > 0) {
        const found = await db.query.apiConfigs.findMany({
          where: inArray(apiConfigs.id, configIds),
          columns: { id: true },
        });
        const foundIds = new Set(found.map((f) => f.id));
        const missing = configIds.filter((id) => !foundIds.has(id));
        if (missing.length > 0) {
          return c.json({ success: false, error: `API 配置不存在: ${missing.join(', ')}` }, 400);
        }
      }

      const now = new Date().toISOString();
      // Bug #SEC-3.4: 包裹事务，避免循环中途失败导致路由表处于不一致状态。
      await db.transaction(async (tx) => {
        for (const route of body.routes) {
          if (route.apiConfigId === null) {
            await tx.delete(modelRoutes).where(eq(modelRoutes.stage, route.stage));
            continue;
          }
          const existing = await tx.query.modelRoutes.findFirst({
            where: eq(modelRoutes.stage, route.stage),
            columns: { id: true },
          });
          if (existing) {
            await tx
              .update(modelRoutes)
              .set({ apiConfigId: route.apiConfigId, updatedAt: now })
              .where(eq(modelRoutes.id, existing.id));
          } else {
            await tx.insert(modelRoutes).values({
              id: randomUUID(),
              stage: route.stage,
              apiConfigId: route.apiConfigId,
              createdAt: now,
              updatedAt: now,
            });
          }
        }
      });

      routesLogger.info({ duration: Date.now() - startedAt }, '[API /admin/model-routes PUT] exit');
      // 路由变更同样触发热更新（web 缓存失效 + Redis 通知 worker）
      await notifyApiConfigUpdated();
      return c.json({ success: true, data: { hotReload: true } });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/model-routes PUT] error:',
      );
      return c.json({ success: false, error: '保存模型路由失败' }, 500);
    }
  },
);

// ========== Admin: API Logs ==========
app.get(
  '/admin/api-logs',
  // Bug #223: API 日志查询无 rateLimit；admin 脚本可拖全表 + GROUP BY 把 DB 跑满。
  // 限制 10/min + 200/day（与 dashboard 对齐）。
  rateLimit(10, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const provider = c.req.query('provider');
    const dateFrom = c.req.query('dateFrom');
    const dateTo = c.req.query('dateTo');
    // Bug #125: 之前 Number(query ?? '50') 缺 NaN 兜底，且无 total；改为使用统一的
    // parsePositiveInt/parseNonNegativeInt 兜底异常输入，并返回 total 便于前端翻页。
    // Bug #125 续: apiCallLogs 表会无限增长，前端只展示最近 N 条；这里限制 max=500，
    // 真正的长期保留策略应在 worker 中加 retention 任务定期清理（> 90 天）。
    const offset = parseNonNegativeInt(c.req.query('offset'), 0);
    const limit = parsePositiveInt(c.req.query('limit'), 50, 500);

    // Bug #137: dateFrom > dateTo 时整段 SQL 必然返回 0，但前端会误以为没有数据；
    // 解析为可比较的时间字符串后显式拒绝，提示用户修正。
    if (dateFrom && dateTo) {
      const fromMs = Date.parse(dateFrom);
      const toMs = Date.parse(dateTo);
      if (Number.isFinite(fromMs) && Number.isFinite(toMs) && fromMs > toMs) {
        return c.json({ success: false, error: 'dateFrom 不能晚于 dateTo' }, 400);
      }
    }

    routesLogger.info(
      {
        userId: user.id,
        provider: provider ?? 'all',
        dateFrom: dateFrom ?? '',
        dateTo: dateTo ?? '',
      },
      '[API /admin/api-logs]',
    );

    try {
      const conds = [];
      if (provider) conds.push(eq(apiCallLogs.provider, provider));
      if (dateFrom) conds.push(gte(apiCallLogs.createdAt, dateFrom));
      if (dateTo) conds.push(lt(apiCallLogs.createdAt, dateTo));
      const where = conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : and(...conds);

      const rows = await db.query.apiCallLogs.findMany({
        where,
        orderBy: desc(apiCallLogs.createdAt),
        limit,
        offset,
      });

      const totalRow = await db.select({ c: count() }).from(apiCallLogs).where(where);
      const total = totalRow[0]?.c ?? 0;

      const data: ApiCallLogItem[] = rows.map((r) => ({
        id: r.id,
        provider: r.provider,
        model: r.model,
        endpoint: r.endpoint,
        tokensUsed: r.tokensUsed,
        latencyMs: r.latencyMs,
        cost: r.cost,
        status: r.status,
        errorMessage: r.errorMessage,
        essayId: r.essayId,
        createdAt: r.createdAt,
      }));
      routesLogger.info(
        { duration: Date.now() - startedAt, count: data.length },
        '[API /admin/api-logs] exit',
      );
      return c.json({ success: true, data, total, limit, offset });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/api-logs] error:',
      );
      return c.json({ success: false, error: '获取 API 日志失败' }, 500);
    }
  },
);

// ========== Admin: Announcements ==========
const announcementCreateSchema = z.object({
  title: z.string().min(1, '标题不能为空'),
  content: z.string().min(1, '内容不能为空'),
  targetRole: z.string().optional(),
  isActive: z.boolean().optional(),
});

const announcementUpdateSchema = announcementCreateSchema.partial();

app.get(
  '/admin/announcements',
  rateLimit(20, 60_000),
  rateLimit(500, 86_400_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    routesLogger.info({ userId: user.id }, '[API /admin/announcements]');

    const limit = Math.max(1, Math.min(200, parsePositiveInt(c.req.query('limit'), 50, 200)));
    const offset = parseNonNegativeInt(c.req.query('offset'), 0);

    try {
      const rows = await db.query.announcements.findMany({
        with: { creator: true },
        orderBy: desc(announcements.createdAt),
        limit,
        offset,
      });
      const totalRow = await db.select({ c: count() }).from(announcements);
      const total = totalRow[0]?.c ?? 0;
      const data: AnnouncementItem[] = rows.map((r) => ({
        id: r.id,
        title: r.title,
        content: r.content,
        targetRole: r.targetRole ?? 'all',
        isActive: r.isActive,
        createdBy: r.createdBy,
        creatorName: r.creator?.name ?? null,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      }));
      routesLogger.info(
        { duration: Date.now() - startedAt, count: data.length },
        '[API /admin/announcements] exit',
      );
      return c.json({ success: true, data, total, limit, offset });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/announcements] error:',
      );
      return c.json({ success: false, error: '获取公告列表失败' }, 500);
    }
  },
);

app.post(
  '/admin/announcements',
  // Bug #135: 公告发布无 rateLimit；脚本/admin 失误可能批量刷屏。加 10/min + 200/day。
  rateLimit(10, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  zValidator('json', announcementCreateSchema),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const body = c.req.valid('json');
    routesLogger.info({ userId: user.id, title: body.title }, '[API /admin/announcements POST]');

    try {
      const now = new Date().toISOString();
      const id = randomUUID();
      await db.insert(announcements).values({
        id,
        title: body.title,
        content: body.content,
        targetRole: body.targetRole ?? 'all',
        isActive: body.isActive ?? true,
        createdBy: user.id,
        createdAt: now,
        updatedAt: now,
      });
      routesLogger.info(
        { duration: Date.now() - startedAt, id: id },
        '[API /admin/announcements POST] exit',
      );
      return c.json({ success: true, data: { id } }, 201);
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/announcements POST] error:',
      );
      return c.json({ success: false, error: '发布公告失败' }, 500);
    }
  },
);

app.put(
  '/admin/announcements/:id',
  // Bug #163: 编辑公告与 POST 保持同样的限流节奏。
  rateLimit(10, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  zValidator('json', announcementUpdateSchema),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const id = c.req.param('id');
    const body = c.req.valid('json');
    routesLogger.info({ userId: user.id, id: id }, '[API /admin/announcements/:id PUT]');

    try {
      const existing = await db.query.announcements.findFirst({
        where: eq(announcements.id, id),
      });
      if (!existing) {
        return c.json({ success: false, error: '公告不存在' }, 404);
      }
      // Bug #118: 之前没有归属校验，任何 super_admin 都能改别人的公告；
      // 改为只有创建者本人才可编辑/删除（super_admin 全部可读不限制）。
      // 说明：业务上如需多 admin 共创公告，可以切到 `createdBy` 角色组判断。
      // 但默认按 by-id 归属更安全；如运营需要，单独开一个 /admin/announcements/:id/transfer。
      if (existing.createdBy !== user.id) {
        return c.json({ success: false, error: '仅创建者可编辑该公告' }, 403);
      }
      const now = new Date().toISOString();
      await db
        .update(announcements)
        .set({
          ...(body.title !== undefined && { title: body.title }),
          ...(body.content !== undefined && { content: body.content }),
          ...(body.targetRole !== undefined && { targetRole: body.targetRole }),
          ...(body.isActive !== undefined && { isActive: body.isActive }),
          updatedAt: now,
        })
        .where(eq(announcements.id, id));
      routesLogger.info(
        { duration: Date.now() - startedAt },
        '[API /admin/announcements/:id PUT] exit',
      );
      return c.json({ success: true });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/announcements/:id PUT] error:',
      );
      return c.json({ success: false, error: '更新公告失败' }, 500);
    }
  },
);

app.delete(
  '/admin/announcements/:id',
  // Bug #163: 删公告必须限流，否则脚本可秒删全部历史公告。
  rateLimit(10, 60_000),
  rateLimit(200, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, id: id }, '[API /admin/announcements/:id DELETE]');

    try {
      // Bug #118: 删除同样要求 createdBy 归属，避免误删他人公告。
      const existing = await db.query.announcements.findFirst({
        where: eq(announcements.id, id),
        columns: { id: true, createdBy: true },
      });
      if (!existing) {
        return c.json({ success: false, error: '公告不存在' }, 404);
      }
      if (existing.createdBy !== user.id) {
        return c.json({ success: false, error: '仅创建者可删除该公告' }, 403);
      }
      await db.delete(announcements).where(eq(announcements.id, id));
      routesLogger.info(
        { duration: Date.now() - startedAt },
        '[API /admin/announcements/:id DELETE] exit',
      );
      return c.json({ success: true });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/announcements/:id DELETE] error:',
      );
      return c.json({ success: false, error: '删除公告失败' }, 500);
    }
  },
);

// ========== Admin: Question Bank ==========
const questionBaseSchema = z.object({
  topicType: z.string().min(1, '题目类型不能为空'),
  topicCategory: z.string().optional(),
  title: z.string().min(1, '标题不能为空'),
  requirements: z.string().min(1, '要求不能为空'),
  keyPoints: z.array(z.string()).optional(),
  referenceEssay: z.string().optional(),
  wordLimitMin: z.number().int().min(20).max(500).optional(),
  wordLimitMax: z.number().int().min(20).max(500).optional(),
  timeLimitMinutes: z.number().optional(),
  difficulty: z.string().optional(),
  source: z.string().optional(),
});

// Bug #51: min > max 视为脏数据，create/update 都拒绝。
// zod v4 不允许对带 refine 的 schema 调用 .partial()，故先 partial 再各自挂规则。
const wordLimitRule = {
  path: ['wordLimitMax'] as ['wordLimitMax'],
  message: '字数上限不能小于下限',
};
const checkWordLimit = (d: { wordLimitMin?: number; wordLimitMax?: number }) =>
  d.wordLimitMin === undefined || d.wordLimitMax === undefined || d.wordLimitMin <= d.wordLimitMax;

const questionCreateSchema = questionBaseSchema.refine(checkWordLimit, wordLimitRule);

const questionUpdateSchema = questionBaseSchema.partial().refine(checkWordLimit, wordLimitRule);

// Bug #253: 题库管理列表无 rateLimit。
app.get(
  '/admin/question-bank',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const topicType = c.req.query('topicType');
    const difficulty = c.req.query('difficulty');
    const offset = parseNonNegativeInt(c.req.query('offset'), 0);
    const limit = parsePositiveInt(c.req.query('limit'), 50, 200);
    routesLogger.info(
      { userId: user.id, topicType: topicType ?? 'all', difficulty: difficulty ?? 'all' },
      '[API /admin/question-bank]',
    );

    try {
      const conds = [];
      if (topicType) conds.push(eq(questionBank.topicType, topicType));
      if (difficulty) conds.push(eq(questionBank.difficulty, difficulty));
      const where = conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : and(...conds);

      const rows = await db.query.questionBank.findMany({
        where,
        orderBy: desc(questionBank.createdAt),
        limit,
        offset,
      });
      const data: QuestionBankItem[] = rows.map(toQuestionBankItem);
      routesLogger.info(
        { duration: Date.now() - startedAt, count: data.length },
        '[API /admin/question-bank] exit',
      );
      return c.json({ success: true, data });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/question-bank] error:',
      );
      return c.json({ success: false, error: '获取题库失败' }, 500);
    }
  },
);

app.post(
  '/admin/question-bank',
  // Bug #153: 题库录入无 rateLimit；批量脚本可能瞬间塞大量题目。
  rateLimit(20, 60_000),
  rateLimit(500, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  zValidator('json', questionCreateSchema),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const body = c.req.valid('json');
    routesLogger.info({ userId: user.id, title: body.title }, '[API /admin/question-bank POST]');

    try {
      const now = new Date().toISOString();
      const id = randomUUID();
      await db.insert(questionBank).values({
        id,
        topicType: body.topicType,
        topicCategory: body.topicCategory ?? null,
        title: body.title,
        requirements: body.requirements,
        keyPoints: JSON.stringify(body.keyPoints ?? []),
        referenceEssay: body.referenceEssay ?? null,
        wordLimitMin: body.wordLimitMin ?? 80,
        wordLimitMax: body.wordLimitMax ?? 125,
        timeLimitMinutes: body.timeLimitMinutes ?? 15,
        difficulty: body.difficulty ?? 'medium',
        source: body.source ?? null,
        isPublic: 1,
        createdAt: now,
        updatedAt: now,
      });
      routesLogger.info(
        { duration: Date.now() - startedAt, id: id },
        '[API /admin/question-bank POST] exit',
      );
      return c.json({ success: true, data: { id } }, 201);
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/question-bank POST] error:',
      );
      return c.json({ success: false, error: '创建题目失败' }, 500);
    }
  },
);

app.put(
  '/admin/question-bank/:id',
  // Bug #153 续: PUT 路径与 POST 保持同样的限流节奏。
  rateLimit(20, 60_000),
  rateLimit(500, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  zValidator('json', questionUpdateSchema),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const id = c.req.param('id');
    const body = c.req.valid('json');
    routesLogger.info({ userId: user.id, id: id }, '[API /admin/question-bank/:id PUT]');

    try {
      const existing = await db.query.questionBank.findFirst({ where: eq(questionBank.id, id) });
      if (!existing) {
        return c.json({ success: false, error: '题目不存在' }, 404);
      }
      const now = new Date().toISOString();
      await db
        .update(questionBank)
        .set({
          ...(body.topicType !== undefined && { topicType: body.topicType }),
          ...(body.topicCategory !== undefined && { topicCategory: body.topicCategory }),
          ...(body.title !== undefined && { title: body.title }),
          ...(body.requirements !== undefined && { requirements: body.requirements }),
          ...(body.keyPoints !== undefined && { keyPoints: JSON.stringify(body.keyPoints) }),
          ...(body.referenceEssay !== undefined && { referenceEssay: body.referenceEssay }),
          ...(body.wordLimitMin !== undefined && { wordLimitMin: body.wordLimitMin }),
          ...(body.wordLimitMax !== undefined && { wordLimitMax: body.wordLimitMax }),
          ...(body.timeLimitMinutes !== undefined && { timeLimitMinutes: body.timeLimitMinutes }),
          ...(body.difficulty !== undefined && { difficulty: body.difficulty }),
          ...(body.source !== undefined && { source: body.source }),
          updatedAt: now,
        })
        .where(eq(questionBank.id, id));
      routesLogger.info(
        { duration: Date.now() - startedAt },
        '[API /admin/question-bank/:id PUT] exit',
      );
      return c.json({ success: true });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/question-bank/:id PUT] error:',
      );
      return c.json({ success: false, error: '更新题目失败' }, 500);
    }
  },
);

app.delete(
  '/admin/question-bank/:id',
  // Bug #153 续: 删题目也限流；并修复 #165 类似的"不存在也返 success"问题。
  rateLimit(20, 60_000),
  rateLimit(500, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, id: id }, '[API /admin/question-bank/:id DELETE]');

    try {
      const existing = await db.query.questionBank.findFirst({
        where: eq(questionBank.id, id),
        columns: { id: true },
      });
      if (!existing) {
        return c.json({ success: false, error: '题目不存在' }, 404);
      }
      await db.delete(questionBank).where(eq(questionBank.id, id));
      routesLogger.info(
        { duration: Date.now() - startedAt },
        '[API /admin/question-bank/:id DELETE] exit',
      );
      return c.json({ success: true });
    } catch (err) {
      routesLogger.error(
        { err: err instanceof Error ? err.message : 'unknown' },
        '[API /admin/question-bank/:id DELETE] error:',
      );
      return c.json({ success: false, error: '删除题目失败' }, 500);
    }
  },
);

// ========== Admin: Scoring Config (read-only) ==========
// Bug #254: 评分配置无 rateLimit（虽然只是常量返回，但 admin 脚本高频调用浪费 CPU）。
app.get(
  '/admin/scoring-config',
  rateLimit(30, 60_000),
  rateLimit(1000, 24 * 60 * 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const startedAt = Date.now();
    routesLogger.info({ userId: user.id }, '[API /admin/scoring-config]');
    const data = {
      scoringWeights: SCORING_WEIGHTS,
      scoreTiers: SCORE_TIERS,
      deductionRules: DEDUCTION_RULES,
    };
    routesLogger.info({ duration: Date.now() - startedAt }, '[API /admin/scoring-config] exit');
    return c.json({ success: true, data });
  },
);

// ========== Feature 1: Essay Version Management ==========

// POST /api/essays/:id/versions - Submit a new version of an essay
app.post(
  '/essays/:id/versions',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator(
    'json',
    z.object({
      content: z.string().min(1),
      title: z.string().optional(),
    }),
  ),
  async (c) => {
    const user = c.get('user');
    const essayId = c.req.param('id');
    const { content } = c.req.valid('json');

    // Verify essay ownership
    const essay = await db.query.essays.findFirst({
      where: eq(essays.id, essayId),
    });
    if (!essay || essay.studentId !== user.id) {
      throw new HTTPException(404, { message: '作文不存在' });
    }

    // Must have a correction before submitting a new version
    if (essay.status !== 'completed') {
      throw new HTTPException(400, { message: '请先等待批改完成' });
    }

    // Get current version count
    const existingVersions = await db.query.essayVersions.findMany({
      where: eq(essayVersions.essayId, essayId),
    });
    const nextVersion = existingVersions.length + 1;

    const wordCount = countWords(content);
    const now = new Date().toISOString();

    // Calculate diff summary (simple word-level diff)
    const oldWords = essay.content.split(/\s+/);
    const newWords = content.split(/\s+/);
    const added = newWords.filter((w) => !oldWords.includes(w));
    const removed = oldWords.filter((w) => !newWords.includes(w));

    const versionId = randomUUID();
    await db.insert(essayVersions).values({
      id: versionId,
      essayId,
      studentId: user.id,
      versionNumber: nextVersion,
      content,
      wordCount,
      score: null,
      scoreTier: null,
      correctionId: null,
      diffSummary: JSON.stringify({
        added: added.slice(0, 20),
        removed: removed.slice(0, 20),
        changedWords: added.length + removed.length,
        scoreDelta: null,
      }),
      createdAt: now,
    });

    // Trigger a new correction for this version
    await addCorrectionJob(essayId);

    const version = await db.query.essayVersions.findFirst({
      where: eq(essayVersions.id, versionId),
    });

    return c.json({ success: true, data: version }, 201);
  },
);

// GET /api/essays/:id/versions - Get all versions of an essay
app.get('/essays/:id/versions', rateLimit(30, 60_000), authMiddleware, async (c) => {
  const user = c.get('user');
  const essayId = c.req.param('id');

  const essay = await db.query.essays.findFirst({
    where: eq(essays.id, essayId),
  });
  if (!essay) {
    throw new HTTPException(404, { message: '作文不存在' });
  }

  // Students can only see their own essay versions
  if (user.role === UserRole.STUDENT && essay.studentId !== user.id) {
    throw new HTTPException(403, { message: '无权查看' });
  }

  const versions = await db.query.essayVersions.findMany({
    where: eq(essayVersions.essayId, essayId),
  });

  return c.json({ success: true, data: versions });
});

// ========== Feature 2: Micro Skills ==========

// GET /api/student/micro-skills - List all micro skills with progress
app.get(
  '/student/micro-skills',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');

    const allSkills = await db.query.microSkills.findMany({
      where: eq(microSkills.isActive, true),
    });

    const progress = await db.query.microSkillProgress.findMany({
      where: eq(microSkillProgress.studentId, user.id),
    });

    const progressMap = new Map(progress.map((p) => [p.skillId, p]));

    const skillsWithProgress = allSkills.map((skill) => {
      const p = progressMap.get(skill.id);
      return {
        ...skill,
        completedExercises: p?.completedExercises ?? 0,
        totalScore: p?.totalScore ?? 0,
        currentLevel: p?.currentLevel ?? 0,
        isMastered: !!p?.masteredAt,
      };
    });

    return c.json({ success: true, data: skillsWithProgress });
  },
);

// GET /api/student/micro-skills/:skillId/exercises - Get exercises for a skill
app.get(
  '/student/micro-skills/:skillId/exercises',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const skillId = c.req.param('skillId');

    const skill = await db.query.microSkills.findFirst({
      where: eq(microSkills.id, skillId),
    });
    if (!skill) {
      throw new HTTPException(404, { message: '技能不存在' });
    }

    // Get student's current level for this skill
    const prog = await db.query.microSkillProgress.findFirst({
      where: and(
        eq(microSkillProgress.studentId, user.id),
        eq(microSkillProgress.skillId, skillId),
      ),
    });
    const currentLevel = prog?.currentLevel ?? 0;

    // Return exercises up to currentLevel + 1 (unlock progressively)
    const exercises = await db.query.microExercises.findMany({
      where: and(
        eq(microExercises.skillId, skillId),
        eq(microExercises.level, Math.min(currentLevel + 1, 5)),
      ),
    });

    // Get completed exercise IDs
    const attempts = await db.query.microExerciseAttempts.findMany({
      where: and(
        eq(microExerciseAttempts.studentId, user.id),
        eq(microExerciseAttempts.skillId, skillId),
      ),
    });
    const completedIds = new Set(attempts.map((a) => a.exerciseId));

    const exercisesWithStatus = exercises.map((ex) => ({
      ...ex,
      isCompleted: completedIds.has(ex.id),
    }));

    return c.json({ success: true, data: exercisesWithStatus });
  },
);

// POST /api/student/micro-skills/:skillId/exercises/:exerciseId/submit - Submit exercise answer
app.post(
  '/student/micro-skills/:skillId/exercises/:exerciseId/submit',
  rateLimit(20, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator(
    'json',
    z.object({
      answer: z.string().min(1),
      durationMs: z.number().optional(),
    }),
  ),
  async (c) => {
    const user = c.get('user');
    const { skillId, exerciseId } = c.req.param();
    const { answer, durationMs } = c.req.valid('json');

    const exercise = await db.query.microExercises.findFirst({
      where: eq(microExercises.id, exerciseId),
    });
    if (!exercise || exercise.skillId !== skillId) {
      throw new HTTPException(404, { message: '练习不存在' });
    }

    // Evaluate answer
    let score = 0;
    let isCorrect = false;
    let aiFeedback = '';

    if (exercise.type === 'choice' || exercise.type === 'fill_blank') {
      // Objective questions: compare with answer key
      const answerKey = exercise.answerKey ? JSON.parse(exercise.answerKey) : null;
      if (answerKey && answer.trim().toLowerCase() === String(answerKey.correct).toLowerCase()) {
        score = exercise.maxScore;
        isCorrect = true;
        aiFeedback = '回答正确！';
      } else {
        score = 0;
        isCorrect = false;
        aiFeedback = answerKey?.explanation ?? '回答不正确，请再想想。';
      }
    } else {
      // Subjective questions: AI scoring (simplified - give partial credit)
      score = Math.floor(exercise.maxScore * 0.7); // Default partial credit
      isCorrect = score > 0;
      aiFeedback = '已收到你的回答，AI 正在评估中。';
    }

    // Count existing attempts
    const existingAttempts = await db.query.microExerciseAttempts.findMany({
      where: and(
        eq(microExerciseAttempts.studentId, user.id),
        eq(microExerciseAttempts.exerciseId, exerciseId),
      ),
    });

    const now = new Date().toISOString();
    await db.insert(microExerciseAttempts).values({
      id: randomUUID(),
      studentId: user.id,
      exerciseId,
      skillId,
      answer,
      score,
      isCorrect,
      aiFeedback,
      attemptNumber: existingAttempts.length + 1,
      durationMs: durationMs ?? null,
      createdAt: now,
    });

    // Update progress
    const existingProgress = await db.query.microSkillProgress.findFirst({
      where: and(
        eq(microSkillProgress.studentId, user.id),
        eq(microSkillProgress.skillId, skillId),
      ),
    });

    if (existingProgress) {
      const newCompleted = isCorrect
        ? existingProgress.completedExercises + 1
        : existingProgress.completedExercises;
      const newLevel = Math.min(5, Math.floor(newCompleted / 3) + 1);
      await db
        .update(microSkillProgress)
        .set({
          currentLevel: newLevel,
          totalScore: existingProgress.totalScore + score,
          completedExercises: newCompleted,
          masteredAt: newCompleted >= 15 ? now : existingProgress.masteredAt,
          updatedAt: now,
        })
        .where(eq(microSkillProgress.id, existingProgress.id));
    } else {
      await db.insert(microSkillProgress).values({
        id: randomUUID(),
        studentId: user.id,
        skillId,
        currentLevel: isCorrect ? 1 : 0,
        totalScore: score,
        completedExercises: isCorrect ? 1 : 0,
        updatedAt: now,
      });
    }

    return c.json({
      success: true,
      data: {
        exerciseId,
        score,
        isCorrect,
        aiFeedback,
        correctAnswer: exercise.answerKey ? JSON.parse(exercise.answerKey).correct : null,
        explanation: exercise.answerKey ? JSON.parse(exercise.answerKey).explanation : null,
      },
    });
  },
);

// ========== Feature 3: Classroom Writing Monitor ==========

// POST /api/writing/sessions - Start/update a writing session
app.post(
  '/writing/sessions',
  rateLimit(60, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator(
    'json',
    z.object({
      taskId: z.string().optional(),
      classId: z.string(),
      currentWordCount: z.number().min(0),
      elapsedTimeMs: z.number().min(0),
      writingSpeed: z.number().min(0),
      isStalled: z.boolean().optional(),
      status: z.enum(['active', 'paused', 'submitted']).optional(),
    }),
  ),
  async (c) => {
    const user = c.get('user');
    const data = c.req.valid('json');
    const now = new Date().toISOString();

    // Check if there's an active session for this student+task
    let session = data.taskId
      ? await db.query.writingSessions.findFirst({
          where: and(
            eq(writingSessions.studentId, user.id),
            eq(writingSessions.taskId, data.taskId),
            eq(writingSessions.status, 'active'),
          ),
        })
      : null;

    if (session) {
      // Update existing session
      await db
        .update(writingSessions)
        .set({
          currentWordCount: data.currentWordCount,
          elapsedTimeMs: data.elapsedTimeMs,
          writingSpeed: data.writingSpeed,
          isStalled: data.isStalled ?? false,
          lastActiveAt: now,
          status: data.status ?? 'active',
          submittedAt: data.status === 'submitted' ? now : undefined,
        })
        .where(eq(writingSessions.id, session.id));
    } else {
      // Create new session
      const sessionId = randomUUID();
      await db.insert(writingSessions).values({
        id: sessionId,
        studentId: user.id,
        taskId: data.taskId ?? null,
        classId: data.classId,
        currentWordCount: data.currentWordCount,
        elapsedTimeMs: data.elapsedTimeMs,
        writingSpeed: data.writingSpeed,
        isStalled: data.isStalled ?? false,
        lastActiveAt: now,
        status: data.status ?? 'active',
        startedAt: now,
      });
      session = await db.query.writingSessions.findFirst({
        where: eq(writingSessions.id, sessionId),
      });
    }

    return c.json({ success: true, data: session });
  },
);

// GET /api/teacher/writing-monitor/:classId - Get classroom writing monitor data
app.get(
  '/teacher/writing-monitor/:classId',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const classId = c.req.param('classId');

    if (!(await assertClassAccess(user, classId))) {
      throw new HTTPException(403, { message: '无权访问该班级' });
    }

    const cls = await db.query.classes.findFirst({ where: eq(classes.id, classId) });
    if (!cls) throw new HTTPException(404, { message: '班级不存在' });

    // Get active sessions for this class (last 30 minutes)
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const activeSessions = await db.query.writingSessions.findMany({
      where: and(
        eq(writingSessions.classId, classId),
        eq(writingSessions.status, 'active'),
        gt(writingSessions.lastActiveAt, thirtyMinAgo),
      ),
    });

    // Get student names
    const studentIds = [...new Set(activeSessions.map((s) => s.studentId))];
    const students =
      studentIds.length > 0
        ? await db.query.users.findMany({
            where: inArray(users.id, studentIds),
          })
        : [];
    const studentMap = new Map(students.map((s) => [s.id, s.name]));

    const sessions = activeSessions.map((s) => ({
      sessionId: s.id,
      studentId: s.studentId,
      studentName: studentMap.get(s.studentId) ?? '未知',
      taskId: s.taskId,
      currentWordCount: s.currentWordCount,
      elapsedTimeMs: s.elapsedTimeMs,
      writingSpeed: s.writingSpeed ?? 0,
      isStalled: s.isStalled,
      lastActiveAt: s.lastActiveAt,
      status: s.status,
    }));

    const totalStudents = sessions.length;
    const stalledCount = sessions.filter((s) => s.isStalled).length;
    const avgWordCount =
      totalStudents > 0
        ? Math.round(sessions.reduce((sum, s) => sum + s.currentWordCount, 0) / totalStudents)
        : 0;
    const avgSpeed =
      totalStudents > 0
        ? Math.round((sessions.reduce((sum, s) => sum + s.writingSpeed, 0) / totalStudents) * 10) /
          10
        : 0;

    return c.json({
      success: true,
      data: {
        classId,
        className: cls.name,
        taskId: sessions[0]?.taskId ?? null,
        taskTitle: null,
        sessions,
        summary: {
          totalStudents,
          activeWriters: sessions.filter((s) => s.status === 'active').length,
          submittedCount: sessions.filter((s) => s.status === 'submitted').length,
          stalledCount,
          averageWordCount: avgWordCount,
          averageSpeed: avgSpeed,
        },
      },
    });
  },
);

// ========== Feature 4: Weekly Reports ==========

// GET /api/student/weekly-report - Get latest weekly report
app.get(
  '/student/weekly-report',
  rateLimit(20, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');

    const reports = await db.query.weeklyReports.findMany({
      where: eq(weeklyReports.studentId, user.id),
      limit: 4,
    });

    return c.json({ success: true, data: reports });
  },
);

// POST /api/teacher/weekly-reports/generate - Teacher triggers weekly report generation for class
app.post(
  '/teacher/weekly-reports/generate',
  rateLimit(5, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN),
  zValidator(
    'json',
    z.object({
      classId: z.string(),
    }),
  ),
  async (c) => {
    const user = c.get('user');
    const { classId } = c.req.valid('json');

    if (!(await assertClassAccess(user, classId))) {
      throw new HTTPException(403, { message: '无权访问该班级' });
    }

    // Get students in the class
    const enrollments = await db.query.classEnrollments.findMany({
      where: and(eq(classEnrollments.classId, classId), eq(classEnrollments.role, 'student')),
    });

    const now = new Date();
    const weekStart = new Date(now);
    weekStart.setDate(now.getDate() - now.getDay() + 1); // Monday
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekStart.getDate() + 6); // Sunday

    const weekStartStr = weekStart.toISOString().split('T')[0];
    const weekEndStr = weekEnd.toISOString().split('T')[0];
    const nowStr = now.toISOString();

    let generated = 0;
    for (const enrollment of enrollments) {
      // Get this week's essays
      const weekEssays = await db.query.essays.findMany({
        where: and(
          eq(essays.studentId, enrollment.userId),
          eq(essays.status, 'completed'),
          gte(essays.submittedAt, weekStartStr),
        ),
      });

      const essaysSubmitted = weekEssays.length;
      const averageScore =
        weekEssays.length > 0
          ? weekEssays.reduce((sum, e) => sum + (e.totalScore ?? 0), 0) / weekEssays.length
          : null;

      // Get error book changes
      const errors = await db.query.errorBooks.findMany({
        where: eq(errorBooks.studentId, enrollment.userId),
      });
      const newErrorsThisWeek = errors
        .filter((e) => e.createdAt >= weekStartStr)
        .map((e) => e.errorType);
      const resolvedThisWeek = errors
        .filter((e) => e.status === 'mastered' && e.masteredAt && e.masteredAt >= weekStartStr)
        .map((e) => e.errorType);

      await db.insert(weeklyReports).values({
        id: randomUUID(),
        studentId: enrollment.userId,
        weekStart: weekStartStr,
        weekEnd: weekEndStr,
        essaysSubmitted,
        averageScore,
        previousAverageScore: null,
        errorsResolved: JSON.stringify([...new Set(resolvedThisWeek)]),
        newErrors: JSON.stringify([...new Set(newErrorsThisWeek)]),
        abilityChanges: '{}',
        aiSuggestion: null,
        recommendedExercises: '[]',
        status: 'generated',
        createdAt: nowStr,
        updatedAt: nowStr,
      });
      generated++;
    }

    return c.json({
      success: true,
      data: { generated, classId, weekStart: weekStartStr, weekEnd: weekEndStr },
    });
  },
);

// ========== Feature 5: Similarity Check ==========

// POST /api/essays/:id/similarity-check - Trigger similarity check
app.post(
  '/essays/:id/similarity-check',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const _user = c.get('user');
    const essayId = c.req.param('id');

    const essay = await db.query.essays.findFirst({
      where: eq(essays.id, essayId),
    });
    if (!essay) throw new HTTPException(404, { message: '作文不存在' });

    // Simple text similarity check against other essays from same task
    const peerEssays = essay.taskId
      ? await db.query.essays.findMany({
          where: and(eq(essays.taskId, essay.taskId), eq(essays.status, 'completed')),
        })
      : [];

    const essayWords = new Set(essay.content.toLowerCase().split(/\s+/));
    let maxSimilarity = 0;
    const matchedDetails: Array<{ essayId: string; studentName: string; similarity: number }> = [];

    for (const peer of peerEssays) {
      if (peer.id === essay.id) continue;
      const peerWords = new Set(peer.content.toLowerCase().split(/\s+/));
      const intersection = [...essayWords].filter((w) => peerWords.has(w));
      const union = new Set([...essayWords, ...peerWords]);
      const jaccard = union.size > 0 ? intersection.length / union.size : 0;

      if (jaccard > maxSimilarity) maxSimilarity = jaccard;

      if (jaccard > 0.3) {
        const peerStudent = await db.query.users.findFirst({ where: eq(users.id, peer.studentId) });
        matchedDetails.push({
          essayId: peer.id,
          studentName: peerStudent?.name ?? '未知',
          similarity: Math.round(jaccard * 100) / 100,
        });
      }
    }

    // Simple AI detection heuristic: check for overly uniform sentence lengths
    const sentences = essay.content.split(/[.!?]+/).filter((s) => s.trim().length > 0);
    const sentenceLengths = sentences.map((s) => s.trim().split(/\s+/).length);
    const avgLen =
      sentenceLengths.length > 0
        ? sentenceLengths.reduce((a, b) => a + b, 0) / sentenceLengths.length
        : 0;
    const variance =
      sentenceLengths.length > 0
        ? sentenceLengths.reduce((sum, l) => sum + (l - avgLen) ** 2, 0) / sentenceLengths.length
        : 0;
    // Low variance + very consistent lengths = potentially AI-generated
    const aiScore =
      variance < 4 && avgLen > 10
        ? Math.min(0.8, 1 - variance / 10)
        : Math.max(0, 0.3 - variance / 20);

    const riskLevel =
      maxSimilarity > 0.7 || aiScore > 0.6
        ? 'high'
        : maxSimilarity > 0.4 || aiScore > 0.4
          ? 'medium'
          : 'low';

    const now = new Date().toISOString();
    const checkId = randomUUID();
    await db.insert(similarityChecks).values({
      id: checkId,
      essayId,
      studentId: essay.studentId,
      overallSimilarity: Math.round(maxSimilarity * 100) / 100,
      matchedEssayIds: JSON.stringify(matchedDetails.map((m) => m.essayId)),
      matchedDetails: JSON.stringify(matchedDetails),
      aiGeneratedScore: Math.round(aiScore * 100) / 100,
      aiDetectionDetails: JSON.stringify([]),
      riskLevel,
      teacherNote: null,
      status: 'completed',
      createdAt: now,
    });

    const result = await db.query.similarityChecks.findFirst({
      where: eq(similarityChecks.id, checkId),
    });

    return c.json({ success: true, data: result });
  },
);

// GET /api/essays/:id/similarity-check - Get similarity check result
app.get('/essays/:id/similarity-check', rateLimit(30, 60_000), authMiddleware, async (c) => {
  const user = c.get('user');
  const essayId = c.req.param('id');

  const check = await db.query.similarityChecks.findFirst({
    where: eq(similarityChecks.essayId, essayId),
  });

  if (!check) {
    return c.json({ success: true, data: null });
  }

  // Students can only see their own check status (not details)
  if (user.role === UserRole.STUDENT) {
    return c.json({
      success: true,
      data: { riskLevel: check.riskLevel, status: check.status },
    });
  }

  return c.json({ success: true, data: check });
});

// ========== Feature 6: Collaborative Question Bank ==========

// GET /api/teacher/public-questions - Browse public question bank
app.get(
  '/teacher/public-questions',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN),
  async (c) => {
    const topicType = c.req.query('topicType');
    const difficulty = c.req.query('difficulty');
    const limit = parsePositiveInt(c.req.query('limit'), 20, 100);
    const offset = parsePositiveInt(c.req.query('offset'), 0, 10000);

    const conditions = [];
    if (topicType) conditions.push(eq(questionBank.topicType, topicType));
    if (difficulty) conditions.push(eq(questionBank.difficulty, difficulty));

    const questions = await db.query.questionBank.findMany({
      where: conditions.length > 0 ? and(...conditions) : undefined,
      limit,
      offset,
    });

    // Get ratings for each question
    const questionsWithStats = await Promise.all(
      questions.map(async (q) => {
        const ratings = await db.query.resourceRatings.findMany({
          where: and(
            eq(resourceRatings.resourceId, q.id),
            eq(resourceRatings.resourceType, 'question'),
          ),
        });
        const comments = await db.query.resourceComments.findMany({
          where: and(
            eq(resourceComments.resourceId, q.id),
            eq(resourceComments.resourceType, 'question'),
          ),
        });
        const avgRating =
          ratings.length > 0
            ? Math.round((ratings.reduce((s, r) => s + r.score, 0) / ratings.length) * 10) / 10
            : null;
        const creator = q.createdBy
          ? await db.query.users.findFirst({ where: eq(users.id, q.createdBy) })
          : null;

        return {
          ...q,
          avgRating,
          ratingCount: ratings.length,
          commentCount: comments.length,
          creatorName: creator?.name ?? '未知',
        };
      }),
    );

    return c.json({ success: true, data: questionsWithStats });
  },
);

// POST /api/teacher/resources/:id/rate - Rate a resource or question
app.post(
  '/teacher/resources/:id/rate',
  rateLimit(20, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN),
  zValidator(
    'json',
    z.object({
      resourceType: z.enum(['question', 'resource']),
      score: z.number().min(1).max(5),
      comment: z.string().optional(),
    }),
  ),
  async (c) => {
    const user = c.get('user');
    const resourceId = c.req.param('id');
    const { resourceType, score, comment } = c.req.valid('json');

    const now = new Date().toISOString();

    // Check if already rated
    const existing = await db.query.resourceRatings.findFirst({
      where: and(
        eq(resourceRatings.resourceId, resourceId),
        eq(resourceRatings.resourceType, resourceType),
        eq(resourceRatings.raterId, user.id),
      ),
    });

    if (existing) {
      // Update existing rating
      await db
        .update(resourceRatings)
        .set({ score, comment: comment ?? null })
        .where(eq(resourceRatings.id, existing.id));
      return c.json({ success: true, data: { ...existing, score, comment } });
    }

    const ratingId = randomUUID();
    await db.insert(resourceRatings).values({
      id: ratingId,
      resourceId,
      resourceType,
      raterId: user.id,
      score,
      comment: comment ?? null,
      createdAt: now,
    });

    return c.json(
      {
        success: true,
        data: {
          id: ratingId,
          resourceId,
          resourceType,
          raterId: user.id,
          score,
          comment,
          createdAt: now,
        },
      },
      201,
    );
  },
);

// POST /api/teacher/resources/:id/comment - Comment on a resource
app.post(
  '/teacher/resources/:id/comment',
  rateLimit(20, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN),
  zValidator(
    'json',
    z.object({
      resourceType: z.enum(['question', 'resource']),
      content: z.string().min(1).max(500),
    }),
  ),
  async (c) => {
    const user = c.get('user');
    const resourceId = c.req.param('id');
    const { resourceType, content } = c.req.valid('json');

    const now = new Date().toISOString();
    const commentId = randomUUID();

    await db.insert(resourceComments).values({
      id: commentId,
      resourceId,
      resourceType,
      authorId: user.id,
      content,
      createdAt: now,
      updatedAt: now,
    });

    return c.json(
      {
        success: true,
        data: {
          id: commentId,
          resourceId,
          resourceType,
          authorId: user.id,
          authorName: user.name,
          content,
          createdAt: now,
        },
      },
      201,
    );
  },
);

// ========== Feature 7: Learning Path ==========

// GET /api/student/learning-path - Get current learning path
app.get(
  '/student/learning-path',
  rateLimit(20, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id }, '[API /student/learning-path]');

    const now = new Date();
    const weekStart = new Date(now);
    weekStart.setDate(now.getDate() - now.getDay() + 1);
    const weekStartStr = weekStart.toISOString().split('T')[0];

    // Try to find existing path for this week
    let path = await db.query.learningPaths.findFirst({
      where: and(eq(learningPaths.studentId, user.id), eq(learningPaths.weekStart, weekStartStr)),
    });

    if (!path) {
      path = await generateLearningPath(user.id, weekStart);
    }

    return c.json({ success: true, data: path });
  },
);

/**
 * 生成新的学习路径：聚合学生数据并调用 AI 推荐引擎。
 */
async function generateLearningPath(
  studentId: string,
  weekStart: Date,
): Promise<typeof learningPaths.$inferSelect | undefined> {
  const weekStartStr = weekStart.toISOString().split('T')[0];
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekStart.getDate() + 6);
  const nowStr = new Date().toISOString();

  // 1. 推断学生学段：取最近一篇作文的 stage，否则默认初中
  const latestEssay = await db.query.essays.findFirst({
    where: eq(essays.studentId, studentId),
    orderBy: desc(essays.submittedAt),
  });
  const stage = latestEssay?.stage === 'senior' ? 'senior' : 'junior';

  // 2. 近期作文（最近 10 篇）
  const recentEssayRows = await db.query.essays.findMany({
    where: eq(essays.studentId, studentId),
    orderBy: desc(essays.submittedAt),
    limit: 10,
    with: { task: true },
  });
  const recentEssays = recentEssayRows.map((e) => ({
    id: e.id,
    topicType: e.task?.topicType ?? null,
    topicCategory: e.task?.topicCategory ?? null,
    totalScore: e.totalScore ?? null,
    scoreTier: e.scoreTier ?? null,
    submittedAt: e.submittedAt,
  }));

  // 3. 错题统计
  const errorRows = await db.query.errorBooks.findMany({
    where: eq(errorBooks.studentId, studentId),
  });
  const errorMap = new Map<string, { count: number; unresolvedCount: number }>();
  for (const e of errorRows) {
    const cur = errorMap.get(e.errorType) ?? { count: 0, unresolvedCount: 0 };
    cur.count += 1;
    if (e.status === 'unresolved') cur.unresolvedCount += 1;
    errorMap.set(e.errorType, cur);
  }
  const errorStats = Array.from(errorMap.entries()).map(([errorType, stats]) => ({
    errorType,
    count: stats.count,
    unresolvedCount: stats.unresolvedCount,
  }));

  // 4. 微技能进度与可用微技能
  const progressRows = await db.query.microSkillProgress.findMany({
    where: eq(microSkillProgress.studentId, studentId),
    with: { skill: true },
  });
  const studentMicroSkillProgress = progressRows.map((p) => ({
    skillId: p.skillId,
    skillCode: p.skill?.code ?? '',
    skillName: p.skill?.name ?? '',
    category: p.skill?.category ?? '',
    currentLevel: p.currentLevel,
    totalScore: p.totalScore,
    completedExercises: p.completedExercises,
  }));

  const availableSkillRows = await db.query.microSkills.findMany({
    where: eq(microSkills.isActive, true),
  });
  const availableMicroSkills = availableSkillRows.map((s) => ({
    id: s.id,
    code: s.code,
    name: s.name,
    category: s.category,
    difficulty: s.difficulty,
  }));

  // 5. 可用题库题目（同学段，最多 20 道）
  const availableQuestionRows = await db.query.questionBank.findMany({
    where: eq(questionBank.stage, stage),
    limit: 20,
  });
  const availableQuestions = availableQuestionRows.map((q) => ({
    id: q.id,
    topicType: q.topicType,
    topicCategory: q.topicCategory,
    title: q.title,
    difficulty: q.difficulty ?? 'medium',
  }));

  // 6. 考试趋势分析
  const examTrends = await analyzeExamTrends();

  // 7. 调用 AI 推荐引擎
  const router = await getAiRouter();
  const result = await recommendTopics(router, {
    studentId,
    stage,
    recentEssays,
    errorStats,
    microSkillProgress: studentMicroSkillProgress,
    availableMicroSkills,
    availableQuestions,
    examTrends,
  });

  const pathId = randomUUID();
  await db.insert(learningPaths).values({
    id: pathId,
    studentId,
    weekStart: weekStartStr,
    weekEnd: weekEnd.toISOString().split('T')[0],
    weakPoints: JSON.stringify(result.weakPoints),
    recommendations: JSON.stringify(result.recommendations),
    aiAdvice: result.aiAdvice,
    completedCount: 0,
    totalRecommendations: result.recommendations.length,
    status: 'active',
    createdAt: nowStr,
    updatedAt: nowStr,
  });

  return db.query.learningPaths.findFirst({
    where: eq(learningPaths.id, pathId),
  });
}

/**
 * 基于 exam_history 分析本地考试话题趋势。
 */
async function analyzeExamTrends(): Promise<
  Array<{
    topicCategory: string;
    frequency: number;
    recentYears: number[];
    trend: 'rising' | 'stable' | 'declining';
  }>
> {
  const exams = await db.query.examHistory.findMany({
    orderBy: desc(examHistory.year),
  });

  const grouped = new Map<string, { years: number[]; recent5Years: number[] }>();
  const currentYear = new Date().getFullYear();
  for (const exam of exams) {
    const group = grouped.get(exam.topicCategory) ?? { years: [], recent5Years: [] };
    group.years.push(exam.year);
    if (exam.year >= currentYear - 5) group.recent5Years.push(exam.year);
    grouped.set(exam.topicCategory, group);
  }

  return Array.from(grouped.entries()).map(([topicCategory, group]) => {
    const frequency = group.years.length;
    const recentFrequency = group.recent5Years.length;
    // 简单趋势判断：近5年出现次数 vs 前5年出现次数
    const olderFrequency = frequency - recentFrequency;
    let trend: 'rising' | 'stable' | 'declining' = 'stable';
    if (recentFrequency > olderFrequency) trend = 'rising';
    else if (recentFrequency < olderFrequency) trend = 'declining';

    return {
      topicCategory,
      frequency,
      recentYears: Array.from(new Set(group.years))
        .sort((a, b) => b - a)
        .slice(0, 5),
      trend,
    };
  });
}

// POST /api/student/learning-path/recommendations/:index/complete - Mark a recommendation as completed
app.post(
  '/student/learning-path/recommendations/:index/complete',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const index = Number(c.req.param('index'));
    routesLogger.info(
      { userId: user.id, index },
      '[API /student/learning-path/recommendations/:index/complete]',
    );

    if (!Number.isFinite(index) || index < 0) {
      throw new HTTPException(400, { message: '无效的推荐项索引' });
    }

    const now = new Date();
    const weekStart = new Date(now);
    weekStart.setDate(now.getDate() - now.getDay() + 1);
    const weekStartStr = weekStart.toISOString().split('T')[0];

    const path = await db.query.learningPaths.findFirst({
      where: and(eq(learningPaths.studentId, user.id), eq(learningPaths.weekStart, weekStartStr)),
    });

    if (!path) {
      throw new HTTPException(404, { message: '本周学习路径不存在' });
    }

    let recommendations: Array<Record<string, unknown>> = [];
    try {
      recommendations = JSON.parse(path.recommendations ?? '[]') as Array<Record<string, unknown>>;
    } catch {
      recommendations = [];
    }

    if (index >= recommendations.length) {
      throw new HTTPException(400, { message: '推荐项索引超出范围' });
    }

    if (recommendations[index]?.isCompleted) {
      return c.json({ success: true, data: path });
    }

    recommendations[index] = { ...recommendations[index], isCompleted: true };
    const completedCount = recommendations.filter((r) => r.isCompleted).length;

    await db
      .update(learningPaths)
      .set({
        recommendations: JSON.stringify(recommendations),
        completedCount,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(learningPaths.id, path.id));

    const updatedPath = await db.query.learningPaths.findFirst({
      where: eq(learningPaths.id, path.id),
    });

    return c.json({ success: true, data: updatedPath });
  },
);

// ========== Feature 8: Exam Forecast ==========

// GET /api/teacher/exam-forecast/:classId - Get exam forecast for a class
app.get(
  '/teacher/exam-forecast/:classId',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const classId = c.req.param('classId');

    if (!(await assertClassAccess(user, classId))) {
      throw new HTTPException(403, { message: '无权访问该班级' });
    }

    // Get exam history for trend analysis
    const allExams = await db.query.examHistory.findMany({});

    // Analyze topic trends
    const categoryFrequency: Record<string, number[]> = {};
    for (const exam of allExams) {
      if (!categoryFrequency[exam.topicCategory]) {
        categoryFrequency[exam.topicCategory] = [];
      }
      categoryFrequency[exam.topicCategory].push(exam.year);
    }

    const topicTrends = Object.entries(categoryFrequency).map(([category, years]) => {
      const recentYears = years.filter((y) => y >= 2022);
      const olderYears = years.filter((y) => y < 2022);
      const trend =
        recentYears.length > olderYears.length
          ? 'rising'
          : recentYears.length === olderYears.length
            ? 'stable'
            : 'declining';
      return {
        category,
        frequency: years.length,
        recentYears,
        trend,
      };
    });

    // Predict topics (rising trends)
    const predictedTopics = topicTrends
      .filter((t) => t.trend === 'rising')
      .map((t) => ({
        category: t.category,
        confidence: Math.min(0.9, t.frequency / 10),
        reasoning: `近10年出现${t.frequency}次，近年呈上升趋势`,
        suggestedTitles: [],
      }));

    // Get class benchmark data
    const cls = await db.query.classes.findFirst({ where: eq(classes.id, classId) });
    const enrollments = await db.query.classEnrollments.findMany({
      where: and(eq(classEnrollments.classId, classId), eq(classEnrollments.role, 'student')),
    });

    let classBenchmark = null;
    if (cls && enrollments.length > 0) {
      // Get all essays for this class's students
      const studentIds = enrollments.map((e) => e.userId);
      const allEssays = [];
      for (const sid of studentIds.slice(0, 50)) {
        const studentEssays = await db.query.essays.findMany({
          where: and(eq(essays.studentId, sid), eq(essays.status, 'completed')),
        });
        allEssays.push(...studentEssays);
      }

      const avgScore =
        allEssays.length > 0
          ? allEssays.reduce((s, e) => s + (e.totalScore ?? 0), 0) / allEssays.length
          : 0;

      classBenchmark = {
        classId,
        className: cls.name,
        currentLevel: Math.round(avgScore * 10) / 10,
        targetLevel: 12, // Target: second tier (10-12)
        gap: Math.round((12 - avgScore) * 10) / 10,
        weakDimensions: [],
        focusStudents: [],
      };
    }

    return c.json({
      success: true,
      data: {
        generatedAt: new Date().toISOString(),
        topicTrends,
        predictedTopics,
        preparationAdvice:
          predictedTopics.length > 0
            ? `建议重点准备：${predictedTopics.map((p) => p.category).join('、')}类话题。`
            : '各话题分布均匀，建议全面复习。',
        classBenchmark,
      },
    });
  },
);

// Admin: Exam History CRUD
app.get(
  '/admin/exam-history',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  async (c) => {
    const items = await db.query.examHistory.findMany({});
    return c.json({ success: true, data: items });
  },
);

app.post(
  '/admin/exam-history',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.SUPER_ADMIN),
  zValidator(
    'json',
    z.object({
      year: z.number().min(2010).max(2030),
      topicType: z.string(),
      topicCategory: z.string(),
      title: z.string(),
      requirements: z.string(),
      keyPoints: z.array(z.string()).optional(),
      wordLimitMin: z.number().optional(),
      wordLimitMax: z.number().optional(),
      tags: z.array(z.string()).optional(),
      modelEssay: z.string().optional(),
      trendNotes: z.string().optional(),
    }),
  ),
  async (c) => {
    const data = c.req.valid('json');
    const now = new Date().toISOString();
    const id = randomUUID();

    await db.insert(examHistory).values({
      id,
      ...data,
      keyPoints: JSON.stringify(data.keyPoints ?? []),
      wordLimitMin: data.wordLimitMin ?? 80,
      wordLimitMax: data.wordLimitMax ?? 125,
      tags: JSON.stringify(data.tags ?? []),
      createdAt: now,
    });

    return c.json({ success: true, data: { id } }, 201);
  },
);

// ========== Smart Push Notifications ==========

app.get('/notifications', rateLimit(30, 60_000), authMiddleware, async (c) => {
  const user = c.get('user');
  const { limit = '20', offset = '0' } = c.req.query();
  const pageSize = parsePositiveInt(limit, 20, 100);
  const pageOffset = parseNonNegativeInt(offset, 0);
  routesLogger.info({ userId: user.id }, '[API /notifications]');

  const items = await db.query.notificationLogs.findMany({
    where: eq(notificationLogs.userId, user.id),
    orderBy: desc(notificationLogs.createdAt),
    limit: pageSize,
    offset: pageOffset,
  });

  const unreadCount = await db.$count(
    notificationLogs,
    and(eq(notificationLogs.userId, user.id), eq(notificationLogs.isRead, false)),
  );

  return c.json({
    success: true,
    data: {
      items: items.map((n) => ({
        ...n,
        isRead: Boolean(n.isRead),
      })),
      total: unreadCount + items.length,
      unread: unreadCount,
    },
  });
});

app.post('/notifications/:id/read', rateLimit(30, 60_000), authMiddleware, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  routesLogger.info({ userId: user.id, notificationId: id }, '[API /notifications/:id/read]');

  await db
    .update(notificationLogs)
    .set({ isRead: true })
    .where(and(eq(notificationLogs.id, id), eq(notificationLogs.userId, user.id)));

  return c.json({ success: true });
});

app.post('/notifications/read-all', rateLimit(10, 60_000), authMiddleware, async (c) => {
  const user = c.get('user');
  routesLogger.info({ userId: user.id }, '[API /notifications/read-all]');

  await db
    .update(notificationLogs)
    .set({ isRead: true })
    .where(and(eq(notificationLogs.userId, user.id), eq(notificationLogs.isRead, false)));

  return c.json({ success: true });
});

// ========== Daily Writing Challenge ==========

function getTodayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

async function calculateChallengeStreak(studentId: string): Promise<number> {
  const submissions = await db.query.challengeSubmissions.findMany({
    where: eq(challengeSubmissions.studentId, studentId),
    orderBy: desc(challengeSubmissions.submittedAt),
  });
  const dates = Array.from(new Set(submissions.map((s) => s.submittedAt.slice(0, 10)))).sort(
    (a, b) => b.localeCompare(a),
  );
  const todayStr = getTodayStr();
  const yesterdayStr = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  if (dates.length === 0 || (dates[0] !== todayStr && dates[0] !== yesterdayStr)) {
    return 0;
  }
  let streak = 1;
  for (let i = 1; i < dates.length; i++) {
    const prev = new Date(dates[i - 1]);
    const curr = new Date(dates[i]);
    if ((prev.getTime() - curr.getTime()) / 86400000 === 1) {
      streak++;
    } else {
      break;
    }
  }
  return streak;
}

app.get(
  '/daily-challenges/today',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id }, '[API /daily-challenges/today]');

    const today = getTodayStr();
    // 默认学段为初中，后续可从用户资料读取
    const stage = 'junior';
    let challenge = await db.query.dailyChallenges.findFirst({
      where: and(
        eq(dailyChallenges.challengeDate, today),
        eq(dailyChallenges.stage, stage),
        eq(dailyChallenges.isActive, true),
      ),
    });

    // 若当天未配置题目，自动生成一道 fallback 题目
    if (!challenge) {
      const now = new Date().toISOString();
      const id = randomUUID();
      challenge = {
        id,
        challengeDate: today,
        stage,
        type: 'free_write',
        title: '今日自由写作',
        instruction: '请根据下面的提示，写一段约 50 词的英文。',
        content: 'Describe your favorite school activity and explain why you like it.',
        referenceAnswer: null,
        suggestedWords: 50,
        difficulty: 1,
        topicType: 'school_life',
        topicCategory: null,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await db.insert(dailyChallenges).values(challenge);
      } catch {
        // 并发创建时忽略唯一冲突
      }
    }

    const submission = await db.query.challengeSubmissions.findFirst({
      where: and(
        eq(challengeSubmissions.challengeId, challenge.id),
        eq(challengeSubmissions.studentId, user.id),
      ),
    });

    const streak = await calculateChallengeStreak(user.id);

    return c.json({
      success: true,
      data: {
        challenge: {
          id: challenge.id,
          challengeDate: challenge.challengeDate,
          stage: challenge.stage,
          type: challenge.type,
          title: challenge.title,
          instruction: challenge.instruction,
          content: challenge.content,
          referenceAnswer: challenge.referenceAnswer,
          suggestedWords: challenge.suggestedWords,
          difficulty: challenge.difficulty,
          topicType: challenge.topicType,
          topicCategory: challenge.topicCategory,
          isActive: challenge.isActive,
        },
        submission: submission
          ? {
              id: submission.id,
              challengeId: submission.challengeId,
              studentId: submission.studentId,
              content: submission.content,
              wordCount: submission.wordCount,
              score: submission.score,
              scoreTier: submission.scoreTier,
              aiFeedback: JSON.parse(submission.aiFeedback ?? '{}'),
              durationMs: submission.durationMs,
              streakDays: submission.streakDays,
              submittedAt: submission.submittedAt,
            }
          : null,
        streak,
      },
    });
  },
);

const challengeSubmissionSchema = z.object({
  content: z.string().min(1, '提交内容不能为空').max(2000, '内容过长'),
  durationMs: z.number().optional(),
});

app.post(
  '/daily-challenges/:id/submit',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator('json', challengeSubmissionSchema),
  async (c) => {
    const user = c.get('user');
    const challengeId = c.req.param('id');
    const { content, durationMs } = c.req.valid('json');
    routesLogger.info({ userId: user.id, challengeId }, '[API /daily-challenges/:id/submit]');

    const challenge = await db.query.dailyChallenges.findFirst({
      where: eq(dailyChallenges.id, challengeId),
    });
    if (!challenge) {
      return c.json({ success: false, error: '挑战题目不存在' }, 404);
    }

    const existing = await db.query.challengeSubmissions.findFirst({
      where: and(
        eq(challengeSubmissions.challengeId, challengeId),
        eq(challengeSubmissions.studentId, user.id),
      ),
    });
    if (existing) {
      return c.json({ success: false, error: '今日挑战已提交' }, 409);
    }

    const wordCount = countWords(content);
    const router = await getAiRouter();
    const scoreResult = await scoreChallenge(
      router,
      {
        title: challenge.title,
        instruction: challenge.instruction,
        content: challenge.content,
        type: challenge.type,
        stage: (challenge.stage as 'junior' | 'senior') ?? 'junior',
        suggestedWords: challenge.suggestedWords ?? 50,
      },
      content,
    );

    const streak = await calculateChallengeStreak(user.id);
    const newStreak = streak + 1;
    const now = new Date().toISOString();
    const submissionId = randomUUID();

    await db.insert(challengeSubmissions).values({
      id: submissionId,
      challengeId,
      studentId: user.id,
      content,
      wordCount,
      score: scoreResult.score,
      scoreTier: scoreResult.scoreTier,
      aiFeedback: JSON.stringify({
        feedback: scoreResult.feedback,
        highlights: scoreResult.highlights,
        suggestions: scoreResult.suggestions,
      }),
      durationMs: durationMs ?? null,
      streakDays: newStreak,
      submittedAt: now,
      createdAt: now,
    });

    // 触发成就检查（异步，不阻塞返回）
    try {
      const totalChallenges = await db.$count(
        challengeSubmissions,
        eq(challengeSubmissions.studentId, user.id),
      );
      const expectedCodes = checkAchievements({
        totalEssays: 0,
        averageScore: null,
        perfectScores: 0,
        consecutiveProgress: 0,
        errorFreeEssays: 0,
        challengeStreak: newStreak,
        totalChallenges,
      });
      const earnedCodes = new Set(
        (
          await db.query.achievements.findMany({
            where: eq(achievements.studentId, user.id),
          })
        ).map((a) => a.code),
      );
      const unlocked = expectedCodes.filter((code) => !earnedCodes.has(code));
      if (unlocked.length > 0) {
        const newRecords = unlocked
          .map((code) => {
            const item = ACHIEVEMENT_CATALOG.find((c) => c.code === code);
            if (!item) return null;
            return {
              id: randomUUID(),
              studentId: user.id,
              code,
              tier: item.tier,
              title: item.title,
              description: item.description,
              icon: item.icon,
              earnedAt: now,
              createdAt: now,
            };
          })
          .filter((r): r is NonNullable<typeof r> => r !== null);
        await db.insert(achievements).values(newRecords).onConflictDoNothing();
      }
    } catch (err) {
      routesLogger.error(
        { err, userId: user.id },
        '[API /daily-challenges/:id/submit] achievement check failed',
      );
    }

    return c.json({
      success: true,
      data: {
        submissionId,
        score: scoreResult.score,
        scoreTier: scoreResult.scoreTier,
        feedback: scoreResult.feedback,
        highlights: scoreResult.highlights,
        suggestions: scoreResult.suggestions,
        streakDays: newStreak,
      },
    });
  },
);

app.get(
  '/daily-challenges/streak',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id }, '[API /daily-challenges/streak]');

    const submissions = await db.query.challengeSubmissions.findMany({
      where: eq(challengeSubmissions.studentId, user.id),
      orderBy: desc(challengeSubmissions.submittedAt),
    });
    const dates = Array.from(new Set(submissions.map((s) => s.submittedAt.slice(0, 10)))).sort(
      (a, b) => b.localeCompare(a),
    );
    let longestStreak = 0;
    let currentStreak = 0;
    if (dates.length > 0) {
      let streak = 1;
      for (let i = 1; i < dates.length; i++) {
        const prev = new Date(dates[i - 1]);
        const curr = new Date(dates[i]);
        if ((prev.getTime() - curr.getTime()) / 86400000 === 1) {
          streak++;
        } else {
          longestStreak = Math.max(longestStreak, streak);
          streak = 1;
        }
      }
      longestStreak = Math.max(longestStreak, streak);

      const todayStr = getTodayStr();
      const yesterdayStr = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      if (dates[0] === todayStr || dates[0] === yesterdayStr) {
        currentStreak = 1;
        for (let i = 1; i < dates.length; i++) {
          const prev = new Date(dates[i - 1]);
          const curr = new Date(dates[i]);
          if ((prev.getTime() - curr.getTime()) / 86400000 === 1) {
            currentStreak++;
          } else {
            break;
          }
        }
      }
    }

    return c.json({
      success: true,
      data: {
        currentStreak,
        longestStreak,
        lastSubmittedDate: dates[0] ?? null,
        totalSubmissions: submissions.length,
      },
    });
  },
);

// ---------- Teacher daily challenge management ----------

const teacherChallengeSchema = z.object({
  challengeDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式为 YYYY-MM-DD'),
  stage: z.enum([EducationStage.JUNIOR, EducationStage.SENIOR]).default(EducationStage.JUNIOR),
  type: z.enum([
    DailyChallengeType.SENTENCE_REWRITE,
    DailyChallengeType.DIALOGUE,
    DailyChallengeType.CONTINUATION,
    DailyChallengeType.TRANSLATION,
    DailyChallengeType.FREE_WRITE,
  ]),
  title: z.string().min(1, '标题不能为空').max(200, '标题过长'),
  instruction: z.string().min(1, '说明不能为空').max(1000, '说明过长'),
  content: z.string().min(1, '题目内容不能为空').max(2000, '题目内容过长'),
  referenceAnswer: z.string().max(2000).optional(),
  suggestedWords: z.coerce.number().int().min(1).max(500).default(50),
  difficulty: z.coerce.number().int().min(1).max(5).default(1),
  topicType: z.string().max(100).optional(),
  topicCategory: z.string().max(100).optional(),
  isActive: z.boolean().default(true),
});

const challengeFiltersSchema = z.object({
  stage: z.enum([EducationStage.JUNIOR, EducationStage.SENIOR]).optional(),
  type: z.string().optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
  keyword: z.string().optional(),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(20),
});

app.get(
  '/teacher/daily-challenges',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('query', challengeFiltersSchema),
  async (c) => {
    const user = c.get('user');
    const filters = c.req.valid('query');
    routesLogger.info({ userId: user.id }, '[API /teacher/daily-challenges]');

    const page = filters.page;
    const pageSize = filters.pageSize;
    const offset = (page - 1) * pageSize;

    const conditions: SQL<unknown>[] = [];
    if (filters.stage) conditions.push(eq(dailyChallenges.stage, filters.stage));
    if (filters.type) conditions.push(eq(dailyChallenges.type, filters.type));
    if (filters.dateFrom) conditions.push(gte(dailyChallenges.challengeDate, filters.dateFrom));
    if (filters.dateTo) conditions.push(lte(dailyChallenges.challengeDate, filters.dateTo));
    if (filters.keyword) {
      conditions.push(
        sql`(${dailyChallenges.title} LIKE ${`%${filters.keyword}%`} OR ${dailyChallenges.content} LIKE ${`%${filters.keyword}%`})`,
      );
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [list, totalRes] = await Promise.all([
      db.query.dailyChallenges.findMany({
        where: whereClause,
        orderBy: desc(dailyChallenges.challengeDate),
        limit: pageSize,
        offset,
      }),
      db.select({ count: count() }).from(dailyChallenges).where(whereClause),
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

app.post(
  '/teacher/daily-challenges',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', teacherChallengeSchema),
  async (c) => {
    const user = c.get('user');
    const data = c.req.valid('json');
    routesLogger.info({ userId: user.id }, '[API /teacher/daily-challenges POST]');

    const existing = await db.query.dailyChallenges.findFirst({
      where: and(
        eq(dailyChallenges.challengeDate, data.challengeDate),
        eq(dailyChallenges.stage, data.stage),
      ),
    });
    if (existing) {
      return c.json({ success: false, error: '该日期和学段已存在每日挑战' }, 409);
    }

    const now = new Date().toISOString();
    const id = randomUUID();
    const [record] = await db
      .insert(dailyChallenges)
      .values({
        id,
        challengeDate: data.challengeDate,
        stage: data.stage,
        type: data.type,
        title: data.title,
        instruction: data.instruction,
        content: data.content,
        referenceAnswer: data.referenceAnswer ?? null,
        suggestedWords: data.suggestedWords,
        difficulty: data.difficulty,
        topicType: data.topicType ?? null,
        topicCategory: data.topicCategory ?? null,
        isActive: data.isActive,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return c.json({ success: true, data: record });
  },
);

app.put(
  '/teacher/daily-challenges/:id',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', teacherChallengeSchema.partial()),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const data = c.req.valid('json');
    routesLogger.info(
      { userId: user.id, challengeId: id },
      '[API /teacher/daily-challenges/:id PUT]',
    );

    const existing = await db.query.dailyChallenges.findFirst({
      where: eq(dailyChallenges.id, id),
    });
    if (!existing) {
      return c.json({ success: false, error: '挑战题目不存在' }, 404);
    }

    if (data.challengeDate && data.stage) {
      const conflict = await db.query.dailyChallenges.findFirst({
        where: and(
          eq(dailyChallenges.challengeDate, data.challengeDate),
          eq(dailyChallenges.stage, data.stage),
          sql`${dailyChallenges.id} <> ${id}`,
        ),
      });
      if (conflict) {
        return c.json({ success: false, error: '该日期和学段已存在每日挑战' }, 409);
      }
    }

    const now = new Date().toISOString();
    const [record] = await db
      .update(dailyChallenges)
      .set({
        ...(data.challengeDate !== undefined && { challengeDate: data.challengeDate }),
        ...(data.stage !== undefined && { stage: data.stage }),
        ...(data.type !== undefined && { type: data.type }),
        ...(data.title !== undefined && { title: data.title }),
        ...(data.instruction !== undefined && { instruction: data.instruction }),
        ...(data.content !== undefined && { content: data.content }),
        ...(data.referenceAnswer !== undefined && { referenceAnswer: data.referenceAnswer }),
        ...(data.suggestedWords !== undefined && { suggestedWords: data.suggestedWords }),
        ...(data.difficulty !== undefined && { difficulty: data.difficulty }),
        ...(data.topicType !== undefined && { topicType: data.topicType }),
        ...(data.topicCategory !== undefined && { topicCategory: data.topicCategory }),
        ...(data.isActive !== undefined && { isActive: data.isActive }),
        updatedAt: now,
      })
      .where(eq(dailyChallenges.id, id))
      .returning();

    return c.json({ success: true, data: record });
  },
);

app.delete(
  '/teacher/daily-challenges/:id',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info(
      { userId: user.id, challengeId: id },
      '[API /teacher/daily-challenges/:id DELETE]',
    );

    const existing = await db.query.dailyChallenges.findFirst({
      where: eq(dailyChallenges.id, id),
    });
    if (!existing) {
      return c.json({ success: false, error: '挑战题目不存在' }, 404);
    }

    await db.delete(dailyChallenges).where(eq(dailyChallenges.id, id));
    return c.json({ success: true, data: null });
  },
);

// ========== Feature 11: Writing Material Library ==========

const writingMaterialSchema = z.object({
  type: z.enum([
    WritingMaterialType.PHRASE,
    WritingMaterialType.SENTENCE_PATTERN,
    WritingMaterialType.CONNECTOR,
    WritingMaterialType.TEMPLATE,
    WritingMaterialType.ARGUMENT,
    WritingMaterialType.IDIOM,
  ]),
  title: z.string().min(1).max(200),
  content: z.string().min(1).max(2000),
  topicType: z.string().max(100).optional(),
  stage: z.enum(['junior', 'senior']).default('junior'),
  difficulty: z.enum([
    WritingMaterialDifficulty.EASY,
    WritingMaterialDifficulty.MEDIUM,
    WritingMaterialDifficulty.HARD,
  ]),
  tags: z.array(z.string().max(50)).max(20).default([]),
  source: z.string().max(200).optional(),
  isPublic: z.boolean().default(true),
});

const materialFiltersSchema = z.object({
  type: z.string().optional(),
  topicType: z.string().optional(),
  stage: z.enum(['junior', 'senior']).optional(),
  difficulty: z.string().optional(),
  keyword: z.string().optional(),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(20),
});

// ========== Feature 12: Peer Review ==========

const peerReviewConfigSchema = z.object({
  taskId: z.string().min(1),
  enabled: z.boolean().default(true),
  reviewsPerEssay: z.coerce.number().int().min(1).max(10).default(2),
  reviewsPerStudent: z.coerce.number().int().min(1).max(20).default(2),
  anonymous: z.boolean().default(true),
  weights: z
    .object({
      ai: z.coerce.number().min(0).max(1).default(0.6),
      teacher: z.coerce.number().min(0).max(1).default(0.3),
      peer: z.coerce.number().min(0).max(1).default(0.1),
    })
    .default({ ai: 0.6, teacher: 0.3, peer: 0.1 })
    .refine((w) => Math.abs(w.ai + w.teacher + w.peer - 1) < 0.001, {
      message: '权重之和必须等于 1',
    }),
  dueDate: z.string().datetime().optional(),
  guidingQuestions: z
    .array(
      z.object({
        id: z.string().min(1),
        text: z.string().min(1).max(500),
      }),
    )
    .max(10)
    .default(DefaultPeerReviewQuestions),
});

const peerReviewSubmitSchema = z.object({
  contentScore: z.coerce.number().int().min(0).max(100),
  languageScore: z.coerce.number().int().min(0).max(100),
  structureScore: z.coerce.number().int().min(0).max(100),
  handwritingScore: z.coerce.number().int().min(0).max(100),
  comment: z.string().max(2000).optional(),
  answers: z
    .array(
      z.object({
        questionId: z.string().min(1),
        answer: z.string().max(1000),
      }),
    )
    .max(20)
    .default([]),
});

function parseTags(tags: string | null): string[] {
  if (!tags) return [];
  try {
    const parsed = JSON.parse(tags);
    return Array.isArray(parsed) ? parsed.filter((t) => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

function toMaterialResponse(
  row: typeof writingMaterials.$inferSelect,
  isFavorited = false,
): WritingMaterial {
  return {
    id: row.id,
    type: row.type as WritingMaterialTypeValue,
    title: row.title,
    content: row.content,
    topicType: row.topicType ?? null,
    stage: (row.stage as EducationStageValue) ?? 'junior',
    difficulty: (row.difficulty as WritingMaterialDifficultyValue) ?? 'medium',
    tags: parseTags(row.tags),
    source: row.source ?? null,
    usageCount: row.usageCount,
    isPublic: row.isPublic,
    createdBy: row.createdBy,
    schoolId: row.schoolId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    isFavorited,
  };
}

function canManageMaterial(
  user: AuthVariables['user'],
  material: typeof writingMaterials.$inferSelect,
): boolean {
  if (user.role === UserRole.SUPER_ADMIN) return true;
  if (user.role === UserRole.SCHOOL_ADMIN && user.schoolId && material.schoolId === user.schoolId) {
    return true;
  }
  if (user.role === UserRole.TEACHER && material.createdBy === user.id) return true;
  return false;
}

// 学生/教师查询公开或本校素材
app.get(
  '/writing-materials',
  rateLimit(30, 60_000),
  authMiddleware,
  zValidator('query', materialFiltersSchema),
  async (c) => {
    const user = c.get('user');
    const filters = c.req.valid('query');
    routesLogger.info({ userId: user.id, filters }, '[API /writing-materials]');

    const conditions = [];
    if (filters.type) conditions.push(eq(writingMaterials.type, filters.type));
    if (filters.topicType) conditions.push(eq(writingMaterials.topicType, filters.topicType));
    if (filters.stage) conditions.push(eq(writingMaterials.stage, filters.stage));
    if (filters.difficulty) conditions.push(eq(writingMaterials.difficulty, filters.difficulty));
    if (filters.keyword) {
      const kw = `%${filters.keyword}%`;
      conditions.push(
        sql`(${writingMaterials.title} LIKE ${kw} OR ${writingMaterials.content} LIKE ${kw} OR ${writingMaterials.tags} LIKE ${kw})`,
      );
    }

    // 学生/教师只能看到公开素材或本校素材
    if (user.role === UserRole.STUDENT || user.role === UserRole.TEACHER) {
      conditions.push(
        sql`(${writingMaterials.isPublic} = 1 OR ${writingMaterials.schoolId} = ${user.schoolId ?? ''})`,
      );
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (filters.page - 1) * filters.pageSize;

    const [list, totalRes] = await Promise.all([
      db.query.writingMaterials.findMany({
        where,
        orderBy: desc(writingMaterials.createdAt),
        limit: filters.pageSize,
        offset,
      }),
      db
        .select({ count: count() })
        .from(writingMaterials)
        .where(where ?? sql`1=1`),
    ]);

    const favorites =
      user.role === UserRole.STUDENT
        ? new Set(
            (
              await db.query.studentMaterialFavorites.findMany({
                where: eq(studentMaterialFavorites.studentId, user.id),
              })
            ).map((f) => f.materialId),
          )
        : new Set<string>();

    return c.json({
      success: true,
      data: {
        list: list.map((m) => toMaterialResponse(m, favorites.has(m.id))),
        total: totalRes[0]?.count ?? 0,
        page: filters.page,
        pageSize: filters.pageSize,
      },
    });
  },
);

// 获取单个素材
app.get('/writing-materials/:id', rateLimit(30, 60_000), authMiddleware, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  routesLogger.info({ userId: user.id, materialId: id }, '[API /writing-materials/:id]');

  const material = await db.query.writingMaterials.findFirst({
    where: eq(writingMaterials.id, id),
  });
  if (!material) {
    return c.json({ success: false, error: '素材不存在' }, 404);
  }

  if (user.role === UserRole.STUDENT || user.role === UserRole.TEACHER) {
    const visible = material.isPublic || material.schoolId === user.schoolId;
    if (!visible) {
      return c.json({ success: false, error: '无权查看该素材' }, 403);
    }
  }

  let isFavorited = false;
  if (user.role === UserRole.STUDENT) {
    const fav = await db.query.studentMaterialFavorites.findFirst({
      where: and(
        eq(studentMaterialFavorites.studentId, user.id),
        eq(studentMaterialFavorites.materialId, id),
      ),
    });
    isFavorited = Boolean(fav);
  }

  return c.json({
    success: true,
    data: toMaterialResponse(material, isFavorited),
  });
});

// 创建素材（教师/管理员）
app.post(
  '/writing-materials',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', writingMaterialSchema),
  async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');
    routesLogger.info({ userId: user.id, type: body.type }, '[API POST /writing-materials]');

    const now = new Date().toISOString();
    const id = randomUUID();
    await db.insert(writingMaterials).values({
      id,
      ...body,
      schoolId: user.schoolId ?? null,
      tags: JSON.stringify(body.tags),
      createdBy: user.id,
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
    });

    const material = await db.query.writingMaterials.findFirst({
      where: eq(writingMaterials.id, id),
    });
    if (!material) {
      return c.json({ success: false, error: '素材创建失败' }, 500);
    }
    return c.json({ success: true, data: toMaterialResponse(material) }, 201);
  },
);

// 更新素材
app.put(
  '/writing-materials/:id',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', writingMaterialSchema.partial()),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const body = c.req.valid('json');
    routesLogger.info({ userId: user.id, materialId: id }, '[API PUT /writing-materials/:id]');

    const material = await db.query.writingMaterials.findFirst({
      where: eq(writingMaterials.id, id),
    });
    if (!material) {
      return c.json({ success: false, error: '素材不存在' }, 404);
    }
    if (!canManageMaterial(user, material)) {
      return c.json({ success: false, error: '无权修改该素材' }, 403);
    }

    const now = new Date().toISOString();
    await db
      .update(writingMaterials)
      .set({
        ...body,
        tags: body.tags ? JSON.stringify(body.tags) : undefined,
        updatedAt: now,
      })
      .where(eq(writingMaterials.id, id));

    const updated = await db.query.writingMaterials.findFirst({
      where: eq(writingMaterials.id, id),
    });
    if (!updated) {
      return c.json({ success: false, error: '素材更新失败' }, 500);
    }
    return c.json({ success: true, data: toMaterialResponse(updated) });
  },
);

// 删除素材
app.delete(
  '/writing-materials/:id',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, materialId: id }, '[API DELETE /writing-materials/:id]');

    const material = await db.query.writingMaterials.findFirst({
      where: eq(writingMaterials.id, id),
    });
    if (!material) {
      return c.json({ success: false, error: '素材不存在' }, 404);
    }
    if (!canManageMaterial(user, material)) {
      return c.json({ success: false, error: '无权删除该素材' }, 403);
    }

    await db.delete(writingMaterials).where(eq(writingMaterials.id, id));
    return c.json({ success: true, data: null });
  },
);

// 学生收藏/取消收藏
app.post(
  '/writing-materials/:id/favorite',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info(
      { userId: user.id, materialId: id },
      '[API POST /writing-materials/:id/favorite]',
    );

    const material = await db.query.writingMaterials.findFirst({
      where: eq(writingMaterials.id, id),
    });
    if (!material) {
      return c.json({ success: false, error: '素材不存在' }, 404);
    }
    const visible = material.isPublic || material.schoolId === user.schoolId;
    if (!visible) {
      return c.json({ success: false, error: '无权查看该素材' }, 403);
    }

    const existing = await db.query.studentMaterialFavorites.findFirst({
      where: and(
        eq(studentMaterialFavorites.studentId, user.id),
        eq(studentMaterialFavorites.materialId, id),
      ),
    });
    if (!existing) {
      await db.insert(studentMaterialFavorites).values({
        id: randomUUID(),
        studentId: user.id,
        materialId: id,
        createdAt: new Date().toISOString(),
      });
    }

    return c.json({ success: true, data: { isFavorited: true } });
  },
);

app.delete(
  '/writing-materials/:id/favorite',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info(
      { userId: user.id, materialId: id },
      '[API DELETE /writing-materials/:id/favorite]',
    );

    await db
      .delete(studentMaterialFavorites)
      .where(
        and(
          eq(studentMaterialFavorites.studentId, user.id),
          eq(studentMaterialFavorites.materialId, id),
        ),
      );

    return c.json({ success: true, data: { isFavorited: false } });
  },
);

// ========== Feature 12: Peer Review ==========

function parseGuidingQuestions(raw: string | null): Array<{ id: string; text: string }> {
  if (!raw) return DefaultPeerReviewQuestions;
  try {
    const parsed = JSON.parse(raw) as unknown[];
    if (Array.isArray(parsed)) {
      return parsed
        .filter((q): q is { id: string; text: string } => {
          return (
            typeof q === 'object' &&
            q !== null &&
            'id' in q &&
            'text' in q &&
            typeof (q as { id: unknown }).id === 'string' &&
            typeof (q as { text: unknown }).text === 'string'
          );
        })
        .slice(0, 10);
    }
  } catch {
    // ignore
  }
  return DefaultPeerReviewQuestions;
}

function toPeerReviewResponse(
  row: typeof peerReviews.$inferSelect,
  reviewerName: string | null = null,
) {
  return {
    id: row.id,
    essayId: row.essayId,
    reviewerId: row.reviewerId,
    reviewerName,
    anonymous: false,
    contentScore: row.contentScore,
    languageScore: row.languageScore,
    structureScore: row.structureScore,
    handwritingScore: row.handwritingScore,
    totalScore: row.totalScore,
    comment: row.comment,
    answers: parseGuidingQuestions(row.answers),
    status: row.status as PeerReviewStatusValue,
    submittedAt: row.submittedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toPeerReviewConfigResponse(row: typeof essayPeerReviewConfigs.$inferSelect) {
  return {
    id: row.id,
    taskId: row.taskId,
    createdBy: row.createdBy,
    enabled: Boolean(row.enabled),
    reviewsPerEssay: row.reviewsPerEssay,
    reviewsPerStudent: row.reviewsPerStudent,
    anonymous: Boolean(row.anonymous),
    weights: parsePeerReviewWeights(row.weights),
    dueDate: row.dueDate,
    guidingQuestions: parseGuidingQuestions(row.guidingQuestions),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * 重新计算作文加权总分。
 * 触发时机：AI 批改完成、教师复核评分、同伴互评提交。
 */
async function recalculateEssayTotalScore(essayId: string): Promise<void> {
  const essay = await db.query.essays.findFirst({
    where: eq(essays.id, essayId),
    with: { task: true },
  });
  if (!essay) return;

  const correction = await db.query.corrections.findFirst({
    where: eq(corrections.essayId, essayId),
  });

  const stage = (essay.stage as EducationStageValue) ?? 'junior';
  const seniorEssayType =
    (essay.task?.seniorEssayType as import('@betterwrite/shared').SeniorEssayTypeValue) ??
    undefined;
  const maxScore = getMaxScoreByStage(stage, seniorEssayType);

  const configRows = essay.taskId
    ? await db
        .select({ weights: essayPeerReviewConfigs.weights })
        .from(essayPeerReviewConfigs)
        .where(eq(essayPeerReviewConfigs.taskId, essay.taskId))
        .limit(1)
    : [];
  const weights = parsePeerReviewWeights(configRows[0]?.weights ?? null);

  const completedPeerRows = await db
    .select({ totalScore: peerReviews.totalScore })
    .from(peerReviews)
    .where(
      and(eq(peerReviews.essayId, essayId), eq(peerReviews.status, PeerReviewStatus.COMPLETED)),
    );
  const peerAverage =
    completedPeerRows.length > 0
      ? completedPeerRows.reduce((sum, r) => sum + (r.totalScore ?? 0), 0) /
        completedPeerRows.length
      : null;

  const weighted = calculateWeightedScore({
    aiScore: correction?.totalScore ?? null,
    teacherScore: essay.teacherScore,
    peerAverage,
    weights,
    maxScore,
    stage,
  });
  if (!weighted) return;

  await db
    .update(essays)
    .set({
      totalScore: weighted.totalScore,
      scoreTier: weighted.scoreTier,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(essays.id, essayId));

  routesLogger.info(
    {
      essayId,
      aiScore: correction?.totalScore ?? null,
      teacherScore: essay.teacherScore,
      peerAverage,
      weights,
      totalScore: weighted.totalScore,
      scoreTier: weighted.scoreTier,
    },
    '[PeerReview] essay total score recalculated',
  );
}

function calculateTotalScore(scores: {
  contentScore: number | null;
  languageScore: number | null;
  structureScore: number | null;
  handwritingScore: number | null;
}): number | null {
  const values = [
    scores.contentScore,
    scores.languageScore,
    scores.structureScore,
    scores.handwritingScore,
  ].filter((s): s is number => s !== null && s !== undefined);
  if (values.length === 0) return null;
  return Math.round(values.reduce((a, b) => a + b, 0) / values.length);
}

// 教师：查询/配置某个任务的互评规则
app.get(
  '/peer-reviews/configs/:taskId',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const taskId = c.req.param('taskId');
    routesLogger.info({ userId: user.id, taskId }, '[API GET /peer-reviews/configs/:taskId]');

    const task = await db.query.essayTasks.findFirst({
      where: eq(essayTasks.id, taskId),
      with: { class: true },
    });
    if (!task) {
      return c.json({ success: false, error: '任务不存在' }, 404);
    }
    if (!(await assertClassAccess(user, task.classId))) {
      return c.json({ success: false, error: '无权限访问该班级任务' }, 403);
    }

    const config = await db.query.essayPeerReviewConfigs.findFirst({
      where: eq(essayPeerReviewConfigs.taskId, taskId),
    });

    return c.json({
      success: true,
      data: config ? toPeerReviewConfigResponse(config) : null,
    });
  },
);

// 教师：创建或更新互评配置
app.post(
  '/peer-reviews/configs',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  zValidator('json', peerReviewConfigSchema),
  async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');
    routesLogger.info({ userId: user.id, taskId: body.taskId }, '[API POST /peer-reviews/configs]');

    const task = await db.query.essayTasks.findFirst({
      where: eq(essayTasks.id, body.taskId),
    });
    if (!task) {
      return c.json({ success: false, error: '任务不存在' }, 404);
    }
    if (!(await assertClassAccess(user, task.classId))) {
      return c.json({ success: false, error: '无权限配置该班级任务' }, 403);
    }

    const now = new Date().toISOString();
    const existing = await db.query.essayPeerReviewConfigs.findFirst({
      where: eq(essayPeerReviewConfigs.taskId, body.taskId),
    });

    if (existing) {
      await db
        .update(essayPeerReviewConfigs)
        .set({
          enabled: body.enabled,
          reviewsPerEssay: body.reviewsPerEssay,
          reviewsPerStudent: body.reviewsPerStudent,
          anonymous: body.anonymous,
          weights: JSON.stringify(body.weights),
          dueDate: body.dueDate ?? null,
          guidingQuestions: JSON.stringify(body.guidingQuestions),
          updatedAt: now,
        })
        .where(eq(essayPeerReviewConfigs.id, existing.id));
      const updated = await db.query.essayPeerReviewConfigs.findFirst({
        where: eq(essayPeerReviewConfigs.id, existing.id),
      });
      return c.json({
        success: true,
        data: updated ? toPeerReviewConfigResponse(updated) : null,
      });
    }

    const id = randomUUID();
    await db.insert(essayPeerReviewConfigs).values({
      id,
      taskId: body.taskId,
      createdBy: user.id,
      enabled: body.enabled,
      reviewsPerEssay: body.reviewsPerEssay,
      reviewsPerStudent: body.reviewsPerStudent,
      anonymous: body.anonymous,
      weights: JSON.stringify(body.weights),
      dueDate: body.dueDate ?? null,
      guidingQuestions: JSON.stringify(body.guidingQuestions),
      createdAt: now,
      updatedAt: now,
    });

    const created = await db.query.essayPeerReviewConfigs.findFirst({
      where: eq(essayPeerReviewConfigs.id, id),
    });
    return c.json(
      { success: true, data: created ? toPeerReviewConfigResponse(created) : null },
      201,
    );
  },
);

// 教师：触发互评分配
app.post(
  '/peer-reviews/tasks/:taskId/assign',
  rateLimit(5, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const taskId = c.req.param('taskId');
    routesLogger.info({ userId: user.id, taskId }, '[API POST /peer-reviews/tasks/:taskId/assign]');

    const task = await db.query.essayTasks.findFirst({
      where: eq(essayTasks.id, taskId),
    });
    if (!task) {
      return c.json({ success: false, error: '任务不存在' }, 404);
    }
    if (!(await assertClassAccess(user, task.classId))) {
      return c.json({ success: false, error: '无权限操作该班级任务' }, 403);
    }

    const config = await db.query.essayPeerReviewConfigs.findFirst({
      where: eq(essayPeerReviewConfigs.taskId, taskId),
    });
    if (!config || !config.enabled) {
      return c.json({ success: false, error: '该任务未启用同伴互评' }, 400);
    }

    // 获取该任务下所有已提交作文
    const essayList = await db.query.essays.findMany({
      where: and(eq(essays.taskId, taskId), eq(essays.status, 'submitted')),
      columns: { id: true, studentId: true },
    });
    if (essayList.length < 2) {
      return c.json({ success: false, error: '提交作文数量不足，无法进行互评' }, 400);
    }

    const reviewsPerEssay = config.reviewsPerEssay;
    const reviewsPerStudent = config.reviewsPerStudent;
    const now = new Date().toISOString();

    // ========== 优化后的分配算法 O(n) ==========
    // Bug #PERF-3.1: 原算法复杂度 O(n²)，每次都要 filter/some 遍历 assignments
    // 新算法：使用计数器 Map 和集合去重，将内层循环优化为 O(1) 查找
    const assignments: Array<{ essayId: string; reviewerId: string }> = [];

    // 按学生分组作文 ID，便于快速查找
    const studentEssayMap = new Map<string, string[]>();
    for (const essay of essayList) {
      if (!studentEssayMap.has(essay.studentId)) {
        studentEssayMap.set(essay.studentId, []);
      }
      studentEssayMap.get(essay.studentId)?.push(essay.id);
    }

    // 跟踪每个学生的已分配数量和已分配的作文
    const reviewerCountMap = new Map<string, number>();
    const assignmentSet = new Set<string>(); // key: `${essayId}:${reviewerId}`

    const students = Array.from(studentEssayMap.keys());
    const totalEssays = essayList.length;

    // 轮转分配：每篇作文依次分配 reviewersPerEssay 个评审者
    for (let i = 0; i < totalEssays; i++) {
      const targetEssay = essayList[i];
      const targetStudentId = targetEssay.studentId;
      let assigned = 0;

      // 从下一个学生开始轮转，确保公平分配
      for (let j = 0; j < students.length && assigned < reviewsPerEssay; j++) {
        const reviewerStudentId = students[(i + 1 + j) % students.length];

        // 不能评审自己的作文
        if (reviewerStudentId === targetStudentId) continue;

        // 检查该学生是否已达到评审上限
        const currentCount = reviewerCountMap.get(reviewerStudentId) ?? 0;
        if (currentCount >= reviewsPerStudent) continue;

        // 检查是否已经分配过（避免重复）
        const assignmentKey = `${targetEssay.id}:${reviewerStudentId}`;
        if (assignmentSet.has(assignmentKey)) continue;

        // 添加分配
        assignments.push({ essayId: targetEssay.id, reviewerId: reviewerStudentId });
        assignmentSet.add(assignmentKey);
        reviewerCountMap.set(reviewerStudentId, currentCount + 1);
        assigned++;
      }
    }

    // 批量写入，忽略冲突
    if (assignments.length > 0) {
      await db
        .insert(peerReviews)
        .values(
          assignments.map((a) => ({
            id: randomUUID(),
            essayId: a.essayId,
            reviewerId: a.reviewerId,
            status: PeerReviewStatus.PENDING as string,
            answers: '[]',
            createdAt: now,
            updatedAt: now,
          })),
        )
        .onConflictDoNothing({
          target: [peerReviews.essayId, peerReviews.reviewerId],
        });
    }

    return c.json({
      success: true,
      data: { assignedCount: assignments.length, essayCount: essayList.length },
    });
  },
);

// 教师：查看某篇作文收到的互评汇总
app.get(
  '/peer-reviews/essays/:essayId',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const essayId = c.req.param('essayId');
    routesLogger.info({ userId: user.id, essayId }, '[API GET /peer-reviews/essays/:essayId]');

    const essay = await db.query.essays.findFirst({
      where: eq(essays.id, essayId),
      with: { task: { with: { class: true } } },
    });
    if (!essay || !essay.task) {
      return c.json({ success: false, error: '作文不存在' }, 404);
    }
    if (!(await assertClassAccess(user, essay.task.classId))) {
      return c.json({ success: false, error: '无权限访问该班级作文' }, 403);
    }

    const reviewList = await db.query.peerReviews.findMany({
      where: eq(peerReviews.essayId, essayId),
      with: { reviewer: { columns: { id: true, name: true } } },
    });

    const config = essay.taskId
      ? await db.query.essayPeerReviewConfigs.findFirst({
          where: eq(essayPeerReviewConfigs.taskId, essay.taskId),
        })
      : null;
    const anonymous = config?.anonymous ?? true;

    const completed = reviewList.filter((r) => r.status === PeerReviewStatus.COMPLETED);
    const dimensionAverages = {
      content: average(completed.map((r) => r.contentScore)),
      language: average(completed.map((r) => r.languageScore)),
      structure: average(completed.map((r) => r.structureScore)),
      handwriting: average(completed.map((r) => r.handwritingScore)),
    };

    return c.json({
      success: true,
      data: {
        essay: {
          id: essay.id,
          title: essay.title,
          content: essay.content,
          wordCount: essay.wordCount,
          studentId: essay.studentId,
          taskId: essay.taskId,
          taskTitle: essay.task.title,
        },
        reviews: reviewList.map((r) =>
          toPeerReviewResponse(r, !anonymous && r.reviewer ? r.reviewer.name : null),
        ),
        summary: {
          essayId,
          reviewCount: completed.length,
          averageScore: average(completed.map((r) => r.totalScore)),
          dimensionAverages,
        },
      },
    });
  },
);

// 教师：查询任务互评统计
app.get(
  '/peer-reviews/tasks/:taskId/summary',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN),
  async (c) => {
    const user = c.get('user');
    const taskId = c.req.param('taskId');
    routesLogger.info({ userId: user.id, taskId }, '[API GET /peer-reviews/tasks/:taskId/summary]');

    const task = await db.query.essayTasks.findFirst({
      where: eq(essayTasks.id, taskId),
    });
    if (!task) {
      return c.json({ success: false, error: '任务不存在' }, 404);
    }
    if (!(await assertClassAccess(user, task.classId))) {
      return c.json({ success: false, error: '无权限访问该班级任务' }, 403);
    }

    const reviews = await db.query.peerReviews.findMany({
      where: eq(peerReviews.essayId, taskId),
    });

    const total = reviews.length;
    const completed = reviews.filter((r) => r.status === PeerReviewStatus.COMPLETED).length;

    return c.json({
      success: true,
      data: {
        total,
        completed,
        pending: total - completed,
        completionRate: total > 0 ? Math.round((completed / total) * 100) : 0,
      },
    });
  },
);

// 学生：查看自己的待评任务列表
app.get(
  '/peer-reviews/pending',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id }, '[API GET /peer-reviews/pending]');

    const pending = await db.query.peerReviews.findMany({
      where: and(
        eq(peerReviews.reviewerId, user.id),
        eq(peerReviews.status, PeerReviewStatus.PENDING),
      ),
      with: {
        essay: {
          with: { task: { columns: { id: true, title: true } } },
          columns: { id: true, title: true, content: true, wordCount: true, studentId: true },
        },
      },
    });

    return c.json({
      success: true,
      data: pending.map((r) => ({
        ...toPeerReviewResponse(r),
        essay: {
          id: r.essay.id,
          title: r.essay.title,
          content: r.essay.content,
          wordCount: r.essay.wordCount,
          studentId: r.essay.studentId,
          taskId: r.essay.task?.id ?? null,
          taskTitle: r.essay.task?.title ?? null,
        },
      })),
    });
  },
);

// 学生：查询我某篇作文收到的互评
app.get(
  '/peer-reviews/my-essay/:essayId',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  async (c) => {
    const user = c.get('user');
    const essayId = c.req.param('essayId');
    routesLogger.info({ userId: user.id, essayId }, '[API GET /peer-reviews/my-essay/:essayId]');

    const essay = await db.query.essays.findFirst({
      where: eq(essays.id, essayId),
      with: { task: { columns: { id: true, title: true } } },
    });
    if (!essay || essay.studentId !== user.id) {
      return c.json({ success: false, error: '无权限查看该作文互评' }, 403);
    }

    const reviewList = await db.query.peerReviews.findMany({
      where: and(
        eq(peerReviews.essayId, essayId),
        eq(peerReviews.status, PeerReviewStatus.COMPLETED),
      ),
    });

    return c.json({
      success: true,
      data: {
        reviews: reviewList.map((r) => toPeerReviewResponse(r, null)),
        summary: {
          essayId,
          reviewCount: reviewList.length,
          averageScore: average(reviewList.map((r) => r.totalScore)),
          dimensionAverages: {
            content: average(reviewList.map((r) => r.contentScore)),
            language: average(reviewList.map((r) => r.languageScore)),
            structure: average(reviewList.map((r) => r.structureScore)),
            handwriting: average(reviewList.map((r) => r.handwritingScore)),
          },
        },
      },
    });
  },
);

// 学生：提交互评
app.post(
  '/peer-reviews/:id/submit',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.STUDENT),
  zValidator('json', peerReviewSubmitSchema),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const body = c.req.valid('json');
    routesLogger.info({ userId: user.id, reviewId: id }, '[API POST /peer-reviews/:id/submit]');

    const review = await db.query.peerReviews.findFirst({
      where: eq(peerReviews.id, id),
      with: { essay: { with: { task: true } } },
    });
    if (!review) {
      return c.json({ success: false, error: '互评任务不存在' }, 404);
    }
    if (review.reviewerId !== user.id) {
      return c.json({ success: false, error: '无权限提交该互评' }, 403);
    }
    if (review.status === PeerReviewStatus.COMPLETED) {
      return c.json({ success: false, error: '该互评已提交' }, 400);
    }

    const now = new Date().toISOString();
    const totalScore = calculateTotalScore({
      contentScore: body.contentScore,
      languageScore: body.languageScore,
      structureScore: body.structureScore,
      handwritingScore: body.handwritingScore,
    });

    await db
      .update(peerReviews)
      .set({
        contentScore: body.contentScore,
        languageScore: body.languageScore,
        structureScore: body.structureScore,
        handwritingScore: body.handwritingScore,
        totalScore,
        comment: body.comment ?? null,
        answers: JSON.stringify(body.answers),
        status: PeerReviewStatus.COMPLETED,
        submittedAt: now,
        updatedAt: now,
      })
      .where(eq(peerReviews.id, id));

    // 互评提交后重新计算该作文的加权总分。
    if (review.essayId) {
      await recalculateEssayTotalScore(review.essayId);
    }

    const updated = await db.query.peerReviews.findFirst({
      where: eq(peerReviews.id, id),
    });

    return c.json({
      success: true,
      data: updated ? toPeerReviewResponse(updated) : null,
    });
  },
);

function average(values: (number | null)[]): number | null {
  const nums = values.filter((v): v is number => v !== null && v !== undefined);
  if (nums.length === 0) return null;
  return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
}

// ========== F7 写作竞赛与排行榜 ==========
app.route('/competitions', competitionStudentApp);
app.route('/teacher/competitions', competitionTeacherApp);

// ========== F6 家长看板 ==========

const parentBindSchema = z.object({
  studentNo: z.string().min(1).max(64),
  relationLabel: z.string().max(32).optional(),
});

const parentRegisterSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(64),
  studentNo: z.string().min(1).max(64),
  relationLabel: z.string().max(32).optional(),
});

async function getParentBoundStudents(parentId: string): Promise<ParentBoundStudent[]> {
  const bindings = await db.query.parentStudentBindings.findMany({
    where: and(
      eq(parentStudentBindings.parentId, parentId),
      eq(parentStudentBindings.status, 'active'),
    ),
    with: {
      student: {
        columns: { id: true, name: true, studentNo: true, schoolId: true },
        with: { school: { columns: { id: true, name: true } } },
      },
    },
    orderBy: (t, { desc }) => [desc(t.createdAt)],
  });
  return bindings.map((b) => ({
    bindingId: b.id,
    studentId: b.student.id,
    studentName: b.student.name,
    studentNo: b.student.studentNo ?? null,
    schoolName: b.student.school?.name ?? null,
    relationLabel: b.relationLabel ?? null,
    boundAt: b.createdAt,
  }));
}

app.post(
  '/parent/register',
  rateLimit(5, 60_000),
  zValidator('json', parentRegisterSchema),
  async (c) => {
    const body = c.req.valid('json');
    routesLogger.info({ email: body.email }, '[API /parent/register]');

    const student = await db.query.users.findFirst({
      where: and(eq(users.studentNo, body.studentNo), eq(users.role, UserRole.STUDENT)),
    });
    if (!student) {
      return c.json({ success: false, error: '未找到对应学生，请检查学号' }, 404);
    }

    const existing = await db.query.users.findFirst({ where: eq(users.email, body.email) });
    if (existing) {
      return c.json({ success: false, error: '该邮箱已被注册' }, 409);
    }

    const now = new Date().toISOString();
    const parentId = randomUUID();
    const passwordHash = await bcrypt.hash(body.password, 10);

    await db.insert(users).values({
      id: parentId,
      email: body.email,
      passwordHash,
      name: body.name,
      role: UserRole.PARENT,
      schoolId: student.schoolId,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(parentStudentBindings).values({
      id: randomUUID(),
      parentId,
      studentId: student.id,
      boundBy: 'student_no',
      status: 'active',
      relationLabel: body.relationLabel ?? null,
      createdAt: now,
      updatedAt: now,
    });

    return c.json({ success: true, data: { parentId } });
  },
);

app.post(
  '/parent/bindings',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.PARENT),
  zValidator('json', parentBindSchema),
  async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');
    routesLogger.info({ userId: user.id }, '[API /parent/bindings POST]');

    const student = await db.query.users.findFirst({
      where: and(eq(users.studentNo, body.studentNo), eq(users.role, UserRole.STUDENT)),
    });
    if (!student) {
      return c.json({ success: false, error: '未找到对应学生，请检查学号' }, 404);
    }

    const existing = await db.query.parentStudentBindings.findFirst({
      where: and(
        eq(parentStudentBindings.parentId, user.id),
        eq(parentStudentBindings.studentId, student.id),
      ),
    });
    if (existing) {
      if (existing.status === 'active') {
        return c.json({ success: false, error: '已绑定该学生' }, 409);
      }
      await db
        .update(parentStudentBindings)
        .set({ status: 'active', updatedAt: new Date().toISOString() })
        .where(eq(parentStudentBindings.id, existing.id));
      return c.json({ success: true, data: { bindingId: existing.id } });
    }

    const bindingId = randomUUID();
    const now = new Date().toISOString();
    await db.insert(parentStudentBindings).values({
      id: bindingId,
      parentId: user.id,
      studentId: student.id,
      boundBy: 'student_no',
      status: 'active',
      relationLabel: body.relationLabel ?? null,
      createdAt: now,
      updatedAt: now,
    });

    return c.json({ success: true, data: { bindingId } });
  },
);

app.get(
  '/parent/bindings',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.PARENT),
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id }, '[API /parent/bindings GET]');
    const list = await getParentBoundStudents(user.id);
    return c.json({ success: true, data: list });
  },
);

app.delete(
  '/parent/bindings/:id',
  rateLimit(10, 60_000),
  authMiddleware,
  requireRole(UserRole.PARENT),
  async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    routesLogger.info({ userId: user.id, bindingId: id }, '[API /parent/bindings/:id DELETE]');

    const binding = await db.query.parentStudentBindings.findFirst({
      where: eq(parentStudentBindings.id, id),
    });
    if (!binding || binding.parentId !== user.id) {
      return c.json({ success: false, error: '绑定记录不存在' }, 404);
    }

    await db
      .update(parentStudentBindings)
      .set({ status: 'revoked', updatedAt: new Date().toISOString() })
      .where(eq(parentStudentBindings.id, id));
    return c.json({ success: true });
  },
);

app.get(
  '/parent/dashboard',
  rateLimit(30, 60_000),
  authMiddleware,
  requireRole(UserRole.PARENT),
  async (c) => {
    const user = c.get('user');
    routesLogger.info({ userId: user.id }, '[API /parent/dashboard]');

    const bindings = await db.query.parentStudentBindings.findMany({
      where: and(
        eq(parentStudentBindings.parentId, user.id),
        eq(parentStudentBindings.status, 'active'),
      ),
      with: {
        student: {
          columns: { id: true, name: true, studentNo: true, schoolId: true },
          with: { school: { columns: { id: true, name: true } } },
        },
      },
    });

    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    const studentIds = bindings.map((b) => b.student.id);

    const studentEssays = await db.query.essays.findMany({
      where: and(inArray(essays.studentId, studentIds), gte(essays.submittedAt, twoWeeksAgo)),
      columns: { id: true, studentId: true, totalScore: true, submittedAt: true },
      orderBy: (e, { desc }) => [desc(e.submittedAt)],
    });

    const previousEssays = await db.query.essays.findMany({
      where: and(
        inArray(essays.studentId, studentIds),
        gte(essays.submittedAt, new Date(Date.now() - 28 * 24 * 60 * 60 * 1000).toISOString()),
        lt(essays.submittedAt, twoWeeksAgo),
      ),
      columns: { studentId: true, totalScore: true },
    });

    const pendingTasks = await db.query.essays.findMany({
      where: and(
        inArray(essays.studentId, studentIds),
        eq(essays.status, 'pending'),
        isNotNull(essays.taskId),
      ),
      columns: { id: true, studentId: true, taskId: true },
    });

    const studentErrorBooks = await db.query.errorBooks.findMany({
      where: inArray(errorBooks.studentId, studentIds),
      columns: { studentId: true, errorType: true },
    });

    const studentWeeklyReports = await db.query.weeklyReports.findMany({
      where: inArray(weeklyReports.studentId, studentIds),
      columns: { studentId: true, status: true },
      orderBy: (w, { desc }) => [desc(w.createdAt)],
    });

    const essayByStudent = new Map<string, typeof studentEssays>();
    const prevByStudent = new Map<string, typeof previousEssays>();
    const pendingByStudent = new Map<string, number>();
    const errorsByStudent = new Map<string, Map<string, number>>();
    const weeklyByStudent = new Map<string, (typeof studentWeeklyReports)[number]>();

    for (const essay of studentEssays) {
      const list = essayByStudent.get(essay.studentId) ?? [];
      list.push(essay);
      essayByStudent.set(essay.studentId, list);
    }
    for (const essay of previousEssays) {
      const list = prevByStudent.get(essay.studentId) ?? [];
      list.push(essay);
      prevByStudent.set(essay.studentId, list);
    }
    for (const task of pendingTasks) {
      pendingByStudent.set(task.studentId, (pendingByStudent.get(task.studentId) ?? 0) + 1);
    }
    for (const eb of studentErrorBooks) {
      const map = errorsByStudent.get(eb.studentId) ?? new Map<string, number>();
      map.set(eb.errorType, (map.get(eb.errorType) ?? 0) + 1);
      errorsByStudent.set(eb.studentId, map);
    }
    for (const report of studentWeeklyReports) {
      if (!weeklyByStudent.has(report.studentId)) {
        weeklyByStudent.set(report.studentId, report);
      }
    }

    function averageScore(list: { totalScore: number | null }[]): number | null {
      const scores = list.map((e) => e.totalScore).filter((s): s is number => s !== null);
      if (scores.length === 0) return null;
      return Math.round(scores.reduce((a, b) => a + b, 0) / scores.length);
    }

    const students: ParentDashboardSummary['students'] = bindings.map((b) => {
      const current = essayByStudent.get(b.student.id) ?? [];
      const prev = prevByStudent.get(b.student.id) ?? [];
      const currentAvg = averageScore(current);
      const prevAvg = averageScore(prev);
      const errorMap = errorsByStudent.get(b.student.id) ?? new Map<string, number>();
      const topErrorTypes = Array.from(errorMap.entries())
        .map(([type, count]) => ({ type, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 3);
      const report = weeklyByStudent.get(b.student.id);

      return {
        studentId: b.student.id,
        studentName: b.student.name,
        studentNo: b.student.studentNo ?? null,
        schoolName: b.student.school?.name ?? null,
        relationLabel: b.relationLabel ?? null,
        essaysSubmitted: current.length,
        averageScore: currentAvg,
        scoreChange: currentAvg !== null && prevAvg !== null ? currentAvg - prevAvg : null,
        pendingTasks: pendingByStudent.get(b.student.id) ?? 0,
        topErrorTypes,
        weeklyReportStatus:
          (report?.status as ParentDashboardStudent['weeklyReportStatus']) ?? 'none',
      };
    });

    return c.json({
      success: true,
      data: {
        students,
        generatedAt: new Date().toISOString(),
      } satisfies ParentDashboardSummary,
    });
  },
);

export type AppType = typeof app;

export default app;
