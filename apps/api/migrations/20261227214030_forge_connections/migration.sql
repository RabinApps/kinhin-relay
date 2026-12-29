CREATE TABLE `forge_connection` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`forge` text NOT NULL,
	`server_url` text NOT NULL,
	`scope_kind` text NOT NULL,
	`scope` text NOT NULL,
	`token` text NOT NULL,
	`token_hint` text NOT NULL,
	`webhook_secret` text NOT NULL,
	`webhook_id` text,
	`server_version` text,
	`last_error` text,
	`last_event_at` integer,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_forge_connection_workspace_id_workspace_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_forge_connection_created_by_user_id_fk` FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `forge_ref` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`connection_id` text NOT NULL,
	`kind` text NOT NULL,
	`external_id` text NOT NULL,
	`url` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_forge_ref_connection_id_forge_connection_id_fk` FOREIGN KEY (`connection_id`) REFERENCES `forge_connection`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `github_repository` ADD `connection_id` text REFERENCES forge_connection(id) ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE `machine` ADD `forges` text;--> statement-breakpoint
ALTER TABLE `workspace_member` ADD `source` text DEFAULT 'github' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `forge_connection_scope_unique` ON `forge_connection` (`workspace_id`,`server_url`,`scope_kind`,`scope`);--> statement-breakpoint
CREATE UNIQUE INDEX `forge_ref_external_unique` ON `forge_ref` (`connection_id`,`kind`,`external_id`);--> statement-breakpoint
CREATE INDEX `forge_ref_created_idx` ON `forge_ref` (`kind`,`created_at`);