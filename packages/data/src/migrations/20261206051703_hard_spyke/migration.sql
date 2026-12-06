CREATE TABLE `file_links` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`file_id` text NOT NULL,
	`owner_key` text NOT NULL,
	`sort_key` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `file_refs` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`source_key` text NOT NULL,
	`file_id` text NOT NULL,
	`block_id` text
);
--> statement-breakpoint
CREATE TABLE `files` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`storage_key` text NOT NULL,
	`filename` text NOT NULL,
	`mime_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`width` integer,
	`height` integer,
	`thumbhash` text,
	`uploaded_by_user_id` text NOT NULL,
	`orphaned_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `file_links_workspace_owner_sort_idx` ON `file_links` (`workspace_id`,`owner_key`,`sort_key`);--> statement-breakpoint
CREATE INDEX `file_links_workspace_file_idx` ON `file_links` (`workspace_id`,`file_id`);--> statement-breakpoint
CREATE INDEX `file_refs_workspace_source_idx` ON `file_refs` (`workspace_id`,`source_key`);--> statement-breakpoint
CREATE INDEX `file_refs_workspace_file_idx` ON `file_refs` (`workspace_id`,`file_id`);--> statement-breakpoint
CREATE INDEX `files_workspace_status_updated_idx` ON `files` (`workspace_id`,`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `files_workspace_orphaned_idx` ON `files` (`workspace_id`,`orphaned_at`);