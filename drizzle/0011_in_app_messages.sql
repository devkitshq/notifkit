CREATE TABLE "in_app_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"task_id" varchar NOT NULL,
	"template_id" varchar,
	"content" jsonb NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "in_app_messages_task_id_unique" UNIQUE("task_id")
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "inbox_secret" text;--> statement-breakpoint
ALTER TABLE "in_app_messages" ADD CONSTRAINT "in_app_messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "in_app_messages_user_time_idx" ON "in_app_messages" USING btree ("user_id","created_at","id");--> statement-breakpoint
CREATE INDEX "in_app_messages_user_unread_idx" ON "in_app_messages" USING btree ("user_id","created_at","id") WHERE "in_app_messages"."read_at" IS NULL;--> statement-breakpoint
CREATE INDEX "in_app_messages_created_idx" ON "in_app_messages" USING btree ("created_at");