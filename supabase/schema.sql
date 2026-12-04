-- =====================================================================
-- Agenda da Amanda Rocha
--
-- Como usar: Supabase > SQL Editor > New query > cole este arquivo > Run
--
-- ANTES de rodar, troque SEU_EMAIL_AQUI (uma vez só, logo abaixo)
-- pelo e-mail que a Amanda vai usar para entrar no painel.
--
-- Todas as regras de horário ficam aqui no banco, e não no site, para que
-- nenhum celular com relógio errado ou tela desatualizada cause erro.
-- Fuso usado em tudo: America/Sao_Paulo.
-- Pode rodar de novo sem perder dados.
-- =====================================================================

do $$
begin
  if position('@' in 'SEU_EMAIL_AQUI') = 0 then
    raise exception 'Troque SEU_EMAIL_AQUI pelo e-mail da Amanda antes de rodar.';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- Quem administra a agenda
-- ---------------------------------------------------------------------
create table if not exists public.admins (
  email text primary key check (email = lower(email))
);
alter table public.admins enable row level security;
revoke all on public.admins from anon, authenticated;

insert into public.admins (email) values (lower('SEU_EMAIL_AQUI'))
on conflict do nothing;

create or replace function public.sou_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.admins a
    where a.email = lower(coalesce(auth.jwt() ->> 'email', ''))
  )
$$;

-- ---------------------------------------------------------------------
-- Relógio e antecedência mínima (um lugar só para mudar)
-- ---------------------------------------------------------------------
create or replace function public.agora_sp()
returns timestamp
language sql
stable
set search_path = ''
as $$ select now() at time zone 'America/Sao_Paulo' $$;

-- Horários que começam em menos que isso somem do site.
create or replace function public.antecedencia()
returns interval
language sql
immutable
set search_path = ''
as $$ select interval '1 hour' $$;

-- ---------------------------------------------------------------------
-- Horários
-- ---------------------------------------------------------------------
create table if not exists public.horarios (
  id uuid primary key default gen_random_uuid(),
  data date not null,
  hora text not null check (hora ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  status text not null default 'livre' check (status in ('livre', 'pedido', 'confirmado')),
  servico text check (length(servico) <= 40),
  nome text check (length(nome) <= 60),
  telefone text check (telefone ~ '^[0-9]{10,11}$'),
  pedido_em timestamptz,
  unique (data, hora),
  -- horário livre nunca guarda dados de cliente; pedido e confirmado sempre têm nome
  constraint dados_coerentes check (
    (status = 'livre' and nome is null and servico is null and telefone is null and pedido_em is null)
    or (status <> 'livre' and nome is not null)
  )
);

alter table public.horarios enable row level security;
revoke all on public.horarios from anon;
grant select, insert, update, delete on public.horarios to authenticated;

drop policy if exists "amanda_total" on public.horarios;
drop policy if exists "admin_total" on public.horarios;
create policy "admin_total" on public.horarios
  for all to authenticated
  using (public.sou_admin())
  with check (public.sou_admin());

-- ---------------------------------------------------------------------
-- Histórico: toda mudança fica registrada (quem, quando, de onde para onde)
-- ---------------------------------------------------------------------
create table if not exists public.historico (
  id bigint generated always as identity primary key,
  em timestamptz not null default now(),
  horario_id uuid,
  data date,
  hora text,
  de text,
  para text,
  nome text,
  quem text
);
alter table public.historico enable row level security;
revoke all on public.historico from anon, authenticated;
grant select on public.historico to authenticated;

drop policy if exists "admin_le" on public.historico;
create policy "admin_le" on public.historico
  for select to authenticated
  using (public.sou_admin());

-- (a função que registra cada mudança fica no bloco de atualizações, abaixo)

drop view if exists public.horarios_publicos;

-- Versão antiga do pedido (3 argumentos), substituída pela do bloco abaixo
drop function if exists public.pedir_horario(uuid, text, text);

-- >>> ATUALIZAÇÕES (bloco idêntico no schema.sql e no atualizacao.sql)

-- ---------------------------------------------------------------------
-- Serviços (a Amanda edita pelo painel; o site lê daqui)
-- ---------------------------------------------------------------------
create table if not exists public.servicos (
  id text primary key check (id ~ '^[a-z0-9-]{2,30}$'),
  nome text not null check (length(trim(nome)) between 2 and 40),
  detalhe text check (length(detalhe) <= 60),
  novidade boolean not null default false,
  desde date,
  ativo boolean not null default true,
  ordem integer not null default 0
);
alter table public.servicos enable row level security;
revoke all on public.servicos from anon;
grant select, insert, update, delete on public.servicos to authenticated;

drop policy if exists "admin_servicos" on public.servicos;
create policy "admin_servicos" on public.servicos
  for all to authenticated
  using (public.sou_admin())
  with check (public.sou_admin());

insert into public.servicos (id, nome, detalhe, novidade, desde, ordem) values
  ('auriculo', 'Auriculoterapia', 'Dores, ansiedade e sono', false, null, 1),
  ('limpeza', 'Limpeza de pele', 'R$ 75 na inauguração', true, '2026-11-14', 2)
on conflict (id) do nothing;

-- a auriculoterapia também ajuda com dores (só troca se a Amanda não tiver mudado o texto)
update public.servicos set detalhe = 'Dores, ansiedade e sono'
 where id = 'auriculo' and detalhe = 'Ansiedade, sono e bem-estar';

-- Duração de cada procedimento, em minutos, já contando o preparo para a próxima cliente.
-- Valores iniciais prudentes; a Amanda ajusta no painel (Mais › Serviços e preços).
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'servicos' and column_name = 'duracao') then
    alter table public.servicos add column duracao integer not null default 60 check (duracao between 10 and 480);
    update public.servicos set duracao = 90 where id = 'limpeza';
  end if;
end $$;

-- Personalização de cada serviço no site: preço, preço antes da promoção (aparece riscado),
-- observação do preço, texto do serviço e até 3 benefícios principais.
create or replace function public.beneficios_ok(p text[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p is null
      or (coalesce(array_length(p, 1), 0) <= 3
          and not exists (select 1 from unnest(p) b where b is null or length(b) > 40))
$$;

do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'servicos' and column_name = 'preco') then
    alter table public.servicos
      add column preco numeric(8,2) check (preco >= 0 and preco < 100000),
      add column preco_antes numeric(8,2) check (preco_antes >= 0 and preco_antes < 100000),
      add column preco_obs text check (length(preco_obs) <= 40),
      add column descricao text check (length(descricao) <= 500),
      add column beneficios text[] check (public.beneficios_ok(beneficios));
    -- textos iniciais (os mesmos do site); a Amanda muda tudo no painel
    update public.servicos set
      descricao = 'Técnica da medicina chinesa que estimula pontos da orelha. Cada ponto está ligado a uma parte do corpo. Assim, ajudamos o corpo a se equilibrar, relaxar e aliviar dores.',
      beneficios = array['Alívio de dores', 'Menos ansiedade', 'Sono mais tranquilo']
     where id = 'auriculo';
    update public.servicos set
      preco = 75,
      preco_obs = 'valor de inauguração',
      detalhe = case when detalhe = 'R$ 75 na inauguração' then 'Pele limpa, renovada e com viço' else detalhe end,
      descricao = 'Remove impurezas, cravos e células mortas. A pele fica mais limpa, leve e com viço. Um momento de relaxamento só seu.',
      beneficios = array['Menos cravos', 'Controle da oleosidade', 'Pele renovada']
     where id = 'limpeza';
  end if;
end $$;

-- O site vê só os serviços visíveis.
drop function if exists public.servicos_publicos();
create or replace function public.servicos_publicos()
returns table (id text, nome text, detalhe text, novidade boolean, desde date, duracao integer,
               preco numeric, preco_antes numeric, preco_obs text, descricao text, beneficios text[])
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, s.nome, s.detalhe, s.novidade, s.desde, s.duracao,
         s.preco, s.preco_antes, s.preco_obs, s.descricao, s.beneficios
    from public.servicos s
   where s.ativo
   order by s.ordem, s.nome
$$;

-- Quanto tempo um atendimento ocupa (serviço desconhecido ou "combinado por fora": 1 hora).
create or replace function public.duracao_de(p_servico text)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select s.duracao from public.servicos s where lower(s.nome) = lower(btrim(coalesce(p_servico, ''))) limit 1), 60)
$$;

-- ---------------------------------------------------------------------
-- Lembrete: guarda quando a Amanda mandou o lembrete para a cliente
-- ---------------------------------------------------------------------
alter table public.horarios add column if not exists lembrete_em timestamptz;

-- ---------------------------------------------------------------------
-- Seus números: quanto rendeu cada atendimento e se a cliente não veio
-- ---------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'horarios' and column_name = 'valor') then
    alter table public.horarios add column valor numeric(8,2) check (valor is null or valor between 0 and 99999);
    -- quem já estava marcado fica com o preço atual do serviço (se ele tiver preço)
    update public.horarios h set valor = s.preco
      from public.servicos s
     where h.status <> 'livre' and lower(s.nome) = lower(btrim(coalesce(h.servico, '')));
  end if;
end $$;
alter table public.horarios add column if not exists faltou boolean not null default false;

alter table public.horarios drop constraint if exists dados_coerentes;
alter table public.horarios add constraint dados_coerentes check (
  (status = 'livre' and nome is null and servico is null and telefone is null and pedido_em is null and lembrete_em is null
   and valor is null and not faltou)
  or (status <> 'livre' and nome is not null)
);

-- O valor é o preço do serviço quando a cliente marcou; a Amanda pode ajustar
-- (desconto, pacote, cortesia = 0). Mudou o serviço sem mexer no valor: vale o
-- preço do serviço novo. Horário livre não tem valor nem falta, e "não veio" só
-- vale para atendimento confirmado que já começou.
create or replace function public.ajusta_atendimento()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'livre' then
    new.valor := null;
    new.faltou := false;
    return new;
  end if;
  if tg_op = 'UPDATE' and old.status <> 'livre' and new.servico is distinct from old.servico
     and new.valor is not distinct from old.valor then
    new.valor := null;
  end if;
  if new.valor is null then
    new.valor := (select s.preco from public.servicos s
                   where lower(s.nome) = lower(btrim(coalesce(new.servico, ''))) limit 1);
  end if;
  if new.faltou and (new.status <> 'confirmado' or (new.data + new.hora::time) > public.agora_sp()) then
    new.faltou := false;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_ajusta_atendimento on public.horarios;
create trigger trg_ajusta_atendimento
  before insert or update on public.horarios
  for each row execute function public.ajusta_atendimento();

-- ---------------------------------------------------------------------
-- Horário nunca vai para o passado: ao abrir é descartado;
-- ao mudar dia ou hora de um horário existente, a mudança é recusada.
-- ---------------------------------------------------------------------
create or replace function public.bloqueia_horario_passado()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (new.data + new.hora::time) <= public.agora_sp() then
    if tg_op = 'INSERT' then
      return null;
    end if;
    raise exception 'horario_passado';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_horario_passado on public.horarios;
create trigger trg_horario_passado
  before insert or update of data, hora on public.horarios
  for each row execute function public.bloqueia_horario_passado();

-- ---------------------------------------------------------------------
-- Um dia de cada vez: enquanto um pedido confere se cabe no dia, nenhuma
-- outra marcação desse dia passa na frente (evita dois atendimentos colados).
-- ---------------------------------------------------------------------
create or replace function public.trava_dia()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext('agenda:' || new.data::text));
  return new;
end;
$$;

drop trigger if exists trg_trava_dia on public.horarios;
create trigger trg_trava_dia
  before insert or update on public.horarios
  for each row when (new.status <> 'livre')
  execute function public.trava_dia();

-- ---------------------------------------------------------------------
-- O que o site público pode ver: dia, hora, se está livre e, quando
-- ocupado, até que horas (para não marcar ninguém em cima). Nunca nomes ou telefones.
-- ---------------------------------------------------------------------
drop function if exists public.agenda_publica();
create or replace function public.agenda_publica()
returns table (id uuid, data date, hora text, status text, ate timestamp)
language sql
stable
security definer
set search_path = ''
as $$
  -- 'bloqueio': atendimento que já começou (ou começa em menos de 1 hora); não aparece como
  -- opção no site, mas ainda ocupa o tempo até terminar
  select h.id, h.data, h.hora,
         case when h.status = 'livre' then 'livre'
              when (h.data + h.hora::time) <= public.agora_sp() + public.antecedencia() then 'bloqueio'
              else 'ocupado' end,
         case when h.status = 'livre' then null
              else h.data + h.hora::time + make_interval(mins => public.duracao_de(h.servico)) end
    from public.horarios h
   where (h.data + h.hora::time) > public.agora_sp() + public.antecedencia()
      or (h.status <> 'livre' and h.data + h.hora::time + make_interval(mins => public.duracao_de(h.servico)) > public.agora_sp())
   order by h.data, h.hora
$$;

-- ---------------------------------------------------------------------
-- Guardião: vigia o banco em tempo real e guarda alertas para a Amanda
-- ---------------------------------------------------------------------
-- Uma linha só, com o estado da proteção e os limites (ajustáveis aqui).
create table if not exists public.guardiao (
  id smallint primary key default 1 check (id = 1),
  pausado boolean not null default false,
  pausado_em timestamptz,
  pausado_por text,
  motivo text,
  contar_desde timestamptz,
  sal text not null default md5(random()::text || clock_timestamp()::text),
  max_10min integer not null default 6,        -- pedidos pelo site em 10 minutos
  max_hora integer not null default 15,        -- pedidos pelo site em 1 hora
  max_origem_hora integer not null default 4,  -- pedidos do mesmo aparelho/rede em 1 hora
  max_sondagem integer not null default 15,    -- tentativas estranhas em 10 minutos
  max_limite integer not null default 8        -- tentativas além do limite em 10 minutos
);
insert into public.guardiao (id) values (1) on conflict (id) do nothing;
alter table public.guardiao enable row level security;
revoke all on public.guardiao from anon, authenticated;

