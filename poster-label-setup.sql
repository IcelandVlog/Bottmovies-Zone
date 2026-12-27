-- Poster Label feature: label text + optional show-window (From / Until)
alter table public.movies add column if not exists "posterLabel" text;
alter table public.movies add column if not exists "posterLabelStart" timestamptz;
alter table public.movies add column if not exists "posterLabelEnd" timestamptz;

-- Per-content glow color (hex, na thakle global/poster-er rong)
alter table public.movies add column if not exists "posterLabelGlow" text;

-- Poster label glow color (admin-er set kora, sob viewer-er jonno)
create table if not exists public.site_settings (
  key text primary key,
  value jsonb,
  updated_at timestamptz default now()
);
alter table public.site_settings enable row level security;
-- sobai pore (read)
drop policy if exists "site_settings read" on public.site_settings;
create policy "site_settings read" on public.site_settings for select using (true);
-- shudhu logged-in user likhte parbe; admin-only korte chaile policy-ti admin check diye bodlan
drop policy if exists "site_settings write" on public.site_settings;
create policy "site_settings write" on public.site_settings for all to authenticated using (true) with check (true);
