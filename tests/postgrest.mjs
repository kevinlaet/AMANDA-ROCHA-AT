// Imita a API do Supabase (PostgREST + login) só no que o site e o painel usam,
// executando cada pedido no PostgreSQL real com o papel certo (anon ou authenticated).
// Assim os testes exercitam as regras de verdade do supabase/schema.sql.
import { EMAIL_ADMIN } from './banco.mjs';

export const SUPABASE_URL = 'https://teste.supabase.co';
export const ANON_KEY = 'sb_publishable_chave_de_teste';
export const SENHAS = { [EMAIL_ADMIN]: 'certa', 'outra@pessoa.com': 'certa', 'sandra@teste.com': 'certa', 'bia@teste.com': 'certa', 'kevin@teste.com': 'certa' };

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
const COLUNAS = { horarios: new Set(['status', 'nome', 'servico', 'telefone', 'pedido_em', 'lembrete_em', 'data', 'hora', 'valor', 'faltou', 'profissional']), servicos: new Set(['id', 'nome', 'detalhe', 'novidade', 'desde', 'ativo', 'ordem', 'duracao', 'preco', 'preco_antes', 'preco_obs', 'descricao', 'beneficios', 'profissional', 'recurso']), profissionais: new Set(['id', 'nome', 'email', 'papel', 'ativo', 'ordem']) };

