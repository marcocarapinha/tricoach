-- Ligação Garmin pelo MissingMCP (OAuth 2.1), além da chave Personal API (mantém-se).
alter table public.garmin_connection
  add column if not exists provider text not null default 'personal_api'
    check (provider in ('personal_api', 'missingmcp'));

-- Pedidos de autorização em curso (PKCE). Só a Edge Function (service role) lê e escreve: sem políticas.
create table if not exists public.garmin_oauth_pending (
  state text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  code_verifier text not null,
  client_id text not null,
  client_secret text not null,
  redirect_uri text not null,
  return_to text not null,
  created_at timestamptz not null default now()
);
alter table public.garmin_oauth_pending enable row level security;
revoke all on public.garmin_oauth_pending from anon, authenticated;
create index if not exists garmin_oauth_pending_created on public.garmin_oauth_pending (created_at);
