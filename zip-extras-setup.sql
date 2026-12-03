-- ZIP contents: txt file contents + image files saved in Supabase
-- Supabase SQL Editor-e ekbar run korun (bar bar run korleo problem nei).

-- 1) Text files: prottek ZIP-er prottek .txt file-er content (file_key = zip|path|size)
create table if not exists public.zip_text_files (
  id bigint generated always as identity primary key,
  file_key text not null unique,
  zip_name text,
  name text,
  size bigint,
  content text,
  created_at timestamptz not null default now()
);

-- 2) Image files: name + size same hole ektai save hobe (file_key = name|size)
create table if not exists public.zip_images (
  id bigint generated always as identity primary key,
  file_key text not null unique,
  name text,
  size bigint,
  url text,
  created_at timestamptz not null default now()
);

alter table public.zip_text_files enable row level security;
alter table public.zip_images enable row level security;

drop policy if exists "zip text read" on public.zip_text_files;
create policy "zip text read" on public.zip_text_files
  for select to anon, authenticated using (true);
drop policy if exists "zip text admin write" on public.zip_text_files;
create policy "zip text admin write" on public.zip_text_files
  for all to authenticated
  using (lower(auth.jwt() ->> 'email') = '702640shamil@admin.com')
  with check (lower(auth.jwt() ->> 'email') = '702640shamil@admin.com');

drop policy if exists "zip images read" on public.zip_images;
create policy "zip images read" on public.zip_images
  for select to anon, authenticated using (true);
drop policy if exists "zip images admin write" on public.zip_images;
create policy "zip images admin write" on public.zip_images
  for all to authenticated
  using (lower(auth.jwt() ->> 'email') = '702640shamil@admin.com')
  with check (lower(auth.jwt() ->> 'email') = '702640shamil@admin.com');

-- 3) Image storage bucket (public read, admin upload)
insert into storage.buckets (id, name, public)
values ('zip-images', 'zip-images', true)
on conflict (id) do update set public = true;

drop policy if exists "zip-images admin upload" on storage.objects;
create policy "zip-images admin upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'zip-images' and lower(auth.jwt() ->> 'email') = '702640shamil@admin.com');

drop policy if exists "zip-images admin update" on storage.objects;
create policy "zip-images admin update" on storage.objects
  for update to authenticated
  using (bucket_id = 'zip-images' and lower(auth.jwt() ->> 'email') = '702640shamil@admin.com');

drop policy if exists "zip-images admin select" on storage.objects;
create policy "zip-images admin select" on storage.objects
  for select to authenticated
  using (bucket_id = 'zip-images' and lower(auth.jwt() ->> 'email') = '702640shamil@admin.com');

notify pgrst, 'reload schema';
