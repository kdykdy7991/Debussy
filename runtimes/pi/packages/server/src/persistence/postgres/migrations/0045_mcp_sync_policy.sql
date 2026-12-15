ALTER TABLE mcp_servers
    ADD COLUMN auto_sync boolean NOT NULL DEFAULT true,
    ADD COLUMN inherit_rules boolean NOT NULL DEFAULT false;
