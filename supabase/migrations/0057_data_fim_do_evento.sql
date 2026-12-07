-- 0057 — Data de TÉRMINO do evento. Os gráficos diários param nesse dia.
-- Vazia = evento de um dia só (vale a data de início). Pode rodar mais de uma vez.
alter table public.eventos add column if not exists data_fim date;

notify pgrst, 'reload schema';
