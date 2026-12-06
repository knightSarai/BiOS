CREATE TABLE `activities` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`area_id` text NOT NULL,
	`goal_id` text,
	`parent_id` text,
	`type_id` text,
	`due_date` text,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`status` text NOT NULL,
	`reopen_status` text NOT NULL,
	`origin` text,
	`timer` text,
	`generated` text,
	`series` integer NOT NULL,
	`derived_from` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`completed_at` text
);
--> statement-breakpoint
CREATE INDEX `activities_workspace_updated_idx` ON `activities` (`workspace_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `activities_workspace_area_number_idx` ON `activities` (`workspace_id`,`area_id`,`number`);--> statement-breakpoint
CREATE INDEX `activities_workspace_parent_idx` ON `activities` (`workspace_id`,`parent_id`);--> statement-breakpoint
CREATE INDEX `activities_workspace_type_idx` ON `activities` (`workspace_id`,`type_id`);--> statement-breakpoint
CREATE INDEX `activities_workspace_goal_idx` ON `activities` (`workspace_id`,`goal_id`);