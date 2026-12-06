CREATE TABLE `deletions` (
	`owner_key` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`deleted_at` text NOT NULL,
	`merged_into` text
);
--> statement-breakpoint
CREATE TABLE `schema_version` (
	`version` integer PRIMARY KEY,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `deletions_workspace_idx` ON `deletions` (`workspace_id`);