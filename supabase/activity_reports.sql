-- Execute este script no SQL Editor do seu projeto Supabase
-- (https://app.supabase.com/project/_/sql/new), depois de já ter rodado
-- o schema.sql original.
--
-- Adiciona o Relatório de Atividades: uma funcionalidade opcional
-- (ativada por usuário via interruptor) para registrar, por mês, as
-- atividades diárias de cada um.

-- 1) Interruptor por usuário (fica junto das outras preferências em timesheet_data)
alter table public.timesheet_data
  add column if not exists activity_reports_enabled boolean not null default false;

-- 2) Uma linha por usuário + mês
create table if not exists public.activity_reports (
  user_id       uuid not null references auth.users(id) on delete cascade,
  month         text not null, -- formato 'YYYY-MM'
  os_number     text not null default '',
  sei_process   text not null default '',
  subjects      jsonb not null default '[]'::jsonb,   -- ["Assunto 1", "Assunto 2", ...]
  daily_entries jsonb not null default '[]'::jsonb,    -- [{day, period, startTime, endTime, subject, description}, ...]
  updated_at    timestamptz not null default now(),
  primary key (user_id, month)
);

alter table public.activity_reports enable row level security;

drop policy if exists "Usuários leem os próprios relatórios" on public.activity_reports;
create policy "Usuários leem os próprios relatórios"
  on public.activity_reports for select
  using (auth.uid() = user_id);

drop policy if exists "Usuários inserem os próprios relatórios" on public.activity_reports;
create policy "Usuários inserem os próprios relatórios"
  on public.activity_reports for insert
  with check (auth.uid() = user_id);

drop policy if exists "Usuários atualizam os próprios relatórios" on public.activity_reports;
create policy "Usuários atualizam os próprios relatórios"
  on public.activity_reports for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Usuários apagam os próprios relatórios" on public.activity_reports;
create policy "Usuários apagam os próprios relatórios"
  on public.activity_reports for delete
  using (auth.uid() = user_id);
