-- V9_32: the She Agent's chat and action tables are private to the signed-in person (row rules already say so).
-- This removes the default table rights from signed-out visitors as a second lock, and gives the server's own key
-- explicit rights, so the agent history works the same on every database.
revoke all on public.agent_conversations from anon;
revoke all on public.agent_messages from anon;
revoke all on public.ai_actions from anon;
revoke all on public.customer_ai_memory from anon;
grant select, insert, update, delete on public.agent_conversations to service_role;
grant select, insert, update, delete on public.agent_messages to service_role;
grant select, insert, update, delete on public.ai_actions to service_role;
