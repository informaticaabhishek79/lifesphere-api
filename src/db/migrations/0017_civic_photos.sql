CREATE TABLE "civic_issue_attachments" (
	"issue_id" uuid NOT NULL,
	"attachment_id" uuid NOT NULL,
	CONSTRAINT "civic_issue_attachments_issue_id_attachment_id_pk" PRIMARY KEY("issue_id","attachment_id")
);
--> statement-breakpoint
ALTER TABLE "civic_issue_attachments" ADD CONSTRAINT "civic_issue_attachments_issue_id_civic_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."civic_issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "civic_issue_attachments" ADD CONSTRAINT "civic_issue_attachments_attachment_id_attachments_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachments"("id") ON DELETE cascade ON UPDATE no action;