CREATE TABLE `attachments` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`document_id` text NOT NULL,
	`owner_key` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `documents` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`folder_id` text DEFAULT 'root' NOT NULL,
	`sort_key` text NOT NULL,
	`icon` text,
	`excerpt` text DEFAULT '' NOT NULL,
	`derived_from` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `folders` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`parent_id` text DEFAULT 'root' NOT NULL,
	`name` text NOT NULL,
	`sort_key` text NOT NULL,
	`role` text DEFAULT 'plain' NOT NULL,
	`owner_key` text,
	`follows_owner` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mentions` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`source_key` text NOT NULL,
	`target_key` text NOT NULL,
	`block_id` text
);
--> statement-breakpoint
CREATE INDEX `attachments_workspace_document_idx` ON `attachments` (`workspace_id`,`document_id`);--> statement-breakpoint
CREATE INDEX `attachments_workspace_owner_idx` ON `attachments` (`workspace_id`,`owner_key`);--> statement-breakpoint
CREATE INDEX `documents_workspace_updated_idx` ON `documents` (`workspace_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `documents_workspace_folder_idx` ON `documents` (`workspace_id`,`folder_id`);--> statement-breakpoint
CREATE INDEX `folders_workspace_parent_idx` ON `folders` (`workspace_id`,`parent_id`);--> statement-breakpoint
CREATE INDEX `folders_workspace_owner_idx` ON `folders` (`workspace_id`,`owner_key`);--> statement-breakpoint
CREATE INDEX `mentions_workspace_source_idx` ON `mentions` (`workspace_id`,`source_key`);--> statement-breakpoint
CREATE INDEX `mentions_workspace_target_idx` ON `mentions` (`workspace_id`,`target_key`);