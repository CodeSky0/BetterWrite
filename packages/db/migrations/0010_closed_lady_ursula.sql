CREATE TABLE `competition_submissions` (
	`id` text PRIMARY KEY NOT NULL,
	`competition_id` text NOT NULL,
	`student_id` text NOT NULL,
	`title` text,
	`content` text NOT NULL,
	`word_count` integer NOT NULL,
	`score` real,
	`score_tier` text,
	`votes` integer DEFAULT 0 NOT NULL,
	`rank` integer,
	`status` text DEFAULT 'submitted' NOT NULL,
	`submitted_at` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`competition_id`) REFERENCES `competitions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`student_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `competition_submissions_competition_idx` ON `competition_submissions` (`competition_id`);--> statement-breakpoint
CREATE INDEX `competition_submissions_student_idx` ON `competition_submissions` (`student_id`);--> statement-breakpoint
CREATE INDEX `competition_submissions_status_idx` ON `competition_submissions` (`status`);--> statement-breakpoint
CREATE INDEX `competition_submissions_score_idx` ON `competition_submissions` (`score`);--> statement-breakpoint
CREATE INDEX `competition_submissions_votes_idx` ON `competition_submissions` (`votes`);--> statement-breakpoint
CREATE UNIQUE INDEX `competition_submissions_unique_idx` ON `competition_submissions` (`competition_id`,`student_id`);--> statement-breakpoint
CREATE TABLE `competition_votes` (
	`id` text PRIMARY KEY NOT NULL,
	`submission_id` text NOT NULL,
	`voter_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`submission_id`) REFERENCES `competition_submissions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`voter_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `competition_votes_submission_idx` ON `competition_votes` (`submission_id`);--> statement-breakpoint
CREATE INDEX `competition_votes_voter_idx` ON `competition_votes` (`voter_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `competition_votes_unique_idx` ON `competition_votes` (`submission_id`,`voter_id`);--> statement-breakpoint
CREATE TABLE `competitions` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`cover_image_url` text,
	`stage` text DEFAULT 'junior' NOT NULL,
	`topic_type` text NOT NULL,
	`topic_category` text,
	`requirements` text NOT NULL,
	`word_limit_min` integer DEFAULT 80 NOT NULL,
	`word_limit_max` integer DEFAULT 125 NOT NULL,
	`start_time` text NOT NULL,
	`end_time` text NOT NULL,
	`voting_start_time` text NOT NULL,
	`voting_end_time` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`created_by` text NOT NULL,
	`school_id` text,
	`is_public` integer DEFAULT false NOT NULL,
	`min_participants` integer DEFAULT 1,
	`max_participants` integer,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`school_id`) REFERENCES `schools`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `competitions_status_idx` ON `competitions` (`status`);--> statement-breakpoint
CREATE INDEX `competitions_school_idx` ON `competitions` (`school_id`);--> statement-breakpoint
CREATE INDEX `competitions_stage_idx` ON `competitions` (`stage`);--> statement-breakpoint
CREATE INDEX `competitions_time_idx` ON `competitions` (`start_time`,`end_time`);--> statement-breakpoint
CREATE INDEX `competitions_public_status_idx` ON `competitions` (`is_public`,`status`);