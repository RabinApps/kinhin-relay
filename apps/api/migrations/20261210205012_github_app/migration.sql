CREATE TABLE `github_app` (
	`id` integer PRIMARY KEY,
	`app_id` text NOT NULL,
	`slug` text NOT NULL,
	`client_id` text NOT NULL,
	`client_secret` text NOT NULL,
	`private_key` text NOT NULL,
	`owner` text NOT NULL,
	`html_url` text NOT NULL,
	`origin` text NOT NULL,
	`created_at` integer NOT NULL
);
