ALTER TABLE router_task_events
    DROP CONSTRAINT router_task_events_event_type_check,
    ADD CONSTRAINT router_task_events_event_type_check CHECK (event_type IN (
        'task.created','operation.accepted','operation.queued','operation.started',
        'operation.progress','operation.completed','operation.failed','operation.canceled',
        'task.canceled','context.committed','task.cleanup_completed',
        'user.message','assistant.message','tool.call','tool.result','sandbox.execution',
        'operation.handoff','context.fold','context.restore','context.inheritance'
    )),
    DROP CONSTRAINT router_context_event_internal,
    ADD CONSTRAINT router_context_event_internal CHECK (
        event_type NOT IN ('operation.handoff','context.fold','context.restore','context.inheritance')
        OR (NOT public_visible AND operation_id IS NOT NULL)
    );

CREATE UNIQUE INDEX router_operation_inheritance_idx
    ON router_task_events (tenant_id, task_id, operation_id)
    WHERE event_type = 'context.inheritance';
