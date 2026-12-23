CREATE TABLE "project_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" "channel" NOT NULL,
	"team_id" text NOT NULL,
	"bot_user_id" text NOT NULL,
	"display_name" text NOT NULL,
	"credentials" text NOT NULL,
	"broken" boolean DEFAULT false NOT NULL,
	CONSTRAINT "project_connections_workspace" UNIQUE("project_id","provider","team_id")
);
--> statement-breakpoint
ALTER TABLE "user_contacts" ADD COLUMN "connection_id" uuid;--> statement-breakpoint
ALTER TABLE "project_connections" ADD CONSTRAINT "project_connections_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_contacts" ADD CONSTRAINT "user_contacts_connection_id_project_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."project_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "contact_connection_idx" ON "user_contacts" USING btree ("connection_id");