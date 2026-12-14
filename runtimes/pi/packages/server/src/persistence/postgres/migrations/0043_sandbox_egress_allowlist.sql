ALTER TABLE tenants
    ADD COLUMN sandbox_egress_allowlist jsonb
        CHECK (sandbox_egress_allowlist IS NULL OR jsonb_typeof(sandbox_egress_allowlist) = 'array'),
    ADD COLUMN sandbox_egress_revision integer NOT NULL DEFAULT 0
        CHECK (sandbox_egress_revision >= 0);
