CREATE TABLE `surface_freq` (
	`form` text NOT NULL,
	`reading` text NOT NULL,
	`novel_rank` integer,
	`global_rank` integer,
	`rank` integer NOT NULL,
	PRIMARY KEY(`form`, `reading`)
);
--> statement-breakpoint
ALTER TABLE `grammar_occurrence` ADD `source` text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE `grammar_point` ADD `origin` text DEFAULT 'tsutsuji' NOT NULL;--> statement-breakpoint
ALTER TABLE `grammar_point` ADD `pattern_json` text;--> statement-breakpoint
ALTER TABLE `section` ADD `grammar_indexed_at` integer;--> statement-breakpoint
ALTER TABLE `token` ADD `normalized_form` text;--> statement-breakpoint
ALTER TABLE `token` ADD `is_content` integer;--> statement-breakpoint
ALTER TABLE `token` ADD `colloquial` text;--> statement-breakpoint
ALTER TABLE `token` ADD `dict_entry_id` text REFERENCES dict_entry(id);--> statement-breakpoint
ALTER TABLE `token` ADD `dict_match` text;--> statement-breakpoint
ALTER TABLE `token` ADD `dict_resolver` text;--> statement-breakpoint
ALTER TABLE `token` ADD `surface_rank` integer;--> statement-breakpoint
CREATE INDEX `token_dict_idx` ON `token` (`dict_entry_id`);--> statement-breakpoint
ALTER TABLE `user_lexeme_state` ADD `status` text DEFAULT 'learning' NOT NULL;