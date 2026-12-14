ALTER TABLE aaas_api_keys
    ADD COLUMN router_tool_credentials jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(router_tool_credentials) = 'object');
