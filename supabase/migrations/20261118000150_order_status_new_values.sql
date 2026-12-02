-- The new order statuses are added in their own step. PostgreSQL does not let a value added to an enum be used
-- (for example as a column default) until the statement that added it has been committed, so this file runs first
-- and 20261118000200_unpaid_order_vendor_isolation.sql, which uses them, runs after it.
alter type public.order_status add value if not exists 'awaiting_payment';
alter type public.order_status add value if not exists 'payment_failed';
alter type public.order_status add value if not exists 'expired';
