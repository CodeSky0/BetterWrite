import { relations } from 'drizzle-orm';
import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { schools } from './schools.js';
import { users } from './users.js';

/**
 * 写作竞赛表
 */
export const competitions = sqliteTable(
  'competitions',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    description: text('description'),
    coverImageUrl: text('cover_image_url'),
    // 学段：junior=初中，senior=高中
    stage: text('stage').notNull().default('junior'),
    // 题型/话题类型
    topicType: text('topic_type').notNull(),
    topicCategory: text('topic_category'),
    // 写作要求
    requirements: text('requirements').notNull(),
    // 字数限制
    wordLimitMin: integer('word_limit_min').default(80).notNull(),
    wordLimitMax: integer('word_limit_max').default(125).notNull(),
    // 竞赛阶段时间
    startTime: text('start_time').notNull(),
    endTime: text('end_time').notNull(),
    // 投票阶段时间
    votingStartTime: text('voting_start_time').notNull(),
    votingEndTime: text('voting_end_time').notNull(),
    // 状态：draft=草稿，published=已发布/报名中，voting=投票中，closed=已结束
    status: text('status').default('draft').notNull(),
    // 创建人
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // 所属学校（null 表示公开竞赛）
    schoolId: text('school_id').references(() => schools.id, { onDelete: 'set null' }),
    // 是否公开
    isPublic: integer('is_public', { mode: 'boolean' }).default(false).notNull(),
    // 人数限制
    minParticipants: integer('min_participants').default(1),
    maxParticipants: integer('max_participants'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => ({
    statusIdx: index('competitions_status_idx').on(t.status),
    schoolIdx: index('competitions_school_idx').on(t.schoolId),
    stageIdx: index('competitions_stage_idx').on(t.stage),
    timeIdx: index('competitions_time_idx').on(t.startTime, t.endTime),
    publicStatusIdx: index('competitions_public_status_idx').on(t.isPublic, t.status),
  }),
);

/**
 * 竞赛提交表
 */
export const competitionSubmissions = sqliteTable(
  'competition_submissions',
  {
    id: text('id').primaryKey(),
    competitionId: text('competition_id')
      .notNull()
      .references(() => competitions.id, { onDelete: 'cascade' }),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title'),
    content: text('content').notNull(),
    wordCount: integer('word_count').notNull(),
    // AI/评委评分 0-100
    score: real('score'),
    scoreTier: text('score_tier'),
    // 用户投票数
    votes: integer('votes').default(0).notNull(),
    // 最终排名
    rank: integer('rank'),
    // 提交状态：submitted=已提交，approved=已通过，disqualified=已取消资格
    status: text('status').default('submitted').notNull(),
    submittedAt: text('submitted_at').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => ({
    competitionIdx: index('competition_submissions_competition_idx').on(t.competitionId),
    studentIdx: index('competition_submissions_student_idx').on(t.studentId),
    statusIdx: index('competition_submissions_status_idx').on(t.status),
    scoreIdx: index('competition_submissions_score_idx').on(t.score),
    votesIdx: index('competition_submissions_votes_idx').on(t.votes),
    uniqueCompetitionStudent: uniqueIndex('competition_submissions_unique_idx').on(
      t.competitionId,
      t.studentId,
    ),
  }),
);

/**
 * 竞赛投票表
 */
export const competitionVotes = sqliteTable(
  'competition_votes',
  {
    id: text('id').primaryKey(),
    submissionId: text('submission_id')
      .notNull()
      .references(() => competitionSubmissions.id, { onDelete: 'cascade' }),
    voterId: text('voter_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
  },
  (t) => ({
    submissionIdx: index('competition_votes_submission_idx').on(t.submissionId),
    voterIdx: index('competition_votes_voter_idx').on(t.voterId),
    uniqueVote: uniqueIndex('competition_votes_unique_idx').on(t.submissionId, t.voterId),
  }),
);

export const competitionsRelations = relations(competitions, ({ one, many }) => ({
  creator: one(users, {
    fields: [competitions.createdBy],
    references: [users.id],
  }),
  school: one(schools, {
    fields: [competitions.schoolId],
    references: [schools.id],
  }),
  submissions: many(competitionSubmissions),
}));

export const competitionSubmissionsRelations = relations(
  competitionSubmissions,
  ({ one, many }) => ({
    competition: one(competitions, {
      fields: [competitionSubmissions.competitionId],
      references: [competitions.id],
    }),
    student: one(users, {
      fields: [competitionSubmissions.studentId],
      references: [users.id],
    }),
    votes: many(competitionVotes),
  }),
);

export const competitionVotesRelations = relations(competitionVotes, ({ one }) => ({
  submission: one(competitionSubmissions, {
    fields: [competitionVotes.submissionId],
    references: [competitionSubmissions.id],
  }),
  voter: one(users, {
    fields: [competitionVotes.voterId],
    references: [users.id],
  }),
}));
