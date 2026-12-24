-- FlipBridge 24/7 Stateless Zero-Local-Storage Supabase Schema
-- Run this once in Supabase Dashboard -> SQL Editor.
-- Safe to re-run (uses IF NOT EXISTS / ADD COLUMN IF NOT EXISTS / CREATE OR REPLACE).

-- 1. Connected Accounts (credentials + Playwright storage_state JSONB)
create table if not exists public.connected_accounts (
  id uuid primary key default gen_random_uuid(),
  platform text not null,
  handle text not null,
  auth_data jsonb not null default '{}'::jsonb,
  storage_state jsonb,
  status text not null default 'connected',
  last_error text,
  last_checked_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint connected_accounts_platform_handle_key unique (platform, handle)
);

-- Upgrade existing connected_accounts tables cleanly
alter table public.connected_accounts add column if not exists storage_state jsonb;
alter table public.connected_accounts add column if not exists status text not null default 'connected';
alter table public.connected_accounts add column if not exists last_error text;
alter table public.connected_accounts add column if not exists last_checked_at timestamptz;

create index if not exists idx_connected_accounts_platform on public.connected_accounts (platform);
create index if not exists idx_connected_accounts_status on public.connected_accounts (status);

-- 2. Runner State (scheduler settings, blog configs, posted history, Gemini key cooldowns)
create table if not exists public.runner_state (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- 3. Publish Queue (pending / published / failed posts across all platforms)
create table if not exists public.publish_queue (
  id text primary key,
  platform text not null,
  blog_id text,
  account_id text,
  post_url text,
  status text not null default 'pending',
  payload jsonb not null default '{}'::jsonb,
  attempts integer not null default 0,
  last_error text,
  scheduled_for timestamptz,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_publish_queue_status_sched on public.publish_queue (status, scheduled_for);
create index if not exists idx_publish_queue_platform on public.publish_queue (platform);

-- 4. Activity Logs (granular logs with platform, level, HTTP status code, and message)
create table if not exists public.activity_logs (
  id bigint generated always as identity primary key,
  platform text not null default 'system',
  level text not null default 'info',
  http_status integer,
  message text not null,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_activity_logs_created_at on public.activity_logs (created_at desc);
create index if not exists idx_activity_logs_platform on public.activity_logs (platform);

-- 5. RPC: Prune old activity logs, keeping only the latest N rows (default 500)
create or replace function public.prune_old_activity_logs(keep_count integer default 500)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  safe_keep integer := greatest(50, least(coalesce(keep_count, 500), 10000));
  deleted_count integer := 0;
begin
  with kept as (
    select id
    from public.activity_logs
    order by created_at desc, id desc
    limit safe_keep
  ),
  deleted as (
    delete from public.activity_logs
    where id not in (select id from kept)
    returning id
  )
  select count(*) into deleted_count from deleted;

  return deleted_count;
end;
$$;

-- 6. Row Level Security (server uses SUPABASE_KEY service_role key exclusively)
alter table public.connected_accounts enable row level security;
alter table public.runner_state enable row level security;
alter table public.publish_queue enable row level security;
alter table public.activity_logs enable row level security;

-- Lock down RPC execution to service_role only
revoke execute on function public.prune_old_activity_logs(integer) from public, anon, authenticated;
grant execute on function public.prune_old_activity_logs(integer) to service_role;
