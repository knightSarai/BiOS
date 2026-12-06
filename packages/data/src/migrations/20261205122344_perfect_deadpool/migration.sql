CREATE TABLE `content_updates` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`owner_kind` text NOT NULL,
	`owner_id` text NOT NULL,
	`update` blob NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `content_updates_owner_idx` ON `content_updates` (`workspace_id`,`owner_kind`,`owner_id`);