CREATE TABLE `routine_runs` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`cursor` text,
	`passed` text NOT NULL,
	`replay` text NOT NULL,
	`scope_id` text,
	`run_start` text,
	`attempt_from` text NOT NULL,
	`joined_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `routine_runs_workspace_updated_idx` ON `routine_runs` (`workspace_id`,`updated_at`);