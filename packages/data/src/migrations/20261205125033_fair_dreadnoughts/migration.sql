CREATE TABLE `time_entries` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`activity_id` text NOT NULL,
	`started_at` text NOT NULL,
	`ended_at` text,
	`reconciled_end` text,
	`source` text NOT NULL,
	`recording` text,
	`logged_at` text,
	`started_by` text DEFAULT 'user' NOT NULL,
	`by` text
);
--> statement-breakpoint
CREATE INDEX `time_entries_workspace_activity_idx` ON `time_entries` (`workspace_id`,`activity_id`);--> statement-breakpoint
CREATE INDEX `time_entries_workspace_started_idx` ON `time_entries` (`workspace_id`,`started_at`);