const FILAS = new WeakMap();
export function criarApi({ db, como, opcoes = {} }) {
  // uma fila por banco: todos os "Supabase de mentira" sobre o mesmo banco esperam a vez juntos
  if (!FILAS.has(db)) FILAS.set(db, { fim: Promise.resolve() });
  const fila = FILAS.get(db);
  const emSerie = (fn) => { const r = fila.fim.then(fn); fila.fim = r.catch(() => {}); return r; };
  const json = (route, corpo, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: CORS, body: JSON.stringify(corpo) });
  const lista = async (sql, params) => (await db.query(`with t as (${sql}) select coalesce(json_agg(t), '[]'::json) j from t`, params)).rows[0].j;

  function filtros(url, params, tabela = 'horarios') {
    const w = [];
    for (const [k, v] of url.searchParams) {
      if (k === 'id' && v.startsWith('eq.')) { params.push(v.slice(3)); w.push(tabela === 'horarios' ? `id = $${params.length}::uuid` : `id = $${params.length}`); }
      if (k === 'profissional' && v.startsWith('eq.')) { params.push(v.slice(3)); w.push(`profissional = $${params.length}`); }
      if (k === 'data' && v.startsWith('eq.')) { params.push(v.slice(3)); w.push(`data = $${params.length}::date`); }
      if (k === 'status' && v.startsWith('eq.')) { params.push(v.slice(3)); w.push(`status = $${params.length}`); }
      if (k === 'status' && v.startsWith('in.(')) { params.push(v.slice(4, -1).split(',')); w.push(`status = any($${params.length})`); }
      if (k === 'data' && v.startsWith('gte.')) { params.push(v.slice(4)); w.push(`data >= $${params.length}::date`); }
      if (k === 'data' && v.startsWith('lte.')) { params.push(v.slice(4)); w.push(`data <= $${params.length}::date`); }
      if (k === 'data' && v.startsWith('lt.')) { params.push(v.slice(3)); w.push(`data < $${params.length}::date`); }
    }
    return w.length ? ' where ' + w.join(' and ') : '';
  }

  const estat = { pedidos: 0 };
  async function tratar(route) {
    const req = route.request(), url = new URL(req.url()), metodo = req.method(), caminho = url.pathname;
    if (metodo === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    if (req.headers()['apikey'] !== ANON_KEY) return json(route, { message: 'No API key found in request' }, 401);
    estat.pedidos++;

    const cab = req.headers();
    // cada login cria uma sessão em auth.sessions, como no Supabase; o token aponta para ela
    const sessaoDe = async (t) => (await db.query(`select s.id, u.email from auth.sessions s join auth.users u on u.id = s.user_id where s.id::text = $1`, [String(t || '')])).rows[0];
    const novaSessao = async (email) => (await db.query(`insert into auth.sessions (user_id, user_agent) select id, $2 from auth.users where email = $1 returning id`, [email, cab['user-agent'] || ''])).rows[0].id;
    const tokens = (sid, email) => ({ access_token: 'tok:' + sid, refresh_token: 'ref:' + sid, expires_in: 3600, user: { email } });
    const autorizacao = cab['authorization'] || '';
    if (caminho === '/auth/v1/settings') return json(route, { disable_signup: opcoes.cadastroAberto ? false : true, external: { email: true } });
    if (caminho === '/auth/v1/token') {
      const b = req.postDataJSON() || {};
      if (url.searchParams.get('grant_type') === 'password') {
        if (SENHAS[b.email] && SENHAS[b.email] === b.password) return emSerie(async () => json(route, tokens(await novaSessao(b.email), b.email)));
        return json(route, { error: 'invalid_grant', error_description: 'Invalid login credentials' }, 400);
      }
      if (url.searchParams.get('grant_type') === 'refresh_token' && String(b.refresh_token).startsWith('ref:')) {
        return emSerie(async () => {
          const s = await sessaoDe(b.refresh_token.slice(4));
          if (!s) return json(route, { error: 'invalid_grant', error_description: 'Refresh Token Not Found' }, 400);
          await db.query('update auth.sessions set updated_at = now() where id = $1', [s.id]);
          return json(route, tokens(s.id, s.email));
        });
      }
      return json(route, { error: 'invalid_grant' }, 400);
    }

    // o gateway do Supabase recusa chaves sb_publishable_ enviadas como Bearer
    if (autorizacao === 'Bearer ' + ANON_KEY) return json(route, { message: 'Invalid JWT' }, 401);
    const sessao = autorizacao.startsWith('Bearer tok:') ? await emSerie(() => sessaoDe(autorizacao.slice('Bearer tok:'.length))) : null;
    if (autorizacao.startsWith('Bearer tok:') && !sessao) return json(route, { message: 'JWT expired' }, 401);
    const email = sessao ? sessao.email : null;

    if (caminho === '/auth/v1/logout') {
      if (!sessao) return json(route, { message: 'invalid' }, 401);
      const escopo = url.searchParams.get('scope') || 'local';
      await emSerie(() => db.query(escopo === 'local' ? 'delete from auth.sessions where id = $1'
        : `delete from auth.sessions where user_id = (select user_id from auth.sessions where id = $1)${escopo === 'others' ? ' and id <> $1' : ''}`, [sessao.id]));
      return route.fulfill({ status: 204, headers: CORS });
    }
    if (caminho === '/auth/v1/user' && metodo === 'PUT') {
      if (!sessao) return json(route, { message: 'invalid' }, 401);
      const nova = (req.postDataJSON() || {}).password || '';
      if (nova.length < 6) return json(route, { code: 'weak_password', message: 'Password should be at least 6 characters.' }, 422);
      if (nova === SENHAS[email]) return json(route, { code: 'same_password', message: 'New password should be different from the old password.' }, 422);
      SENHAS[email] = nova;
      return json(route, { email });
    }

    const papel = email ? 'authenticated' : 'anon';
    const prefer = cab['prefer'] || '';
    const cabecalhos = cab['x-forwarded-for'] ? { 'x-forwarded-for': cab['x-forwarded-for'] } : {};

    return emSerie(() => como(papel, email, async () => {
      try {
        const corpo = () => { try { return req.postDataJSON() || {}; } catch { return {}; } };
        if (caminho === '/rest/v1/rpc/agenda_publica') return json(route, await lista('select * from public.agenda_publica($1)', [corpo().p_profissional ?? null]));
        if (caminho === '/rest/v1/rpc/profissionais_publicas') return json(route, await lista('select * from public.profissionais_publicas()'));
        if (caminho === '/rest/v1/rpc/quem_sou') return json(route, (await db.query('select public.quem_sou() j')).rows[0].j);
        if (caminho === '/rest/v1/rpc/agora_sp') return json(route, (await db.query('select to_json(public.agora_sp()) j')).rows[0].j);
        if (caminho === '/rest/v1/rpc/sou_admin') return json(route, (await db.query('select public.sou_admin() j')).rows[0].j);
        if (caminho === '/rest/v1/rpc/servicos_publicos') return json(route, await lista('select * from public.servicos_publicos($1)', [corpo().p_profissional ?? null]));
        const rpc1 = { '/rest/v1/rpc/situacao_guardiao': 'select public.situacao_guardiao() j', '/rest/v1/rpc/marcar_alertas_vistos': 'select public.marcar_alertas_vistos() j', '/rest/v1/rpc/guardiao_publico': 'select public.guardiao_publico() j' };
        if (rpc1[caminho]) return json(route, (await db.query(rpc1[caminho])).rows[0].j);
        if (caminho === '/rest/v1/rpc/enviar_resumo_agora') return json(route, (await db.query('select public.enviar_resumo_agora() j')).rows[0].j);
        if (caminho === '/rest/v1/rpc/testar_notificacao') return json(route, (await db.query('select public.testar_notificacao() j')).rows[0].j);
        if (caminho === '/rest/v1/rpc/clientes_resumo') return json(route, (await db.query('select public.clientes_resumo($1) j', [corpo().p_prof ?? null])).rows[0].j);
        if (caminho === '/rest/v1/rpc/salvar_cliente') { const b = corpo(); return json(route, (await db.query('select public.salvar_cliente($1, $2, $3) j', [b.p_chave, b.p_obs, b.p_prof ?? null])).rows[0].j); }
        if (caminho === '/rest/v1/rpc/definir_protecao') return json(route, (await db.query('select public.definir_protecao($1) j', [!!(req.postDataJSON() || {}).p_pausar])).rows[0].j);
        if (caminho === '/rest/v1/rpc/meus_numeros') return json(route, (await db.query('select public.meus_numeros($1) j', [corpo().p_prof ?? null])).rows[0].j);
        if (caminho === '/rest/v1/rpc/faturamento') { const b = corpo(); return json(route, (await db.query('select public.faturamento($1::date, $2::date, $3) j', [b.p_de ?? null, b.p_ate ?? null, b.p_prof ?? null])).rows[0].j); }
        if (caminho === '/rest/v1/rpc/definir_meta') { const b = corpo(); return json(route, (await db.query('select public.definir_meta($1, $2) j', [b.p_valor ?? null, b.p_prof ?? null])).rows[0].j); }
        if (caminho === '/rest/v1/rpc/retornos_lista') return json(route, (await db.query('select public.retornos_lista($1) j', [corpo().p_prof ?? null])).rows[0].j);
        if (caminho === '/rest/v1/rpc/salvar_retorno') { const b = corpo(); return json(route, (await db.query('select public.salvar_retorno($1, $2::date, $3, $4) j', [b.p_horario, b.p_data, b.p_obs ?? null, b.p_msg ?? null])).rows[0].j); }
        if (caminho === '/rest/v1/rpc/editar_retorno') { const b = corpo(); return json(route, (await db.query('select public.editar_retorno($1, $2::date, $3, $4) j', [b.p_id, b.p_data, b.p_obs ?? null, b.p_msg ?? null])).rows[0].j); }
        if (caminho === '/rest/v1/rpc/marcar_retorno') { const b = corpo(); return json(route, (await db.query('select public.marcar_retorno($1, $2, $3::date) j', [b.p_id, b.p_status ?? null, b.p_data ?? null])).rows[0].j); }
        if (caminho === '/rest/v1/rpc/apagar_retorno') return json(route, (await db.query('select public.apagar_retorno($1) j', [corpo().p_id])).rows[0].j);
        if (caminho === '/rest/v1/rpc/enviar_sugestao') { const b = corpo(); return json(route, (await db.query('select public.enviar_sugestao($1, $2) j', [b.p_texto ?? null, b.p_foto ?? null])).rows[0].j); }
        if (caminho === '/rest/v1/rpc/minhas_sugestoes') return json(route, (await db.query('select public.minhas_sugestoes() j')).rows[0].j);
        if (caminho === '/rest/v1/rpc/sugestoes_dev') return json(route, (await db.query('select public.sugestoes_dev() j')).rows[0].j);
        if (caminho === '/rest/v1/rpc/sou_dev') return json(route, (await db.query('select public.sou_dev() j')).rows[0].j);
        if (caminho === '/rest/v1/rpc/testar_aviso_dev') return json(route, (await db.query('select public.testar_aviso_dev() j')).rows[0].j);
        if (caminho === '/rest/v1/rpc/marcar_sugestao') { const b = corpo(); return json(route, (await db.query('select public.marcar_sugestao($1, $2) j', [b.p_id, b.p_status ?? null])).rows[0].j); }
        if (caminho === '/rest/v1/rpc/foto_sugestao') return json(route, (await db.query('select public.foto_sugestao($1) j', [corpo().p_id])).rows[0].j);
        // caixa, estoque, supervisão, ficha da cliente e ideias de vídeo
        const rpcNovas = {
          caixa_resumo: ['select public.caixa_resumo($1::date, $2) j', (b) => [b.p_mes ?? null, b.p_prof ?? null]],
          caixa_lancar: ['select public.caixa_lancar($1, $2::date, $3, $4, $5, $6, $7, $8, $9) j', (b) => [b.p_tipo, b.p_data, b.p_descricao, b.p_valor, b.p_categoria ?? null, b.p_forma ?? null, b.p_horario ?? null, b.p_prof ?? null, b.p_obs ?? null]],
          caixa_editar: ['select public.caixa_editar($1, $2::date, $3, $4, $5, $6, $7) j', (b) => [b.p_id, b.p_data, b.p_descricao, b.p_valor, b.p_categoria ?? null, b.p_forma ?? null, b.p_obs ?? null]],
          caixa_apagar: ['select public.caixa_apagar($1) j', (b) => [b.p_id]],
          historico_de: ['select public.historico_de($1) j', (b) => [b.p_id]],
          produto_salvar: ['select public.produto_salvar($1, $2, $3, $4, $5, $6) j', (b) => [b.p_id ?? null, b.p_nome, b.p_unidade, b.p_minimo, b.p_prof ?? null, b.p_vence ?? null]],
          estoque_entrada: ['select public.estoque_entrada($1, $2, $3::date, $4, $5::date, $6, $7) j', (b) => [b.p_produto, b.p_lote ?? null, b.p_validade ?? null, b.p_quantidade, b.p_data, b.p_motivo, b.p_custo ?? null]],
          estoque_saida_auto: ['select public.estoque_saida_auto($1, $2, $3::date, $4) j', (b) => [b.p_produto, b.p_quantidade, b.p_data, b.p_motivo]],
          kits_lista: ['select public.kits_lista($1) j', (b) => [b.p_prof ?? null]],
          kit_salvar: ['select public.kit_salvar($1, $2::jsonb) j', (b) => [b.p_servico, JSON.stringify(b.p_itens ?? [])]],
          finalizar_atendimento: ['select public.finalizar_atendimento($1, $2, $3, $4, $5) j', (b) => [b.p_horario, b.p_valor, b.p_forma ?? null, b.p_obs ?? null, b.p_baixa ?? true]],
          estoque_saida: ['select public.estoque_saida($1, $2, $3, $4::date, $5) j', (b) => [b.p_produto, b.p_lote, b.p_quantidade, b.p_data, b.p_motivo]],
          lote_editar: ['select public.lote_editar($1, $2, $3::date) j', (b) => [b.p_lote, b.p_codigo, b.p_validade]],
          produto_arquivar: ['select public.produto_arquivar($1) j', (b) => [b.p_id]],
          estoque_lista: ['select public.estoque_lista($1) j', (b) => [b.p_prof ?? null]],
          supervisao: ['select public.supervisao($1) j', (b) => [b.p_prof ?? null]],
          salvar_ficha: ['select public.salvar_ficha($1, $2::date, $3, $4, $5, $6, $7) j', (b) => [b.p_chave, b.p_nascimento ?? null, b.p_procura ?? null, b.p_conheceu ?? null, b.p_preferencias ?? null, b.p_obs ?? null, b.p_prof ?? null]],
          desfazer: ['select public.desfazer($1) j', (b) => [b.p_id]],
          alteracoes: ['select public.alteracoes($1) j', (b) => [b.p_prof ?? null]],
          videos_ideias: ['select public.videos_ideias() j', () => []],
          tarefas_lista: ['select public.tarefas_lista() j', () => []],
          tarefa_salvar: ['select public.tarefa_salvar($1, $2, $3, $4::date, $5::timestamp) j', (b) => [b.p_id ?? null, b.p_texto, b.p_prioridade, b.p_para ?? null, b.p_aviso ?? null]],
          tarefa_feita: ['select public.tarefa_feita($1, $2) j', (b) => [b.p_id, b.p_feita]],
          tarefa_apagar: ['select public.tarefa_apagar($1, $2) j', (b) => [b.p_id, b.p_volta ?? false]],
        };
        const rn = caminho.startsWith('/rest/v1/rpc/') && rpcNovas[caminho.slice(13)];
        if (rn) return json(route, (await db.query(rn[0], rn[1](corpo()))).rows[0].j);
        if (caminho === '/rest/v1/rpc/cadastrar_contato') { const b = corpo(); return json(route, (await db.query('select public.cadastrar_contato($1, $2, $3) j', [b.p_nome, b.p_telefone, b.p_prof ?? null])).rows[0].j); }
        if (caminho === '/rest/v1/contatos') {
          const params = [], pid = url.searchParams.get('id') || '';
          if (pid.startsWith('eq.')) params.push(pid.slice(3));
          const onde = params.length ? ' where id = $1::uuid' : ' where false';
          if (metodo === 'PATCH') {
            const b = req.postDataJSON(), sets = [];
            for (const k of Object.keys(b)) { if (!['nome', 'telefone'].includes(k)) throw new Error('coluna não permitida: ' + k); params.push(b[k]); sets.push(`${k} = $${params.length}`); }
            const r = await lista(`update public.contatos set ${sets.join(', ')}${onde} returning id`, params);
            return prefer.includes('return=representation') ? json(route, r) : route.fulfill({ status: 204, headers: CORS });
          }
          if (metodo === 'DELETE') { const r = await lista(`delete from public.contatos${onde} returning id`, params); return prefer.includes('return=representation') ? json(route, r) : route.fulfill({ status: 204, headers: CORS }); }
        }
        if (caminho === '/rest/v1/recursos') return json(route, await lista('select id, nome from public.recursos order by nome'));
        if (caminho === '/rest/v1/profissionais') {
          const params = [];
          if (metodo === 'GET') return json(route, await lista(`select id, nome, papel, ativo, email, ordem from public.profissionais${filtros(url, params, 'profissionais')} order by ordem, nome`, params));
          if (metodo === 'POST') {
            const n = req.postDataJSON(), cols = Object.keys(n).filter((k) => COLUNAS.profissionais.has(k));
            const r = await lista(`insert into public.profissionais (${cols.join(', ')}) values (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) returning id, nome, papel, ativo, email, ordem`, cols.map((k) => n[k]));
            return prefer.includes('return=representation') ? json(route, r, 201) : route.fulfill({ status: 201, headers: CORS });
          }
          if (metodo === 'PATCH') {
            const b = req.postDataJSON(), sets = [];
            for (const k of Object.keys(b)) { if (!COLUNAS.profissionais.has(k)) throw new Error('coluna não permitida: ' + k); params.push(b[k]); sets.push(`${k} = $${params.length}`); }
            const r = await lista(`update public.profissionais set ${sets.join(', ')}${filtros(url, params, 'profissionais')} returning id, nome, papel, ativo, email, ordem`, params);
            return prefer.includes('return=representation') ? json(route, r) : route.fulfill({ status: 204, headers: CORS });
          }
        }
        if (caminho === '/rest/v1/rpc/remarcar') { const b = req.postDataJSON(); return json(route, (await db.query('select public.remarcar($1, $2) j', [b.p_de, b.p_para])).rows[0].j); }
        if (caminho === '/rest/v1/servicos') {
          const params = [];
          if (metodo === 'GET') return json(route, await lista(`select * from public.servicos${filtros(url, params, 'servicos')} order by ordem, nome`, params));
          if (metodo === 'POST') {
            const corpo = req.postDataJSON(), linhas = Array.isArray(corpo) ? corpo : [corpo], out = [];
            for (const n of linhas) { const cols = Object.keys(n).filter((k) => COLUNAS.servicos.has(k)); out.push(...await lista(`insert into public.servicos (${cols.join(', ')}) values (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) returning *`, cols.map((k) => n[k]))); }
            return prefer.includes('return=representation') ? json(route, out, 201) : route.fulfill({ status: 201, headers: CORS });
          }
          if (metodo === 'PATCH') {
            const b = req.postDataJSON(), sets = [];
            for (const k of Object.keys(b)) { if (!COLUNAS.servicos.has(k)) throw new Error('coluna não permitida: ' + k); params.push(b[k]); sets.push(`${k} = $${params.length}`); }
            const r = await lista(`update public.servicos set ${sets.join(', ')}${filtros(url, params, 'servicos')} returning *`, params);
            return prefer.includes('return=representation') ? json(route, r) : route.fulfill({ status: 204, headers: CORS });
          }
          if (metodo === 'DELETE') { const r = await lista(`delete from public.servicos${filtros(url, params, 'servicos')} returning *`, params); return prefer.includes('return=representation') ? json(route, r) : route.fulfill({ status: 204, headers: CORS }); }
        }
        if (caminho === '/rest/v1/rpc/pedir_horario') {
          const b = req.postDataJSON();
          return json(route, (await db.query('select public.pedir_horario($1, $2, $3, $4) j', [b.p_id, b.p_servico, b.p_nome, b.p_telefone])).rows[0].j);
        }
        if (caminho === '/rest/v1/historico') {
          const params = [], w = [], nome = url.searchParams.get('nome') || '';
          if (nome.startsWith('ilike.')) { params.push(nome.slice(6).replace(/\*/g, '%')); w.push(`nome ilike $${params.length}`); }
          const pf = url.searchParams.get('profissional') || '';
          if (pf.startsWith('eq.')) { params.push(pf.slice(3)); w.push(`profissional = $${params.length}`); }
          const lim = Math.min(Number(url.searchParams.get('limit')) || 1000, 1000), off = Number(url.searchParams.get('offset')) || 0;
          return json(route, await lista(`select * from public.historico${w.length ? ' where ' + w.join(' and ') : ''} order by em desc, id desc limit ${lim} offset ${off}`, params));
        }
        if (['/rest/v1/admins', '/rest/v1/alertas', '/rest/v1/eventos', '/rest/v1/guardiao', '/rest/v1/aparelhos_vistos'].includes(caminho)) return json(route, await lista(`select * from public.${caminho.split('/').pop()}`));
        if (caminho === '/rest/v1/horarios') {
          const params = [];
          if (metodo === 'GET') return json(route, await lista(`select * from public.horarios${filtros(url, params)} order by data, hora${url.searchParams.get('limit') ? ' limit ' + Number(url.searchParams.get('limit')) : ''}`, params));
          if (metodo === 'POST') {
            const novos = req.postDataJSON();
            const alvo = (url.searchParams.get('on_conflict') || 'data,hora').split(',').map((c) => c.trim()).join(', ');
            const ignorar = prefer.includes('resolution=ignore-duplicates') ? ` on conflict (${alvo}) do nothing` : '';
            const comProf = novos.some((x) => 'profissional' in x);
            const r = await lista(comProf
              ? `insert into public.horarios (data, hora, profissional) select data, hora, coalesce(profissional, 'amanda') from json_to_recordset($1::json) as x(data date, hora text, profissional text)${ignorar} returning *`
              : `insert into public.horarios (data, hora) select * from json_to_recordset($1::json) as x(data date, hora text)${ignorar} returning *`, [JSON.stringify(novos)]);
            return prefer.includes('return=representation') ? json(route, r, 201) : route.fulfill({ status: 201, headers: CORS });
          }
          if (metodo === 'PATCH') {
            const b = req.postDataJSON(), sets = [];
            for (const k of Object.keys(b)) { if (!COLUNAS.horarios.has(k)) throw new Error('coluna não permitida: ' + k); params.push(b[k]); sets.push(`${k} = $${params.length}`); }
            const r = await lista(`update public.horarios set ${sets.join(', ')}${filtros(url, params)} returning *`, params);
            return prefer.includes('return=representation') ? json(route, r) : route.fulfill({ status: 204, headers: CORS });
          }
          if (metodo === 'DELETE') {
            const r = await lista(`delete from public.horarios${filtros(url, params)} returning *`, params);
            return prefer.includes('return=representation') ? json(route, r) : route.fulfill({ status: 204, headers: CORS });
          }
        }
        return json(route, { message: 'não encontrado' }, 404);
      } catch (e) {
        if (process.env.DEPURAR) console.log('   [api]', metodo, caminho + url.search, e.message);
        // função ou tabela que ainda não existe no banco: o PostgREST responde 404
        const status = e.code === '42501' ? (email ? 403 : 401) : e.code === '23505' ? 409 : (e.code === '42883' || e.code === '42P01') ? 404 : 400;
        return json(route, { code: e.code, message: e.message }, status);
      }
    }, { sessao: sessao ? sessao.id : undefined, cabecalhos }));
  }
  // consulta direta do teste, na mesma fila dos pedidos (nunca roda no meio de um pedido, com o papel dele)
  const sql = (texto, params) => emSerie(() => db.query(texto, params));
  const exec = (texto) => emSerie(() => db.exec(texto));
  // como(): o teste age como um papel do Supabase também na fila (fn usa o banco direto, sem a fila)
  const comoNaFila = (papel, email, fn, extra) => emSerie(() => como(papel, email, fn, extra));
  return { tratar, estat, sql, exec, como: comoNaFila };
}
