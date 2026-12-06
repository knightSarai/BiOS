CREATE TABLE `activity_field_values` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`activity_id` text NOT NULL,
	`field_id` text NOT NULL,
	`value` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `activity_fields` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`options` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `activity_type_fields` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`type_id` text NOT NULL,
	`field_id` text NOT NULL,
	`sort_key` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `activity_types` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`parent_id` text,
	`name` text NOT NULL,
	`color` text NOT NULL,
	`icon` text,
	`status_names` text NOT NULL,
	`timer` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `activity_field_values_activity_idx` ON `activity_field_values` (`workspace_id`,`activity_id`);--> statement-breakpoint
CREATE INDEX `activity_field_values_field_idx` ON `activity_field_values` (`workspace_id`,`field_id`);--> statement-breakpoint
CREATE INDEX `activity_fields_workspace_idx` ON `activity_fields` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `activity_type_fields_type_idx` ON `activity_type_fields` (`workspace_id`,`type_id`);--> statement-breakpoint
CREATE INDEX `activity_type_fields_field_idx` ON `activity_type_fields` (`workspace_id`,`field_id`);--> statement-breakpoint
CREATE INDEX `activity_types_workspace_idx` ON `activity_types` (`workspace_id`);