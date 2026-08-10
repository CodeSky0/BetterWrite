import { relations } from 'drizzle-orm';
import { index, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { users } from './users.js';

/**
 * 家长与学生绑定关系表
 */
export const parentStudentBindings = sqliteTable(
  'parent_student_bindings',
  {
    id: text('id').primaryKey(),
    parentId: text('parent_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // 绑定方式：invite_code / student_no / manual
    boundBy: text('bound_by').notNull().default('manual'),
    // 绑定状态：pending / active / revoked
    status: text('status').notNull().default('active'),
    // 家长备注名（如“爸爸”“妈妈”）
    relationLabel: text('relation_label'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => ({
    parentIdx: index('parent_student_bindings_parent_idx').on(t.parentId),
    studentIdx: index('parent_student_bindings_student_idx').on(t.studentId),
    parentStudentIdx: uniqueIndex('parent_student_bindings_parent_student_idx').on(
      t.parentId,
      t.studentId,
    ),
  }),
);

export const parentStudentBindingsRelations = relations(parentStudentBindings, ({ one }) => ({
  parent: one(users, {
    fields: [parentStudentBindings.parentId],
    references: [users.id],
  }),
  student: one(users, {
    fields: [parentStudentBindings.studentId],
    references: [users.id],
  }),
}));
