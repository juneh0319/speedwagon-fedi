-- Bridge metadata is nullable: existing administrator-created jobs stay unchanged.
ALTER TABLE automation_jobs ADD COLUMN bridge_task TEXT;
ALTER TABLE automation_jobs ADD COLUMN bridge_repo_id TEXT;
ALTER TABLE automation_jobs ADD COLUMN bridge_repo TEXT;
ALTER TABLE automation_jobs ADD COLUMN bridge_pr INTEGER;
ALTER TABLE automation_jobs ADD COLUMN bridge_delivery TEXT;
ALTER TABLE automation_jobs ADD COLUMN bridge_report TEXT CHECK (bridge_report IN ('pending','sending','sent','failed','unknown'));
ALTER TABLE automation_jobs ADD COLUMN bridge_comment_id TEXT;
ALTER TABLE automation_jobs ADD COLUMN bridge_report_error TEXT;
CREATE UNIQUE INDEX automation_bridge_task ON automation_jobs(bridge_repo_id, bridge_task) WHERE bridge_task IS NOT NULL;
CREATE UNIQUE INDEX automation_bridge_pr ON automation_jobs(bridge_repo_id, bridge_pr) WHERE bridge_pr IS NOT NULL;
CREATE UNIQUE INDEX automation_bridge_delivery ON automation_jobs(bridge_delivery) WHERE bridge_delivery IS NOT NULL;
CREATE INDEX automation_bridge_pending ON automation_jobs(bridge_report, state, updated_ms);
