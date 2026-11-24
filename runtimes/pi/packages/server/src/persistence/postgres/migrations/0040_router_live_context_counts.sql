-- Confirmed context counters, sampled during execution and finalized with Operation Usage.
-- Existing Operations retain NULL and are read through their diagnostic evidence.
ALTER TABLE router_operations ADD COLUMN context_counts jsonb;
