BEGIN;

CREATE OR REPLACE FUNCTION host_module_control_reject_immutable_mutation()
RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'host module control table % is immutable and does not allow UPDATE or DELETE', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE host_module_control_catalog (
    workspace_id TEXT NOT NULL,
    module_id TEXT NOT NULL,
    version TEXT NOT NULL,
    description TEXT NOT NULL,
    digest TEXT NOT NULL,
    replaceable BOOLEAN NOT NULL,
    requires_approval BOOLEAN NOT NULL,
    required_capabilities JSONB NOT NULL,
    effects JSONB NOT NULL,
    risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
    PRIMARY KEY (workspace_id, module_id, version)
);

CREATE TABLE host_module_control_transitions (
    workspace_id TEXT NOT NULL,
    transition_id TEXT NOT NULL,
    module_id TEXT NOT NULL,
    version TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('activate', 'replace', 'deactivate')),
    workflow_run_id TEXT NOT NULL DEFAULT '',
    workflow_step_id TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    host_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending_approval', 'approved', 'rejected', 'claimed', 'applied', 'failed')),
    outcome TEXT NOT NULL DEFAULT '',
    approval_ref TEXT NOT NULL DEFAULT '',
    fencing_token BIGINT NOT NULL DEFAULT 0,
    generation INTEGER NOT NULL DEFAULT 0,
    observed_state TEXT NOT NULL DEFAULT '',
    error_code TEXT NOT NULL DEFAULT '',
    lease_expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, transition_id),
    FOREIGN KEY (workspace_id, module_id, version)
        REFERENCES host_module_control_catalog (workspace_id, module_id, version)
);

CREATE INDEX host_module_control_transitions_pending
    ON host_module_control_transitions (workspace_id, host_id, status, created_at);

CREATE TABLE host_module_control_receipts (
    workspace_id TEXT NOT NULL,
    transition_id TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'failed')),
    generation INTEGER NOT NULL DEFAULT 0,
    observed_state TEXT NOT NULL DEFAULT '',
    error_code TEXT NOT NULL DEFAULT '',
    applied_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, transition_id)
);

CREATE TABLE host_module_control_desired_state (
    workspace_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    module_id TEXT NOT NULL,
    version TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'inactive')),
    generation INTEGER NOT NULL CHECK (generation >= 0),
    transition_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, host_id, module_id)
);

CREATE TRIGGER host_module_control_catalog_immutable
BEFORE UPDATE OR DELETE ON host_module_control_catalog
FOR EACH ROW EXECUTE FUNCTION host_module_control_reject_immutable_mutation();

CREATE TRIGGER host_module_control_receipts_immutable
BEFORE UPDATE OR DELETE ON host_module_control_receipts
FOR EACH ROW EXECUTE FUNCTION host_module_control_reject_immutable_mutation();

COMMIT;
