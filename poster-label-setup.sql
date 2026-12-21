-- Poster Label feature: label text + optional show-window (From / Until)
alter table public.movies add column if not exists "posterLabel" text;
alter table public.movies add column if not exists "posterLabelStart" timestamptz;
alter table public.movies add column if not exists "posterLabelEnd" timestamptz;
