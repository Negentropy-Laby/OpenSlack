BEGIN;

LOCK TABLE
    host_module_control_catalog,
    host_module_control_transitions,
    host_module_control_receipts,
    host_module_control_desired_state
IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM host_module_control_catalog LIMIT 1)
       OR EXISTS (SELECT 1 FROM host_module_control_transitions LIMIT 1)
       OR EXISTS (SELECT 1 FROM host_module_control_receipts LIMIT 1)
       OR EXISTS (SELECT 1 FROM host_module_control_desired_state LIMIT 1) THEN
        RAISE EXCEPTION 'refusing to remove host module control schema while authority records exist';
    END IF;
END;
$$;

DROP INDEX IF EXISTS host_module_control_transitions_pending;
DROP TABLE host_module_control_desired_state;
DROP TABLE host_module_control_receipts;
DROP TABLE host_module_control_transitions;
DROP TABLE host_module_control_catalog;
DROP FUNCTION host_module_control_reject_immutable_mutation();

COMMIT;
