-- Update current Key configuration. Frozen Operation snapshots and their hashes are historical.
UPDATE aaas_api_keys
SET direct_capabilities = jsonb_set(direct_capabilities, '{context_protocol_version}', '"refold-pi/v2"'::jsonb),
    direct_capability_revision = direct_capability_revision + 1,
    router_capability_updated_at = now(),
    updated_at = now()
WHERE direct_capabilities->>'context_protocol_version' = 'refold-pi/v1';
