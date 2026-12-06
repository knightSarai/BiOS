CREATE TABLE `areas` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`key` text NOT NULL,
	`name` text NOT NULL,
	`color` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `goals` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`title` text NOT NULL,
	`status` text NOT NULL,
	`target_month` text,
	`icon` text,
	`description` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `areas_workspace_idx` ON `areas` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `areas_workspace_key_idx` ON `areas` (`workspace_id`,`key`);--> statement-breakpoint
CREATE INDEX `goals_workspace_updated_idx` ON `goals` (`workspace_id`,`updated_at`);