create table if not exists public.alertas (
  id bigint generated always as identity primary key,
  em timestamptz not null default now(),
  tipo text not null,
  nivel text not null check (nivel in ('aviso', 'grave')),
  titulo text not null,
  detalhe text,
  visto_em timestamptz,
  chave text unique  -- evita repetir o mesmo alerta
);
alter table public.alertas enable row level security;
revoke all on public.alertas from anon, authenticated;

-- O que chega pelo site, para contar (a origem é guardada embaralhada, nunca o IP).
create table if not exists public.eventos (
  id bigint generated always as identity primary key,
  em timestamptz not null default now(),
  tipo text not null,
  origem text
);
create index if not exists eventos_em on public.eventos (em);
alter table public.eventos enable row level security;
revoke all on public.eventos from anon, authenticated;

-- Aparelhos que já entraram no painel (para avisar quando aparece um novo).
create table if not exists public.aparelhos_vistos (
  session_id uuid primary key,
  visto_em timestamptz not null default now()
);
alter table public.aparelhos_vistos enable row level security;
revoke all on public.aparelhos_vistos from anon, authenticated;

create or replace function public.alerta(p_tipo text, p_nivel text, p_titulo text, p_detalhe text, p_chave text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.alertas (tipo, nivel, titulo, detalhe, chave)
  values (p_tipo, p_nivel, p_titulo, p_detalhe, p_chave)
  on conflict (chave) do nothing
$$;

-- De onde veio o pedido, embaralhado (o mesmo celular/rede dá sempre o mesmo código).
create or replace function public.origem_pedido()
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  h json;
  ip text;
  v_sal text;
begin
  begin
    h := nullif(current_setting('request.headers', true), '')::json;
  exception when others then
    h := null;
  end;
  ip := coalesce(nullif(h ->> 'cf-connecting-ip', ''), nullif(h ->> 'x-real-ip', ''), nullif(btrim(split_part(h ->> 'x-forwarded-for', ',', 1)), ''));
  if ip is null then
    return 'desconhecida';
  end if;
  select g.sal into v_sal from public.guardiao g where g.id = 1;
  return left(md5(coalesce(v_sal, '') || ip), 16);
end;
$$;

-- Confere os números depois de cada pedido e reage na hora.
create or replace function public.vigia()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  g public.guardiao;
  n10 integer;
  n60 integer;
  sond integer;
  lim integer;
  hora text := to_char(public.agora_sp(), 'YYYY-MM-DD HH24');
begin
  select * into g from public.guardiao where id = 1;
  select count(*) filter (where e.tipo = 'pedido' and e.em > now() - interval '10 minutes'),
         count(*) filter (where e.tipo = 'pedido'),
         count(*) filter (where e.tipo in ('sondagem', 'dados') and e.em > now() - interval '10 minutes'),
         count(*) filter (where e.tipo = 'limite' and e.em > now() - interval '10 minutes')
    into n10, n60, sond, lim
    from public.eventos e
   where e.em > greatest(now() - interval '1 hour', coalesce(g.contar_desde, '-infinity'::timestamptz));

  -- enxurrada de pedidos: o site passa a mandar as clientes direto para o WhatsApp
  if not g.pausado and (n10 > g.max_10min or n60 > g.max_hora) then
    update public.guardiao
       set pausado = true, pausado_em = now(), pausado_por = 'guardião',
           motivo = 'Muitos pedidos pelo site em pouco tempo'
     where id = 1 and not pausado;
    if found then
      perform public.alerta('enxurrada', 'grave', 'Proteção ligada automaticamente',
        format('Chegaram %s pedidos pelo site em pouco tempo, o que não é normal. Para evitar pedidos falsos, as clientes agora são levadas direto para o seu WhatsApp. Confira os pedidos e, se estiver tudo certo, religue o agendamento pelo site em Segurança.', greatest(n10, n60)),
        null);
    end if;
  end if;

  if sond >= g.max_sondagem then
    perform public.alerta('sondagem', 'aviso', 'Tentativas estranhas no site',
      format('%s tentativas com dados inválidos ou horários que não existem nos últimos 10 minutos. Pode ser alguém testando o site. Nada foi alterado.', sond),
      'sondagem:' || hora);
  end if;
  if lim >= g.max_limite then
    perform public.alerta('limite', 'aviso', 'Alguém tentou marcar muitos horários',
      format('%s tentativas de marcar além do limite nos últimos 10 minutos. Foram todas barradas.', lim),
      'limite:' || hora);
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Histórico completo: também mudança de dia/hora, edição, lembrete e remarcação.
-- E vigia: muitos horários com cliente cancelados de uma vez geram alerta.
-- ---------------------------------------------------------------------
alter table public.historico add column if not exists obs text;
create index if not exists historico_em on public.historico (em desc);

create or replace function public.registra_historico()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_quem text := coalesce(auth.jwt() ->> 'email', 'site');
  v_motivo text := nullif(current_setting('agenda.motivo', true), '');
  v_obs text := v_motivo;
  n integer;
begin
  if tg_op = 'INSERT' then
    insert into public.historico (horario_id, data, hora, de, para, nome, quem, obs)
    values (new.id, new.data, new.hora, null, new.status, new.nome, v_quem, v_motivo);
    return null;
  end if;

  if tg_op = 'DELETE' then
    insert into public.historico (horario_id, data, hora, de, para, nome, quem, obs)
    values (old.id, old.data, old.hora, old.status, 'removido', old.nome, v_quem, v_motivo);
  else
    if v_obs is null then
      if old.data is distinct from new.data or old.hora is distinct from new.hora then
        v_obs := 'mudou de ' || old.data::text || ' ' || old.hora;
      elsif old.lembrete_em is null and new.lembrete_em is not null then
        v_obs := 'lembrete';
      elsif old.status = new.status and old.faltou is distinct from new.faltou then
        v_obs := case when new.faltou then 'faltou' else 'veio' end;
      elsif old.status = new.status
            and (old.nome, old.telefone, old.servico, old.valor) is distinct from (new.nome, new.telefone, new.servico, new.valor) then
        v_obs := 'editado';
      end if;
    end if;
    if old.status is distinct from new.status or v_obs is not null then
      insert into public.historico (horario_id, data, hora, de, para, nome, quem, obs)
      values (new.id, new.data, new.hora, old.status, new.status, coalesce(new.nome, old.nome), v_quem, v_obs);
    end if;
  end if;

  if v_quem <> 'site' and old.status in ('pedido', 'confirmado')
     and (tg_op = 'DELETE' or new.status = 'livre') and coalesce(v_motivo, '') <> 'remarcado' then
    select count(*) into n
      from public.historico h
     where h.quem = v_quem and h.em > now() - interval '10 minutes'
       and h.de in ('pedido', 'confirmado') and h.para in ('livre', 'removido')
       and coalesce(h.obs, '') <> 'remarcado';
    if n >= 6 then
      perform public.alerta('cancelamentos', 'grave', 'Muitos horários com cliente cancelados de uma vez',
        format('%s horários com cliente foram cancelados ou apagados nos últimos 10 minutos (por %s). Se foi você, pode ignorar. Se não foi, troque sua senha agora em Minha conta.', n, v_quem),
        'cancelamentos:' || v_quem || ':' || to_char(public.agora_sp(), 'YYYY-MM-DD HH24'));
    end if;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_historico on public.horarios;
create trigger trg_historico
  after insert or update or delete on public.horarios
  for each row execute function public.registra_historico();

-- ---------------------------------------------------------------------
-- A cliente pede um horário. A checagem e a reserva acontecem numa única
-- instrução, então duas clientes nunca pegam o mesmo horário.
-- Resposta: 'ok' | 'indisponivel' | 'conflito' | 'dados' | 'servico' | 'limite' | 'pausado'
-- ---------------------------------------------------------------------
create or replace function public.pedir_horario(p_id uuid, p_servico text, p_nome text, p_telefone text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  g public.guardiao;
  v_origem text;
  v_tel text;
  v_nome text;
  v_serv text := btrim(coalesce(p_servico, ''));
  v_desde date;
  v_data date;
  v_hora text;
  v_ini timestamp;
  v_fim timestamp;
  ativos integer;
begin
  -- conferência do diagnóstico e do guardião externo: não reserva nem conta nada
  if p_id = '00000000-0000-0000-0000-000000000000' then
    return 'indisponivel';
  end if;

  -- proteção ligada: o site leva a cliente direto para o WhatsApp
  select * into g from public.guardiao where id = 1;
  if g.pausado then
    return 'pausado';
  end if;
  v_origem := public.origem_pedido();

  v_tel := regexp_replace(coalesce(p_telefone, ''), '[^0-9]', '', 'g');
  if v_tel like '55%' and length(v_tel) in (12, 13) then
    v_tel := substr(v_tel, 3);
  end if;
  -- nome sem caracteres invisíveis, de controle ou espaços repetidos
  v_nome := regexp_replace(coalesce(p_nome, ''), '[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]', '', 'g');
  v_nome := left(btrim(regexp_replace(regexp_replace(v_nome, '[[:cntrl:]]', ' ', 'g'), '\s+', ' ', 'g')), 60);

  if length(v_nome) < 2 or v_nome !~ '[[:alpha:]]'
     or v_nome ~* '(https?:|www\.|\.(com|net|org|br|ly|me|io)(\W|$)|@)'
     or length(v_tel) not in (10, 11) or v_tel !~ '^[1-9][1-9]' or v_tel ~ '^(\d)\1+$'
     or length(v_serv) < 2 then
    insert into public.eventos (tipo, origem) values ('dados', v_origem);
    perform public.vigia();
    return 'dados';
  end if;

  -- só serviços que estão no site, e só a partir da data de estreia
  if exists (select 1 from public.servicos) then
    select s.nome, s.desde into v_serv, v_desde
      from public.servicos s
     where s.ativo and lower(s.nome) = lower(v_serv)
     limit 1;
    if not found then
      insert into public.eventos (tipo, origem) values ('dados', v_origem);
      perform public.vigia();
      return 'servico';
    end if;
  end if;

  -- limites: 2 horários ativos por telefone e poucos pedidos por aparelho/rede
  select count(*) into ativos
    from public.horarios h
   where h.telefone = v_tel
     and h.status in ('pedido', 'confirmado')
     and (h.data + h.hora::time) > public.agora_sp();
  if ativos >= 2
     or (v_origem <> 'desconhecida'
         and (select count(*) from public.eventos e
               where e.tipo = 'pedido' and e.origem = v_origem and e.em > now() - interval '1 hour') >= g.max_origem_hora) then
    insert into public.eventos (tipo, origem) values ('limite', v_origem);
    perform public.vigia();
    return 'limite';
  end if;

  -- o procedimento precisa caber sem encostar em outro atendimento do dia
  select h.data, h.hora into v_data, v_hora from public.horarios h where h.id = p_id;
  if found then
    perform pg_advisory_xact_lock(hashtext('agenda:' || v_data::text));
    v_ini := v_data + v_hora::time;
    v_fim := v_ini + make_interval(mins => public.duracao_de(v_serv));
    if exists (select 1 from public.horarios o
                where o.id <> p_id and o.status in ('pedido', 'confirmado')
                  and o.data between v_data - 1 and v_data + 1
                  and (o.data + o.hora::time) < v_fim
                  and (o.data + o.hora::time) + make_interval(mins => public.duracao_de(o.servico)) > v_ini) then
      return 'conflito';
    end if;
  end if;

  update public.horarios h
     set status = 'pedido',
         servico = left(v_serv, 40),
         nome = v_nome,
         telefone = v_tel,
         pedido_em = now()
   where h.id = p_id
     and h.status = 'livre'
     and (h.data + h.hora::time) > public.agora_sp() + public.antecedencia()
     and (v_desde is null or h.data >= v_desde)
  returning h.data, h.hora into v_data, v_hora;

  if found then
    insert into public.eventos (tipo, origem) values ('pedido', v_origem);
    perform public.vigia();
    -- avisa a Amanda no celular (sem o nome da cliente)
    perform public.notificar('Novo pedido de horário',
      split_part(v_nome, ' ', 1) || ' pediu ' || public.quando_texto(v_data, v_hora) || ' · ' || v_serv || '. Abra o painel para confirmar.', 4, 'calendar');
    return 'ok';
  end if;
  if not exists (select 1 from public.horarios h where h.id = p_id) then
    insert into public.eventos (tipo, origem) values ('sondagem', v_origem);
    perform public.vigia();
  end if;
  return 'indisponivel';
end;
$$;

-- ---------------------------------------------------------------------
-- Remarcar: leva a cliente de um horário para outro livre, numa operação só.
-- Resposta: 'ok' | 'indisponivel' (destino ocupado ou passado) | 'origem' (nada para mover) | 'sem_acesso'
-- ---------------------------------------------------------------------
create or replace function public.remarcar(p_de uuid, p_para uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  o public.horarios;
  d public.horarios;
begin
  if not public.sou_admin() then
    perform public.alerta('intruso', 'grave', 'Uma conta sem permissão tentou mexer na agenda',
      'Conta: ' || coalesce(auth.jwt() ->> 'email', 'sem e-mail') || '. Nada foi alterado.',
      'intruso:' || coalesce(auth.jwt() ->> 'email', '') || ':' || to_char(public.agora_sp(), 'YYYY-MM-DD'));
    return 'sem_acesso';
  end if;
  if p_de = p_para then
    return 'indisponivel';
  end if;

  -- trava as duas linhas sempre na mesma ordem (evita bloqueio cruzado)
  perform 1 from public.horarios h where h.id in (p_de, p_para) order by h.id for update;
  select * into o from public.horarios h where h.id = p_de;
  select * into d from public.horarios h where h.id = p_para;

  if o.id is null or o.status = 'livre' then
    return 'origem';
  end if;
  if d.id is null or d.status <> 'livre' or (d.data + d.hora::time) <= public.agora_sp() then
    return 'indisponivel';
  end if;

  perform set_config('agenda.motivo', 'remarcado', true);
  update public.horarios h
     set status = o.status, servico = o.servico, nome = o.nome, telefone = o.telefone,
         pedido_em = coalesce(o.pedido_em, now()), lembrete_em = null, valor = o.valor
   where h.id = p_para;
  update public.horarios h
     set status = 'livre', servico = null, nome = null, telefone = null, pedido_em = null, lembrete_em = null
   where h.id = p_de;
  perform set_config('agenda.motivo', '', true);
  return 'ok';
end;
$$;

-- ---------------------------------------------------------------------
-- Painel: situação do guardião, ligar/desligar a proteção, marcar alertas como vistos
-- ---------------------------------------------------------------------
create or replace function public.situacao_guardiao()
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  g public.guardiao;
  v_atual uuid;
  v_havia boolean;
  v_aparelhos json;
  s record;
begin
  if not public.sou_admin() then
    perform public.alerta('intruso', 'grave', 'Uma conta sem permissão tentou abrir o painel',
      'Conta: ' || coalesce(auth.jwt() ->> 'email', 'sem e-mail') || '.',
      'intruso:' || coalesce(auth.jwt() ->> 'email', '') || ':' || to_char(public.agora_sp(), 'YYYY-MM-DD'));
    return null;
  end if;

  delete from public.eventos where em < now() - interval '7 days';

  -- aparelhos conectados (sessões de login); se o Supabase não permitir ler, segue sem a lista
  begin
    v_atual := nullif(auth.jwt() ->> 'session_id', '')::uuid;
    select exists (select 1 from public.aparelhos_vistos) into v_havia;
    for s in
      select x.id, x.user_agent from auth.sessions x
       where x.user_id = auth.uid()
         and not exists (select 1 from public.aparelhos_vistos v where v.session_id = x.id)
    loop
      insert into public.aparelhos_vistos (session_id) values (s.id) on conflict do nothing;
      if v_havia then
        perform public.alerta('aparelho', 'aviso', 'Novo acesso ao painel',
          coalesce(nullif(s.user_agent, ''), 'Aparelho não identificado'), 'aparelho:' || s.id::text);
      end if;
    end loop;
    select coalesce(json_agg(json_build_object(
             'id', x.id, 'desde', x.created_at, 'uso', coalesce(x.updated_at, x.created_at),
             'aparelho', x.user_agent, 'atual', x.id = v_atual)
             order by coalesce(x.updated_at, x.created_at) desc), '[]'::json)
      into v_aparelhos
      from auth.sessions x
     where x.user_id = auth.uid();
  exception when others then
    v_aparelhos := null;
  end;

  select * into g from public.guardiao where id = 1;
  return json_build_object(
    'pausado', g.pausado,
    'pausado_em', g.pausado_em,
    'pausado_por', g.pausado_por,
    'motivo', g.motivo,
    'nao_vistos', (select count(*) from public.alertas a where a.visto_em is null),
    'graves', (select count(*) from public.alertas a where a.visto_em is null and a.nivel = 'grave'),
    'alertas', (select coalesce(json_agg(t order by t.em desc), '[]'::json)
                  from (select a.id, a.em, a.tipo, a.nivel, a.titulo, a.detalhe, a.visto_em
                          from public.alertas a order by a.em desc limit 30) t),
    'aparelhos', v_aparelhos,
    'ntfy', case when public.notificacoes_disponiveis() then g.ntfy_topico end,
    'resumo', public.resumo_ligado());
end;
$$;

create or replace function public.definir_protecao(p_pausar boolean)
returns json
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.sou_admin() then
    return public.situacao_guardiao();
  end if;
  update public.guardiao
     set pausado = p_pausar,
         pausado_em = case when p_pausar then now() end,
         pausado_por = case when p_pausar then coalesce(auth.jwt() ->> 'email', 'painel') end,
         motivo = case when p_pausar then 'Ligada pelo painel' end,
         -- ao religar, a contagem recomeça do zero
         contar_desde = case when p_pausar then contar_desde else now() end
   where id = 1;
  return public.situacao_guardiao();
end;
$$;

create or replace function public.marcar_alertas_vistos()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  if not public.sou_admin() then
    return 0;
  end if;
  update public.alertas set visto_em = now() where visto_em is null;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- Para o guardião externo e o diagnóstico: só números, nada de dados de clientes.
drop function if exists public.guardiao_publico();
create or replace function public.guardiao_publico()
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return json_build_object(
    'versao', 4,
    'notificacoes', public.notificacoes_disponiveis(),
    'resumo', public.resumo_ligado(),
    'pausado', coalesce((select g.pausado from public.guardiao g where g.id = 1), false),
    'graves', (select count(*) from public.alertas a where a.visto_em is null and a.nivel = 'grave'));
end;
$$;

-- ---------------------------------------------------------------------
-- Notificações no celular da Amanda (app ntfy, grátis).
-- O código secreto do canal fica só aqui no banco; ela assina pelo painel.
-- As mensagens não levam nome nem telefone de cliente.
-- ---------------------------------------------------------------------
do $$
begin
  create extension if not exists pg_net;
exception when others then
  raise notice 'pg_net indisponível: as notificações ficam desligadas';
end $$;

alter table public.guardiao add column if not exists ntfy_topico text not null
  default ('amanda-' || substr(md5(random()::text || clock_timestamp()::text), 1, 20));
alter table public.guardiao add column if not exists ntfy_ligado boolean not null default true;
alter table public.guardiao add column if not exists painel_url text not null
  default 'https://amandarochabemestar.com.br/admin/';
-- o site mudou para o domínio próprio: as notificações passam a abrir o painel no endereço novo
update public.guardiao set painel_url = 'https://amandarochabemestar.com.br/admin/'
  where painel_url = 'https://kevinlaet.github.io/AMANDA-ROCHA-AT/admin/';

create or replace function public.notificacoes_disponiveis()
returns boolean
language sql
stable
set search_path = ''
as $$ select to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is not null $$;

-- Envia a notificação sem travar nada: se der erro, o resto continua normalmente.
create or replace function public.notificar(p_titulo text, p_texto text, p_prioridade integer, p_tag text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  g public.guardiao;
begin
  select * into g from public.guardiao where id = 1;
  if g.ntfy_topico is null or not g.ntfy_ligado or not public.notificacoes_disponiveis() then
    return false;
  end if;
  begin
    execute 'select net.http_post(url := $1, body := $2, params := ''{}''::jsonb, headers := ''{"Content-Type": "application/json"}''::jsonb, timeout_milliseconds := 5000)'
      using 'https://ntfy.sh/', jsonb_build_object('topic', g.ntfy_topico, 'title', p_titulo, 'message', p_texto,
                                                   'priority', p_prioridade, 'tags', jsonb_build_array(p_tag), 'click', g.painel_url);
    return true;
  exception when others then
    return false;
  end;
end;
$$;

-- Alertas graves e acessos novos ao painel viram notificação na hora.
create or replace function public.notifica_alerta()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.nivel = 'grave' or new.tipo = 'aparelho' then
    perform public.notificar(new.titulo,
      case when new.tipo = 'aparelho' then 'Um aparelho novo entrou no seu painel. Se não foi você, abra o painel em Mais › Segurança.'
           else 'Abra o painel em Mais › Segurança para ver o que aconteceu.' end,
      case when new.nivel = 'grave' then 5 else 4 end,
      case when new.nivel = 'grave' then 'warning' else 'lock' end);
  end if;
  return null;
end;
$$;

drop trigger if exists trg_notifica_alerta on public.alertas;
create trigger trg_notifica_alerta
  after insert on public.alertas
  for each row execute function public.notifica_alerta();

-- Hora curta: "15h", "13h30"
create or replace function public.hora_texto(p_hora text)
returns text
language sql
immutable
set search_path = ''
as $$
  select split_part(p_hora, ':', 1)::int::text || 'h' || coalesce(nullif(split_part(p_hora, ':', 2), '00'), '')
$$;

-- Texto curto do dia e hora: "sábado, 14/11 às 15h"
create or replace function public.quando_texto(p_data date, p_hora text)
returns text
language sql
immutable
set search_path = ''
as $$
  select (array['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'])[extract(dow from p_data)::int + 1]
         || ', ' || to_char(p_data, 'DD/MM') || ' às ' || public.hora_texto(p_hora)
$$;

-- Bom dia: "Você tem 2 agendamentos para hoje:" e uma linha por cliente ("• 13h Maria · Auriculoterapia").
-- Só manda se houver agendamento no dia. Resposta: 'enviado' | 'vazio' | 'falhou'
create or replace function public.resumo_do_dia()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hoje date := public.agora_sp()::date;
  v_lista text;
  n integer;
begin
  select count(*),
         string_agg('• ' || public.hora_texto(h.hora) || ' '
                    || case when h.nome = 'Marcado por fora' then 'marcado por fora' else split_part(btrim(h.nome), ' ', 1) end
                    || case when h.servico is null or h.servico in ('Combinado por fora', 'Manual') then '' else ' · ' || h.servico end
                    || case when h.status = 'pedido' then ' (falta confirmar)' else '' end,
                    chr(10) order by h.hora)
    into n, v_lista
    from public.horarios h
   where h.data = v_hoje and h.status in ('confirmado', 'pedido');
  if coalesce(n, 0) = 0 then
    return 'vazio';
  end if;
  if public.notificar('Bom dia! Sua agenda de hoje',
       'Você tem ' || n || case when n = 1 then ' agendamento' else ' agendamentos' end || ' para hoje:' || chr(10) || v_lista,
       3, 'sunny') then
    return 'enviado';
  end if;
  return 'falhou';
end;
$$;

-- Todo dia às 6h de Brasília (9h no relógio do servidor, que usa UTC)
do $$
begin
  begin
    create extension if not exists pg_cron with schema pg_catalog;
  exception when others then
    begin
      create extension if not exists pg_cron;
    exception when others then
      raise notice 'pg_cron indisponível: o resumo das 6h fica desligado';
    end;
  end;
  if to_regprocedure('cron.schedule(text,text,text)') is not null then
    execute $cmd$select cron.schedule('amanda-resumo-do-dia', '0 9 * * *', 'select public.resumo_do_dia()')$cmd$;
  end if;
exception when others then
  raise notice 'não consegui agendar o resumo das 6h: %', sqlerrm;
end $$;

create or replace function public.resumo_ligado()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r boolean := false;
begin
  if to_regclass('cron.job') is null then
    return false;
  end if;
  execute 'select exists (select 1 from cron.job where jobname = $1)' into r using 'amanda-resumo-do-dia';
  return coalesce(r, false);
exception when others then
  return false;
end;
$$;

-- Botão "Enviar o resumo de hoje agora" do painel
create or replace function public.enviar_resumo_agora()
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.sou_admin() then
    return 'sem_acesso';
  end if;
  return public.resumo_do_dia();
end;
$$;

-- Botão "Enviar teste" do painel
create or replace function public.testar_notificacao()
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.sou_admin() then
    return false;
  end if;
  return public.notificar('Notificações ligadas', 'Pronto! Os avisos da sua agenda vão chegar aqui.', 3, 'white_check_mark');
end;
$$;

-- ---------------------------------------------------------------------
-- Clientes: a ficha de cada cliente é montada a partir da agenda;
-- a Amanda só guarda anotações (alergias, preferências, observações).
-- ---------------------------------------------------------------------
create table if not exists public.clientes (
  chave text primary key check (length(chave) between 2 and 80),  -- telefone, ou "nome:..." para quem não tem telefone
  obs text check (length(obs) <= 500),
  atualizado_em timestamptz not null default now()
);
alter table public.clientes enable row level security;
revoke all on public.clientes from anon, authenticated;

create or replace function public.clientes_resumo()
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.sou_admin() then
    return null;
  end if;
  return (
    select coalesce(json_agg(t order by t.recente desc), '[]'::json)
      from (
        select k.chave,
               (array_agg(h.nome order by h.data desc, h.hora desc))[1] as nome,
               max(h.telefone) as telefone,
               count(*) filter (where h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= public.agora_sp()) as atendimentos,
               max(h.data) filter (where h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= public.agora_sp()) as ultima,
               min(h.data + h.hora::time) filter (where (h.data + h.hora::time) > public.agora_sp()) as proxima,
               array_agg(distinct h.servico) filter (where h.servico is not null and h.servico not in ('Combinado por fora', 'Manual')) as servicos,
               (array_agg(h.servico order by h.data desc, h.hora desc) filter (where h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= public.agora_sp()))[1] as ultimo_servico,
               count(*) filter (where h.faltou) as faltas,
               min(h.data) as desde,
               max(h.data) as recente,
               c.obs
          from public.horarios h
          cross join lateral (select coalesce(h.telefone, 'nome:' || lower(btrim(h.nome))) as chave) k
          left join public.clientes c on c.chave = k.chave
         where h.status in ('pedido', 'confirmado') and h.nome is not null and h.nome <> 'Marcado por fora'
         group by k.chave, c.obs
      ) t
  );
end;
$$;

create or replace function public.salvar_cliente(p_chave text, p_obs text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.sou_admin() then
    return false;
  end if;
  insert into public.clientes (chave, obs, atualizado_em)
  values (left(btrim(p_chave), 80), nullif(left(btrim(coalesce(p_obs, '')), 500), ''), now())
  on conflict (chave) do update set obs = excluded.obs, atualizado_em = now();
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- Seus números: atendimentos e faturamento, só para a Amanda
-- ---------------------------------------------------------------------
create table if not exists public.painel_config (
  id boolean primary key default true check (id),
  meta_mensal numeric(9,2) check (meta_mensal is null or meta_mensal between 1 and 9999999)
);
alter table public.painel_config enable row level security;
revoke all on public.painel_config from anon, authenticated;
insert into public.painel_config (id) values (true) on conflict (id) do nothing;

-- Atendimento = horário confirmado que já começou e em que a cliente veio.
-- Valor = o que ficou no horário; sem valor, o preço atual do serviço.
create or replace function public.meus_numeros()
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_agora timestamp := public.agora_sp();
  v_mes date := date_trunc('month', public.agora_sp())::date;
  v_ant date := (date_trunc('month', public.agora_sp()) - interval '1 month')::date;
  v_prox date := (date_trunc('month', public.agora_sp()) + interval '1 month')::date;
begin
  if not public.sou_admin() then
    return null;
  end if;
  return (
    with a as (
      select h.data, h.servico, h.nome, h.telefone, h.faltou,
             coalesce(h.valor, (select s.preco from public.servicos s
                                 where lower(s.nome) = lower(btrim(coalesce(h.servico, ''))) limit 1)) as valor,
             (h.data + h.hora::time) <= v_agora as feito
        from public.horarios h
       where h.status = 'confirmado'
    ),
    f as (select * from a where feito and not faltou)
    select json_build_object(
      'hoje', v_agora::date,
      'mes', (select json_build_object('atendimentos', count(*), 'faturamento', coalesce(sum(valor), 0),
                                       'sem_valor', count(*) filter (where valor is null))
                from f where data >= v_mes),
      'marcados', (select json_build_object('atendimentos', count(*), 'faturamento', coalesce(sum(valor), 0))
                     from a where not feito and data < v_prox),
      'anterior', (select json_build_object('atendimentos', count(*), 'faturamento', coalesce(sum(valor), 0))
                     from f where data >= v_ant and data < v_mes),
      'meses', (select json_agg(json_build_object('mes', m.mes, 'atendimentos', coalesce(x.n, 0), 'faturamento', coalesce(x.v, 0)) order by m.mes)
                  from (select g::date as mes from generate_series(v_mes - interval '5 months', v_mes::timestamp, interval '1 month') g) m
                  left join (select date_trunc('month', data)::date as mes, count(*) as n, sum(valor) as v from f group by 1) x on x.mes = m.mes),
      'servicos', (select coalesce(json_agg(json_build_object('servico', t.servico, 'atendimentos', t.n, 'faturamento', t.v) order by t.n desc, t.servico), '[]'::json)
                     from (select coalesce(servico, 'Combinado por fora') as servico, count(*) as n, coalesce(sum(valor), 0) as v
                             from f where data >= v_mes group by 1) t),
      'total', (select json_build_object('atendimentos', count(*), 'faturamento', coalesce(sum(valor), 0),
                                         'clientes', count(distinct coalesce(telefone, 'nome:' || lower(btrim(nome)))) filter (where nome <> 'Marcado por fora'),
                                         'desde', min(data))
                  from f),
      'faltas', (select count(*) from a where faltou),
      'meta', (select c.meta_mensal from public.painel_config c where c.id)
    )
  );
end;
$$;

-- Meta do mês (vazia tira a meta)
create or replace function public.definir_meta(p_valor numeric)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.sou_admin() then
    return false;
  end if;
  if p_valor is not null and (p_valor < 1 or p_valor > 9999999) then
    return false;
  end if;
  insert into public.painel_config (id, meta_mensal) values (true, round(p_valor, 2))
  on conflict (id) do update set meta_mensal = excluded.meta_mensal;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- Várias profissionais numa agenda só (Studio La Rocha)
-- Sócias (Amanda e Sandra) veem e mexem em tudo; parceiras só no que é delas.
-- Tudo o que já existia fica sendo da Amanda.
-- ---------------------------------------------------------------------
create table if not exists public.profissionais (
  id text primary key check (id ~ '^[a-z0-9-]{2,30}$'),
  nome text not null check (length(btrim(nome)) between 2 and 40),
  email text unique check (email is null or (email = lower(email) and position('@' in email) > 1)),
  papel text not null default 'parceira' check (papel in ('socia', 'parceira')),
  ativo boolean not null default true,
  ordem integer not null default 0,
  ntfy_topico text,
  painel_url text,
  meta_mensal numeric(9,2) check (meta_mensal is null or meta_mensal between 1 and 9999999)
);
alter table public.profissionais enable row level security;
revoke all on public.profissionais from anon;
grant select, insert, update on public.profissionais to authenticated;

-- A Amanda entra com o e-mail que já administrava a agenda; notificações e meta continuam as dela.
insert into public.profissionais (id, nome, email, papel, ordem, ntfy_topico, painel_url, meta_mensal)
select 'amanda', 'Amanda Rocha', (select min(a.email) from public.admins a), 'socia', 1,
       (select g.ntfy_topico from public.guardiao g where g.id = 1),
       (select g.painel_url from public.guardiao g where g.id = 1),
       (select c.meta_mensal from public.painel_config c where c.id)
on conflict (id) do nothing;
-- A Sandra entra sem e-mail: uma sócia preenche no painel (Mais › Profissionais) e ela já pode entrar.
insert into public.profissionais (id, nome, papel, ordem, ntfy_topico, painel_url)
values ('sandra', 'Sandra', 'socia', 2, 'salao-' || substr(md5(random()::text || clock_timestamp()::text), 1, 20),
        'https://studiolarocha.com.br/painel/')
on conflict (id) do nothing;

-- O que é dividido no salão: um atendimento que usa a maca trava a maca para todas.
create table if not exists public.recursos (
  id text primary key check (id ~ '^[a-z0-9-]{2,30}$'),
  nome text not null
);
alter table public.recursos enable row level security;
revoke all on public.recursos from anon;
grant select on public.recursos to authenticated;
insert into public.recursos (id, nome) values
  ('maca', 'Maca'), ('cadeira-1', 'Cadeira 1'), ('cadeira-2', 'Cadeira 2'), ('mesa-unhas', 'Mesa de unhas')
on conflict (id) do nothing;

alter table public.horarios add column if not exists profissional text not null default 'amanda' references public.profissionais (id);
alter table public.servicos add column if not exists profissional text not null default 'amanda' references public.profissionais (id);
alter table public.servicos add column if not exists recurso text references public.recursos (id);
alter table public.historico add column if not exists profissional text;
update public.historico set profissional = 'amanda' where profissional is null;
create index if not exists horarios_prof_data on public.horarios (profissional, data);

-- O mesmo dia e hora podem existir para profissionais diferentes.
do $$
begin
  if exists (select 1 from pg_constraint where conname = 'horarios_data_hora_key') then
    alter table public.horarios drop constraint horarios_data_hora_key;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'horarios_prof_data_hora_key') then
    alter table public.horarios add constraint horarios_prof_data_hora_key unique (profissional, data, hora);
  end if;
end $$;

-- Sócia: está em admins (o e-mail antigo da Amanda) ou é profissional sócia ativa.
create or replace function public.sou_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.admins a where a.email = lower(coalesce(auth.jwt() ->> 'email', '')))
      or exists (select 1 from public.profissionais p
                  where p.ativo and p.papel = 'socia' and p.email = lower(coalesce(auth.jwt() ->> 'email', '')))
$$;

-- A profissional de quem está logada (nula para quem não é profissional).
create or replace function public.minha_profissional()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select p.id from public.profissionais p where p.ativo and p.email = lower(coalesce(auth.jwt() ->> 'email', ''))),
    (select 'amanda' from public.admins a where a.email = lower(coalesce(auth.jwt() ->> 'email', ''))
       and exists (select 1 from public.profissionais p where p.id = 'amanda' and p.ativo)))
$$;

-- Pode ver e mexer na agenda dessa profissional?
create or replace function public.posso(p_prof text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.sou_admin() or (p_prof is not null and p_prof = public.minha_profissional())
$$;

-- Aniversário (só dia e mês, 'MM-DD') para a saudação do painel. Fica no banco, nunca no código público:
-- update public.profissionais set aniversario = 'MM-DD' where id = '…';
alter table public.profissionais add column if not exists aniversario text
  check (aniversario is null or aniversario ~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$');

-- Quem está no painel: { profissional, nome, socia, aniversario }. Nulo se não tem acesso.
create or replace function public.quem_sou()
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_prof text := public.minha_profissional();
  v_socia boolean := public.sou_admin();
begin
  if v_prof is null and not v_socia then
    return null;
  end if;
  return json_build_object('profissional', v_prof,
                           'nome', (select p.nome from public.profissionais p where p.id = v_prof),
                           'socia', v_socia,
                           'aniversario', (select p.aniversario from public.profissionais p where p.id = v_prof));
end;
$$;

-- Profissionais que aparecem no site (sem e-mail nem código de notificação).
create or replace function public.profissionais_publicas()
returns table (id text, nome text, papel text)
language sql
stable
security definer
set search_path = ''
as $$
  select p.id, p.nome, p.papel from public.profissionais p where p.ativo order by p.ordem, p.nome
$$;

drop policy if exists "socias_veem" on public.profissionais;
create policy "socias_veem" on public.profissionais
  for select to authenticated
  using (public.sou_admin() or id = public.minha_profissional());
drop policy if exists "socias_cadastram" on public.profissionais;
create policy "socias_cadastram" on public.profissionais
  for insert to authenticated
  with check (public.sou_admin());
drop policy if exists "socias_editam" on public.profissionais;
create policy "socias_editam" on public.profissionais
  for update to authenticated
  using (public.sou_admin())
  with check (public.sou_admin());

drop policy if exists "todos_leem_recursos" on public.recursos;
create policy "todos_leem_recursos" on public.recursos
  for select to authenticated
  using (true);

-- Cada profissional só enxerga e altera a própria agenda; as sócias, todas.
drop policy if exists "admin_total" on public.horarios;
drop policy if exists "acesso_profissional" on public.horarios;
create policy "acesso_profissional" on public.horarios
  for all to authenticated
  using (public.posso(profissional))
  with check (public.posso(profissional));

drop policy if exists "admin_servicos" on public.servicos;
drop policy if exists "servicos_profissional" on public.servicos;
create policy "servicos_profissional" on public.servicos
  for all to authenticated
  using (public.posso(profissional))
  with check (public.posso(profissional));

drop policy if exists "admin_le" on public.historico;
drop policy if exists "historico_profissional" on public.historico;
create policy "historico_profissional" on public.historico
  for select to authenticated
  using (public.posso(profissional));

-- Duração e recurso do serviço de uma profissional (desconhecido ou "combinado por fora": 1 hora, sem recurso).
create or replace function public.duracao_de(p_prof text, p_servico text)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select s.duracao from public.servicos s
                    where s.profissional = p_prof and lower(s.nome) = lower(btrim(coalesce(p_servico, ''))) limit 1), 60)
$$;

create or replace function public.recurso_de(p_prof text, p_servico text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select s.recurso from public.servicos s
   where s.profissional = p_prof and lower(s.nome) = lower(btrim(coalesce(p_servico, ''))) limit 1
$$;

-- A maca (ou outro recurso) não pode ser usada por duas profissionais ao mesmo tempo.
-- Vale para tudo: site, painel e remarcar. A mesma profissional decide sozinha (o painel avisa).
create or replace function public.checa_recurso()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rec text := public.recurso_de(new.profissional, new.servico);
  v_ini timestamp := new.data + new.hora::time;
  v_fim timestamp := new.data + new.hora::time + make_interval(mins => public.duracao_de(new.profissional, new.servico));
begin
  if v_rec is null then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtext('agenda:' || new.data::text));
  if exists (select 1 from public.horarios o
              where o.id <> new.id and o.profissional <> new.profissional
                and o.status in ('pedido', 'confirmado')
                and o.data between new.data - 1 and new.data + 1
                and public.recurso_de(o.profissional, o.servico) = v_rec
                and (o.data + o.hora::time) < v_fim
                and (o.data + o.hora::time) + make_interval(mins => public.duracao_de(o.profissional, o.servico)) > v_ini) then
    raise exception 'recurso_ocupado' using errcode = 'P0001',
      detail = (select r.nome from public.recursos r where r.id = v_rec);
  end if;
  return new;
end;
$$;

drop trigger if exists trg_checa_recurso on public.horarios;
create trigger trg_checa_recurso
  before insert or update on public.horarios
  for each row when (new.status <> 'livre')
  execute function public.checa_recurso();

-- Notificação para uma profissional (cada uma assina o próprio código no app ntfy).
create or replace function public.notificar_profissional(p_prof text, p_titulo text, p_texto text, p_prioridade integer, p_tag text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.profissionais;
  g public.guardiao;
begin
  select * into p from public.profissionais x where x.id = p_prof;
  select * into g from public.guardiao where id = 1;
  if p.ntfy_topico is null or not g.ntfy_ligado or not public.notificacoes_disponiveis() then
    return false;
  end if;
  begin
    execute 'select net.http_post(url := $1, body := $2, params := ''{}''::jsonb, headers := ''{"Content-Type": "application/json"}''::jsonb, timeout_milliseconds := 5000)'
      using 'https://ntfy.sh/', jsonb_build_object('topic', p.ntfy_topico, 'title', p_titulo, 'message', p_texto,
                                                   'priority', p_prioridade, 'tags', jsonb_build_array(p_tag),
                                                   'click', coalesce(p.painel_url, g.painel_url));
    return true;
  exception when others then
    return false;
  end;
end;
$$;

-- A versão antiga (sem profissional) passa a valer para a Amanda.
create or replace function public.duracao_de(p_servico text)
returns integer
language sql
stable
security definer
set search_path = ''
as $$ select public.duracao_de('amanda', p_servico) $$;

-- Valor do atendimento: o preço do serviço da própria profissional.
create or replace function public.ajusta_atendimento()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'livre' then
    new.valor := null;
    new.faltou := false;
    return new;
  end if;
  if tg_op = 'UPDATE' and old.status <> 'livre' and new.servico is distinct from old.servico
     and new.valor is not distinct from old.valor then
    new.valor := null;
  end if;
  if new.valor is null then
    new.valor := (select s.preco from public.servicos s
                   where s.profissional = new.profissional and lower(s.nome) = lower(btrim(coalesce(new.servico, ''))) limit 1);
  end if;
  if new.faltou and (new.status <> 'confirmado' or (new.data + new.hora::time) > public.agora_sp()) then
    new.faltou := false;
  end if;
  return new;
end;
$$;

-- O que o site vê. Sem profissional: a agenda de todas (página do salão).
-- Com profissional: só a dela (site da Amanda). Nunca nomes ou telefones.
drop function if exists public.agenda_publica();
create or replace function public.agenda_publica(p_profissional text default null)
returns table (id uuid, data date, hora text, status text, ate timestamp, profissional text, recurso text)
language sql
stable
security definer
set search_path = ''
as $$
  select h.id, h.data, h.hora,
         case when h.status = 'livre' then 'livre'
              when (h.data + h.hora::time) <= public.agora_sp() + public.antecedencia() then 'bloqueio'
              else 'ocupado' end,
         case when h.status = 'livre' then null
              else h.data + h.hora::time + make_interval(mins => public.duracao_de(h.profissional, h.servico)) end,
         h.profissional,
         case when h.status = 'livre' then null else public.recurso_de(h.profissional, h.servico) end
    from public.horarios h
    join public.profissionais p on p.id = h.profissional and p.ativo
   where (p_profissional is null or h.profissional = p_profissional)
     and ((h.data + h.hora::time) > public.agora_sp() + public.antecedencia()
          or (h.status <> 'livre' and h.data + h.hora::time + make_interval(mins => public.duracao_de(h.profissional, h.servico)) > public.agora_sp()))
   order by h.data, h.hora, h.profissional
$$;

drop function if exists public.servicos_publicos();
create or replace function public.servicos_publicos(p_profissional text default null)
returns table (id text, nome text, detalhe text, novidade boolean, desde date, duracao integer,
               preco numeric, preco_antes numeric, preco_obs text, descricao text, beneficios text[],
               profissional text, recurso text)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, s.nome, s.detalhe, s.novidade, s.desde, s.duracao,
         s.preco, s.preco_antes, s.preco_obs, s.descricao, s.beneficios, s.profissional, s.recurso
    from public.servicos s
    join public.profissionais p on p.id = s.profissional and p.ativo
   where s.ativo and (p_profissional is null or s.profissional = p_profissional)
   order by p.ordem, s.ordem, s.nome
$$;

-- A cliente pede um horário (o horário já diz de qual profissional é).
-- Resposta: 'ok' | 'indisponivel' | 'conflito' | 'dados' | 'servico' | 'limite' | 'pausado'
create or replace function public.pedir_horario(p_id uuid, p_servico text, p_nome text, p_telefone text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  g public.guardiao;
  v_origem text;
  v_tel text;
  v_nome text;
  v_serv text := btrim(coalesce(p_servico, ''));
  v_desde date;
  v_prof text;
  v_data date;
  v_hora text;
  v_ini timestamp;
  v_fim timestamp;
  ativos integer;
begin
  -- conferência do diagnóstico e do guardião externo: não reserva nem conta nada
  if p_id = '00000000-0000-0000-0000-000000000000' then
    return 'indisponivel';
  end if;

  -- proteção ligada: o site leva a cliente direto para o WhatsApp
  select * into g from public.guardiao where id = 1;
  if g.pausado then
    return 'pausado';
  end if;
  v_origem := public.origem_pedido();

  v_tel := regexp_replace(coalesce(p_telefone, ''), '[^0-9]', '', 'g');
  if v_tel like '55%' and length(v_tel) in (12, 13) then
    v_tel := substr(v_tel, 3);
  end if;
  -- nome sem caracteres invisíveis, de controle ou espaços repetidos
  v_nome := regexp_replace(coalesce(p_nome, ''), '[​-‏‪-‮⁠-⁩﻿]', '', 'g');
  v_nome := left(btrim(regexp_replace(regexp_replace(v_nome, '[[:cntrl:]]', ' ', 'g'), '\s+', ' ', 'g')), 60);

  if length(v_nome) < 2 or v_nome !~ '[[:alpha:]]'
     or v_nome ~* '(https?:|www\.|\.(com|net|org|br|ly|me|io)(\W|$)|@)'
     or length(v_tel) not in (10, 11) or v_tel !~ '^[1-9][1-9]' or v_tel ~ '^(\d)\1+$'
     or length(v_serv) < 2 then
    insert into public.eventos (tipo, origem) values ('dados', v_origem);
    perform public.vigia();
    return 'dados';
  end if;

  select h.profissional into v_prof from public.horarios h where h.id = p_id;

  -- só serviços que estão no site, da profissional do horário, e só a partir da data de estreia
  if v_prof is not null and exists (select 1 from public.servicos s where s.profissional = v_prof) then
    select s.nome, s.desde into v_serv, v_desde
      from public.servicos s
     where s.ativo and s.profissional = v_prof and lower(s.nome) = lower(v_serv)
     limit 1;
    if not found then
      insert into public.eventos (tipo, origem) values ('dados', v_origem);
      perform public.vigia();
      return 'servico';
    end if;
  end if;

  -- limites: 2 horários ativos por telefone e poucos pedidos por aparelho/rede
  select count(*) into ativos
    from public.horarios h
   where h.telefone = v_tel
     and h.status in ('pedido', 'confirmado')
     and (h.data + h.hora::time) > public.agora_sp();
  if ativos >= 2
     or (v_origem <> 'desconhecida'
         and (select count(*) from public.eventos e
               where e.tipo = 'pedido' and e.origem = v_origem and e.em > now() - interval '1 hour') >= g.max_origem_hora) then
    insert into public.eventos (tipo, origem) values ('limite', v_origem);
    perform public.vigia();
    return 'limite';
  end if;

  -- o procedimento precisa caber sem encostar em outro atendimento dela,
  -- nem usar a maca (ou outro recurso) que outra profissional está usando
  select h.data, h.hora into v_data, v_hora from public.horarios h where h.id = p_id;
  if found then
    perform pg_advisory_xact_lock(hashtext('agenda:' || v_data::text));
    v_ini := v_data + v_hora::time;
    v_fim := v_ini + make_interval(mins => public.duracao_de(v_prof, v_serv));
    if exists (select 1 from public.horarios o
                where o.id <> p_id and o.status in ('pedido', 'confirmado')
                  and o.data between v_data - 1 and v_data + 1
                  and (o.profissional = v_prof
                       or (public.recurso_de(v_prof, v_serv) is not null
                           and public.recurso_de(o.profissional, o.servico) = public.recurso_de(v_prof, v_serv)))
                  and (o.data + o.hora::time) < v_fim
                  and (o.data + o.hora::time) + make_interval(mins => public.duracao_de(o.profissional, o.servico)) > v_ini) then
      return 'conflito';
    end if;
  end if;

  update public.horarios h
     set status = 'pedido',
         servico = left(v_serv, 40),
         nome = v_nome,
         telefone = v_tel,
         pedido_em = now()
   where h.id = p_id
     and h.status = 'livre'
     and (h.data + h.hora::time) > public.agora_sp() + public.antecedencia()
     and (v_desde is null or h.data >= v_desde)
  returning h.data, h.hora into v_data, v_hora;

  if found then
    insert into public.eventos (tipo, origem) values ('pedido', v_origem);
    perform public.vigia();
    -- avisa a profissional do horário no celular (sem o nome completo da cliente)
    perform public.notificar_profissional(v_prof, 'Novo pedido de horário',
      split_part(v_nome, ' ', 1) || ' pediu ' || public.quando_texto(v_data, v_hora) || ' · ' || v_serv || '. Abra o painel para confirmar.', 4, 'calendar');
    return 'ok';
  end if;
  if not exists (select 1 from public.horarios h where h.id = p_id) then
    insert into public.eventos (tipo, origem) values ('sondagem', v_origem);
    perform public.vigia();
  end if;
  return 'indisponivel';
end;
$$;

-- Remarcar: só dentro da agenda da mesma profissional, e só para quem pode mexer nela.
-- Resposta: 'ok' | 'indisponivel' | 'origem' | 'sem_acesso'
create or replace function public.remarcar(p_de uuid, p_para uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  o public.horarios;
  d public.horarios;
begin
  if public.quem_sou() is null then
    perform public.alerta('intruso', 'grave', 'Uma conta sem permissão tentou mexer na agenda',
      'Conta: ' || coalesce(auth.jwt() ->> 'email', 'sem e-mail') || '. Nada foi alterado.',
      'intruso:' || coalesce(auth.jwt() ->> 'email', '') || ':' || to_char(public.agora_sp(), 'YYYY-MM-DD'));
    return 'sem_acesso';
  end if;
  if p_de = p_para then
    return 'indisponivel';
  end if;

  -- trava as duas linhas sempre na mesma ordem (evita bloqueio cruzado)
  perform 1 from public.horarios h where h.id in (p_de, p_para) order by h.id for update;
  select * into o from public.horarios h where h.id = p_de;
  select * into d from public.horarios h where h.id = p_para;

  if o.id is null or not public.posso(o.profissional) then
    return case when o.id is null then 'origem' else 'sem_acesso' end;
  end if;
  if o.status = 'livre' then
    return 'origem';
  end if;
  if d.id is null or d.profissional <> o.profissional or d.status <> 'livre' or (d.data + d.hora::time) <= public.agora_sp() then
    return 'indisponivel';
  end if;

  perform set_config('agenda.motivo', 'remarcado', true);
  update public.horarios h
     set status = o.status, servico = o.servico, nome = o.nome, telefone = o.telefone,
         pedido_em = coalesce(o.pedido_em, now()), lembrete_em = null, valor = o.valor
   where h.id = p_para;
  update public.horarios h
     set status = 'livre', servico = null, nome = null, telefone = null, pedido_em = null, lembrete_em = null
   where h.id = p_de;
  perform set_config('agenda.motivo', '', true);
  return 'ok';
end;
$$;

-- Histórico guarda de qual profissional é cada mudança.
create or replace function public.registra_historico()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_quem text := coalesce(auth.jwt() ->> 'email', 'site');
  v_motivo text := nullif(current_setting('agenda.motivo', true), '');
  v_obs text := v_motivo;
  n integer;
begin
  if tg_op = 'INSERT' then
    insert into public.historico (horario_id, data, hora, de, para, nome, quem, obs, profissional)
    values (new.id, new.data, new.hora, null, new.status, new.nome, v_quem, v_motivo, new.profissional);
    return null;
  end if;

  if tg_op = 'DELETE' then
    insert into public.historico (horario_id, data, hora, de, para, nome, quem, obs, profissional)
    values (old.id, old.data, old.hora, old.status, 'removido', old.nome, v_quem, v_motivo, old.profissional);
  else
    if v_obs is null then
      if old.data is distinct from new.data or old.hora is distinct from new.hora then
        v_obs := 'mudou de ' || old.data::text || ' ' || old.hora;
      elsif old.lembrete_em is null and new.lembrete_em is not null then
        v_obs := 'lembrete';
      elsif old.status = new.status and old.faltou is distinct from new.faltou then
        v_obs := case when new.faltou then 'faltou' else 'veio' end;
      elsif old.status = new.status
            and (old.nome, old.telefone, old.servico, old.valor) is distinct from (new.nome, new.telefone, new.servico, new.valor) then
        v_obs := 'editado';
      end if;
    end if;
    if old.status is distinct from new.status or v_obs is not null then
      insert into public.historico (horario_id, data, hora, de, para, nome, quem, obs, profissional)
      values (new.id, new.data, new.hora, old.status, new.status, coalesce(new.nome, old.nome), v_quem, v_obs, new.profissional);
    end if;
  end if;

  if v_quem <> 'site' and old.status in ('pedido', 'confirmado')
     and (tg_op = 'DELETE' or new.status = 'livre') and coalesce(v_motivo, '') <> 'remarcado' then
    select count(*) into n
      from public.historico h
     where h.quem = v_quem and h.em > now() - interval '10 minutes'
       and h.de in ('pedido', 'confirmado') and h.para in ('livre', 'removido')
       and coalesce(h.obs, '') <> 'remarcado';
    if n >= 6 then
      perform public.alerta('cancelamentos', 'grave', 'Muitos horários com cliente cancelados de uma vez',
        format('%s horários com cliente foram cancelados ou apagados nos últimos 10 minutos (por %s). Se foi você, pode ignorar. Se não foi, troque sua senha agora em Minha conta.', n, v_quem),
        'cancelamentos:' || v_quem || ':' || to_char(public.agora_sp(), 'YYYY-MM-DD HH24'));
    end if;
  end if;
  return null;
end;
$$;

-- Segurança no painel. Sócias: tudo, como antes. Parceiras: só os próprios aparelhos e o
-- código das próprias notificações (sem alertas do salão). Outras contas: alerta de intruso.
create or replace function public.situacao_guardiao()
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  g public.guardiao;
  v_atual uuid;
  v_havia boolean;
  v_aparelhos json;
  v_socia boolean := public.sou_admin();
  v_prof text := public.minha_profissional();
  v_ntfy text;
  s record;
begin
  if not v_socia and v_prof is null then
    perform public.alerta('intruso', 'grave', 'Uma conta sem permissão tentou abrir o painel',
      'Conta: ' || coalesce(auth.jwt() ->> 'email', 'sem e-mail') || '.',
      'intruso:' || coalesce(auth.jwt() ->> 'email', '') || ':' || to_char(public.agora_sp(), 'YYYY-MM-DD'));
    return null;
  end if;

  if v_socia then
    delete from public.eventos where em < now() - interval '7 days';
  end if;

  -- aparelhos conectados (sessões de login); se o Supabase não permitir ler, segue sem a lista
  begin
    v_atual := nullif(auth.jwt() ->> 'session_id', '')::uuid;
    select exists (select 1 from public.aparelhos_vistos) into v_havia;
    for s in
      select x.id, x.user_agent from auth.sessions x
       where x.user_id = auth.uid()
         and not exists (select 1 from public.aparelhos_vistos v where v.session_id = x.id)
    loop
      insert into public.aparelhos_vistos (session_id) values (s.id) on conflict do nothing;
      if v_havia and v_socia then
        perform public.alerta('aparelho', 'aviso', 'Novo acesso ao painel',
          coalesce(nullif(s.user_agent, ''), 'Aparelho não identificado'), 'aparelho:' || s.id::text);
      end if;
    end loop;
    select coalesce(json_agg(json_build_object(
             'id', x.id, 'desde', x.created_at, 'uso', coalesce(x.updated_at, x.created_at),
             'aparelho', x.user_agent, 'atual', x.id = v_atual)
             order by coalesce(x.updated_at, x.created_at) desc), '[]'::json)
      into v_aparelhos
      from auth.sessions x
     where x.user_id = auth.uid();
  exception when others then
    v_aparelhos := null;
  end;

  select * into g from public.guardiao where id = 1;
  v_ntfy := case when public.notificacoes_disponiveis() then
              coalesce((select p.ntfy_topico from public.profissionais p where p.id = v_prof), case when v_socia then g.ntfy_topico end) end;
  if not v_socia then
    return json_build_object('parceira', true, 'pausado', false, 'nao_vistos', 0, 'graves', 0,
      'alertas', '[]'::json, 'aparelhos', v_aparelhos, 'ntfy', v_ntfy, 'resumo', public.resumo_ligado());
  end if;
  return json_build_object(
    'pausado', g.pausado,
    'pausado_em', g.pausado_em,
    'pausado_por', g.pausado_por,
    'motivo', g.motivo,
    'nao_vistos', (select count(*) from public.alertas a where a.visto_em is null),
    'graves', (select count(*) from public.alertas a where a.visto_em is null and a.nivel = 'grave'),
    'alertas', (select coalesce(json_agg(t order by t.em desc), '[]'::json)
                  from (select a.id, a.em, a.tipo, a.nivel, a.titulo, a.detalhe, a.visto_em
                          from public.alertas a order by a.em desc limit 30) t),
    'aparelhos', v_aparelhos,
    'ntfy', v_ntfy,
    'resumo', public.resumo_ligado());
end;
$$;

-- Bom dia: cada profissional recebe o resumo da própria agenda no próprio celular.
-- Sem profissional: manda para todas (é o que roda às 6h). Resposta: 'enviado' | 'vazio' | 'falhou'
drop function if exists public.resumo_do_dia();
create or replace function public.resumo_do_dia(p_prof text default null)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hoje date := public.agora_sp()::date;
  v_lista text;
  n integer;
  m integer;
  v_lem text;
  p record;
  v_algum boolean := false;
  v_enviou boolean := false;
begin
  for p in select x.id from public.profissionais x where x.ativo and (p_prof is null or x.id = p_prof) order by x.ordem loop
    select count(*),
           string_agg('• ' || public.hora_texto(h.hora) || ' '
                      || case when h.nome = 'Marcado por fora' then 'marcado por fora' else split_part(btrim(h.nome), ' ', 1) end
                      || case when h.servico is null or h.servico in ('Combinado por fora', 'Manual') then '' else ' · ' || h.servico end
                      || case when h.status = 'pedido' then ' (falta confirmar)' else '' end,
                      chr(10) order by h.hora)
      into n, v_lista
      from public.horarios h
     where h.profissional = p.id and h.data = v_hoje and h.status in ('confirmado', 'pedido');
    -- lembretes de clientes: nos 3 dias antes da data escolhida e no próprio dia (só o primeiro nome, nada de saúde)
    m := 0; v_lem := null;
    if to_regclass('public.retornos') is not null then
      execute $q$select count(*)::int,
                       string_agg('• ' || split_part(btrim(r.nome), ' ', 1) || ': '
                                  || case r.data - $2 when 0 then 'hoje' when 1 then 'amanhã' else 'daqui a ' || (r.data - $2) || ' dias' end
                                  || ' (' || to_char(r.data, 'DD/MM') || ')', chr(10) order by r.data, r.nome)
                  from public.retornos r
                 where r.profissional = $1 and r.status = 'pendente' and r.data between $2 and $2 + 3$q$
        into m, v_lem using p.id, v_hoje;
    end if;
    if coalesce(n, 0) > 0 or coalesce(m, 0) > 0 then
      v_algum := true;
      if public.notificar_profissional(p.id,
           case when coalesce(n, 0) > 0 then 'Bom dia! Sua agenda de hoje' else 'Bom dia! Lembretes de clientes' end,
           case when coalesce(n, 0) > 0 then 'Você tem ' || n || case when n = 1 then ' agendamento' else ' agendamentos' end || ' para hoje:' || chr(10) || v_lista else '' end
           || case when coalesce(m, 0) > 0 then case when coalesce(n, 0) > 0 then chr(10) || chr(10) else '' end || 'Lembrete para falar com:' || chr(10) || v_lem else '' end,
           3, case when coalesce(n, 0) > 0 then 'sunny' else 'bell' end) then
        v_enviou := true;
      end if;
    end if;
  end loop;
  return case when not v_algum then 'vazio' when v_enviou then 'enviado' else 'falhou' end;
end;
$$;

-- Botão "Enviar o resumo de hoje agora": o resumo da própria agenda
create or replace function public.enviar_resumo_agora()
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.minha_profissional() is null then
    return 'sem_acesso';
  end if;
  return public.resumo_do_dia(public.minha_profissional());
end;
$$;

-- Botão "Enviar teste": no celular de quem tocou
create or replace function public.testar_notificacao()
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.minha_profissional() is null then
    return false;
  end if;
  return public.notificar_profissional(public.minha_profissional(), 'Notificações ligadas', 'Pronto! Os avisos da sua agenda vão chegar aqui.', 3, 'white_check_mark');
end;
$$;

-- Fichas das clientes: as anotações são de cada profissional.
alter table public.clientes add column if not exists profissional text not null default 'amanda' references public.profissionais (id);
do $$
begin
  if exists (select 1 from pg_constraint where conname = 'clientes_pkey'
              and pg_get_constraintdef(oid) = 'PRIMARY KEY (chave)') then
    alter table public.clientes drop constraint clientes_pkey;
    alter table public.clientes add constraint clientes_pkey primary key (profissional, chave);
  end if;
end $$;

-- Sem profissional: a sócia vê as clientes de todas; a parceira, sempre só as dela.
drop function if exists public.clientes_resumo();
create or replace function public.clientes_resumo(p_prof text default null)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_eu text := public.minha_profissional();
  v_socia boolean := public.sou_admin();
  v_obs text;
begin
  if not v_socia and v_eu is null then
    return null;
  end if;
  if not v_socia then
    p_prof := v_eu;
  end if;
  v_obs := coalesce(p_prof, v_eu, 'amanda');
  return (
    select coalesce(json_agg(t order by t.recente desc), '[]'::json)
      from (
        select k.chave,
               (array_agg(h.nome order by h.data desc, h.hora desc))[1] as nome,
               max(h.telefone) as telefone,
               count(*) filter (where h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= public.agora_sp()) as atendimentos,
               max(h.data) filter (where h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= public.agora_sp()) as ultima,
               min(h.data + h.hora::time) filter (where (h.data + h.hora::time) > public.agora_sp()) as proxima,
               array_agg(distinct h.servico) filter (where h.servico is not null and h.servico not in ('Combinado por fora', 'Manual')) as servicos,
               (array_agg(h.servico order by h.data desc, h.hora desc) filter (where h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= public.agora_sp()))[1] as ultimo_servico,
               count(*) filter (where h.faltou) as faltas,
               min(h.data) as desde,
               max(h.data) as recente,
               array_agg(distinct h.profissional) as profissionais,
               c.obs
          from public.horarios h
          cross join lateral (select coalesce(h.telefone, 'nome:' || lower(btrim(h.nome))) as chave) k
          left join public.clientes c on c.chave = k.chave and c.profissional = v_obs
         where h.status in ('pedido', 'confirmado') and h.nome is not null and h.nome <> 'Marcado por fora'
           and (p_prof is null or h.profissional = p_prof)
         group by k.chave, c.obs
      ) t
  );
end;
$$;

drop function if exists public.salvar_cliente(text, text);
create or replace function public.salvar_cliente(p_chave text, p_obs text, p_prof text default null)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_prof text := coalesce(p_prof, public.minha_profissional(), case when public.sou_admin() then 'amanda' end);
begin
  if v_prof is null or not public.posso(v_prof) then
    return false;
  end if;
  insert into public.clientes (profissional, chave, obs, atualizado_em)
  values (v_prof, left(btrim(p_chave), 80), nullif(left(btrim(coalesce(p_obs, '')), 500), ''), now())
  on conflict (profissional, chave) do update set obs = excluded.obs, atualizado_em = now();
  return true;
end;
$$;

-- Seus números. Sem profissional: a sócia vê o salão todo (meta = soma das metas); a parceira, só os dela.
drop function if exists public.meus_numeros();
create or replace function public.meus_numeros(p_prof text default null)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_agora timestamp := public.agora_sp();
  v_mes date := date_trunc('month', public.agora_sp())::date;
  v_ant date := (date_trunc('month', public.agora_sp()) - interval '1 month')::date;
  v_prox date := (date_trunc('month', public.agora_sp()) + interval '1 month')::date;
  v_eu text := public.minha_profissional();
  v_socia boolean := public.sou_admin();
begin
  if not v_socia and v_eu is null then
    return null;
  end if;
  if not v_socia then
    p_prof := v_eu;
  end if;
  return (
    with a as (
      select h.data, h.servico, h.nome, h.telefone, h.faltou,
             coalesce(h.valor, (select s.preco from public.servicos s
                                 where s.profissional = h.profissional and lower(s.nome) = lower(btrim(coalesce(h.servico, ''))) limit 1)) as valor,
             (h.data + h.hora::time) <= v_agora as feito
        from public.horarios h
       where h.status = 'confirmado' and (p_prof is null or h.profissional = p_prof)
    ),
    f as (select * from a where feito and not faltou)
    select json_build_object(
      'hoje', v_agora::date,
      'mes', (select json_build_object('atendimentos', count(*), 'faturamento', coalesce(sum(valor), 0),
                                       'sem_valor', count(*) filter (where valor is null))
                from f where data >= v_mes),
      'marcados', (select json_build_object('atendimentos', count(*), 'faturamento', coalesce(sum(valor), 0))
                     from a where not feito and data < v_prox),
      'anterior', (select json_build_object('atendimentos', count(*), 'faturamento', coalesce(sum(valor), 0))
                     from f where data >= v_ant and data < v_mes),
      'meses', (select json_agg(json_build_object('mes', m.mes, 'atendimentos', coalesce(x.n, 0), 'faturamento', coalesce(x.v, 0)) order by m.mes)
                  from (select g::date as mes from generate_series(v_mes - interval '5 months', v_mes::timestamp, interval '1 month') g) m
                  left join (select date_trunc('month', data)::date as mes, count(*) as n, sum(valor) as v from f group by 1) x on x.mes = m.mes),
      'servicos', (select coalesce(json_agg(json_build_object('servico', t.servico, 'atendimentos', t.n, 'faturamento', t.v) order by t.n desc, t.servico), '[]'::json)
                     from (select coalesce(servico, 'Combinado por fora') as servico, count(*) as n, coalesce(sum(valor), 0) as v
                             from f where data >= v_mes group by 1) t),
      'total', (select json_build_object('atendimentos', count(*), 'faturamento', coalesce(sum(valor), 0),
                                         'clientes', count(distinct coalesce(telefone, 'nome:' || lower(btrim(nome)))) filter (where nome <> 'Marcado por fora'),
                                         'desde', min(data))
                  from f),
      'faltas', (select count(*) from a where faltou),
      'meta', case when p_prof is null then (select sum(p.meta_mensal) from public.profissionais p where p.ativo)
                   else (select p.meta_mensal from public.profissionais p where p.id = p_prof) end
    )
  );
end;
$$;

-- Faturamento detalhado (painel): os atendimentos já feitos entre duas datas, para os filtros
-- por dia, semana, mês, período e procedimento. Mesmas regras de Seus números: a sócia vê o salão todo
-- (ou uma profissional); a parceira, só os dela. "cli" é só uma marca para contar clientes diferentes.
create or replace function public.faturamento(p_de date, p_ate date, p_prof text default null)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_agora timestamp := public.agora_sp();
  v_eu text := public.minha_profissional();
  v_socia boolean := public.sou_admin();
begin
  if not v_socia and v_eu is null then
    return null;
  end if;
  if not v_socia then
    p_prof := v_eu;
  end if;
  if p_de is null or p_ate is null or p_ate < p_de or p_ate - p_de > 3700 then
    return null;
  end if;
  return json_build_object(
    'hoje', v_agora::date,
    'desde', (select min(h.data) from public.horarios h
               where h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= v_agora
                 and (p_prof is null or h.profissional = p_prof)),
    'primeiro', (select min(h.data) from public.horarios h
                  where h.status = 'confirmado' and (h.data + h.hora::time) <= v_agora
                    and (p_prof is null or h.profissional = p_prof)),
    'linhas', (select coalesce(json_agg(json_build_object(
                 'data', h.data, 'hora', h.hora, 'servico', h.servico, 'nome', h.nome, 'faltou', h.faltou,
                 'profissional', h.profissional,
                 'cli', case when h.nome <> 'Marcado por fora' then md5(coalesce(h.telefone, 'nome:' || lower(btrim(h.nome)))) end,
                 'valor', coalesce(h.valor, (select s.preco from public.servicos s
                                              where s.profissional = h.profissional and lower(s.nome) = lower(btrim(coalesce(h.servico, ''))) limit 1))
               ) order by h.data, h.hora), '[]'::json)
                 from public.horarios h
                where h.status = 'confirmado' and h.data between p_de and p_ate
                  and (h.data + h.hora::time) <= v_agora
                  and (p_prof is null or h.profissional = p_prof))
  );
end;
$$;

-- Meta do mês de uma profissional (vazia tira a meta)
drop function if exists public.definir_meta(numeric);
create or replace function public.definir_meta(p_valor numeric, p_prof text default null)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_prof text := coalesce(p_prof, public.minha_profissional(), case when public.sou_admin() then 'amanda' end);
begin
  if v_prof is null or not public.posso(v_prof) then
    return false;
  end if;
  if p_valor is not null and (p_valor < 1 or p_valor > 9999999) then
    return false;
  end if;
  update public.profissionais set meta_mensal = round(p_valor, 2) where id = v_prof;
  if v_prof = 'amanda' then
    insert into public.painel_config (id, meta_mensal) values (true, round(p_valor, 2))
    on conflict (id) do update set meta_mensal = excluded.meta_mensal;
  end if;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- Contatos: cada profissional cadastra as próprias clientes (nome e WhatsApp).
-- Depois de salvo, só as sócias (Amanda e Sandra) alteram ou apagam.
-- A parceira só vê os contatos dela; as sócias veem os de todas.
-- ---------------------------------------------------------------------
create table if not exists public.contatos (
  id uuid primary key default gen_random_uuid(),
  profissional text not null references public.profissionais (id),
  nome text not null check (length(btrim(nome)) between 2 and 60),
  telefone text not null check (telefone ~ '^[1-9][1-9][0-9]{8,9}$'),
  criado_por text,
  criado_em timestamptz not null default now(),
  unique (profissional, telefone)
);
alter table public.contatos enable row level security;
revoke all on public.contatos from anon;
revoke insert on public.contatos from authenticated;
grant select, update, delete on public.contatos to authenticated;

drop policy if exists "contatos_leitura" on public.contatos;
create policy "contatos_leitura" on public.contatos
  for select to authenticated
  using (public.posso(profissional));
-- alterar e apagar: só sócias
drop policy if exists "contatos_alteram" on public.contatos;
create policy "contatos_alteram" on public.contatos
  for update to authenticated
  using (public.sou_admin())
  with check (public.sou_admin());
drop policy if exists "contatos_apagam" on public.contatos;
create policy "contatos_apagam" on public.contatos
  for delete to authenticated
  using (public.sou_admin());

-- Cadastrar uma cliente (a única forma de criar um contato).
-- Resposta: {r: 'ok'|'existe'|'dados'|'sem_acesso', id}
create or replace function public.cadastrar_contato(p_nome text, p_telefone text, p_prof text default null)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_prof text := coalesce(p_prof, public.minha_profissional(), case when public.sou_admin() then 'amanda' end);
  v_tel text := regexp_replace(coalesce(p_telefone, ''), '[^0-9]', '', 'g');
  v_nome text;
  v_id uuid;
begin
  if v_prof is null or not public.posso(v_prof) then
    return json_build_object('r', 'sem_acesso');
  end if;
  if v_tel like '55%' and length(v_tel) in (12, 13) then
    v_tel := substr(v_tel, 3);
  end if;
  v_nome := regexp_replace(coalesce(p_nome, ''), '[​-‏‪-‮⁠-⁩﻿]', '', 'g');
  v_nome := left(btrim(regexp_replace(regexp_replace(v_nome, '[[:cntrl:]]', ' ', 'g'), '\s+', ' ', 'g')), 60);
  if length(v_nome) < 2 or v_nome !~ '[[:alpha:]]'
     or v_nome ~* '(https?:|www\.|\.(com|net|org|br|ly|me|io)(\W|$)|@)'
     or length(v_tel) not in (10, 11) or v_tel !~ '^[1-9][1-9]' or v_tel ~ '^(\d)\1+$' then
    return json_build_object('r', 'dados');
  end if;
  select c.id into v_id from public.contatos c where c.profissional = v_prof and c.telefone = v_tel;
  if found then
    return json_build_object('r', 'existe', 'id', v_id);
  end if;
  insert into public.contatos (profissional, nome, telefone, criado_por)
  values (v_prof, v_nome, v_tel, lower(coalesce(auth.jwt() ->> 'email', '')))
  returning id into v_id;
  return json_build_object('r', 'ok', 'id', v_id);
end;
$$;

-- Lista de clientes: as da agenda (quem pediu ou marcou horário) mais as cadastradas à mão.
-- Cada contato aparece uma vez por profissional; uma cliente da agenda que também foi cadastrada
-- aparece só uma vez, com o selo de cadastro.
drop function if exists public.clientes_resumo(text);
create or replace function public.clientes_resumo(p_prof text default null)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_eu text := public.minha_profissional();
  v_socia boolean := public.sou_admin();
  v_obs text;
begin
  if not v_socia and v_eu is null then
    return null;
  end if;
  if not v_socia then
    p_prof := v_eu;
  end if;
  v_obs := coalesce(p_prof, v_eu, 'amanda');
  return (
    select coalesce(json_agg(t order by t.recente desc), '[]'::json)
      from (
        select k.chave,
               (array_agg(h.nome order by h.data desc, h.hora desc))[1] as nome,
               max(h.telefone) as telefone,
               count(*) filter (where h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= public.agora_sp()) as atendimentos,
               max(h.data) filter (where h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= public.agora_sp()) as ultima,
               min(h.data + h.hora::time) filter (where (h.data + h.hora::time) > public.agora_sp()) as proxima,
               array_agg(distinct h.servico) filter (where h.servico is not null and h.servico not in ('Combinado por fora', 'Manual')) as servicos,
               (array_agg(h.servico order by h.data desc, h.hora desc) filter (where h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= public.agora_sp()))[1] as ultimo_servico,
               count(*) filter (where h.faltou) as faltas,
               min(h.data) as desde,
               max(h.data) as recente,
               array_agg(distinct h.profissional) as profissionais,
               c.obs,
               (array_agg(h.id order by (h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= public.agora_sp()) desc, h.data desc, h.hora desc))[1] as ref,
               (array_agg(h.data order by (h.status = 'confirmado' and not h.faltou and (h.data + h.hora::time) <= public.agora_sp()) desc, h.data desc, h.hora desc))[1] as ref_data,
               (array_agg(ct.id))[1] as contato_id,
               (array_agg(ct.nome))[1] as contato_nome
          from public.horarios h
          cross join lateral (select coalesce(h.telefone, 'nome:' || lower(btrim(h.nome))) as chave) k
          left join public.clientes c on c.chave = k.chave and c.profissional = v_obs
          left join public.contatos ct on ct.telefone = h.telefone and ct.profissional = h.profissional
         where h.status in ('pedido', 'confirmado') and h.nome is not null and h.nome <> 'Marcado por fora'
           and (p_prof is null or h.profissional = p_prof)
         group by k.chave, c.obs
        union all
        select ct.telefone, ct.nome, ct.telefone, 0::bigint, null::date, null::timestamp, null::text[], null::text, 0::bigint,
               ct.criado_em::date, ct.criado_em::date, array[ct.profissional], c.obs, null::uuid, null::date, ct.id, ct.nome
          from public.contatos ct
          left join public.clientes c on c.chave = ct.telefone and c.profissional = v_obs
         where (p_prof is null or ct.profissional = p_prof)
           and not exists (select 1 from public.horarios h
                            where h.telefone = ct.telefone and h.profissional = ct.profissional
                              and h.status in ('pedido', 'confirmado') and h.nome is not null and h.nome <> 'Marcado por fora')
      ) t
  );
end;
$$;

-- ---------------------------------------------------------------------
-- Retornos: a profissional combina com a cliente quando ela deve voltar
-- (ex.: "manutenção da limpeza" em 30 dias). O painel mostra quem está
-- chegando na data e abre o WhatsApp com a mensagem pronta; nada é
-- enviado sozinho. Guarda uma cópia do nome, telefone e serviço do
-- atendimento, para o retorno continuar valendo se o horário mudar.
-- Tabela nova: não altera nenhum dado que já existe.
-- ---------------------------------------------------------------------
create table if not exists public.retornos (
  id uuid primary key default gen_random_uuid(),
  horario_id uuid unique references public.horarios (id) on delete set null,
  profissional text not null references public.profissionais (id),
  nome text not null check (length(btrim(nome)) between 1 and 60),
  telefone text check (telefone ~ '^[0-9]{10,11}$'),
  servico text check (length(servico) <= 40),
  data date not null,
  obs text check (length(obs) <= 80),
  status text not null default 'pendente' check (status in ('pendente', 'enviada', 'agendou', 'sem_resposta')),
  enviada_em timestamptz,
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
alter table public.retornos enable row level security;
-- só pelas funções abaixo (que conferem quem pode mexer em cada profissional)
revoke all on public.retornos from anon, authenticated;
drop policy if exists "retornos_profissional" on public.retornos;
create policy "retornos_profissional" on public.retornos
  for all to authenticated
  using (public.posso(profissional))
  with check (public.posso(profissional));
-- a mensagem de acompanhamento que a profissional deixou pronta (ex.: "Como está a sua pele desde a última sessão?")
alter table public.retornos add column if not exists mensagem text check (mensagem is null or length(mensagem) <= 700);

-- Quando o horário volta a ficar livre (cancelado, recusado ou remarcado), o retorno
-- continua valendo, mas se solta do horário: assim a próxima cliente desse horário
-- nunca herda o retorno de outra pessoa.
create or replace function public.solta_retorno()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.retornos set horario_id = null where horario_id = new.id;
  return null;
end;
$$;
drop trigger if exists solta_retorno on public.horarios;
create trigger solta_retorno after update of status on public.horarios
  for each row when (new.status = 'livre' and old.status <> 'livre')
  execute function public.solta_retorno();

-- Marca (ou muda) o retorno de um atendimento. Resposta: {r: 'ok'|'sem_acesso'|'livre'|'data'|'dados', id}
drop function if exists public.salvar_retorno(uuid, date, text);
create or replace function public.salvar_retorno(p_horario uuid, p_data date, p_obs text default null, p_msg text default null)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  h public.horarios;
  v_hoje date := (public.agora_sp())::date;
  v_obs text := nullif(left(btrim(regexp_replace(coalesce(p_obs, ''), '[[:cntrl:]]', ' ', 'g')), 80), '');
  v_msg text := nullif(left(btrim(regexp_replace(replace(coalesce(p_msg, ''), E'\r', ''), '[\x01-\x09\x0B-\x1F\x7F]', ' ', 'g')), 700), '');
  v_id uuid;
begin
  select * into h from public.horarios where id = p_horario;
  if not found or not public.posso(h.profissional) then
    return json_build_object('r', 'sem_acesso');
  end if;
  if h.status = 'livre' or h.nome is null then
    return json_build_object('r', 'livre');
  end if;
  if p_data is null or p_data < v_hoje or p_data > v_hoje + 730 then
    return json_build_object('r', 'data');
  end if;
  if v_obs ~* '(https?:|www\.)' or v_msg ~* '(https?:|www\.)' then
    return json_build_object('r', 'dados');
  end if;
  insert into public.retornos (horario_id, profissional, nome, telefone, servico, data, obs, mensagem)
  values (h.id, h.profissional, left(h.nome, 60), h.telefone,
          case when h.servico in ('Combinado por fora', 'Manual') then null else h.servico end, p_data, v_obs, v_msg)
  on conflict (horario_id) do update
     set data = excluded.data, obs = excluded.obs, mensagem = excluded.mensagem, nome = excluded.nome, telefone = excluded.telefone,
         servico = excluded.servico, status = 'pendente', enviada_em = null, atualizado_em = now()
  returning id into v_id;
  return json_build_object('r', 'ok', 'id', v_id);
end;
$$;

-- Muda a situação do retorno (mensagem enviada, agendou, não respondeu) ou adia para outra data.
create or replace function public.marcar_retorno(p_id uuid, p_status text default null, p_data date default null)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  t public.retornos;
  v_hoje date := (public.agora_sp())::date;
begin
  select * into t from public.retornos where id = p_id;
  if not found or not public.posso(t.profissional) then
    return json_build_object('r', 'sem_acesso');
  end if;
  if p_data is not null then
    if p_data < v_hoje or p_data > v_hoje + 730 then
      return json_build_object('r', 'data');
    end if;
    update public.retornos set data = p_data, status = 'pendente', enviada_em = null, atualizado_em = now() where id = p_id;
    return json_build_object('r', 'ok');
  end if;
  if p_status is null or p_status not in ('pendente', 'enviada', 'agendou', 'sem_resposta') then
    return json_build_object('r', 'dados');
  end if;
  update public.retornos
     set status = p_status,
         enviada_em = case when p_status = 'enviada' then now() when p_status = 'pendente' then null else enviada_em end,
         atualizado_em = now()
   where id = p_id;
  return json_build_object('r', 'ok');
end;
$$;

-- Muda a data, o que acompanhar e a mensagem de um retorno que já existe (mesmo solto do horário).
create or replace function public.editar_retorno(p_id uuid, p_data date, p_obs text default null, p_msg text default null)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  t public.retornos;
  v_hoje date := (public.agora_sp())::date;
  v_obs text := nullif(left(btrim(regexp_replace(coalesce(p_obs, ''), '[[:cntrl:]]', ' ', 'g')), 80), '');
  v_msg text := nullif(left(btrim(regexp_replace(replace(coalesce(p_msg, ''), E'\r', ''), '[\x01-\x09\x0B-\x1F\x7F]', ' ', 'g')), 700), '');
begin
  select * into t from public.retornos where id = p_id;
  if not found or not public.posso(t.profissional) then
    return json_build_object('r', 'sem_acesso');
  end if;
  if p_data is null or p_data < v_hoje or p_data > v_hoje + 730 then
    return json_build_object('r', 'data');
  end if;
  if v_obs ~* '(https?:|www\.)' or v_msg ~* '(https?:|www\.)' then
    return json_build_object('r', 'dados');
  end if;
  update public.retornos
     set data = p_data, obs = v_obs, mensagem = v_msg, status = 'pendente', enviada_em = null, atualizado_em = now()
   where id = p_id;
  return json_build_object('r', 'ok', 'id', p_id);
end;
$$;

create or replace function public.apagar_retorno(p_id uuid)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_prof text;
begin
  select profissional into v_prof from public.retornos where id = p_id;
  if not found or not public.posso(v_prof) then
    return json_build_object('r', 'sem_acesso');
  end if;
  delete from public.retornos where id = p_id;
  return json_build_object('r', 'ok');
end;
$$;

-- Retornos em aberto (e os resolvidos nos últimos 60 dias), do mais antigo para o mais novo.
-- p_prof nulo: a sócia vê todos; a parceira, só os dela.
create or replace function public.retornos_lista(p_prof text default null)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_hoje date := (public.agora_sp())::date;
begin
  if not public.sou_admin() and public.minha_profissional() is null then
    return null;
  end if;
  return (
    select coalesce(json_agg(t order by t.data, t.nome), '[]'::json)
      from (select r.id, r.horario_id, r.profissional, r.nome, r.telefone, r.servico, r.data, r.obs, r.mensagem, r.status, r.enviada_em
              from public.retornos r
             where public.posso(r.profissional)
               and (p_prof is null or r.profissional = p_prof)
               and (r.status in ('pendente', 'enviada') or r.atualizado_em > now() - interval '60 days' or r.data >= v_hoje)) t
  );
end;
$$;

-- ---------------------------------------------------------------------
-- Sugestões de alterações do app: a profissional escreve uma ideia (com
-- foto opcional) no Início do painel; chega para o desenvolvedor (Kevin)
-- numa página só dele (admin/sugestoes/) e por e-mail/celular (ntfy).
-- Tabelas novas: não alteram nenhum dado que já existe.
-- ---------------------------------------------------------------------
create table if not exists public.sugestoes (
  id uuid primary key default gen_random_uuid(),
  profissional text references public.profissionais (id),
  autor text not null,
  texto text not null check (length(btrim(texto)) between 2 and 1000),
  foto text check (foto is null or (length(foto) <= 1400000 and foto ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$')),
  status text not null default 'nova' check (status in ('nova', 'andamento', 'feita')),
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
alter table public.sugestoes enable row level security;
-- fechada: só pelas funções abaixo
revoke all on public.sugestoes from anon, authenticated;

-- Quem recebe as sugestões (uma linha só). O Kevin coloca o e-mail dele aqui pelo SQL Editor
-- (nunca no repositório): o mesmo e-mail entra na página de sugestões e recebe os avisos.
create table if not exists public.desenvolvedor (
  id boolean primary key default true check (id),
  email text check (email is null or email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  ntfy_topico text not null default 'sugestoes-' || substr(md5(random()::text || clock_timestamp()::text), 1, 16)
);
alter table public.desenvolvedor enable row level security;
revoke all on public.desenvolvedor from anon, authenticated;
insert into public.desenvolvedor (id) values (true) on conflict (id) do nothing;

create or replace function public.sou_dev()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.desenvolvedor d
                  where d.email is not null and lower(d.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
$$;

-- Aviso para o desenvolvedor: celular (tópico do ntfy) e e-mail (o ntfy encaminha), sem travar nada se falhar.
create or replace function public.avisar_dev(p_titulo text, p_texto text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.desenvolvedor;
  v_url text := (select g.painel_url from public.guardiao g where g.id = 1);
  v_corpo jsonb;
begin
  select * into d from public.desenvolvedor where id;
  if not found or not public.notificacoes_disponiveis() then
    return false;
  end if;
  v_corpo := jsonb_build_object('topic', d.ntfy_topico, 'title', left(p_titulo, 120), 'message', left(p_texto, 600),
                                'priority', 3, 'tags', jsonb_build_array('bulb'));
  if v_url ~ '/admin/?$' then
    v_corpo := v_corpo || jsonb_build_object('click', regexp_replace(v_url, '/?$', '/') || 'sugestoes/');
  end if;
  if d.email is not null then
    v_corpo := v_corpo || jsonb_build_object('email', d.email);
  end if;
  begin
    execute 'select net.http_post(url := $1, body := $2, params := ''{}''::jsonb, headers := ''{"Content-Type": "application/json"}''::jsonb, timeout_milliseconds := 5000)'
      using 'https://ntfy.sh/', v_corpo;
    return true;
  exception when others then
    return false;
  end;
end;
$$;

-- Enviar uma sugestão. Resposta: {r: 'ok'|'sem_acesso'|'dados'|'foto'|'limite', id}
create or replace function public.enviar_sugestao(p_texto text, p_foto text default null)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_prof text := public.minha_profissional();
  v_nome text;
  v_txt text;
  v_id uuid;
begin
  if v_email = '' or (v_prof is null and not public.sou_admin()) then
    return json_build_object('r', 'sem_acesso');
  end if;
  v_txt := btrim(regexp_replace(replace(coalesce(p_texto, ''), E'\r', ''), '[\x01-\x09\x0B-\x1F\x7F]', ' ', 'g'));
  v_txt := left(regexp_replace(v_txt, '\n{3,}', E'\n\n', 'g'), 1000);
  if length(v_txt) < 2 then
    return json_build_object('r', 'dados');
  end if;
  if p_foto is not null and (length(p_foto) > 1400000 or p_foto !~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$') then
    return json_build_object('r', 'foto');
  end if;
  if (select count(*) from public.sugestoes s where s.autor = v_email and s.criado_em > now() - interval '1 day') >= 20 then
    return json_build_object('r', 'limite');
  end if;
  insert into public.sugestoes (profissional, autor, texto, foto)
  values (v_prof, v_email, v_txt, p_foto)
  returning id into v_id;
  v_nome := coalesce((select split_part(p.nome, ' ', 1) from public.profissionais p where p.id = v_prof), 'Painel');
  perform public.avisar_dev('💡 Sugestão nova de ' || v_nome,
                            left(v_txt, 400) || case when p_foto is not null then E'\n📷 Com foto' else '' end);
  return json_build_object('r', 'ok', 'id', v_id);
end;
$$;

-- As sugestões de quem está logada (sem a foto, que vem só quando ela toca para ver).
create or replace function public.minhas_sugestoes()
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  if v_email = '' or (public.minha_profissional() is null and not public.sou_admin()) then
    return null;
  end if;
  return (select coalesce(json_agg(t order by t.criado_em desc), '[]'::json)
            from (select s.id, s.texto, s.foto is not null as tem_foto, s.status, s.criado_em, s.atualizado_em
                    from public.sugestoes s where s.autor = v_email order by s.criado_em desc limit 30) t);
end;
$$;

-- Página do desenvolvedor: todas as sugestões, com quem mandou e os totais.
create or replace function public.sugestoes_dev()
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.sou_dev() then
    return null;
  end if;
  return json_build_object(
    'novas', (select count(*) from public.sugestoes where status = 'nova'),
    'andamento', (select count(*) from public.sugestoes where status = 'andamento'),
    'feitas', (select count(*) from public.sugestoes where status = 'feita'),
    'topico', (select d.ntfy_topico from public.desenvolvedor d where d.id),
    'avisos', public.notificacoes_disponiveis(),
    'lista', (select coalesce(json_agg(t order by t.criado_em desc), '[]'::json)
                from (select s.id, s.texto, s.foto is not null as tem_foto, s.status, s.criado_em, s.atualizado_em,
                             coalesce(p.nome, s.autor) as quem
                        from public.sugestoes s left join public.profissionais p on p.id = s.profissional
                       order by s.criado_em desc limit 200) t));
end;
$$;

create or replace function public.marcar_sugestao(p_id uuid, p_status text)
returns json
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.sou_dev() then
    return json_build_object('r', 'sem_acesso');
  end if;
  if p_status is null or p_status not in ('nova', 'andamento', 'feita') then
    return json_build_object('r', 'dados');
  end if;
  update public.sugestoes set status = p_status, atualizado_em = now() where id = p_id;
  return json_build_object('r', case when found then 'ok' else 'nao_achei' end);
end;
$$;

-- A foto de uma sugestão: para quem mandou ou para o desenvolvedor.
create or replace function public.foto_sugestao(p_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select s.foto from public.sugestoes s
   where s.id = p_id
     and (public.sou_dev() or s.autor = lower(coalesce(auth.jwt() ->> 'email', '')))
$$;

create or replace function public.testar_aviso_dev()
returns json
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.sou_dev() then
    return json_build_object('r', 'sem_acesso');
  end if;
  if not public.notificacoes_disponiveis() then
    return json_build_object('r', 'sem_avisos');
  end if;
  return json_build_object('r', case when public.avisar_dev('Teste das sugestões ✅', 'Se este aviso chegou, as sugestões novas também vão chegar.') then 'ok' else 'falhou' end);
end;
$$;

-- ---------------------------------------------------------------------
-- Permissões das funções
-- (o Supabase dá acesso automático a funções novas; aqui tudo é fechado e
-- depois liberado só para quem precisa)
-- ---------------------------------------------------------------------
revoke all on function public.agenda_publica(text) from public, anon, authenticated;
revoke all on function public.pedir_horario(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.sou_admin() from public, anon, authenticated;
revoke all on function public.agora_sp() from public, anon, authenticated;
revoke all on function public.antecedencia() from public, anon, authenticated;
revoke all on function public.registra_historico() from public, anon, authenticated;
revoke all on function public.bloqueia_horario_passado() from public, anon, authenticated;
revoke all on function public.servicos_publicos(text) from public, anon, authenticated;
revoke all on function public.remarcar(uuid, uuid) from public, anon, authenticated;
revoke all on function public.alerta(text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.origem_pedido() from public, anon, authenticated;
revoke all on function public.vigia() from public, anon, authenticated;
revoke all on function public.situacao_guardiao() from public, anon, authenticated;
revoke all on function public.definir_protecao(boolean) from public, anon, authenticated;
revoke all on function public.marcar_alertas_vistos() from public, anon, authenticated;
revoke all on function public.guardiao_publico() from public, anon, authenticated;
revoke all on function public.clientes_resumo(text) from public, anon, authenticated;
revoke all on function public.cadastrar_contato(text, text, text) from public, anon, authenticated;
revoke all on function public.notificar(text, text, integer, text) from public, anon, authenticated;
revoke all on function public.notifica_alerta() from public, anon, authenticated;
revoke all on function public.notificacoes_disponiveis() from public, anon, authenticated;
revoke all on function public.quando_texto(date, text) from public, anon, authenticated;
revoke all on function public.testar_notificacao() from public, anon, authenticated;
revoke all on function public.duracao_de(text) from public, anon, authenticated;
revoke all on function public.beneficios_ok(text[]) from public, anon, authenticated;
revoke all on function public.trava_dia() from public, anon, authenticated;
revoke all on function public.hora_texto(text) from public, anon, authenticated;
revoke all on function public.resumo_do_dia(text) from public, anon, authenticated;
revoke all on function public.resumo_ligado() from public, anon, authenticated;
revoke all on function public.enviar_resumo_agora() from public, anon, authenticated;
revoke all on function public.salvar_cliente(text, text, text) from public, anon, authenticated;
revoke all on function public.ajusta_atendimento() from public, anon, authenticated;
revoke all on function public.meus_numeros(text) from public, anon, authenticated;
revoke all on function public.definir_meta(numeric, text) from public, anon, authenticated;
revoke all on function public.minha_profissional() from public, anon, authenticated;
revoke all on function public.posso(text) from public, anon, authenticated;
revoke all on function public.quem_sou() from public, anon, authenticated;
revoke all on function public.profissionais_publicas() from public, anon, authenticated;
revoke all on function public.duracao_de(text, text) from public, anon, authenticated;
revoke all on function public.recurso_de(text, text) from public, anon, authenticated;
revoke all on function public.checa_recurso() from public, anon, authenticated;
revoke all on function public.notificar_profissional(text, text, text, integer, text) from public, anon, authenticated;

grant execute on function public.agenda_publica(text) to anon, authenticated;
grant execute on function public.pedir_horario(uuid, text, text, text) to anon, authenticated;
grant execute on function public.servicos_publicos(text) to anon, authenticated;
grant execute on function public.profissionais_publicas() to anon, authenticated;
grant execute on function public.guardiao_publico() to anon, authenticated;
grant execute on function public.agora_sp() to anon, authenticated;
grant execute on function public.sou_admin() to authenticated;
-- as regras de acesso das tabelas usam estas duas
grant execute on function public.minha_profissional() to authenticated;
grant execute on function public.posso(text) to authenticated;
grant execute on function public.quem_sou() to authenticated;
grant execute on function public.remarcar(uuid, uuid) to authenticated;
grant execute on function public.situacao_guardiao() to authenticated;
grant execute on function public.definir_protecao(boolean) to authenticated;
grant execute on function public.marcar_alertas_vistos() to authenticated;
grant execute on function public.clientes_resumo(text) to authenticated;
grant execute on function public.cadastrar_contato(text, text, text) to authenticated;
grant execute on function public.testar_notificacao() to authenticated;
grant execute on function public.enviar_resumo_agora() to authenticated;
-- a regra dos benefícios roda quando a Amanda salva um serviço
grant execute on function public.beneficios_ok(text[]) to authenticated;
grant execute on function public.salvar_cliente(text, text, text) to authenticated;
grant execute on function public.meus_numeros(text) to authenticated;
grant execute on function public.definir_meta(numeric, text) to authenticated;
revoke all on function public.solta_retorno() from public, anon, authenticated;
revoke all on function public.salvar_retorno(uuid, date, text, text) from public, anon, authenticated;
revoke all on function public.editar_retorno(uuid, date, text, text) from public, anon, authenticated;
revoke all on function public.marcar_retorno(uuid, text, date) from public, anon, authenticated;
revoke all on function public.apagar_retorno(uuid) from public, anon, authenticated;
revoke all on function public.retornos_lista(text) from public, anon, authenticated;
grant execute on function public.salvar_retorno(uuid, date, text, text) to authenticated;
grant execute on function public.editar_retorno(uuid, date, text, text) to authenticated;
grant execute on function public.marcar_retorno(uuid, text, date) to authenticated;
grant execute on function public.apagar_retorno(uuid) to authenticated;
grant execute on function public.retornos_lista(text) to authenticated;
revoke all on function public.sou_dev() from public, anon, authenticated;
revoke all on function public.avisar_dev(text, text) from public, anon, authenticated;
revoke all on function public.enviar_sugestao(text, text) from public, anon, authenticated;
revoke all on function public.minhas_sugestoes() from public, anon, authenticated;
revoke all on function public.sugestoes_dev() from public, anon, authenticated;
revoke all on function public.marcar_sugestao(uuid, text) from public, anon, authenticated;
revoke all on function public.foto_sugestao(uuid) from public, anon, authenticated;
revoke all on function public.testar_aviso_dev() from public, anon, authenticated;
grant execute on function public.sou_dev() to authenticated;
grant execute on function public.enviar_sugestao(text, text) to authenticated;
grant execute on function public.minhas_sugestoes() to authenticated;
grant execute on function public.sugestoes_dev() to authenticated;
grant execute on function public.marcar_sugestao(uuid, text) to authenticated;
grant execute on function public.foto_sugestao(uuid) to authenticated;
grant execute on function public.testar_aviso_dev() to authenticated;
revoke all on function public.faturamento(date, date, text) from public, anon, authenticated;
grant execute on function public.faturamento(date, date, text) to authenticated;
