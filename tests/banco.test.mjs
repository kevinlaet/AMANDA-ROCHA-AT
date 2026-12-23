// Regras do banco (supabase/schema.sql) rodando num PostgreSQL de verdade.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { criarBanco, placar, RAIZ, EMAIL_ADMIN } from './banco.mjs';

const { ok, fim } = placar();
const tenta = async (p) => { try { return { linhas: await p }; } catch (e) { return { erro: e.message }; } };

// 0. Proteção contra esquecer de trocar o e-mail
{
  const db = new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin; create schema auth;
    create function auth.jwt() returns jsonb language sql as $$ select '{}'::jsonb $$;`);
  const r = await tenta(db.exec(fs.readFileSync(path.join(RAIZ, 'supabase/schema.sql'), 'utf8')));
  ok(r.erro && /Troque SEU_EMAIL_AQUI/.test(r.erro), 'rodar sem trocar o e-mail da Amanda é bloqueado');
  const t = (await db.query(`select count(*)::int n from pg_tables where tablename = 'horarios'`)).rows[0].n;
  ok(t === 0, 'e nada é criado pela metade');
}

const { db, como } = await criarBanco();
const q = async (s, p) => (await db.query(s, p)).rows;

// 1. Fuso
const [{ sp, utc }] = await q(`select public.agora_sp()::text sp, (now() at time zone 'utc')::text utc`);
console.log('   agora em São Paulo:', sp, '| UTC:', utc);
ok(sp !== utc, 'relógio do banco usa o fuso de São Paulo');

// Cenário: horários relativos a agora (desliga a trava de passado só para montar)
await db.exec(`alter table horarios disable trigger trg_horario_passado`);
const criar = async (min) => (await q(
  `insert into horarios (data, hora)
   select d::date, to_char(d, 'HH24:MI') from (select public.agora_sp() + ($1 || ' minutes')::interval d) t
   returning id`, [String(min)]))[0].id;
const passado = await criar(-120), em30 = await criar(30), em90 = await criar(90), amanha = await criar(60 * 26);
await db.exec(`alter table horarios enable trigger trg_horario_passado`);

// 2. O que o site enxerga
const pub = await como('anon', null, () => q('select * from public.agenda_publica()'));
const ids = new Set(pub.map((r) => r.id));
ok(!ids.has(passado), 'horário que já passou não aparece no site');
ok(!ids.has(em30), 'horário que começa em 30 min não aparece (antecedência de 1 h)');
ok(ids.has(em90) && ids.has(amanha), 'horários futuros aparecem');
ok(pub.length && Object.keys(pub[0]).sort().join() === 'ate,data,hora,id,profissional,recurso,status', 'site recebe só id, dia, hora, status, até quando o horário está ocupado, a profissional e o recurso');

// 3. Quem pode ver o quê
for (const t of ['horarios', 'historico', 'admins']) {
  const r = await como('anon', null, () => tenta(q(`select * from ${t}`)));
  ok(!!r.erro, `visitante não lê a tabela ${t}`);
}
const outra = await como('authenticated', 'outra@pessoa.com', () => q('select * from horarios'));
ok(outra.length === 0, 'outra pessoa logada não vê nenhum horário');
const outraAltera = await como('authenticated', 'outra@pessoa.com', () => tenta(q(`update horarios set status = 'confirmado', nome = 'x' returning id`)));
ok(!outraAltera.linhas || outraAltera.linhas.length === 0, 'outra pessoa logada não altera nada');
const outraCria = await como('authenticated', 'outra@pessoa.com', () => tenta(q(`insert into horarios (data, hora) values (current_date + 20, '10:00')`)));
ok(!!outraCria.erro, 'outra pessoa logada não cria horário');
ok((await como('authenticated', 'outra@pessoa.com', () => q('select public.sou_admin() a')))[0].a === false, 'sou_admin() é falso para outra pessoa');
ok((await como('authenticated', EMAIL_ADMIN.toUpperCase(), () => q('select public.sou_admin() a')))[0].a === true, 'sou_admin() reconhece a Amanda mesmo com e-mail em maiúsculas');
ok((await como('authenticated', EMAIL_ADMIN, () => q('select * from horarios'))).length === 4, 'Amanda vê todos os horários');
ok(!!(await como('anon', null, () => tenta(q('select public.sou_admin()')))).erro, 'visitante não consulta sou_admin()');

// 4. Pedido de horário
const pedir = (id, servico, nome, tel) => como('anon', null, async () => (await q('select public.pedir_horario($1, $2, $3, $4) r', [id, servico, nome, tel]))[0].r);
ok(await pedir(em90, 'Auriculoterapia', 'Maria Silva', '(11) 91234-5678') === 'ok', 'pedido válido é aceito');
ok(await pedir(em90, 'Limpeza de pele', 'Joana', '11 98888-7777') === 'indisponivel', 'segunda cliente no mesmo horário é recusada');
const linha = (await q('select * from horarios where id = $1', [em90]))[0];
ok(linha.status === 'pedido' && linha.nome === 'Maria Silva' && linha.telefone === '11912345678', 'dados da primeira cliente ficam intactos e o telefone é normalizado');
ok(await pedir(passado, 'Auriculoterapia', 'Maria', '11912345678') === 'indisponivel', 'horário passado é recusado');
ok(await pedir(em30, 'Auriculoterapia', 'Maria', '11912345678') === 'indisponivel', 'horário a menos de 1 h é recusado');
ok(await pedir(amanha, 'Auriculoterapia', 'A', '11912345678') === 'dados', 'nome curto é recusado');
ok(await pedir(amanha, 'Auriculoterapia', 'Ana Souza', '123') === 'dados', 'telefone inválido é recusado');
ok(await pedir(amanha, '', 'Ana Souza', '11912345678') === 'dados', 'pedido sem serviço é recusado');
ok(await pedir('00000000-0000-0000-0000-000000000000', 'Auriculoterapia', 'Ana Souza', '11912345678') === 'indisponivel', 'horário inexistente é recusado');
ok(await pedir(amanha, 'Auriculoterapia', 'Ana Souza', '+55 (11) 97777-6666') === 'ok', 'telefone com +55 é aceito');
ok((await q('select telefone from horarios where id = $1', [amanha]))[0].telefone === '11977776666', 'e guardado sem o +55');

// limite por telefone
await db.exec(`insert into horarios (data, hora) select (public.agora_sp() + interval '3 days')::date, h from unnest(array['13:00', '14:00', '15:00']) h`);
const dia3 = await q(`select id from horarios where data = (public.agora_sp() + interval '3 days')::date order by hora`);
ok(await pedir(dia3[0].id, 'Auriculoterapia', 'Maria Silva', '11912345678') === 'ok', 'segundo horário da mesma cliente é aceito');
ok(await pedir(dia3[1].id, 'Auriculoterapia', 'Maria Silva', '11912345678') === 'limite', 'terceiro horário do mesmo telefone é recusado');

// muitos pedidos no mesmo horário: só um vence
const resultados = await Promise.all(Array.from({ length: 20 }, (_, i) => pedir(dia3[2].id, 'Auriculoterapia', 'Cliente ' + i, '119' + String(10000000 + i))));
ok(resultados.filter((r) => r === 'ok').length === 1, '20 pedidos no mesmo horário: exatamente 1 é aceito');

// 5. Integridade
const erroDe = async (sql) => !!(await tenta(q(sql))).erro;
ok(await erroDe(`insert into horarios (data, hora, status, nome) values (current_date + 10, '10:00', 'livre', 'Fulano')`), 'horário livre com nome de cliente é recusado');
ok(await erroDe(`insert into horarios (data, hora, status) values (current_date + 10, '10:00', 'pedido')`), 'pedido sem nome é recusado');
ok(await erroDe(`insert into horarios (data, hora) values (current_date + 10, '25:00')`), 'hora 25:00 é recusada');
ok(await erroDe(`insert into horarios (data, hora) values (current_date + 10, '9:00')`), 'hora sem zero (9:00) é recusada');
ok(await erroDe(`insert into horarios (data, hora, status, nome, telefone) values (current_date + 10, '10:00', 'pedido', 'Ana', '12ab')`), 'telefone com letras é recusado');
ok(await erroDe(`insert into horarios (data, hora, status, nome) values (current_date + 10, '10:00', 'pedido', repeat('a', 61))`), 'nome com mais de 60 letras é recusado');
await db.exec(`insert into horarios (data, hora) values ((public.agora_sp() + interval '5 days')::date, '13:00')`);
ok(await erroDe(`insert into horarios (data, hora) values ((public.agora_sp() + interval '5 days')::date, '13:00')`), 'horário duplicado é recusado');
const mistura = await q(`insert into horarios (data, hora) values ((public.agora_sp() - interval '1 day')::date, '10:00'), ((public.agora_sp() + interval '9 days')::date, '10:00') returning id`);
ok(mistura.length === 1, 'abrir horário passado junto com futuro: só o futuro entra, sem erro');
const pelaAmanda = await como('authenticated', EMAIL_ADMIN, () => tenta(q(`insert into horarios (data, hora) values ((public.agora_sp() - interval '1 day')::date, '11:00'), ((public.agora_sp() + interval '9 days')::date, '11:00') returning id`)));
ok(pelaAmanda.linhas && pelaAmanda.linhas.length === 1, 'o mesmo vale quando a Amanda abre pelo painel' + (pelaAmanda.erro ? ': ' + pelaAmanda.erro : ''));
ok(await como('authenticated', EMAIL_ADMIN, () => erroDe(`update horarios set status = 'livre' where id = '${amanha}'`)), 'voltar a livre sem apagar os dados da cliente é recusado');
ok(await como('anon', null, () => erroDe(`update horarios set status = 'livre'`)), 'visitante não altera a tabela');

// 6. Histórico
await como('authenticated', EMAIL_ADMIN, () => q(`update horarios set status = 'confirmado' where id = $1`, [em90]));
await como('authenticated', EMAIL_ADMIN, () => q(`update horarios set status = 'livre', nome = null, servico = null, telefone = null, pedido_em = null where id = $1`, [em90]));
const hist = await q(`select de, para, nome, quem from historico where horario_id = $1 order by id`, [em90]);
ok(hist.length === 4, 'histórico guarda criação, pedido, confirmação e liberação (' + hist.length + ' registros)');
ok(hist[1] && hist[1].para === 'pedido' && hist[1].quem === 'site' && hist[1].nome === 'Maria Silva', 'pedido pelo site fica registrado com o nome da cliente');
ok(hist[2] && hist[2].para === 'confirmado' && hist[2].quem === EMAIL_ADMIN, 'confirmação fica registrada com o e-mail da Amanda');
ok(hist[3] && hist[3].para === 'livre' && hist[3].nome === 'Maria Silva', 'liberação guarda quem era a cliente');
ok((await como('authenticated', EMAIL_ADMIN, () => q('select * from historico'))).length > 0, 'Amanda consegue ler o histórico');
ok(!!(await como('authenticated', EMAIL_ADMIN, () => tenta(q(`delete from historico`)))).erro, 'nem a Amanda consegue apagar o histórico');

// 6b. Serviços
const pubServ = await como('anon', null, () => q('select * from public.servicos_publicos()'));
ok(pubServ.length === 2 && pubServ[0].id === 'auriculo', 'site recebe os 2 serviços na ordem certa');
ok(!!(await como('anon', null, () => tenta(q('select * from servicos')))).erro, 'visitante não lê a tabela de serviços');
await como('authenticated', EMAIL_ADMIN, () => q(`update servicos set ativo = false where id = 'limpeza'`));
ok((await como('anon', null, () => q('select * from public.servicos_publicos()'))).length === 1, 'serviço escondido some do site');
await como('authenticated', EMAIL_ADMIN, () => q(`insert into servicos (id, nome, detalhe, ordem) values ('massagem', 'Massagem', 'Relaxante', 3)`));
ok((await como('anon', null, () => q('select * from public.servicos_publicos()'))).some((x) => x.id === 'massagem'), 'Amanda adiciona um serviço e ele aparece no site');
ok(!!(await como('authenticated', 'outra@pessoa.com', () => tenta(q(`insert into servicos (id, nome) values ('xx', 'Invasor')`)))).erro, 'outra pessoa não cria serviço');
ok(!!(await tenta(q(`insert into servicos (id, nome) values ('Com Espaço', 'Nome')`))).erro, 'código de serviço inválido é recusado');
await como('authenticated', EMAIL_ADMIN, () => q(`update servicos set ativo = true where id = 'limpeza'`));

// 6c. Remarcar
await db.exec(`insert into horarios (data, hora) select (public.agora_sp() + interval '6 days')::date, h from unnest(array['10:00', '11:00', '12:00']) h`);
const d6 = await q(`select id, hora from horarios where data = (public.agora_sp() + interval '6 days')::date order by hora`);
await pedir(d6[0].id, 'Auriculoterapia', 'Rosa Lima', '11933334444');
await como('authenticated', EMAIL_ADMIN, () => q(`update horarios set status = 'confirmado', lembrete_em = now() where id = $1`, [d6[0].id]));
const rem = (id1, id2, email = EMAIL_ADMIN) => como('authenticated', email, async () => (await q('select public.remarcar($1, $2) r', [id1, id2]))[0].r);
ok(await rem(d6[0].id, d6[1].id) === 'ok', 'remarcar para um horário livre funciona');
const [de, para] = [(await q('select * from horarios where id = $1', [d6[0].id]))[0], (await q('select * from horarios where id = $1', [d6[1].id]))[0]];
ok(de.status === 'livre' && de.nome === null && para.status === 'confirmado' && para.nome === 'Rosa Lima' && para.telefone === '11933334444', 'a cliente vai inteira para o novo horário e o antigo fica livre');
ok(para.lembrete_em === null, 'o lembrete volta a ficar pendente no novo horário');
await pedir(d6[2].id, 'Auriculoterapia', 'Outra Cliente', '11922223333');
ok(await rem(d6[1].id, d6[2].id) === 'indisponivel', 'remarcar para horário ocupado é recusado');
ok((await q('select nome from horarios where id = $1', [d6[1].id]))[0].nome === 'Rosa Lima', 'e a cliente continua no horário dela');
ok(await rem(d6[0].id, d6[1].id) === 'origem', 'remarcar a partir de horário livre é recusado');
ok(await rem(d6[1].id, d6[0].id, 'outra@pessoa.com') === 'sem_acesso' && (await q('select nome from horarios where id = $1', [d6[1].id]))[0].nome === 'Rosa Lima', 'outra pessoa não consegue remarcar');
ok((await q(`select count(*)::int n from alertas where tipo = 'intruso' and detalhe like '%outra@pessoa.com%'`))[0].n === 1, 'e o guardião registra um alerta grave com a conta que tentou');
ok(!!(await como('anon', null, () => tenta(q('select public.remarcar($1, $2)', [d6[1].id, d6[0].id])))).erro, 'visitante não consegue remarcar');

// 6d. Mudar dia ou hora
ok(!!(await como('authenticated', EMAIL_ADMIN, () => tenta(q(`update horarios set data = current_date - 2 where id = $1`, [d6[0].id])))).erro, 'mudar um horário para o passado é recusado');
const mv = await como('authenticated', EMAIL_ADMIN, () => tenta(q(`update horarios set hora = '10:30' where id = $1 returning hora`, [d6[0].id])));
ok(mv.linhas && mv.linhas[0].hora === '10:30', 'mudar a hora de um horário livre funciona');
ok(!!(await como('authenticated', EMAIL_ADMIN, () => tenta(q(`update horarios set hora = '11:00' where id = $1`, [d6[0].id])))).erro, 'mudar para um horário que já existe é recusado');
ok(!!(await tenta(q(`update horarios set lembrete_em = now() where id = $1`, [d6[0].id]))).erro, 'horário livre não pode ter lembrete marcado');

// 7. Rodar o schema de novo não perde nada
const antes = (await q('select count(*)::int n from horarios'))[0].n;
const r2 = await tenta(db.exec(fs.readFileSync(path.join(RAIZ, 'supabase/schema.sql'), 'utf8').replaceAll('SEU_EMAIL_AQUI', EMAIL_ADMIN)));
ok(!r2.erro, 'rodar o schema de novo não dá erro' + (r2.erro ? ': ' + r2.erro : ''));
ok((await q('select count(*)::int n from horarios'))[0].n === antes, 'e não perde nenhum horário');

// 8. Atualização aplicada em bancos que já existiam (caso real do Supabase da Amanda)
const ATUALIZACAO = fs.readFileSync(path.join(RAIZ, 'supabase/atualizacao.sql'), 'utf8');
{
  const sch = fs.readFileSync(path.join(RAIZ, 'supabase/schema.sql'), 'utf8'), marca = '-- >>> ATUALIZAÇÕES';
  ok(sch.slice(sch.indexOf(marca)) === ATUALIZACAO.slice(ATUALIZACAO.indexOf(marca)), 'o bloco de atualizações é idêntico no schema.sql e no atualizacao.sql');
}
for (const [rotulo, extras] of [['antes da atualização 2', []], ['depois da atualização 2', ['tests/fixtures/atualizacao-2.sql']]]) {
  const velho = await criarBanco({ schema: path.join(RAIZ, 'tests/fixtures/schema-antes-da-atualizacao-2.sql') });
  for (const f of extras) await velho.db.exec(fs.readFileSync(path.join(RAIZ, f), 'utf8'));
  await velho.db.exec(`insert into horarios (data, hora) values ((public.agora_sp() + interval '4 days')::date, '13:00'), ((public.agora_sp() + interval '4 days')::date, '14:00')`);
  const ids = (await velho.db.query(`select id from horarios order by hora`)).rows.map((r) => r.id);
  await velho.como('anon', null, () => velho.db.query(`select public.pedir_horario($1, 'Auriculoterapia', 'Ana Paula', '11955556666')`, [ids[0]]));
  const r = await tenta(velho.db.exec(ATUALIZACAO));
  ok(!r.erro, `atualização roda em cima do banco ${rotulo} sem erro` + (r.erro ? ': ' + r.erro : ''));
  ok((await velho.db.query(`select nome from horarios where id = $1`, [ids[0]])).rows[0].nome === 'Ana Paula', `e não perde o pedido que já existia (${rotulo})`);
  const r2 = await tenta(velho.db.exec(ATUALIZACAO));
  ok(!r2.erro, `rodar a atualização duas vezes não dá erro (${rotulo})`);
  ok((await velho.como('authenticated', EMAIL_ADMIN, async () => (await velho.db.query('select public.remarcar($1, $2) r', [ids[0], ids[1]])).rows[0].r)) === 'ok', `depois da atualização, remarcar funciona (${rotulo})`);
  ok((await velho.como('anon', null, async () => (await velho.db.query('select * from public.servicos_publicos()')).rows)).length === 2, `depois da atualização, o site recebe os serviços (${rotulo})`);
  ok((await velho.como('anon', null, async () => (await velho.db.query('select public.guardiao_publico() g')).rows[0].g)).versao >= 3, `depois da atualização, o guardião está ativo (${rotulo})`);
  ok((await velho.db.query(`select duracao from servicos order by id`)).rows.map((r) => r.duracao).join() === '60,90', `depois da atualização, os serviços ganham duração: auriculoterapia 1h e limpeza 1h30 (${rotulo})`);
  const pv = (await velho.como('anon', null, async () => (await velho.db.query(`select * from public.servicos_publicos() order by id`)).rows));
  ok(pv[1].preco == 75 && pv[1].preco_obs === 'valor de inauguração' && pv[1].beneficios.length === 3 && pv[0].beneficios[0] === 'Alívio de dores' && /aliviar dores/.test(pv[0].descricao), `depois da atualização, os serviços ganham preço, texto e 3 benefícios (${rotulo})`);
  ok(pv[1].detalhe === 'Com extração dos cravos', `a descrição curta da limpeza deixa de repetir o preço e fala da extração (${rotulo})`);
  ok(pv[1].nome === 'Limpeza de pele profunda' && (await velho.db.query(`select nomes_antigos from servicos where id = 'limpeza'`)).rows[0].nomes_antigos.join() === 'Limpeza de pele', `a limpeza passa a se chamar "Limpeza de pele profunda" e guarda o nome antigo (${rotulo})`);
}

// 9. Guardião do banco
{
  const recomeca = () => db.exec(`update guardiao set contar_desde = now(), pausado = false`);
  const novoDia = async (dias, horas) => { await db.exec(`insert into horarios (data, hora) select (public.agora_sp() + interval '${dias} days')::date, h from unnest(array[${horas.map((h) => `'${h}'`).join(',')}]) h on conflict do nothing`); return (await q(`select id from horarios where data = (public.agora_sp() + interval '${dias} days')::date and status = 'livre' order by hora`)).map((r) => r.id); };
  const pedirDe = (ip, id, nome, tel, servico = 'Auriculoterapia') => como('anon', null, async () => (await q('select public.pedir_horario($1, $2, $3, $4) r', [id, servico, nome, tel]))[0].r, { cabecalhos: ip ? { 'x-forwarded-for': ip + ', 10.0.0.1' } : {} });
  await recomeca();

  // serviço e data de estreia valem também no banco (não só na tela)
  await db.exec(`update servicos set desde = current_date + 30 where id = 'limpeza'`);
  const g1 = await novoDia(12, ['08:00', '09:00', '10:30', '11:30', '12:30', '13:30', '14:30', '15:30', '16:30', '17:30', '18:30', '19:30']);
  ok(await pedirDe(null, g1[0], 'Bruna Alves', '11960000001', 'Limpeza de pele') === 'indisponivel', 'limpeza de pele antes da data de estreia é recusada pelo banco');
  ok(await pedirDe(null, g1[0], 'Bruna Alves', '11960000001', 'Massagem que não existe') === 'servico', 'serviço que não está no site é recusado');
  await db.exec(`update servicos set ativo = false where id = 'massagem'`);
  ok(await pedirDe(null, g1[0], 'Bruna Alves', '11960000001', 'Massagem') === 'servico', 'serviço escondido do site é recusado');
  ok(await pedirDe(null, g1[0], 'Ganhe pix em www.golpe.com', '11960000001') === 'dados', 'nome com endereço de site é recusado');
  ok(await pedirDe(null, g1[0], 'Bruna Alves', '11111111111') === 'dados', 'telefone com todos os números iguais é recusado');
  ok(await pedirDe(null, g1[0], 'Bru\u200Bna\u202E  Alves\t', '11960000001', 'auriculoterapia') === 'ok', 'pedido com nome sujo e serviço em minúsculas é aceito');
  const limpa = (await q('select nome, servico from horarios where id = $1', [g1[0]]))[0];
  ok(limpa.nome === 'Bruna Alves' && limpa.servico === 'Auriculoterapia', 'nome guardado sem caracteres invisíveis e serviço com o nome oficial (' + JSON.stringify(limpa) + ')');

  // limite por aparelho/rede (a origem é guardada embaralhada)
  await recomeca();
  const r4 = [];
  for (let i = 1; i <= 4; i++) r4.push(await pedirDe('200.1.1.1', g1[i], 'Cliente Rede ' + i, '1196000001' + i));
  ok(r4.every((r) => r === 'ok'), '4 pedidos da mesma rede em 1 hora são aceitos');
  ok(await pedirDe('200.1.1.1', g1[5], 'Cliente Rede 5', '11960000015') === 'limite', 'o 5º pedido da mesma rede na mesma hora é barrado');
  ok(await pedirDe('200.9.9.9', g1[5], 'Outra Rede', '11960000016') === 'ok', 'outra rede continua marcando normalmente');
  const origens = (await q(`select distinct origem from eventos where origem <> 'desconhecida'`)).map((r) => r.origem);
  ok(origens.length >= 2 && origens.every((o) => /^[0-9a-f]{16}$/.test(o)), 'a origem é guardada embaralhada, nunca o IP');

  // enxurrada: o guardião liga a proteção sozinho
  await recomeca();
  const g2 = await novoDia(13, ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00']);
  const r7 = [];
  for (let i = 0; i < 7; i++) r7.push(await pedirDe('201.0.0.' + i, g2[i], 'Enxurrada ' + i, '1197000000' + i));
  const est = (await q('select pausado, pausado_por from guardiao'))[0];
  ok(r7.filter((r) => r === 'ok').length === 7 && est.pausado && est.pausado_por === 'guardião', '7 pedidos em poucos minutos: o guardião liga a proteção sozinho');
  ok((await q(`select count(*)::int n from alertas where tipo = 'enxurrada' and nivel = 'grave'`))[0].n === 1, 'e cria um alerta grave para a Amanda');
  ok(await pedirDe('201.0.1.1', g2[7], 'Depois da Proteção', '11970000099') === 'pausado', 'com a proteção ligada, o pedido responde "pausado" (o site leva ao WhatsApp)');
  ok((await q('select status from horarios where id = $1', [g2[7]]))[0].status === 'livre', 'e o horário continua livre');
  ok((await como('anon', null, () => q('select * from public.agenda_publica()'))).length > 0, 'a agenda continua aparecendo no site');
  const pub = (await como('anon', null, () => q('select public.guardiao_publico() g')))[0].g;
  ok(pub.pausado === true && pub.graves >= 1 && Object.keys(pub).sort().join() === 'graves,notificacoes,pausado,resumo,versao', 'guardião público mostra só a situação, sem dados (' + JSON.stringify(pub) + ')');
  ok(!!(await como('anon', null, () => tenta(q('select public.definir_protecao(false)')))).erro, 'visitante não desliga a proteção');
  ok((await como('authenticated', 'outra@pessoa.com', () => q('select public.definir_protecao(false) s')))[0].s === null && (await q('select pausado from guardiao'))[0].pausado, 'outra conta também não desliga');
  const sit = (await como('authenticated', EMAIL_ADMIN, () => q('select public.definir_protecao(false) s')))[0].s;
  ok(sit && sit.pausado === false, 'a Amanda religa o agendamento pelo painel');
  ok(await pedirDe('201.0.1.2', g2[7], 'Depois de Religar', '11970000098') === 'ok', 'depois de religar, a contagem recomeça e o pedido é aceito');
  ok((await como('authenticated', EMAIL_ADMIN, () => q('select public.definir_protecao(true) s')))[0].s.pausado === true, 'a Amanda também pode ligar a proteção na mão');
  await como('authenticated', EMAIL_ADMIN, () => q('select public.definir_protecao(false)'));

  // sondagem: muitos horários que não existem
  await recomeca();
  const antesZero = (await q('select count(*)::int n from eventos'))[0].n;
  await pedirDe('202.0.0.1', '00000000-0000-0000-0000-000000000000', 'Teste de conferência', '11900000000');
  ok((await q('select count(*)::int n from eventos'))[0].n === antesZero, 'a conferência do diagnóstico não conta como tentativa');
  for (let i = 0; i < 15; i++) await pedirDe('202.0.0.' + i, crypto.randomUUID(), 'Sonda ' + i, '1198000000' + (i % 10));
  ok((await q(`select count(*)::int n from alertas where tipo = 'sondagem'`))[0].n === 1, '15 tentativas com horários inexistentes geram 1 alerta (sem repetir)');
  ok(!(await q('select pausado from guardiao'))[0].pausado, 'sondagem só avisa, não bloqueia as clientes');

  // histórico mais completo
  const g3 = await novoDia(14, ['10:00', '11:00', '12:00']);
  await pedirDe(null, g3[0], 'Helena Prado', '11950000001');
  await como('authenticated', EMAIL_ADMIN, () => q(`update horarios set status = 'confirmado' where id = $1`, [g3[0]]));
  await como('authenticated', EMAIL_ADMIN, () => q(`update horarios set lembrete_em = now() where id = $1`, [g3[0]]));
  await como('authenticated', EMAIL_ADMIN, () => q(`update horarios set telefone = '11950000002' where id = $1`, [g3[0]]));
  await como('authenticated', EMAIL_ADMIN, () => q('select public.remarcar($1, $2)', [g3[0], g3[1]]));
  await como('authenticated', EMAIL_ADMIN, () => q(`update horarios set hora = '12:30' where id = $1`, [g3[2]]));
  const hs = await q(`select horario_id, de, para, obs from historico where horario_id = any($1) order by id`, [g3]);
  const tem = (f) => hs.some(f);
  ok(tem((h) => h.obs === 'lembrete') && tem((h) => h.obs === 'editado'), 'histórico registra lembrete enviado e dados editados');
  ok(tem((h) => h.horario_id === g3[1] && h.para === 'confirmado' && h.obs === 'remarcado') && tem((h) => h.horario_id === g3[0] && h.para === 'livre' && h.obs === 'remarcado'), 'histórico registra a remarcação nos dois horários');
  ok(tem((h) => h.horario_id === g3[2] && /^mudou de \d{4}-\d\d-\d\d 12:00$/.test(h.obs || '')), 'histórico registra a mudança de horário (de 12:00)');

  // muitos cancelamentos de uma vez
  const g4 = await novoDia(15, ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00']);
  await recomeca();
  for (let i = 0; i < 6; i++) await pedirDe('203.0.0.' + i, g4[i], 'Cancelada ' + i, '1194000000' + i);
  await recomeca();
  await db.exec(`update historico set em = em - interval '1 hour'`); // cancelamentos dos testes anteriores ficam fora da janela
  for (let i = 0; i < 5; i++) await como('authenticated', EMAIL_ADMIN, () => q(`update horarios set status = 'livre', nome = null, servico = null, telefone = null, pedido_em = null where id = $1`, [g4[i]]));
  ok((await q(`select count(*)::int n from alertas where tipo = 'cancelamentos'`))[0].n === 0, '5 cancelamentos seguidos ainda não geram alerta');
  await como('authenticated', EMAIL_ADMIN, () => q(`delete from horarios where id = $1`, [g4[5]]));
  ok((await q(`select count(*)::int n from alertas where tipo = 'cancelamentos' and nivel = 'grave'`))[0].n === 1, 'o 6º cancelamento em 10 minutos gera alerta grave');

  // aparelhos conectados e acesso novo
  const amanda = (await q(`select id from auth.users where email = $1`, [EMAIL_ADMIN]))[0].id;
  const [s1] = await q(`insert into auth.sessions (user_id, user_agent) values ($1, 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1') returning id`, [amanda]);
  const sitA = async (sessao) => (await como('authenticated', EMAIL_ADMIN, () => q('select public.situacao_guardiao() s'), { sessao }))[0].s;
  const a1 = await sitA(s1.id);
  ok(a1.aparelhos.length === 1 && a1.aparelhos[0].atual === true, 'situação mostra o aparelho conectado e marca "este aparelho"');
  ok((await q(`select count(*)::int n from alertas where tipo = 'aparelho'`))[0].n === 0, 'o primeiro aparelho não gera alerta');
  await q(`insert into auth.sessions (user_id, user_agent) values ($1, 'python-requests/2.31')`, [amanda]);
  const a2 = await sitA(s1.id);
  ok(a2.aparelhos.length === 2 && a2.alertas.some((x) => x.tipo === 'aparelho' && /python/.test(x.detalhe)), 'um login novo em outro aparelho gera alerta de "Novo acesso ao painel"');
  await sitA(s1.id);
  ok((await q(`select count(*)::int n from alertas where tipo = 'aparelho'`))[0].n === 1, 'e o alerta não se repete');
  ok(a2.nao_vistos > 0 && (await como('authenticated', EMAIL_ADMIN, () => q('select public.marcar_alertas_vistos() n')))[0].n === a2.nao_vistos, 'a Amanda marca os alertas como vistos');
  ok((await como('anon', null, () => q('select public.guardiao_publico() g')))[0].g.graves === 0, 'e o guardião público volta a mostrar zero alertas graves');
  ok((await como('authenticated', 'outra@pessoa.com', () => q('select public.situacao_guardiao() s')))[0].s === null, 'outra conta não vê a situação do guardião');

  // ninguém mexe no guardião por fora
  for (const t of ['guardiao', 'alertas', 'eventos', 'aparelhos_vistos']) {
    ok(!!(await como('anon', null, () => tenta(q(`select * from ${t}`)))).erro && !!(await como('authenticated', EMAIL_ADMIN, () => tenta(q(`select * from ${t}`)))).erro, `a tabela ${t} só é acessada pelas funções do guardião`);
  }
  for (const f of [`public.alerta('x', 'grave', 'falso', 'falso', null)`, 'public.vigia()', 'public.origem_pedido()', 'public.situacao_guardiao()', 'public.marcar_alertas_vistos()']) {
    ok(!!(await como('anon', null, () => tenta(q(`select ${f}`)))).erro, `visitante não chama ${f.split('(')[0]}`);
  }
  ok(!!(await como('authenticated', EMAIL_ADMIN, () => tenta(q(`select public.alerta('x', 'grave', 'falso', 'falso', null)`)))).erro, 'nem a Amanda cria alertas falsos diretamente');

  // clientes
  await db.exec(`alter table horarios disable trigger trg_horario_passado`);
  await db.exec(`insert into horarios (data, hora, status, nome, telefone, servico, pedido_em) values
    ((public.agora_sp() - interval '60 days')::date, '10:00', 'confirmado', 'Helena Prado', '11950000002', 'Limpeza de pele', now()),
    ((public.agora_sp() - interval '20 days')::date, '10:00', 'confirmado', 'Helena Prado', '11950000002', 'Auriculoterapia', now())`);
  await db.exec(`alter table horarios enable trigger trg_horario_passado`);
  const cli = (await como('authenticated', EMAIL_ADMIN, () => q('select public.clientes_resumo() c')))[0].c;
  const helena = cli.find((x) => x.telefone === '11950000002');
  ok(helena && helena.atendimentos === 2 && helena.proxima && helena.servicos.length === 2, 'ficha da cliente: 2 atendimentos, próximo horário e serviços feitos (' + JSON.stringify(helena) + ')');
  ok(!cli.some((x) => x.nome === 'Marcado por fora'), 'horários "marcado por fora" sem nome não viram cliente');
  ok((await como('authenticated', EMAIL_ADMIN, () => q(`select public.salvar_cliente('11950000002', 'Pele sensível') r`)))[0].r === true, 'Amanda salva uma anotação');
  ok((await como('authenticated', EMAIL_ADMIN, () => q('select public.clientes_resumo() c')))[0].c.find((x) => x.telefone === '11950000002').obs === 'Pele sensível', 'a anotação aparece na ficha');
  ok(!!(await como('anon', null, () => tenta(q('select public.clientes_resumo()')))).erro && !!(await como('anon', null, () => tenta(q(`select public.salvar_cliente('x1', 'y')`)))).erro, 'visitante não vê nem altera clientes');
  ok((await como('authenticated', 'outra@pessoa.com', () => q('select public.clientes_resumo() c')))[0].c === null && (await como('authenticated', 'outra@pessoa.com', () => q(`select public.salvar_cliente('x1', 'y') r`)))[0].r === false, 'outra conta não vê nem altera clientes');
  ok(!!(await como('anon', null, () => tenta(q('select * from clientes')))).erro, 'a tabela de clientes é fechada');

  // notificações no celular (ntfy)
  const env = await q(`select body from net.enviados order by id`);
  const corpos = env.map((e) => e.body), topico = (await q('select ntfy_topico t from guardiao'))[0].t;
  ok(/^amanda-[0-9a-f]{20}$/.test(topico) && corpos.length && corpos.every((b) => b.topic === topico), 'notificações vão só para o canal secreto da Amanda');
  ok(corpos.some((b) => b.title === 'Novo pedido de horário' && /^Bruna pediu (domingo|segunda|terça|quarta|quinta|sexta|sábado), \d\d\/\d\d às \d+h · Auriculoterapia/.test(b.message)), 'pedido novo vira notificação com o primeiro nome, o dia, a hora e o serviço');
  ok(corpos.some((b) => b.title === 'Proteção ligada automaticamente' && b.priority === 5), 'proteção automática vira notificação urgente');
  ok(corpos.some((b) => b.title === 'Novo acesso ao painel'), 'acesso novo ao painel vira notificação');
  ok(!corpos.some((b) => /Alves|Prado|119\d{8}|1196\d{7}/.test(JSON.stringify(b))), 'nenhuma notificação leva telefone nem sobrenome de cliente');
  ok((await como('authenticated', EMAIL_ADMIN, () => q('select public.testar_notificacao() r')))[0].r === true, 'botão de teste da Amanda envia uma notificação');
  ok((await como('authenticated', 'outra@pessoa.com', () => q('select public.testar_notificacao() r')))[0].r === false && !!(await como('anon', null, () => tenta(q(`select public.notificar('x', 'y', 5, 'z')`)))).erro, 'ninguém mais consegue mandar notificação para ela');
  // duração dos procedimentos: a cliente nunca marca colado em outro atendimento
  await recomeca();
  await db.exec(`update servicos set desde = null where id = 'limpeza'`);
  const g5 = await novoDia(16, ['12:00', '13:00', '14:00', '14:30', '15:00', '16:30']);
  const [h12, h13, h14, h1430, h15, h1630] = g5;
  ok(await pedirDe(null, h13, 'Lara Limpeza', '11930000001', 'Limpeza de pele') === 'ok', 'limpeza de pele (1h30) às 13h é aceita');
  ok(await pedirDe(null, h14, 'Bia Colada', '11930000002') === 'conflito', 'auriculoterapia às 14h é recusada: a limpeza das 13h vai até 14h30');
  ok((await q('select status from horarios where id = $1', [h14]))[0].status === 'livre', 'e o horário das 14h continua livre, sem dados');
  ok(await pedirDe(null, h12, 'Clara Antes', '11930000003', 'Limpeza de pele') === 'conflito', 'limpeza às 12h é recusada: terminaria 13h30, em cima da cliente das 13h');
  ok(await pedirDe(null, h12, 'Clara Antes', '11930000003') === 'ok', 'auriculoterapia (1h) às 12h é aceita: termina às 13h, exatamente quando a outra começa');
  ok(await pedirDe(null, h1430, 'Duda Depois', '11930000004') === 'ok', 'auriculoterapia às 14h30 é aceita: começa quando a limpeza termina');
  ok(await pedirDe(null, h15, 'Eva Colada', '11930000005') === 'conflito', 'auriculoterapia às 15h é recusada: a das 14h30 vai até 15h30');
  const ag5 = await como('anon', null, () => q('select hora, status, ate::text ate from public.agenda_publica() where data = (public.agora_sp() + interval \'16 days\')::date order by hora'));
  const ate13 = ag5.find((x) => x.hora === '13:00');
  ok(ate13.status === 'ocupado' && /14:30:00$/.test(ate13.ate) && ag5.find((x) => x.hora === '14:00').ate === null, 'agenda pública diz até quando cada horário está ocupado (13h até 14h30), sem dados da cliente');
  await como('authenticated', EMAIL_ADMIN, () => q(`update servicos set duracao = 30 where id = 'auriculo'`));
  ok(await pedirDe(null, h15, 'Eva Colada', '11930000005') === 'ok', 'a Amanda muda a auriculoterapia para 30 min e a regra acompanha: 15h passa a caber');
  await como('authenticated', EMAIL_ADMIN, () => q(`update servicos set duracao = 60 where id = 'auriculo'`));
  ok(await pedirDe(null, h1630, 'Fê Tarde', '11930000006', 'Limpeza de pele') === 'ok', 'limpeza às 16h30 é aceita (nada depois)');
  ok(!!(await tenta(q(`update servicos set duracao = 5 where id = 'auriculo'`))).erro && !!(await tenta(q(`update servicos set duracao = 600 where id = 'auriculo'`))).erro, 'duração fora do razoável (5 min ou 10 h) é recusada');
  ok((await q(`select public.duracao_de('Combinado por fora') d, public.duracao_de('LIMPEZA DE PELE') e`))[0].d === 60 && (await q(`select public.duracao_de('LIMPEZA DE PELE') e`))[0].e === 90, 'horário combinado por fora conta 1 hora; o nome do serviço vale em maiúsculas também');
  // rodar a atualização de novo não desfaz a duração que a Amanda escolheu
  await db.exec(`update servicos set duracao = 75 where id = 'limpeza'`);
  await db.exec(fs.readFileSync(path.join(RAIZ, 'supabase/atualizacao.sql'), 'utf8'));
  ok((await q(`select duracao from servicos where id = 'limpeza'`))[0].duracao === 75, 'rodar a atualização de novo mantém a duração escolhida pela Amanda');
  ok((await q(`select detalhe from servicos where id = 'auriculo'`))[0].detalhe === 'Dores, ansiedade e sono', 'auriculoterapia aparece com "Dores, ansiedade e sono"');
  await db.exec(`update servicos set duracao = 90 where id = 'limpeza'`);

  // personalização dos serviços pelo painel
  await como('authenticated', EMAIL_ADMIN, () => q(`update servicos set preco = 90, preco_antes = 120, preco_obs = 'por sessão', beneficios = array['Um', 'Dois', 'Três'] where id = 'auriculo'`));
  const au = (await como('anon', null, () => q(`select * from public.servicos_publicos() where id = 'auriculo'`)))[0];
  ok(au.preco == 90 && au.preco_antes == 120 && au.preco_obs === 'por sessão' && au.beneficios.join() === 'Um,Dois,Três', 'a Amanda muda preço, preço antes da promoção, observação e benefícios, e o site recebe');
  ok(!!(await como('authenticated', EMAIL_ADMIN, () => tenta(q(`update servicos set beneficios = array['1', '2', '3', '4'] where id = 'auriculo'`)))).erro, 'no máximo 3 benefícios');
  ok(!!(await como('authenticated', EMAIL_ADMIN, () => tenta(q(`update servicos set beneficios = array[repeat('x', 41)] where id = 'auriculo'`)))).erro, 'benefício com mais de 40 letras é recusado');
  ok(!!(await como('authenticated', EMAIL_ADMIN, () => tenta(q(`update servicos set preco = -1 where id = 'auriculo'`)))).erro, 'preço negativo é recusado');
  await db.exec(fs.readFileSync(path.join(RAIZ, 'supabase/atualizacao.sql'), 'utf8'));
  ok((await q(`select preco from servicos where id = 'auriculo'`))[0].preco == 90, 'rodar a atualização de novo mantém os preços e textos da Amanda');
  ok(!!(await como('authenticated', 'outra@pessoa.com', () => tenta(q(`update servicos set preco = 1 where id = 'auriculo' returning id`)))).linhas?.length === false || (await q(`select preco from servicos where id = 'auriculo'`))[0].preco == 90, 'outra conta não muda preço');
  await db.exec(`update servicos set preco = null, preco_antes = null, preco_obs = null where id = 'auriculo'`);

  // resumo das 6h
  const job = (await q(`select schedule, command from cron.job where jobname = 'amanda-resumo-do-dia'`))[0];
  ok(job && job.schedule === '0 9 * * *' && /resumo_do_dia/.test(job.command), 'resumo agendado todo dia às 9h UTC (6h em Brasília)');
  await db.exec(`delete from horarios where data = public.agora_sp()::date`);
  const antesR = (await q('select count(*)::int n from net.enviados'))[0].n;
  ok((await q('select public.resumo_do_dia() r'))[0].r === 'vazio' && (await q('select count(*)::int n from net.enviados'))[0].n === antesR, 'dia sem agendamento: nenhuma notificação de manhã');
  await db.exec(`alter table horarios disable trigger trg_horario_passado`);
  await db.exec(`insert into horarios (data, hora, status, nome, telefone, servico, pedido_em) values
    (public.agora_sp()::date, '13:00', 'confirmado', 'Hoje Um', '11920000001', 'Auriculoterapia', now()),
    (public.agora_sp()::date, '15:30', 'confirmado', 'Hoje Dois', '11920000002', 'Auriculoterapia', now()),
    (public.agora_sp()::date, '17:00', 'pedido', 'Hoje Tres', '11920000003', 'Auriculoterapia', now()),
    (public.agora_sp()::date, '18:00', 'livre', null, null, null, null)`);
  await db.exec(`alter table horarios enable trigger trg_horario_passado`);
  ok((await q('select public.resumo_do_dia() r'))[0].r === 'enviado', 'dia com agendamentos: o resumo é enviado');
  const res = (await q('select body from net.enviados order by id desc limit 1'))[0].body;
  const esperado = 'Você tem 3 agendamentos para hoje:\n• 13h Hoje · Auriculoterapia\n• 15h30 Hoje · Auriculoterapia\n• 17h Hoje · Auriculoterapia (falta confirmar)';
  ok(res.title === 'Bom dia! Sua agenda de hoje' && res.message === esperado, 'resumo com hora, primeiro nome e procedimento de cada cliente: ' + res.message.replace(/\n/g, ' / '));
  ok(!/ Um|Dois|Tres|1192/.test(JSON.stringify(res)), 'o resumo leva só o primeiro nome, nunca o sobrenome nem o telefone');
  ok((await como('authenticated', EMAIL_ADMIN, () => q('select public.enviar_resumo_agora() r')))[0].r === 'enviado' && (await como('authenticated', 'outra@pessoa.com', () => q('select public.enviar_resumo_agora() r')))[0].r === 'sem_acesso', 'a Amanda pode pedir o resumo na hora; outra conta não');
  ok(!!(await como('anon', null, () => tenta(q('select public.resumo_do_dia()')))).erro, 'visitante não dispara o resumo');
  // lembretes de clientes no resumo: nos 3 dias antes da data e no próprio dia (só o primeiro nome)
  await db.exec(`insert into retornos (profissional, nome, telefone, servico, data, obs, status) values
    ('amanda', 'Clara Lembrete Silva', '11920000010', 'Limpeza de pele', public.agora_sp()::date + 3, 'a sua pele', 'pendente'),
    ('amanda', 'Duda Lembrete', '11920000011', 'Auriculoterapia', public.agora_sp()::date, 'o seu sono', 'pendente'),
    ('amanda', 'Eva Longe', '11920000012', 'Auriculoterapia', public.agora_sp()::date + 4, null, 'pendente'),
    ('amanda', 'Fabi Feito', '11920000013', 'Auriculoterapia', public.agora_sp()::date + 1, null, 'agendou'),
    ('amanda', 'Gabi Passou', '11920000014', 'Auriculoterapia', public.agora_sp()::date - 1, null, 'pendente')`);
  ok((await q('select public.resumo_do_dia() r'))[0].r === 'enviado', 'resumo com agenda e lembretes é enviado');
  const resL = (await q('select body from net.enviados order by id desc limit 1'))[0].body;
  const dataTxt = async (n) => (await q(`select to_char(public.agora_sp()::date + ${n}, 'DD/MM') t`))[0].t;
  ok(resL.title === 'Bom dia! Sua agenda de hoje' && resL.message.endsWith(`\n\nLembrete para falar com:\n• Duda: hoje (${await dataTxt(0)})\n• Clara: daqui a 3 dias (${await dataTxt(3)})`), 'resumo: a agenda e, embaixo, os lembretes de clientes (hoje e daqui a 3 dias): ' + resL.message.replace(/\n/g, ' / '));
  ok(!/Eva|Fabi|Gabi|Silva|pele|sono|1192/.test(resL.message), 'resumo: fora dos 3 dias, já resolvido ou atrasado não entra; nada de sobrenome, telefone ou assunto de saúde');
  await db.exec(`delete from horarios where data = public.agora_sp()::date`);
  ok((await q('select public.resumo_do_dia() r'))[0].r === 'enviado', 'dia sem agenda, mas com lembrete: o resumo vai assim mesmo');
  const resS = (await q('select body from net.enviados order by id desc limit 1'))[0].body;
  ok(resS.title === 'Bom dia! Lembretes de clientes' && resS.message.startsWith('Lembrete para falar com:\n• Duda: hoje') && resS.tags.includes('bell'), 'resumo só com lembretes: título "Lembretes de clientes"');
  for (const n of [2, 1]) { await db.exec(`update retornos set data = public.agora_sp()::date + ${n} where nome = 'Clara Lembrete Silva'`); await q('select public.resumo_do_dia()'); }
  ok(/Clara: amanhã/.test((await q('select body from net.enviados order by id desc limit 1'))[0].body.message), 'resumo: o lembrete aparece nos 3 dias seguidos antes da data (3, 2 e 1 dia antes)');
  await db.exec(`delete from retornos where nome in ('Clara Lembrete Silva', 'Duda Lembrete', 'Eva Longe', 'Fabi Feito', 'Gabi Passou')`);
  ok((await como('authenticated', EMAIL_ADMIN, () => q('select public.situacao_guardiao() s')))[0].s.resumo === true, 'o painel sabe que o resumo das 6h está ligado');

  const hc = (await q(`select public.quando_texto('2026-11-14', '13:30') t, public.quando_texto('2026-11-14', '09:00') u`))[0];
  ok(hc.t === 'sábado, 14/11 às 13h30' && hc.u === 'sábado, 14/11 às 9h', 'texto do dia e hora: ' + hc.t + ' / ' + hc.u);
}

// 10. Seus números: atendimentos e faturamento (relógio fixo em 20/10/2026 às 15h)
{
  const nb = await criarBanco();
  const nq = async (s, p) => (await nb.db.query(s, p)).rows;
  const comoAmanda = (s, p) => nb.como('authenticated', EMAIL_ADMIN, () => nq(s, p));
  await nb.db.exec(`create or replace function public.agora_sp() returns timestamp language sql stable set search_path = '' as $$ select timestamp '2026-10-20 15:00' $$`);
  await nb.db.exec(`update servicos set preco = 80 where id = 'auriculo'; update servicos set desde = null where id = 'limpeza'; update guardiao set max_10min = 1000, max_hora = 1000, max_origem_hora = 1000;
    insert into servicos (id, nome, ativo, ordem, duracao) values ('massagem', 'Massagem', true, 3, 60)`);
  await nb.db.exec(`alter table horarios disable trigger trg_horario_passado`);
  const marca = async (data, hora, status, nome, tel, servico, extra = {}) => (await nq(
    `insert into horarios (data, hora, status, nome, telefone, servico, pedido_em, valor) values ($1, $2, $3, $4, $5, $6, now(), $7) returning id, valor`,
    [data, hora, status, nome, tel, servico, extra.valor ?? null]))[0];
  await marca('2026-10-05', '10:00', 'confirmado', 'Maria Silva', '11911110001', 'Auriculoterapia');
  const cortesia = await marca('2026-10-12', '10:00', 'confirmado', 'Maria Silva', '11911110001', 'Auriculoterapia', { valor: 0 });
  const limpezaOut = await marca('2026-10-15', '14:00', 'confirmado', 'Joana Lima', '11911110002', 'Limpeza de pele');
  await marca('2026-10-18', '09:00', 'confirmado', 'Marcado por fora', null, 'Combinado por fora');
  const rita = await marca('2026-10-19', '11:00', 'confirmado', 'Rita Souza', '11911110003', 'Auriculoterapia');
  await marca('2026-10-20', '14:30', 'confirmado', 'Bia', null, 'Auriculoterapia');
  await marca('2026-10-20', '16:00', 'confirmado', 'Cris Melo', '11911110005', 'Limpeza de pele');
  await marca('2026-10-28', '10:00', 'confirmado', 'Duda Reis', '11911110006', 'Auriculoterapia');
  await marca('2026-11-03', '10:00', 'confirmado', 'Eva Nunes', '11911110007', 'Auriculoterapia');
  await marca('2026-10-25', '10:00', 'pedido', 'Fê Rocha', '11911110008', 'Auriculoterapia');
  await marca('2026-09-10', '10:00', 'confirmado', 'Joana Lima', '11911110002', 'Auriculoterapia', { valor: 70 });
  await marca('2026-09-20', '10:00', 'confirmado', 'Gabi Prado', '11911110004', 'Limpeza de pele');
  const massagem = await marca('2026-08-15', '10:00', 'confirmado', 'Helô', null, 'Massagem');
  await nb.db.exec(`alter table horarios enable trigger trg_horario_passado`);
  ok(cortesia.valor == 0 && limpezaOut.valor == 75 && massagem.valor === null, 'cada atendimento guarda o preço do serviço na hora em que foi marcado (cortesia fica 0; serviço sem preço fica sem valor)');
  await nb.db.exec(`update servicos set preco = 100 where id = 'massagem'`);

  // "não veio"
  const futuro = (await nq(`select id from horarios where nome = 'Duda Reis'`))[0].id;
  await comoAmanda(`update horarios set faltou = true where id = $1`, [futuro]);
  ok((await nq(`select faltou from horarios where id = $1`, [futuro]))[0].faltou === false, '"não veio" não vale para atendimento que ainda não aconteceu');
  await comoAmanda(`update horarios set faltou = true where id = $1`, [rita.id]);
  ok((await nq(`select faltou from horarios where id = $1`, [rita.id]))[0].faltou === true, 'a Amanda marca que a cliente não veio');
  ok((await nq(`select obs, quem from historico where horario_id = $1 order by id desc limit 1`, [rita.id]))[0]?.obs === 'faltou', 'o histórico registra que a cliente não veio');
  const cli = (await comoAmanda(`select public.clientes_resumo() j`))[0].j;
  const ritaCli = cli.find((x) => x.nome === 'Rita Souza');
  ok(ritaCli && ritaCli.atendimentos === 0 && ritaCli.faltas === 1 && ritaCli.ultima === null, 'na ficha da cliente, a falta não conta como atendimento nem como última vez');

  const n = (await comoAmanda(`select public.meus_numeros() j`))[0].j;
  ok(n.hoje === '2026-10-20', 'números calculados no dia de São Paulo');
  ok(n.mes.atendimentos === 5 && Number(n.mes.faturamento) === 235 && n.mes.sem_valor === 1, `mês: 5 atendimentos e R$ 235 (cortesia conta R$ 0, falta fica de fora, horário que já começou conta) — veio ${n.mes.atendimentos} e R$ ${n.mes.faturamento}`);
  ok(n.marcados.atendimentos === 2 && Number(n.marcados.faturamento) === 155, `ainda marcados no mês: 2 (R$ 155); pedido sem confirmar e mês que vem ficam de fora — veio ${n.marcados.atendimentos} e R$ ${n.marcados.faturamento}`);
  ok(n.anterior.atendimentos === 2 && Number(n.anterior.faturamento) === 145, 'mês passado: 2 atendimentos e R$ 145');
  ok(n.meses.length === 6 && n.meses[0].mes === '2026-05-01' && n.meses[5].mes === '2026-10-01' && n.meses[3].atendimentos === 1 && Number(n.meses[3].faturamento) === 100, 'últimos 6 meses; atendimento sem valor usa o preço atual do serviço (massagem de agosto = R$ 100)');
  ok(n.servicos.map((s) => s.servico + ':' + s.atendimentos + ':' + Number(s.faturamento)).join() === 'Auriculoterapia:3:160,Combinado por fora:1:0,Limpeza de pele profunda:1:75', 'mês separado por serviço: ' + n.servicos.map((s) => s.servico + ' ' + s.atendimentos).join(', '));
  ok(n.total.atendimentos === 8 && Number(n.total.faturamento) === 480 && n.total.clientes === 5 && n.total.desde === '2026-08-15', `desde o começo: 8 atendimentos, R$ 480, 5 clientes diferentes ("marcado por fora" não conta como cliente) — veio ${n.total.atendimentos}, R$ ${n.total.faturamento}, ${n.total.clientes}`);
  ok(n.faltas === 1 && n.meta === null, 'conta as faltas; sem meta definida');

  // faturamento detalhado (filtros do painel): bate com Seus números
  const soma = (l) => l.filter((r) => !r.faltou).reduce((t, r) => t + Number(r.valor ?? 0), 0);
  const fOut = (await comoAmanda(`select public.faturamento('2026-10-01', '2026-10-31') j`))[0].j;
  ok(fOut.linhas.filter((r) => !r.faltou).length === 5 && soma(fOut.linhas) === 235 && fOut.linhas.filter((r) => r.faltou).length === 1, 'faturamento detalhado de outubro: os mesmos 5 atendimentos e R$ 235 de Seus números; a falta vem marcada');
  ok(!fOut.linhas.some((r) => r.nome === 'Duda Reis') && fOut.linhas.every((r) => r.data + ' ' + r.hora <= '2026-10-20 15:00'), 'faturamento detalhado: o que ainda não aconteceu fica de fora');
  ok(fOut.desde === '2026-08-15' && fOut.hoje === '2026-10-20', 'faturamento detalhado: diz desde quando há atendimentos (a inauguração)');
  const fTudo = (await comoAmanda(`select public.faturamento('2016-10-25', '2026-10-20') j`))[0].j.linhas;
  ok(fTudo.filter((r) => !r.faltou).length === 8 && soma(fTudo) === 480 && new Set(fTudo.filter((r) => !r.faltou && r.cli).map((r) => r.cli)).size === 5, 'faturamento desde a inauguração: 8 atendimentos, R$ 480 e 5 clientes, igual a Seus números');
  ok(fTudo.every((r) => !('telefone' in r)), 'faturamento detalhado: a resposta não traz telefone');
  ok((await comoAmanda(`select public.faturamento('2026-10-31', '2026-10-01') j`))[0].j === null && (await comoAmanda(`select public.faturamento('2010-01-01', '2026-10-20') j`))[0].j === null, 'faturamento detalhado: período ao contrário ou longo demais é recusado');
  ok(!!(await nb.como('anon', null, () => tenta(nq(`select public.faturamento('2026-10-01', '2026-10-31')`)))).erro && (await nb.como('authenticated', 'outra@pessoa.com', () => nq(`select public.faturamento('2026-10-01', '2026-10-31') j`)))[0].j === null, 'faturamento detalhado: visitante e outra conta não veem nada');

  // meta do mês
  ok((await comoAmanda(`select public.definir_meta(0) r`))[0].r === false && (await comoAmanda(`select public.definir_meta(-5) r`))[0].r === false, 'meta zero ou negativa é recusada');
  ok((await comoAmanda(`select public.definir_meta(2000) r`))[0].r === true && Number((await comoAmanda(`select public.meus_numeros() j`))[0].j.meta) === 2000, 'a Amanda define a meta do mês (R$ 2.000)');
  await nb.db.exec(fs.readFileSync(path.join(RAIZ, 'supabase/atualizacao.sql'), 'utf8'));
  ok(Number((await comoAmanda(`select public.meus_numeros() j`))[0].j.meta) === 2000 && (await nq(`select valor from horarios where id = $1`, [cortesia.id]))[0].valor == 0, 'rodar a atualização de novo mantém a meta e os valores');

  // privacidade
  ok(!!(await nb.como('anon', null, () => tenta(nq(`select public.meus_numeros()`)))).erro && !!(await nb.como('anon', null, () => tenta(nq(`select public.definir_meta(1)`)))).erro, 'visitante não vê os números nem muda a meta');
  ok((await nb.como('authenticated', 'outra@pessoa.com', () => nq(`select public.meus_numeros() j, public.definir_meta(1) m`)))[0].j === null && Number((await comoAmanda(`select public.meus_numeros() j`))[0].j.meta) === 2000, 'outra conta recebe nada e não muda a meta');
  ok(!!(await nb.como('authenticated', 'outra@pessoa.com', () => tenta(nq(`select * from painel_config`)))).erro && !!(await nb.como('anon', null, () => tenta(nq(`select * from painel_config`)))).erro, 'a tabela da meta não abre direto para ninguém');
  ok(!Object.keys((await nb.como('anon', null, () => nq(`select * from public.agenda_publica() limit 1`)))[0] || {}).some((k) => /valor|falt/.test(k)), 'a agenda pública não mostra valor nem falta');

  // valor ao longo do caminho: pedido do site, confirmação, troca de serviço, ajuste, cancelamento e remarcação
  await nb.db.exec(`insert into horarios (data, hora) values ('2026-10-30', '10:00'), ('2026-10-30', '13:00'), ('2026-10-31', '10:00')`);
  const [l1, l2, l3] = (await nq(`select id from horarios where status = 'livre' and data >= '2026-10-30' order by data, hora`)).map((r) => r.id);
  ok((await nb.como('anon', null, async () => (await nq(`select public.pedir_horario($1, 'Limpeza de pele', 'Lara Dias', '11911110009') r`, [l1]))[0].r)) === 'ok', 'pedido pelo site');
  const val = async (id) => Number((await nq(`select valor from horarios where id = $1`, [id]))[0].valor);
  ok(await val(l1) === 75, 'o pedido do site já guarda o preço que a cliente viu (R$ 75)');
  await comoAmanda(`update servicos set preco = 120 where id = 'limpeza'`);
  await comoAmanda(`update horarios set status = 'confirmado' where id = $1`, [l1]);
  ok(await val(l1) === 75, 'o preço do serviço sobe para R$ 120, mas quem já tinha marcado continua com R$ 75');
  await comoAmanda(`update horarios set servico = 'Auriculoterapia' where id = $1`, [l1]);
  ok(await val(l1) === 80, 'trocou o serviço sem mexer no valor: vale o preço do serviço novo');
  await comoAmanda(`update horarios set valor = 50 where id = $1`, [l1]);
  ok(await val(l1) === 50 && (await nq(`select obs from historico where horario_id = $1 order by id desc limit 1`, [l1]))[0].obs === 'editado', 'a Amanda ajusta o valor (desconto) e o histórico registra a edição');
  await comoAmanda(`update horarios set servico = 'Limpeza de pele', valor = 60 where id = $1`, [l1]);
  ok(await val(l1) === 60, 'trocou o serviço e escreveu o valor: vale o que ela escreveu');
  ok((await comoAmanda(`select public.remarcar($1, $2) r`, [l1, l2]))[0].r === 'ok' && await val(l2) === 60 && (await nq(`select valor from horarios where id = $1`, [l1]))[0].valor === null, 'remarcar leva o valor combinado para o novo horário');
  await comoAmanda(`update horarios set status = 'livre', nome = null, servico = null, telefone = null, pedido_em = null, lembrete_em = null where id = $1`, [l2]);
  ok((await nq(`select valor, faltou from horarios where id = $1`, [l2]))[0].valor === null, 'horário cancelado volta a ficar sem valor');
  ok(!!(await comoAmanda(`select 1`).then(() => tenta(nq(`update horarios set valor = -1 where nome = 'Cris Melo'`)))).erro, 'valor negativo é recusado');
  await comoAmanda(`update horarios set faltou = false where id = $1`, [rita.id]);
  ok((await nq(`select obs from historico where horario_id = $1 order by id desc limit 1`, [rita.id]))[0].obs === 'veio', 'desfazer o "não veio" fica no histórico');
}

// 11. Banco antigo: quem já estava marcado ganha o valor do serviço
{
  const velho = await criarBanco({ schema: path.join(RAIZ, 'tests/fixtures/schema-antes-da-atualizacao-2.sql') });
  await velho.db.exec(`alter table horarios disable trigger all`);
  await velho.db.exec(`insert into horarios (data, hora, status, nome, telefone, servico, pedido_em) values
    ((public.agora_sp() + interval '5 days')::date, '10:00', 'confirmado', 'Lia Antiga', '11922220001', 'Limpeza de pele', now()),
    ((public.agora_sp() + interval '5 days')::date, '13:00', 'confirmado', 'Ana Antiga', '11922220002', 'Auriculoterapia', now()),
    ((public.agora_sp() + interval '5 days')::date, '15:00', 'livre', null, null, null, null)`);
  await velho.db.exec(`alter table horarios enable trigger all`);
  const r = await tenta(velho.db.exec(ATUALIZACAO));
  ok(!r.erro, 'atualização com os números roda em cima de um banco antigo' + (r.erro ? ': ' + r.erro : ''));
  const v = await velho.db.query(`select hora, valor, faltou from horarios order by hora`);
  ok(v.rows.map((x) => x.hora + ':' + (x.valor === null ? '-' : Number(x.valor)) + ':' + x.faltou).join() === '10:00:75:false,13:00:-:false,15:00:-:false', 'limpeza já marcada ganha R$ 75; auriculoterapia ainda sem preço fica sem valor; horário livre fica vazio');
}

// 12. Várias profissionais numa agenda só (Studio La Rocha)
{
  const sal = await criarBanco();
  const nq = async (s, p) => (await sal.db.query(s, p)).rows;
  const SANDRA = 'sandra@teste.com', BIA = 'bia@teste.com';
  await sal.db.exec(`insert into auth.users (email) values ('${SANDRA}'), ('${BIA}')`);
  const comoQ = (email, s, p) => sal.como(email ? 'authenticated' : 'anon', email, () => nq(s, p));
  const tentaQ = (email, s, p) => sal.como(email ? 'authenticated' : 'anon', email, () => tenta(nq(s, p)));

  ok((await nq(`select string_agg(id || ':' || papel, ',' order by ordem) l from profissionais`))[0].l === 'amanda:socia,sandra:socia', 'o banco já nasce com a Amanda e a Sandra como sócias');
  ok((await nq(`select count(*)::int n from horarios where profissional <> 'amanda'`))[0].n === 0 && (await nq(`select count(*)::int n from servicos where profissional <> 'amanda'`))[0].n === 0, 'tudo o que já existia fica sendo da Amanda');
  ok((await comoQ(SANDRA, `select public.quem_sou() q`))[0].q === null, 'a Sandra ainda não entra enquanto o e-mail dela não for cadastrado');
  await comoQ(EMAIL_ADMIN, `update profissionais set email = $1 where id = 'sandra'`, [SANDRA]);
  const qs = (await comoQ(SANDRA, `select public.quem_sou() q`))[0].q;
  ok(qs && qs.profissional === 'sandra' && qs.socia === true, 'a Amanda cadastra o e-mail da Sandra e ela entra como sócia');
  await nq(`update profissionais set aniversario = '07-31' where id = 'amanda'`);
  ok((await comoQ(EMAIL_ADMIN, `select public.quem_sou() q`))[0].q.aniversario === '07-31' && (await comoQ(SANDRA, `select public.quem_sou() q`))[0].q.aniversario === null, 'aniversário: fica no banco e só volta para a própria profissional');
  ok(!!(await tenta(nq(`update profissionais set aniversario = '31/07' where id = 'amanda'`))).erro, 'aniversário: só aceita o formato MM-DD');
  ok(!!(await tentaQ(BIA, `insert into profissionais (id, nome, email, papel) values ('bia', 'Bia', $1, 'socia')`, [BIA])).erro, 'quem não é sócia não se cadastra sozinha');
  await comoQ(SANDRA, `insert into profissionais (id, nome, email, papel, ordem) values ('bia', 'Bia', $1, 'parceira', 3)`, [BIA]);
  const qb = (await comoQ(BIA, `select public.quem_sou() q`))[0].q;
  ok(qb && qb.profissional === 'bia' && qb.socia === false, 'a Sandra cadastra uma parceira (Bia), que entra só como parceira');
  ok((await comoQ(BIA, `update profissionais set papel = 'socia' where id = 'bia' returning id`)).length === 0 && (await nq(`select papel from profissionais where id = 'bia'`))[0].papel === 'parceira', 'a parceira não consegue se promover a sócia');
  ok((await comoQ(BIA, `select id from profissionais`)).map((r) => r.id).join() === 'bia', 'a parceira só enxerga o próprio cadastro');

  // serviços: a limpeza da Amanda e a massagem da Bia usam a maca
  await comoQ(EMAIL_ADMIN, `update servicos set recurso = 'maca' where id = 'limpeza'`);
  await comoQ(EMAIL_ADMIN, `update servicos set desde = null`);
  await comoQ(BIA, `insert into servicos (id, nome, profissional, duracao, recurso) values ('bia-massagem', 'Massagem', 'bia', 60, 'maca')`);
  ok(!!(await tentaQ(BIA, `insert into servicos (id, nome, profissional) values ('bia-falso', 'Falso', 'amanda')`)).erro, 'a parceira não cria serviço na agenda da Amanda');
  await comoQ(SANDRA, `insert into servicos (id, nome, profissional, duracao, recurso) values ('sandra-manicure', 'Manicure', 'sandra', 60, 'mesa-unhas')`);

  // horários: o mesmo dia e hora para três profissionais
  const dia = (await nq(`select (public.agora_sp() + interval '6 days')::date::text d`))[0].d;
  await comoQ(EMAIL_ADMIN, `insert into horarios (data, hora) values ($1, '14:00'), ($1, '16:00')`, [dia]);
  await comoQ(BIA, `insert into horarios (data, hora, profissional) values ($1, '14:00', 'bia'), ($1, '14:30', 'bia'), ($1, '16:00', 'bia')`, [dia]);
  await comoQ(SANDRA, `insert into horarios (data, hora, profissional) values ($1, '14:00', 'sandra')`, [dia]);
  ok((await nq(`select count(*)::int n from horarios where data = $1 and hora = '14:00'`, [dia]))[0].n === 3, 'o mesmo dia e hora podem existir para profissionais diferentes');
  ok(!!(await tentaQ(BIA, `insert into horarios (data, hora, profissional) values ($1, '14:00', 'bia')`, [dia])).erro, 'mas a mesma profissional não repete dia e hora');
  ok(!!(await tentaQ(BIA, `insert into horarios (data, hora, profissional) values ($1, '18:00', 'amanda')`, [dia])).erro, 'a parceira não abre horário na agenda da Amanda');
  const id = async (prof, hora) => (await nq(`select id from horarios where profissional = $1 and data = $2 and hora = $3`, [prof, dia, hora]))[0].id;
  const a14 = await id('amanda', '14:00'), a16 = await id('amanda', '16:00'), b14 = await id('bia', '14:00'), b1430 = await id('bia', '14:30'), b16 = await id('bia', '16:00'), s14 = await id('sandra', '14:00');

  // quem vê o quê
  ok((await comoQ(BIA, `select profissional from horarios`)).every((r) => r.profissional === 'bia'), 'a parceira só vê os próprios horários');
  ok((await comoQ(SANDRA, `select distinct profissional from horarios order by 1`)).map((r) => r.profissional).join() === 'amanda,bia,sandra', 'a Sandra (sócia) vê a agenda de todas');
  ok((await comoQ(EMAIL_ADMIN, `select distinct profissional from horarios order by 1`)).map((r) => r.profissional).join() === 'amanda,bia,sandra', 'a Amanda (sócia) também vê a agenda de todas');
  ok((await comoQ(BIA, `update horarios set status = 'confirmado', nome = 'X' where id = $1 returning id`, [a16])).length === 0, 'a parceira não altera horário da Amanda');
  ok((await comoQ(BIA, `delete from horarios where id = $1 returning id`, [s14])).length === 0, 'nem apaga horário da Sandra');

  // site: cada agenda separada, ou todas juntas
  const pubA = await comoQ(null, `select * from public.agenda_publica('amanda')`);
  ok(pubA.length && pubA.every((r) => r.profissional === 'amanda'), 'o site da Amanda recebe só os horários dela');
  ok(new Set((await comoQ(null, `select profissional from public.agenda_publica()`)).map((r) => r.profissional)).size === 3, 'a página do salão recebe os horários de todas');
  ok((await comoQ(null, `select * from public.servicos_publicos('bia')`)).map((r) => r.nome + ':' + r.recurso).join() === 'Massagem:maca', 'o site recebe os serviços de cada profissional, com o recurso que usam');
  ok((await comoQ(null, `select string_agg(id, ',' order by id) l from public.profissionais_publicas()`))[0].l === 'amanda,bia,sandra', 'o site recebe a lista de profissionais (sem e-mail)');
  ok(!('email' in (await comoQ(null, `select * from public.profissionais_publicas()`))[0]), 'e nunca o e-mail delas');

  // pedidos e a trava da maca
  const pedir = (hid, serv, nome, tel) => sal.como('anon', null, async () => (await nq('select public.pedir_horario($1, $2, $3, $4) r', [hid, serv, nome, tel]))[0].r);
  ok(await pedir(b14, 'Auriculoterapia', 'Lia Souza', '11930000001') === 'servico', 'no horário da Bia não dá para pedir serviço da Amanda');
  ok(await pedir(a14, 'Limpeza de pele', 'Lia Souza', '11930000001') === 'ok', 'cliente pede limpeza de pele (maca) com a Amanda às 14h');
  ok(await pedir(b1430, 'Massagem', 'Rosa Lima', '11930000002') === 'conflito', 'massagem (maca) com a Bia às 14h30 é recusada: a maca está com a Amanda');
  ok(await pedir(s14, 'Manicure', 'Rosa Lima', '11930000002') === 'ok', 'manicure com a Sandra às 14h é aceita: não usa a maca');
  const tentaMaca = await tentaQ(BIA, `update horarios set status = 'confirmado', nome = 'Por fora', servico = 'Massagem' where id = $1`, [b14]);
  ok(tentaMaca.erro && /recurso_ocupado/.test(tentaMaca.erro), 'nem pelo painel a Bia consegue marcar a maca ocupada pela Amanda');
  ok(await pedir(b16, 'Massagem', 'Rosa Lima', '11930000002') === 'ok', 'às 16h a maca está livre e a massagem com a Bia é aceita');
  const amanda16 = await tentaQ(EMAIL_ADMIN, `update horarios set status = 'confirmado', nome = 'Por fora', servico = 'Limpeza de pele' where id = $1`, [a16]);
  ok(amanda16.erro && /recurso_ocupado/.test(amanda16.erro), 'e a Amanda não consegue marcar limpeza (maca) às 16h, porque a maca está com a Bia');
  ok(!(await tentaQ(EMAIL_ADMIN, `update horarios set status = 'confirmado', nome = 'Por fora', servico = 'Auriculoterapia' where id = $1`, [a16])).erro, 'mas pode marcar auriculoterapia (sem maca) no mesmo horário');
  const pubT = await comoQ(null, `select * from public.agenda_publica() where id = $1`, [a14]);
  ok(pubT[0].recurso === 'maca' && pubT[0].status === 'ocupado', 'o site sabe que a maca está ocupada às 14h (sem saber quem é a cliente)');

  // remarcar só dentro da mesma agenda
  ok((await comoQ(SANDRA, `select public.remarcar($1, $2) r`, [s14, b1430]))[0].r === 'indisponivel', 'remarcar não leva a cliente da Sandra para a agenda da Bia');
  ok((await comoQ(BIA, `select public.remarcar($1, $2) r`, [a14, b1430]))[0].r === 'sem_acesso', 'a parceira não remarca cliente da Amanda');

  // clientes, números, histórico e notificações de cada uma
  const cliB = (await comoQ(BIA, `select public.clientes_resumo() j`))[0].j;
  ok(cliB.length === 1 && cliB[0].nome === 'Rosa Lima', 'a parceira só vê as próprias clientes');
  const cliS = (await comoQ(SANDRA, `select public.clientes_resumo() j`))[0].j;
  ok(cliS.length === 3 && cliS.some((c) => c.nome === 'Rosa Lima' && c.profissionais.length === 2), 'a sócia vê as clientes de todas juntas (a Rosa, atendida pela Sandra e pela Bia, aparece uma vez só)');
  ok((await comoQ(SANDRA, `select public.clientes_resumo('amanda') j`))[0].j.map((c) => c.nome).sort().join() === 'Lia Souza,Por fora', 'ou só as de uma profissional');
  ok((await comoQ(BIA, `select public.clientes_resumo('amanda') j`))[0].j.every((c) => c.nome === 'Rosa Lima'), 'a parceira pedindo as clientes da Amanda continua vendo só as dela');
  ok((await comoQ(BIA, `select public.salvar_cliente('11930000001', 'anotação', 'amanda') r`))[0].r === false, 'a parceira não escreve anotação na ficha da Amanda');
  ok((await comoQ(BIA, `select public.salvar_cliente('11930000002', 'prefere óleo de lavanda') r`))[0].r === true, 'e escreve na própria');
  ok((await comoQ(SANDRA, `select public.clientes_resumo('sandra') j`))[0].j[0].obs == null, 'a anotação da Bia não aparece na ficha da mesma cliente para a Sandra');
  ok((await comoQ(BIA, `select public.meus_numeros('amanda') j`))[0].j.marcados.atendimentos === (await comoQ(BIA, `select public.meus_numeros() j`))[0].j.marcados.atendimentos, 'nos números, a parceira pedindo os da Amanda recebe só os dela');
  ok((await comoQ(BIA, `select public.definir_meta(500, 'amanda') r`))[0].r === false && (await comoQ(BIA, `select public.definir_meta(800) r`))[0].r === true, 'a parceira define só a própria meta');
  ok((await comoQ(BIA, `select distinct profissional from historico`)).map((r) => r.profissional).join() === 'bia', 'a parceira só vê o histórico dela');
  await sal.db.exec(`delete from net.enviados`);
  await comoQ(EMAIL_ADMIN, `update profissionais set ntfy_topico = 'bia-teste' where id = 'bia'`);
  await comoQ(EMAIL_ADMIN, `update horarios set status = 'livre', nome = null, servico = null, telefone = null, pedido_em = null where id = $1`, [b1430]);
  ok(await pedir(b1430, 'Massagem', 'Nina Reis', '11930000003') === 'conflito', 'a maca continua travada às 14h30 (limpeza da Amanda até 15h30)');
  await comoQ(EMAIL_ADMIN, `insert into horarios (data, hora, profissional) values ($1, '18:00', 'bia')`, [dia]);
  ok(await pedir(await id('bia', '18:00'), 'Massagem', 'Nina Reis', '11930000003') === 'ok', 'pedido para a Bia às 18h é aceito');
  ok((await nq(`select body->>'topic' t from net.enviados order by id desc limit 1`))[0].t === 'bia-teste', 'e o aviso de pedido novo vai para o celular da Bia, não da Amanda');
  const sitB = (await comoQ(BIA, `select public.situacao_guardiao() g`))[0].g;
  ok(sitB && sitB.parceira === true && sitB.ntfy === 'bia-teste' && sitB.alertas.length === 0, 'na Segurança, a parceira vê o código das notificações dela e nenhum alerta do salão');
  ok((await nq(`select count(*)::int n from alertas where tipo = 'intruso'`))[0].n === 0, 'e a parceira abrindo o painel não gera alerta de intruso');

  // contatos: cada profissional cadastra as próprias clientes; depois de salvo, só as sócias alteram
  {
    const cad = (email, nome, tel, prof) => comoQ(email, `select public.cadastrar_contato($1, $2, $3) j`, [nome, tel, prof ?? null]).then((r) => r[0].j);
    ok((await cad(BIA, 'Rosa Lima', '(11) 93000-0099')).r === 'ok', 'contatos: a parceira cadastra uma cliente (nome e WhatsApp)');
    ok((await nq(`select telefone, profissional, criado_por from contatos`))[0].telefone === '11930000099' && (await nq(`select profissional, criado_por from contatos`))[0].profissional === 'bia' && (await nq(`select criado_por from contatos`))[0].criado_por === BIA, 'contatos: o WhatsApp é guardado limpo e o cadastro fica no nome dela');
    ok((await cad(BIA, 'Rosa de novo', '+55 11 93000-0099')).r === 'existe', 'contatos: a mesma cliente (mesmo WhatsApp) não duplica na lista dela');
    ok((await cad(BIA, 'A', '11930000050')).r === 'dados' && (await cad(BIA, 'Ana Souza', '123')).r === 'dados' && (await cad(BIA, 'Ana www.golpe.com', '11930000050')).r === 'dados' && (await cad(BIA, 'Ana Souza', '11111111111')).r === 'dados', 'contatos: nome curto, telefone inválido, link e número repetido são recusados');
    ok((await cad(BIA, 'Cliente da Amanda', '11930000077', 'amanda')).r === 'sem_acesso', 'contatos: a parceira não cadastra na lista de outra profissional');
    ok((await cad('outra@pessoa.com', 'Intrusa', '11930000066')).r === 'sem_acesso', 'contatos: quem não é profissional não cadastra');
    ok(!!(await tentaQ(BIA, `insert into contatos (profissional, nome, telefone) values ('bia', 'Direto', '11930000044')`)).erro, 'contatos: não dá para inserir direto na tabela, só pelo cadastro');
    // travado para a parceira
    ok((await comoQ(BIA, `update contatos set nome = 'Outro nome' where profissional = 'bia' returning id`)).length === 0 && (await nq(`select nome from contatos where profissional = 'bia'`))[0].nome === 'Rosa Lima', 'contatos: depois de cadastrado, a parceira não consegue alterar o nome');
    ok((await comoQ(BIA, `update contatos set telefone = '11930000011' where profissional = 'bia' returning id`)).length === 0, 'contatos: nem o WhatsApp');
    ok((await comoQ(BIA, `delete from contatos where profissional = 'bia' returning id`)).length === 0 && (await nq(`select count(*)::int n from contatos where profissional = 'bia'`))[0].n === 1, 'contatos: nem apagar');
    // vê só os dela; as sócias veem de todas
    await cad(SANDRA, 'Cliente da Sandra', '11930000088');
    ok((await comoQ(BIA, `select nome from contatos`)).map((r) => r.nome).join() === 'Rosa Lima', 'contatos: a parceira só enxerga os que ela cadastrou');
    ok((await comoQ(SANDRA, `select count(*)::int n from contatos`))[0].n === 2 && (await comoQ(EMAIL_ADMIN, `select count(*)::int n from contatos`))[0].n === 2, 'contatos: Sandra e Amanda veem os de todas');
    // lista de clientes: cadastradas aparecem, mesmo sem horário
    const lb = (await comoQ(BIA, `select public.clientes_resumo() j`))[0].j.map((c) => c.nome);
    ok(lb.includes('Rosa Lima') && !lb.includes('Cliente da Sandra'), 'contatos: a Bia vê na lista de clientes a que cadastrou, sem horário, e não a da Sandra');
    ok((await comoQ(SANDRA, `select public.clientes_resumo() j`))[0].j.map((c) => c.nome).includes('Rosa Lima'), 'contatos: a Sandra, em "Todas", vê também a da Bia');
    const rosa = (await comoQ(SANDRA, `select public.clientes_resumo('bia') j`))[0].j.filter((c) => c.telefone === '11930000099');
    ok(rosa.length === 1 && rosa[0].contato_id && rosa[0].atendimentos === 0, 'contatos: a cadastrada aparece uma vez, como cliente nova');
    // quem marca pelo site com a Bia entra sozinha na lista dela; se já era contato, não duplica
    await comoQ(EMAIL_ADMIN, `insert into horarios (data, hora, profissional) values ($1, '19:00', 'bia')`, [dia]);
    ok(await pedir(await id('bia', '19:00'), 'Massagem', 'Rosa Lima', '11930000099') === 'ok', 'contatos: (preparo) a Rosa também marca horário com a Bia pelo site');
    const rosa2 = (await comoQ(BIA, `select public.clientes_resumo() j`))[0].j.filter((c) => c.telefone === '11930000099');
    ok(rosa2.length === 1 && rosa2[0].contato_id, 'contatos: quem já é contato e marca horário aparece uma vez só, com o cadastro');
    ok((await comoQ(BIA, `select public.clientes_resumo() j`))[0].j.some((c) => c.nome === 'Nina Reis'), 'contatos: quem marca pelo site com a Bia entra sozinha na lista dela');
    // as sócias alteram e apagam
    ok((await comoQ(SANDRA, `update contatos set nome = 'Rosa Lima Santos' where profissional = 'bia' returning id`)).length === 1, 'contatos: a Sandra corrige o nome de um contato da Bia');
    ok((await comoQ(EMAIL_ADMIN, `update contatos set telefone = '11930000098' where profissional = 'bia' returning id`)).length === 1, 'contatos: a Amanda corrige o WhatsApp');
    ok((await comoQ(SANDRA, `delete from contatos where profissional = 'sandra' returning id`)).length === 1, 'contatos: a Sandra apaga um contato');
    // anotações: a parceira ainda anota na ficha da própria cliente
    ok((await comoQ(BIA, `select public.salvar_cliente('11930000098', 'alergia a lavanda') r`))[0].r === true, 'contatos: a parceira ainda escreve anotações na ficha das próprias clientes');
    ok((await comoQ(BIA, `select public.clientes_resumo() j`))[0].j.find((c) => c.telefone === '11930000098').obs === 'alergia a lavanda', 'contatos: e a anotação aparece na lista dela');
  }

  // retornos: a profissional combina quando a cliente volta; cada uma só mexe nos seus
  {
    const hoje = (await nq(`select (public.agora_sp())::date::text d`))[0].d;
    const mais = async (n) => (await nq(`select ((public.agora_sp())::date + $1::int)::text d`, [n]))[0].d;
    await comoQ(EMAIL_ADMIN, `insert into horarios (data, hora) values ($1, '06:00')`, [dia]);
    await comoQ(BIA, `insert into horarios (data, hora, profissional) values ($1, '21:10', 'bia')`, [dia]);
    const a18 = await id('amanda', '06:00'), b18 = await id('bia', '21:10');
    await comoQ(EMAIL_ADMIN, `update horarios set status = 'confirmado', nome = 'Maria Retorno', telefone = '11955550001', servico = 'Limpeza de pele' where id = $1`, [a18]);
    await comoQ(BIA, `update horarios set status = 'confirmado', nome = 'Rita Retorno', telefone = '11955550002', servico = 'Massagem' where id = $1`, [b18]);
    const salva = (email, h, d, o) => comoQ(email, `select public.salvar_retorno($1, $2::date, $3) j`, [h, d, o]).then((r) => r[0].j);
    const r1 = await salva(EMAIL_ADMIN, a18, await mais(30), 'manutenção da limpeza');
    ok(r1.r === 'ok', 'retornos: a Amanda marca o retorno de um atendimento (30 dias)');
    const g = (await nq(`select nome, telefone, servico, status, obs, profissional from retornos where id = $1`, [r1.id]))[0];
    ok(g.nome === 'Maria Retorno' && g.telefone === '11955550001' && g.servico === 'Limpeza de pele' && g.status === 'pendente' && g.obs === 'manutenção da limpeza' && g.profissional === 'amanda', 'retornos: guarda nome, WhatsApp, serviço, orientação e começa pendente');
    ok((await salva(EMAIL_ADMIN, a18, await mais(-1), null)).r === 'data' && (await salva(EMAIL_ADMIN, a18, await mais(800), null)).r === 'data', 'retornos: data no passado ou longe demais é recusada');
    ok((await salva(EMAIL_ADMIN, a18, await mais(15), 'veja www.golpe.com')).r === 'dados', 'retornos: link na orientação é recusado');
    await comoQ(EMAIL_ADMIN, `insert into horarios (data, hora) values ($1, '05:00')`, [dia]);
    ok((await salva(EMAIL_ADMIN, await id('amanda', '05:00'), await mais(15), null)).r === 'livre', 'retornos: horário livre não recebe retorno');
    ok((await salva(BIA, a18, await mais(10), null)).r === 'sem_acesso', 'retornos: a parceira não marca retorno em atendimento da Amanda');
    const r2 = await salva(BIA, b18, await mais(21), 'próxima massagem');
    ok(r2.r === 'ok', 'retornos: a parceira marca retorno nas próprias clientes');
    const r1b = await salva(EMAIL_ADMIN, a18, await mais(45), 'manutenção da limpeza');
    ok(r1b.id === r1.id && (await nq(`select count(*)::int n from retornos where profissional = 'amanda'`))[0].n === 1, 'retornos: marcar de novo muda a data, sem duplicar');
    const lista = (email, prof) => comoQ(email, `select public.retornos_lista($1) j`, [prof ?? null]).then((r) => r[0].j);
    ok((await lista(BIA)).map((x) => x.nome).join() === 'Rita Retorno', 'retornos: a parceira só vê os retornos dela');
    ok((await lista(SANDRA)).length === 2 && (await lista(EMAIL_ADMIN, 'amanda')).map((x) => x.nome).join() === 'Maria Retorno', 'retornos: a sócia vê todos, ou só os de uma profissional');
    ok(!!(await tentaQ(BIA, `select * from retornos`)).erro && !!(await tentaQ(null, `select * from retornos`)).erro && (await tentaQ(null, `select public.retornos_lista() j`)).erro, 'retornos: a tabela não abre direto (nem para quem está logada, nem para o site)');
    const marca = (email, rid, st, d) => comoQ(email, `select public.marcar_retorno($1, $2, $3::date) j`, [rid, st ?? null, d ?? null]).then((r) => r[0].j);
    ok((await marca(BIA, r1.id, 'enviada')).r === 'sem_acesso', 'retornos: a parceira não mexe no retorno da Amanda');
    ok((await marca(EMAIL_ADMIN, r1.id, 'enviada')).r === 'ok' && (await nq(`select status, enviada_em is not null e from retornos where id = $1`, [r1.id]))[0].e === true, 'retornos: depois do WhatsApp, fica "mensagem enviada" com a hora');
    ok((await marca(EMAIL_ADMIN, r1.id, 'qualquer')).r === 'dados', 'retornos: situação desconhecida é recusada');
    ok((await marca(EMAIL_ADMIN, r1.id, null, await mais(52))).r === 'ok' && (await nq(`select status, data::text d from retornos where id = $1`, [r1.id]))[0].status === 'pendente', 'retornos: adiar muda a data e volta a ficar pendente');
    ok((await marca(EMAIL_ADMIN, r1.id, 'agendou')).r === 'ok' && (await marca(BIA, r2.id, 'sem_resposta')).r === 'ok', 'retornos: marca "agendou" e "não respondeu"');
    // o horário volta a ficar livre: o retorno continua, mas solto; a próxima cliente não herda
    await comoQ(BIA, `update horarios set status = 'livre', nome = null, telefone = null, servico = null, pedido_em = null where id = $1`, [b18]);
    ok((await nq(`select horario_id from retornos where id = $1`, [r2.id]))[0].horario_id === null, 'retornos: cancelar o horário não apaga o retorno, só o solta do horário');
    await comoQ(BIA, `update horarios set status = 'confirmado', nome = 'Outra Cliente', telefone = '11955550003', servico = 'Massagem' where id = $1`, [b18]);
    const r3 = await salva(BIA, b18, await mais(30), null);
    ok(r3.r === 'ok' && r3.id !== r2.id && (await nq(`select nome from retornos where id = $1`, [r2.id]))[0].nome === 'Rita Retorno', 'retornos: a nova cliente do horário ganha um retorno novo, sem mexer no da anterior');
    ok((await comoQ(BIA, `select public.apagar_retorno($1) j`, [r3.id]))[0].j.r === 'ok' && (await nq(`select count(*)::int n from retornos where id = $1`, [r3.id]))[0].n === 0, 'retornos: dá para apagar um retorno');
    // mensagem de acompanhamento e mudança pela tela de Clientes
    const msg = 'Oi, Rita! Aqui é a Bia 💛\n\nComo estão as suas costas desde a última sessão? Correu tudo bem?';
    const rm = (await comoQ(BIA, `select public.salvar_retorno($1, $2::date, $3, $4) j`, [b18, await mais(20), 'as suas costas', msg]))[0].j;
    ok(rm.r === 'ok' && (await nq(`select mensagem from retornos where id = $1`, [rm.id]))[0].mensagem === msg, 'retornos: guarda a mensagem de acompanhamento (com as quebras de linha)');
    ok((await lista(BIA)).find((x) => x.id === rm.id)?.mensagem === msg, 'retornos: a lista devolve a mensagem para o painel');
    const ed = (email, rid, d, o, m) => comoQ(email, `select public.editar_retorno($1, $2::date, $3, $4) j`, [rid, d, o, m]).then((r) => r[0].j);
    ok((await ed(EMAIL_ADMIN, rm.id, await mais(5), 'x', 'y')).r === 'ok' && (await ed(BIA, r1.id, await mais(5), 'x', 'y')).r === 'sem_acesso', 'retornos: a sócia muda o retorno da parceira; a parceira não mexe no da Amanda');
    ok((await ed(BIA, rm.id, await mais(-2), null, null)).r === 'data' && (await ed(BIA, rm.id, await mais(9), null, 'acesse https://golpe.com')).r === 'dados', 'retornos: ao mudar, data no passado e link na mensagem são recusados');
    ok((await ed(BIA, rm.id, await mais(9), 'as suas costas', msg + '\r\n🌸')).r === 'ok' && (await nq(`select data::text d, mensagem, status from retornos where id = $1`, [rm.id]))[0].mensagem === msg + '\n🌸', 'retornos: mudar a data e o texto (o \\r some, a quebra de linha fica)');
    ok(!!(await tentaQ(null, `select public.editar_retorno($1, current_date, null, null)`, [rm.id])).erro, 'retornos: o site (sem login) não mexe em retorno');
    const cli = (await comoQ(EMAIL_ADMIN, `select public.clientes_resumo('amanda') j`))[0].j.find((c) => c.nome === 'Maria Retorno');
    ok(cli && cli.ref === a18 && cli.ref_data === dia, 'retornos: a lista de clientes diz qual atendimento liga o retorno (o último ou o próximo)');
    ok(hoje.length === 10, 'retornos: relógio de Brasília disponível');
  }

  // sugestões: a profissional manda uma ideia; só o desenvolvedor (Kevin) vê todas e muda o status
  {
    const KEVIN = 'kevin@teste.com';
    await sal.db.exec(`insert into auth.users (email) values ('${KEVIN}') on conflict do nothing`);
    const env = (email, t, f) => comoQ(email, `select public.enviar_sugestao($1, $2) j`, [t, f ?? null]).then((r) => r[0].j);
    const FOTO = 'data:image/jpeg;base64,' + Buffer.from('foto de teste').toString('base64');
    const antes = (await nq(`select count(*)::int n from net.enviados`))[0].n;
    const s1 = await env(EMAIL_ADMIN, 'Queria um botão para ver as clientes do mês 💚', FOTO);
    ok(s1.r === 'ok', 'sugestões: a Amanda envia uma ideia com foto');
    const g = (await nq(`select profissional, autor, status, foto is not null f from sugestoes where id = $1`, [s1.id]))[0];
    ok(g.profissional === 'amanda' && g.autor === EMAIL_ADMIN && g.status === 'nova' && g.f, 'sugestões: fica guardada como "nova", com quem mandou e a foto');
    const av = (await nq(`select body from net.enviados order by id desc limit 1`))[0].body;
    ok((await nq(`select count(*)::int n from net.enviados`))[0].n === antes + 1 && /^sugestoes-/.test(av.topic) && /Sugestão nova de Amanda/.test(av.title) && /botão para ver as clientes/.test(av.message) && /Com foto/.test(av.message) && !('email' in av), 'sugestões: avisa o desenvolvedor pelo ntfy (sem e-mail enquanto ele não configurar)');
    ok((await env(EMAIL_ADMIN, ' ')).r === 'dados' && (await env(EMAIL_ADMIN, 'Oi', 'data:text/html;base64,PHNjcmlwdD4=')).r === 'foto', 'sugestões: texto vazio e arquivo que não é foto são recusados');
    ok(!!(await tentaQ(null, `select public.enviar_sugestao('teste anônimo') j`)).erro && (await env('outra@pessoa.com', 'teste de fora')).r === 'sem_acesso', 'sugestões: quem não é da equipe não envia (o site não consegue nem chamar)');
    ok((await env(BIA, 'Linha 1\r\nLinha 2\u0007')).r === 'ok', 'sugestões: a parceira também envia');
    ok((await comoQ(BIA, `select public.minhas_sugestoes() j`))[0].j.map((x) => x.texto).join() === 'Linha 1\nLinha 2', 'sugestões: cada uma vê só as suas (e o texto chega limpo)');
    const minhas = (await comoQ(EMAIL_ADMIN, `select public.minhas_sugestoes() j`))[0].j;
    ok(minhas.length === 1 && minhas[0].tem_foto === true && !('foto' in minhas[0]), 'sugestões: a lista vem leve (a foto só quando ela tocar para ver)');
    ok((await comoQ(EMAIL_ADMIN, `select public.foto_sugestao($1) f`, [s1.id]))[0].f === FOTO && (await comoQ(BIA, `select public.foto_sugestao($1) f`, [s1.id]))[0].f === null, 'sugestões: a foto abre para quem mandou, não para outra profissional');
    ok(!!(await tentaQ(EMAIL_ADMIN, `select * from sugestoes`)).erro && !!(await tentaQ(EMAIL_ADMIN, `select * from desenvolvedor`)).erro, 'sugestões: as tabelas não abrem direto');
    ok((await comoQ(EMAIL_ADMIN, `select public.sugestoes_dev() j`))[0].j === null && (await comoQ(KEVIN, `select public.sugestoes_dev() j`))[0].j === null, 'sugestões: sem configurar, ninguém vê a página do desenvolvedor (nem a Amanda)');
    await nq(`update desenvolvedor set email = $1`, [KEVIN]);
    const dev = (await comoQ(KEVIN, `select public.sugestoes_dev() j`))[0].j;
    ok(dev && dev.novas === 2 && dev.lista.length === 2 && dev.lista.some((x) => /^Amanda/.test(x.quem)) && dev.lista.some((x) => x.quem === 'Bia'), 'sugestões: o Kevin vê todas, com quem mandou e o número de novas');
    ok((await comoQ(KEVIN, `select public.foto_sugestao($1) f`, [s1.id]))[0].f === FOTO, 'sugestões: o Kevin abre a foto');
    ok((await comoQ(EMAIL_ADMIN, `select public.marcar_sugestao($1, 'feita') j`, [s1.id]))[0].j.r === 'sem_acesso', 'sugestões: a Amanda não muda o status');
    ok((await comoQ(KEVIN, `select public.marcar_sugestao($1, 'andamento') j`, [s1.id]))[0].j.r === 'ok' && (await comoQ(EMAIL_ADMIN, `select public.minhas_sugestoes() j`))[0].j[0].status === 'andamento', 'sugestões: o Kevin marca "em andamento" e a Amanda vê o status novo');
    ok((await comoQ(KEVIN, `select public.marcar_sugestao($1, 'apagar') j`, [s1.id]))[0].j.r === 'dados', 'sugestões: status desconhecido é recusado');
    await env(SANDRA, 'Agora com e-mail configurado');
    const av2 = (await nq(`select body from net.enviados order by id desc limit 1`))[0].body;
    ok(av2.email === KEVIN && /Sugestão nova de Sandra/.test(av2.title), 'sugestões: com o e-mail configurado, o aviso vai também por e-mail');
    ok((await comoQ(KEVIN, `select public.testar_aviso_dev() j`))[0].j.r === 'ok' && (await comoQ(EMAIL_ADMIN, `select public.testar_aviso_dev() j`))[0].j.r === 'sem_acesso', 'sugestões: o Kevin testa o aviso; a Amanda não');
    for (let i = 0; i < 19; i++) await env(BIA, 'ideia ' + i);
    ok((await env(BIA, 'mais uma')).r === 'limite', 'sugestões: no máximo 20 por dia para cada pessoa');
  }

  // faturamento detalhado com várias profissionais
  await nq(`alter table horarios disable trigger trg_horario_passado`);
  await nq(`insert into horarios (data, hora, status, nome, telefone, servico, profissional, pedido_em) values
    ((public.agora_sp() - interval '3 days')::date, '09:00', 'confirmado', 'Teste Bia', '11930000009', 'Massagem', 'bia', now()),
    ((public.agora_sp() - interval '3 days')::date, '09:00', 'confirmado', 'Teste Amanda', '11930000008', 'Auriculoterapia', 'amanda', now())`);
  await nq(`alter table horarios enable trigger trg_horario_passado`);
  const faixa = `public.agora_sp()::date - 30, public.agora_sp()::date`;
  const fB = (await comoQ(BIA, `select public.faturamento(${faixa}, 'amanda') j`))[0].j.linhas;
  ok(fB.length === 1 && fB[0].profissional === 'bia', 'faturamento detalhado: a parceira pedindo o da Amanda recebe só o dela');
  ok(new Set((await comoQ(SANDRA, `select public.faturamento(${faixa}) j`))[0].j.linhas.map((r) => r.profissional)).size === 2, 'faturamento detalhado: a sócia vê o de todas juntas');
  ok((await comoQ(SANDRA, `select public.faturamento(${faixa}, 'bia') j`))[0].j.linhas.map((r) => r.nome).join() === 'Teste Bia', 'faturamento detalhado: ou só o de uma profissional');

  // ---------- caixa, estoque com lote e validade, supervisão, ficha da cliente e vídeos ----------
  {
    const hoje = (await nq(`select (public.agora_sp())::date::text d`))[0].d;
    const dmais = async (n) => (await nq(`select ((public.agora_sp())::date + $1::int)::text d`, [n]))[0].d;
    const r1 = async (email, sql, params) => (await comoQ(email, sql, params))[0].j;
    const lancar = (email, tipo, data, desc, valor, cat = null, forma = null, hid = null, prof = null, obs = null) =>
      r1(email, `select public.caixa_lancar($1, $2::date, $3, $4, $5, $6, $7, $8, $9) j`, [tipo, data, desc, valor, cat, forma, hid, prof, obs]);
    const resumo = (email, prof = null, mes = null) => r1(email, `select public.caixa_resumo($1::date, $2) j`, [mes, prof]);
    // um atendimento da Amanda que já aconteceu (ontem) e um da Bia
    await nq(`alter table horarios disable trigger trg_horario_passado`);
    await nq(`insert into horarios (data, hora, status, nome, telefone, servico, profissional, pedido_em, valor) values
      ((public.agora_sp())::date - 1, '10:00', 'confirmado', 'Ana Caixa', '11955550101', 'Limpeza de pele', 'amanda', now(), 75),
      ((public.agora_sp())::date - 1, '11:30', 'confirmado', 'Bela Faltou', '11955550102', 'Limpeza de pele', 'amanda', now(), 75),
      ((public.agora_sp())::date - 2, '15:00', 'confirmado', 'Cida Bia', '11955550103', 'Massagem', 'bia', now(), 90)`);
    await nq(`alter table horarios enable trigger trg_horario_passado`);
    await nq(`update horarios set faltou = true where nome = 'Bela Faltou'`);
    const hAna = (await nq(`select id from horarios where nome = 'Ana Caixa'`))[0].id;
    const hBela = (await nq(`select id from horarios where nome = 'Bela Faltou'`))[0].id;
    const hCida = (await nq(`select id from horarios where nome = 'Cida Bia'`))[0].id;
    const futuro = (await nq(`select id from horarios where profissional = 'amanda' and status = 'confirmado' and data > (public.agora_sp())::date limit 1`))[0]?.id;

    let p0 = await resumo(EMAIL_ADMIN, 'amanda');
    ok(p0.pendentes.some((x) => x.id === hAna && Number(x.valor) === 75) && !p0.pendentes.some((x) => x.id === hBela), 'caixa: atendimento feito aparece em "para lançar" com o valor; quem não veio fica de fora');
    const ent = await lancar(EMAIL_ADMIN, 'entrada', await dmais(-1), 'Limpeza de pele · Ana', 75, 'Atendimento', 'pix', hAna);
    ok(ent.r === 'ok', 'caixa: a entrada é lançada a partir do atendimento');
    ok((await lancar(EMAIL_ADMIN, 'entrada', await dmais(-1), 'de novo', 75, null, 'pix', hAna)).r === 'duplicado', 'caixa: o mesmo atendimento não entra duas vezes');
    ok((await lancar(EMAIL_ADMIN, 'entrada', await dmais(-1), 'faltou', 75, null, 'pix', hBela)).r === 'atendimento' && (!futuro || (await lancar(EMAIL_ADMIN, 'entrada', hoje, 'futuro', 75, null, 'pix', futuro)).r === 'atendimento'), 'caixa: atendimento em que a cliente não veio (ou que ainda vai acontecer) não entra');
    ok((await lancar(EMAIL_ADMIN, 'saida', await dmais(-1), 'saída de atendimento', 75, null, null, hAna)).r === 'atendimento', 'caixa: um atendimento só vira entrada, nunca saída');
    const sai = await lancar(EMAIL_ADMIN, 'saida', hoje, 'Algodão e luvas', 48.5, 'Material', 'pix');
    const man = await lancar(EMAIL_ADMIN, 'entrada', hoje, 'Venda de protetor solar', 30, 'Venda', 'dinheiro');
    ok(sai.r === 'ok' && man.r === 'ok', 'caixa: saída e entrada manuais');
    ok((await lancar(EMAIL_ADMIN, 'saida', hoje, 'x', 0)).r === 'dados' && (await lancar(EMAIL_ADMIN, 'saida', hoje, 'x', -10)).r === 'dados' && (await lancar(EMAIL_ADMIN, 'saida', hoje, '   ', 10)).r === 'dados' && (await lancar(EMAIL_ADMIN, 'troca', hoje, 'x', 10)).r === 'dados' && (await lancar(EMAIL_ADMIN, 'saida', hoje, 'x', 10, null, 'cheque')).r === 'dados', 'caixa: valor zero ou negativo, descrição vazia, tipo ou forma estranhos são recusados');
    ok((await lancar(EMAIL_ADMIN, 'saida', await dmais(1), 'amanhã', 10)).r === 'data', 'caixa: lançamento com data no futuro é recusado');
    p0 = await resumo(EMAIL_ADMIN, 'amanda');
    ok(Number(p0.saldo) === 56.5 && Number(p0.saidas_mes) >= 48.5 && p0.lancamentos.length >= 2 && !p0.pendentes.some((x) => x.id === hAna), `caixa: saldo = entradas − saídas (75 + 30 − 48,50 = 56,50) e o atendimento lançado sai de "para lançar" (veio ${p0.saldo})`);
    // editar e apagar, com histórico
    ok((await r1(EMAIL_ADMIN, `select public.caixa_editar($1, $2::date, $3, $4, $5, $6) j`, [sai.id, hoje, 'Algodão e luvas', 52, 'Material', 'pix'])).r === 'ok', 'caixa: editar o valor de uma saída');
    ok((await r1(EMAIL_ADMIN, `select public.caixa_editar($1, $2::date, $3, $4, $5, $6) j`, [sai.id, hoje, 'Algodão e luvas', 52, 'Material', 'pix'])).r === 'igual', 'caixa: salvar sem mudar nada não cria histórico à toa');
    ok((await r1(EMAIL_ADMIN, `select public.caixa_apagar($1) j`, [man.id])).r === 'ok' && (await r1(EMAIL_ADMIN, `select public.caixa_apagar($1) j`, [man.id])).r === 'sem_acesso', 'caixa: apagar um lançamento (e não dá para apagar duas vezes)');
    p0 = await resumo(EMAIL_ADMIN, 'amanda');
    ok(Number(p0.saldo) === 23 && !p0.lancamentos.some((x) => x.id === man.id) && p0.lancamentos.find((x) => x.id === sai.id)?.mudado === true, 'caixa: o apagado sai do saldo (75 − 52 = 23) e o editado vem marcado');
    const hs = await r1(EMAIL_ADMIN, `select public.historico_de($1) j`, [sai.id]);
    ok(hs.map((h) => h.acao).join() === 'criou,mudou' && Number(hs[1].antes.valor) === 48.5 && Number(hs[1].depois.valor) === 52 && hs[1].quem === EMAIL_ADMIN, 'caixa: o histórico guarda quem mudou, o antes (R$ 48,50) e o depois (R$ 52)');
    ok((await r1(EMAIL_ADMIN, `select public.historico_de($1) j`, [man.id])).map((h) => h.acao).join() === 'criou,apagou', 'caixa: o histórico guarda também o que foi apagado');
    await r1(EMAIL_ADMIN, `select public.caixa_apagar($1) j`, [ent.id]);
    ok((await lancar(EMAIL_ADMIN, 'entrada', await dmais(-1), 'Limpeza de pele · Ana', 70, null, 'pix', hAna)).r === 'ok', 'caixa: apagada a entrada do atendimento, dá para lançar de novo (com o valor certo)');
    // quem vê o quê
    ok((await lancar(BIA, 'entrada', await dmais(-1), 'x', 75, null, null, hAna)).r === 'sem_acesso' && (await lancar(BIA, 'saida', hoje, 'x', 10, null, null, null, 'amanda')).r === 'sem_acesso', 'caixa: a parceira não lança no caixa da Amanda');
    ok((await r1(BIA, `select public.caixa_editar($1, $2::date, $3, $4, $5, $6) j`, [sai.id, hoje, 'x', 1, null, null])).r === 'sem_acesso' && (await r1(BIA, `select public.caixa_apagar($1) j`, [sai.id])).r === 'sem_acesso' && (await r1(BIA, `select public.historico_de($1) j`, [sai.id])) === null, 'caixa: a parceira não muda, não apaga e não vê o histórico da Amanda');
    ok((await lancar(BIA, 'entrada', await dmais(-2), 'Massagem · Cida', 90, null, 'pix', hCida)).r === 'ok', 'caixa: a parceira lança o atendimento dela');
    const rb = await resumo(BIA, 'amanda');
    ok(Number(rb.saldo) === 90 && rb.lancamentos.every((x) => x.profissional === 'bia') && rb.pendentes.every((x) => x.profissional === 'bia'), 'caixa: a parceira (mesmo pedindo o da Amanda) só vê o caixa dela');
    ok(Number((await resumo(SANDRA)).saldo) === 108, 'caixa: a sócia vê o caixa de todas juntas (Amanda 70 − 52 + Bia 90 = 108)');
    ok(!!(await tentaQ(null, `select public.caixa_resumo()`)).erro && (await comoQ('outra@pessoa.com', `select public.caixa_resumo() j`))[0].j === null, 'caixa: visitante e outra conta não veem nada');
    ok(!!(await tentaQ(BIA, `select * from caixa`)).erro && !!(await tentaQ(EMAIL_ADMIN, `insert into caixa (profissional, tipo, data, descricao, valor) values ('amanda', 'entrada', current_date, 'x', 1)`)).erro && !!(await tentaQ(EMAIL_ADMIN, `select * from auditoria`)).erro, 'caixa: as tabelas não abrem direto, nem para quem está logada (só pelo painel)');

    // estoque
    const prod = (email, id, nome, un, min, prof = null) => r1(email, `select public.produto_salvar($1, $2, $3, $4, $5) j`, [id, nome, un, min, prof]);
    const entrada = (email, pid, lote, val, qtd, data, mot) => r1(email, `select public.estoque_entrada($1, $2, $3::date, $4, $5::date, $6) j`, [pid, lote, val, qtd, data, mot]);
    const saida = (email, pid, lid, qtd, data, mot) => r1(email, `select public.estoque_saida($1, $2, $3, $4::date, $5) j`, [pid, lid, qtd, data, mot]);
    const lista = async (email, prof = null) => (await r1(email, `select public.estoque_lista($1) j`, [prof])).produtos;
    const sup = async (email, prof = null) => r1(email, `select public.supervisao($1) j`, [prof]);
    const pA = await prod(EMAIL_ADMIN, null, 'Algodão', 'pacote', 2);
    ok(pA.r === 'ok', 'estoque: cadastra um produto (nome, unidade e mínimo)');
    ok((await prod(EMAIL_ADMIN, null, 'algodão', 'un', 1)).r === 'repetido' && (await prod(EMAIL_ADMIN, null, 'Luva', 'caixa', -1)).r === 'dados' && (await prod(EMAIL_ADMIN, null, '  ', 'un', 1)).r === 'dados', 'estoque: nome repetido, mínimo negativo ou nome vazio são recusados');
    const v200 = await dmais(200);
    const e1 = await entrada(EMAIL_ADMIN, pA.id, 'L-01', v200, 5, hoje, 'Compra');
    ok(e1.r === 'ok', 'estoque: entrada com lote e validade');
    ok((await entrada(EMAIL_ADMIN, pA.id, 'L-02', null, 5, hoje, 'Compra')).r === 'lote' && (await entrada(EMAIL_ADMIN, pA.id, '  ', v200, 5, hoje, 'Compra')).r === 'lote', 'estoque: lote novo sem validade ou sem código não é salvo');
    ok((await entrada(EMAIL_ADMIN, pA.id, 'L-01', v200, 0, hoje, 'Compra')).r === 'dados' && (await entrada(EMAIL_ADMIN, pA.id, 'L-01', v200, -3, hoje, 'Compra')).r === 'dados' && (await entrada(EMAIL_ADMIN, pA.id, 'L-01', v200, 3, hoje, '')).r === 'dados', 'estoque: quantidade zero ou negativa, ou sem motivo, é recusada');
    const vOutra = await entrada(EMAIL_ADMIN, pA.id, 'l-01', await dmais(100), 1, hoje, 'Compra');
    ok(vOutra.r === 'validade_diferente' && vOutra.validade === v200, 'estoque: o mesmo lote com outra validade é recusado (avisa a validade cadastrada)');
    ok((await entrada(EMAIL_ADMIN, pA.id, 'L-01', null, 2, hoje, 'Compra')).r === 'ok', 'estoque: entrada num lote que já existe soma na quantidade');
    let lA = (await lista(EMAIL_ADMIN, 'amanda')).find((x) => x.id === pA.id);
    ok(Number(lA.total) === 7 && lA.lotes.length === 1 && Number(lA.lotes[0].quantidade) === 7 && lA.lotes[0].validade === v200, 'estoque: a lista mostra o total, o lote, a validade e a quantidade (7)');
    const lote1 = lA.lotes[0].id;
    ok((await saida(EMAIL_ADMIN, pA.id, lote1, 3, hoje, 'Uso em atendimento')).r === 'ok', 'estoque: saída de um lote cadastrado');
    const semSaldo = await saida(EMAIL_ADMIN, pA.id, lote1, 10, hoje, 'Uso em atendimento');
    ok(semSaldo.r === 'sem_saldo' && Number(semSaldo.tem) === 4, 'estoque: não deixa sair mais do que tem (o estoque nunca fica negativo)');
    ok((await saida(EMAIL_ADMIN, pA.id, lote1, 1, await dmais(1), 'Uso')).r === 'data', 'estoque: saída com data no futuro é recusada');
    const pB = await prod(EMAIL_ADMIN, null, 'Máscara calmante', 'un', 0);
    const eB = await entrada(EMAIL_ADMIN, pB.id, 'M-9', await dmais(10), 4, hoje, 'Compra');
    ok((await saida(EMAIL_ADMIN, pA.id, eB.lote, 1, hoje, 'Uso')).r === 'lote_errado', 'estoque: saída de um lote de outro produto é recusada');
    ok(!!(await tenta(nq(`update lotes set quantidade = -1 where id = $1`, [lote1]))).erro && !!(await tenta(nq(`insert into lotes (produto_id, codigo, validade) values ($1, 'SEM-VAL', null)`, [pA.id]))).erro, 'estoque: o banco não aceita quantidade negativa nem lote sem validade, nem por fora do painel');
    // supervisão
    let av = await sup(EMAIL_ADMIN, 'amanda');
    ok(av.some((a) => a.tipo === 'vence' && /Máscara calmante/.test(a.item) && /Vence em 10 dias/.test(a.titulo)), 'supervisão: lote que vence em 10 dias aparece com "Vence em 10 dias"');
    ok(!av.some((a) => a.tipo === 'minimo' && /Algodão/.test(a.item)), 'supervisão: com 4 pacotes (mínimo 2), o algodão não aparece como abaixo do mínimo');
    await saida(EMAIL_ADMIN, pA.id, lote1, 3, hoje, 'Uso em atendimento');
    av = await sup(EMAIL_ADMIN, 'amanda');
    ok(av.some((a) => a.tipo === 'minimo' && /Algodão/.test(a.item) && /Tem 1 pacote; o mínimo é 2/.test(a.detalhe)), 'supervisão: abaixo do mínimo (tem 1, mínimo 2), em linguagem simples');
    const pC = await prod(EMAIL_ADMIN, null, 'Sabonete facial', 'frasco', 1);
    const eC = await entrada(EMAIL_ADMIN, pC.id, 'S-1', await dmais(-5), 2, hoje, 'Estoque antigo');
    await saida(EMAIL_ADMIN, pC.id, eC.lote, 1, hoje, 'Uso em atendimento');
    await entrada(EMAIL_ADMIN, pB.id, 'M-9', null, 1, hoje, 'Compra');
    await entrada(EMAIL_ADMIN, pB.id, 'M-9', null, 1, hoje, 'Compra');
    av = await sup(EMAIL_ADMIN, 'amanda');
    ok(av.some((a) => a.nivel === 'grave' && a.tipo === 'vencido' && /Sabonete facial/.test(a.item) && /Separe/.test(a.conferir)), 'supervisão: lote vencido ainda no estoque é grave, com o que fazer');
    ok(av.some((a) => a.tipo === 'usou_vencido' && /Sabonete/.test(a.item)), 'supervisão: saída de lote vencido que não foi descarte');
    ok(av.some((a) => a.tipo === 'duplicado' && /Máscara/.test(a.item)), 'supervisão: lançamento repetido (duas entradas iguais seguidas)');
    ok(!av.some((a) => ['nao_bate', 'alterado', 'negativo', 'lote_errado'].includes(a.tipo)), 'supervisão: com tudo feito pelo painel, as quantidades batem e nada foi mudado');
    // alguém mexe por fora do painel
    const mov = (await nq(`select id from estoque_mov where lote_id = $1 and tipo = 'entrada' order by criado_em limit 1`, [lote1]))[0].id;
    await nq(`update estoque_mov set quantidade = 50 where id = $1`, [mov]);
    av = await sup(EMAIL_ADMIN, 'amanda');
    ok(av.some((a) => a.nivel === 'grave' && a.tipo === 'alterado' && /Algodão/.test(a.item)) && av.some((a) => a.nivel === 'grave' && a.tipo === 'nao_bate' && /Algodão/.test(a.item) && /registrado 1/.test(a.detalhe)), 'supervisão: movimento mudado depois de salvo e quantidade que não bate aparecem como graves');
    await nq(`update estoque_mov set quantidade = 5 where id = $1`, [mov]);
    ok((await r1(EMAIL_ADMIN, `select public.desfazer($1) j`, [(await nq(`select id from auditoria where registro = $1 and acao = 'criou'`, [mov]))[0].id])).r === 'mexido', 'desfazer: um movimento mudado por fora do painel não é desfeito pelo painel (a supervisão avisa)');
    ok((await r1(EMAIL_ADMIN, `select public.lote_editar($1, $2, $3::date) j`, [eB.lote, 'M-9', await dmais(40)])).r === 'ok', 'estoque: corrigir a validade de um lote');
    av = await sup(EMAIL_ADMIN, 'amanda');
    ok(av.some((a) => a.nivel === 'info' && a.tipo === 'lote_mudado' && /validade/.test(a.detalhe)), 'supervisão: a correção do lote fica registrada (só para saber)');
    ok(av[0].nivel === 'grave' && av[av.length - 1].nivel === 'info', 'supervisão: os graves vêm primeiro');
    await lancar(EMAIL_ADMIN, 'saida', hoje, 'Conta de luz', 80, 'Conta', 'pix');
    await lancar(EMAIL_ADMIN, 'saida', hoje, 'Conta de luz', 80, 'Conta', 'pix');
    ok((await sup(EMAIL_ADMIN, 'amanda')).some((a) => a.tipo === 'caixa_duplicado' && /Conta de luz/.test(a.detalhe)) && (await sup(EMAIL_ADMIN, 'amanda')).some((a) => a.tipo === 'caixa_mudado'), 'supervisão: confere também o caixa (lançamento repetido e lançamento mudado)');
    // quem vê o quê
    ok((await entrada(BIA, pA.id, 'L-01', null, 1, hoje, 'Compra')).r === 'sem_acesso' && (await saida(BIA, pA.id, lote1, 1, hoje, 'Uso')).r === 'sem_acesso' && (await prod(BIA, pA.id, 'Algodão', 'un', 1)).r === 'sem_acesso', 'estoque: a parceira não mexe no estoque da Amanda');
    const pBia = await prod(BIA, null, 'Óleo de massagem', 'frasco', 1, 'amanda');
    ok(pBia.r === 'sem_acesso', 'estoque: a parceira não cadastra produto em nome da Amanda');
    ok((await prod(BIA, null, 'Óleo de massagem', 'frasco', 1)).r === 'ok' && (await lista(BIA, 'amanda')).every((x) => x.profissional === 'bia') && (await sup(BIA, 'amanda')).every((a) => !/Algodão|Máscara|Sabonete/.test(a.item)), 'estoque: a parceira só vê o estoque e a supervisão dela');
    ok((await lista(SANDRA)).length >= 4, 'estoque: a sócia vê o estoque de todas');
    ok(!!(await tentaQ(null, `select public.estoque_lista()`)).erro && !!(await tentaQ(null, `select public.supervisao()`)).erro && !!(await tentaQ(BIA, `select * from produtos`)).erro && !!(await tentaQ(BIA, `select * from estoque_mov`)).erro, 'estoque: visitante não vê nada e as tabelas não abrem direto');
    ok((await r1(EMAIL_ADMIN, `select public.produto_arquivar($1) j`, [pB.id])).r === 'tem_estoque', 'estoque: produto com estoque não sai da lista');

    // ficha (perfil) da cliente: data de nascimento no lugar da faixa de idade
    const ficha = (email, chave, nasc, procura, conheceu, pref, obs, prof = null) =>
      r1(email, `select public.salvar_ficha($1, $2::date, $3, $4, $5, $6, $7) j`, [chave, nasc, procura, conheceu, pref, obs, prof]);
    const fA = await ficha(EMAIL_ADMIN, '11955550101', '1992-03-14', ['Dormir melhor', 'Aliviar dores', 'Dormir melhor'], 'Instagram', 'Prefere sábado de manhã', 'Pele sensível');
    ok(fA.r === 'ok', 'ficha: salva data de nascimento, o que procura, como conheceu, preferências e observações');
    const cliA = (await r1(EMAIL_ADMIN, `select public.clientes_resumo('amanda') j`)).find((c) => c.chave === '11955550101');
    ok(cliA && cliA.nascimento === '1992-03-14' && cliA.procura.sort().join() === 'Aliviar dores,Dormir melhor' && cliA.conheceu === 'Instagram' && cliA.preferencias === 'Prefere sábado de manhã' && cliA.obs === 'Pele sensível', 'ficha: a lista de clientes traz a ficha com a data de nascimento (sem repetir o mesmo "o que procura")');
    ok((await ficha(EMAIL_ADMIN, '11955550101', await dmais(1), [], null, null, null)).r === 'nascimento' && (await ficha(EMAIL_ADMIN, '11955550101', '1890-05-01', [], null, null, null)).r === 'nascimento', 'ficha: data de nascimento no futuro ou impossível é recusada');
    ok((await ficha(BIA, '11955550101', '1992-03-14', [], null, null, null, 'amanda')).r === 'sem_acesso', 'ficha: a parceira não mexe na ficha das clientes da Amanda');
    const fA2 = await ficha(EMAIL_ADMIN, '11955550101', '1992-03-14', ['Dormir melhor', 'Aliviar dores'], 'Instagram', 'Prefere sábado de manhã', 'Pele sensível');
    ok(fA2.r === 'ok' && fA2.aud === fA.aud, 'ficha: salvar sem mudar nada não cria histórico à toa');

    // observação no caixa e histórico de alterações com "desfazer"
    const desf = (email, id) => r1(email, `select public.desfazer($1) j`, [id]);
    const alt = (email, prof = null) => r1(email, `select public.alteracoes($1) j`, [prof]);
    const editar = (email, id, data, desc, valor, cat, forma, obs) => r1(email, `select public.caixa_editar($1, $2::date, $3, $4, $5, $6, $7) j`, [id, data, desc, valor, cat, forma, obs]);
    const cx = await lancar(EMAIL_ADMIN, 'saida', hoje, 'Toalhas', 40, 'Material', 'pix', null, null, 'Comprei 4 toalhas brancas');
    ok(cx.r === 'ok' && typeof cx.aud === 'number' && (await resumo(EMAIL_ADMIN, 'amanda')).lancamentos.find((x) => x.id === cx.id)?.obs === 'Comprei 4 toalhas brancas', 'caixa: o lançamento guarda a observação');
    ok((await editar(EMAIL_ADMIN, cx.id, hoje, 'Toalhas', 40, 'Material', 'pix', 'Comprei 4 toalhas brancas')).r === 'igual', 'caixa: a observação entra na conferência de "nada mudou"');
    const ed = await editar(EMAIL_ADMIN, cx.id, hoje, 'Toalhas', 45, 'Material', 'pix', 'Comprei 5 toalhas');
    ok(ed.r === 'ok' && ed.aud > cx.aud, 'caixa: mudar o valor e a observação');
    ok((await desf(EMAIL_ADMIN, cx.aud)).r === 'depois', 'desfazer: uma alteração antiga só depois de desfazer a mais nova do mesmo item');
    ok((await desf(BIA, ed.aud)).r === 'sem_acesso', 'desfazer: a parceira não desfaz nada da Amanda');
    ok((await desf(EMAIL_ADMIN, ed.aud)).r === 'ok', 'desfazer: desfaz a mudança do caixa');
    let lc = (await resumo(EMAIL_ADMIN, 'amanda')).lancamentos.find((x) => x.id === cx.id);
    ok(Number(lc.valor) === 40 && lc.obs === 'Comprei 4 toalhas brancas' && lc.mudado === false, 'desfazer: o valor e a observação voltam ao que eram (R$ 40) e o lançamento não fica marcado como editado');
    ok((await desf(EMAIL_ADMIN, ed.aud)).r === 'desfeito', 'desfazer: não dá para desfazer duas vezes');
    const hcx = await r1(EMAIL_ADMIN, `select public.historico_de($1) j`, [cx.id]);
    ok(hcx.length === 3 && hcx[2].desfazer === true && hcx[2].quem === EMAIL_ADMIN && !!hcx[1].desfeito_em, 'desfazer: nada some; o próprio desfazer fica no histórico, com quem fez');
    ok((await desf(EMAIL_ADMIN, cx.aud)).r === 'ok' && !(await resumo(EMAIL_ADMIN, 'amanda')).lancamentos.some((x) => x.id === cx.id), 'desfazer: desfazer um lançamento tira ele do saldo');
    const audApagouEnt = (await nq(`select id from auditoria where registro = $1 and acao = 'apagou'`, [ent.id]))[0].id;
    ok((await desf(EMAIL_ADMIN, audApagouEnt)).r === 'duplicado', 'desfazer: não traz de volta um atendimento que já foi lançado de novo (nunca entra duas vezes)');
    // estoque: desfazer lança o contrário, sem apagar o original
    const pD = await prod(EMAIL_ADMIN, null, 'Lenço', 'caixa', 0);
    const vD = await dmais(300);
    const eD = await entrada(EMAIL_ADMIN, pD.id, 'LD-1', vD, 3, hoje, 'Compra');
    ok(typeof eD.aud === 'number' && (await desf(EMAIL_ADMIN, eD.aud)).r === 'ok', 'desfazer: desfaz uma entrada no estoque');
    let lD = (await lista(EMAIL_ADMIN, 'amanda')).find((x) => x.id === pD.id);
    ok(Number(lD.total) === 0 && lD.lotes.length === 0 && lD.movimentos.length === 2 && lD.movimentos.some((m) => m.desfeito) && lD.movimentos.some((m) => m.desfazer && /^Desfeito: Compra/.test(m.motivo)), 'desfazer: a entrada continua no histórico, com o contrário dela; o lote lançado por engano some da lista');
    const eD2 = await entrada(EMAIL_ADMIN, pD.id, 'LD-2', vD, 5, hoje, 'Compra');
    const sD = await saida(EMAIL_ADMIN, pD.id, eD2.lote, 4, hoje, 'Uso em atendimento');
    const usado = await desf(EMAIL_ADMIN, eD2.aud);
    ok(usado.r === 'usado' && Number(usado.tem) === 1, 'desfazer: não desfaz uma entrada que já foi usada (o estoque nunca fica negativo)');
    ok((await desf(EMAIL_ADMIN, sD.aud)).r === 'ok' && Number((await nq(`select quantidade from lotes where id = $1`, [eD2.lote]))[0].quantidade) === 5, 'desfazer: desfaz uma saída e a quantidade volta (5)');
    ok((await desf(EMAIL_ADMIN, eD2.aud)).r === 'ok' && Number((await nq(`select quantidade from lotes where id = $1`, [eD2.lote]))[0].quantidade) === 0, 'desfazer: depois disso, a entrada também pode ser desfeita');
    ok((await desf(EMAIL_ADMIN, eD.aud)).r === 'desfeito', 'desfazer: um movimento só é desfeito uma vez');
    av = await sup(EMAIL_ADMIN, 'amanda');
    ok(!av.some((a) => /Lenço/.test(a.item)), 'desfazer: a supervisão não acusa nada nos movimentos desfeitos (as contas batem)');
    const le = await r1(EMAIL_ADMIN, `select public.lote_editar($1, $2, $3::date) j`, [eD2.lote, 'LD-2', await dmais(100)]);
    ok(le.r === 'ok' && (await desf(EMAIL_ADMIN, le.aud)).r === 'ok' && (await nq(`select validade::text v from lotes where id = $1`, [eD2.lote]))[0].v === vD, 'desfazer: a correção da validade de um lote volta atrás');
    const le2 = await r1(EMAIL_ADMIN, `select public.lote_editar($1, $2, $3::date) j`, [eD2.lote, 'LD-2', await dmais(120)]);
    const eD3 = await entrada(EMAIL_ADMIN, pD.id, 'LD-2', null, 2, hoje, 'Compra');
    ok(eD3.r === 'ok' && (await desf(EMAIL_ADMIN, le2.aud)).r === 'ok' && (await nq(`select validade::text v from lotes where id = $1`, [eD2.lote]))[0].v === vD, 'desfazer: a correção do lote ainda volta atrás depois de uma entrada nele (a quantidade que muda sozinha não trava)');
    ok((await desf(EMAIL_ADMIN, eD3.aud)).r === 'ok' && !(await alt(EMAIL_ADMIN, 'amanda')).some((x) => x.tabela === 'lotes' && x.antes.validade === x.depois.validade && x.antes.codigo === x.depois.codigo), 'alterações: a quantidade do lote que muda sozinha (a cada entrada e saída) não aparece como alteração');
    const rn = await prod(EMAIL_ADMIN, pD.id, 'Lenço umedecido', 'caixa', 0);
    ok(rn.r === 'ok' && (await desf(EMAIL_ADMIN, rn.aud)).r === 'ok' && (await nq(`select nome from produtos where id = $1`, [pD.id]))[0].nome === 'Lenço', 'desfazer: o nome do produto volta atrás');
    ok((await desf(EMAIL_ADMIN, pA.aud)).r === 'tem_estoque', 'desfazer: não tira da lista um produto que ainda tem estoque');
    ok((await desf(EMAIL_ADMIN, pD.aud)).r === 'ok' && !(await lista(EMAIL_ADMIN, 'amanda')).some((x) => x.id === pD.id), 'desfazer: um produto cadastrado por engano (sem estoque) sai da lista');
    ok((await nq(`select count(*)::int n from auditoria where tabela = 'estoque_mov' and desfazer`))[0].n === 4, 'desfazer: cada desfazer do estoque é um movimento novo, marcado no histórico');
    // ficha: volta ao que era
    const f1 = await ficha(EMAIL_ADMIN, '11955550199', '1985-07-01', ['Relaxar'], 'WhatsApp', 'Gosta de chá', null);
    const f2 = await ficha(EMAIL_ADMIN, '11955550199', '1985-07-02', ['Relaxar', 'Dormir melhor'], 'WhatsApp', 'Gosta de chá', 'Dor nas costas');
    ok((await desf(EMAIL_ADMIN, f1.aud)).r === 'depois' && (await desf(EMAIL_ADMIN, f2.aud)).r === 'ok', 'desfazer: desfaz a última mudança da ficha');
    let fc = (await nq(`select nascimento::text n, procura, obs from clientes where chave = '11955550199'`))[0];
    ok(fc.n === '1985-07-01' && fc.procura.join() === 'Relaxar' && fc.obs === null, 'desfazer: a ficha volta a ser o que era (data, o que procura e observação)');
    ok((await desf(EMAIL_ADMIN, f1.aud)).r === 'ok' && (await nq(`select nascimento, procura, conheceu from clientes where chave = '11955550199'`))[0].conheceu === null, 'desfazer: a primeira ficha também pode ser desfeita (fica em branco)');
    // a lista de alterações
    const la = await alt(EMAIL_ADMIN, 'amanda');
    ok(la.some((x) => x.id === ed.aud && x.desfeito_em && x.porque === 'desfeito') && la.some((x) => x.tabela === 'clientes' && x.cliente === 'Ana Caixa') && la.some((x) => x.tabela === 'estoque_mov' && x.produto === 'Lenço' && x.lote === 'LD-1'), 'alterações: a lista traz o caixa, o estoque e as fichas, com nomes, e diz o que já foi desfeito');
    ok(!la.some((x) => x.porque === null && x.desfeito_em) && la.find((x) => x.id === pA.aud)?.porque === 'tem_estoque' && la.every((x, i) => i === 0 || la[i - 1].em >= x.em), 'alterações: diz por que algo não pode ser desfeito, da mais nova para a mais antiga');
    ok((await alt(BIA, 'amanda')).every((x) => x.profissional === 'bia') && (await alt(SANDRA)).some((x) => x.profissional === 'bia') && (await alt(SANDRA)).some((x) => x.profissional === 'amanda'), 'alterações: a parceira só vê as dela; a sócia vê todas');
    ok(!!(await tentaQ(null, `select public.alteracoes()`)).erro && !!(await tentaQ(null, `select public.desfazer(1)`)).erro && (await comoQ('outra@pessoa.com', `select public.alteracoes() j`))[0].j === null, 'alterações: visitante e outra conta não veem nem desfazem nada');

    // tarefas (lista pessoal com prioridade)
    const tsal = (email, id, txt, pr, para) => r1(email, `select public.tarefa_salvar($1, $2, $3, $4::date) j`, [id, txt, pr, para]);
    const tlis = (email) => r1(email, `select public.tarefas_lista() j`);
    const t1 = await tsal(EMAIL_ADMIN, null, 'Comprar algodão', 2, null);
    const t2 = await tsal(EMAIL_ADMIN, null, '  Ligar para o fornecedor  ', 1, hoje);
    const t3 = await tsal(EMAIL_ADMIN, null, 'Organizar a gaveta', 3, null);
    const t4 = await tsal(EMAIL_ADMIN, null, 'Pagar a conta de luz', 1, await dmais(3));
    ok([t1, t2, t3, t4].every((t) => t.r === 'ok'), 'tarefas: cria tarefas com prioridade e, se quiser, uma data');
    let tl = await tlis(EMAIL_ADMIN);
    ok(tl.pendentes.map((t) => t.texto).join('|') === 'Ligar para o fornecedor|Pagar a conta de luz|Comprar algodão|Organizar a gaveta', 'tarefas: a lista vem por prioridade (urgente primeiro) e, dentro dela, pela data');
    ok((await tsal(EMAIL_ADMIN, null, '   ', 2, null)).r === 'dados' && (await tsal(EMAIL_ADMIN, null, 'x', 4, null)).r === 'dados' && (await tsal(EMAIL_ADMIN, null, 'x', 2, await dmais(1000))).r === 'dados', 'tarefas: texto vazio, prioridade fora da lista ou data absurda são recusados');
    ok((await tsal(EMAIL_ADMIN, t3.id, 'Organizar a gaveta das toalhas', 2, await dmais(5))).r === 'ok' && (await tlis(EMAIL_ADMIN)).pendentes[2].texto === 'Organizar a gaveta das toalhas', 'tarefas: muda o texto, a prioridade e a data');
    ok((await r1(EMAIL_ADMIN, `select public.tarefa_feita($1, true) j`, [t2.id])).r === 'ok', 'tarefas: marca como feita');
    tl = await tlis(EMAIL_ADMIN);
    ok(!tl.pendentes.some((t) => t.id === t2.id) && tl.feitas[0].id === t2.id, 'tarefas: a feita sai das pendentes e vai para "Feitas"');
    ok((await r1(EMAIL_ADMIN, `select public.tarefa_feita($1, false) j`, [t2.id])).r === 'ok' && (await tlis(EMAIL_ADMIN)).pendentes[0].id === t2.id, 'tarefas: desmarcar traz de volta');
    ok((await r1(EMAIL_ADMIN, `select public.tarefa_apagar($1) j`, [t1.id])).r === 'ok' && !(await tlis(EMAIL_ADMIN)).pendentes.some((t) => t.id === t1.id) && (await r1(EMAIL_ADMIN, `select public.tarefa_apagar($1) j`, [t1.id])).r === 'sem_acesso', 'tarefas: apagar tira da lista (e não apaga duas vezes)');
    ok((await r1(EMAIL_ADMIN, `select public.tarefa_apagar($1, true) j`, [t1.id])).r === 'ok' && (await tlis(EMAIL_ADMIN)).pendentes.some((t) => t.id === t1.id), 'tarefas: o "Desfazer" traz a tarefa apagada de volta');
    const tb = await tsal(BIA, null, 'Repor o óleo', 2, null);
    ok(tb.r === 'ok' && (await tlis(BIA)).pendentes.length === 1 && (await tlis(SANDRA)).pendentes.length === 0, 'tarefas: cada profissional vê só as dela (nem a sócia vê as da Amanda)');
    ok((await r1(BIA, `select public.tarefa_feita($1, true) j`, [t1.id])).r === 'sem_acesso' && (await tsal(BIA, t1.id, 'x', 1, null)).r === 'sem_acesso' && (await r1(SANDRA, `select public.tarefa_apagar($1) j`, [t1.id])).r === 'sem_acesso', 'tarefas: ninguém mexe nas tarefas de outra pessoa');
    ok(!!(await tentaQ(null, `select public.tarefas_lista()`)).erro && (await comoQ('outra@pessoa.com', `select public.tarefas_lista() j`))[0].j === null && !!(await tentaQ(EMAIL_ADMIN, `select * from tarefas`)).erro, 'tarefas: visitante e outra conta não veem nada, e a tabela não abre direto');


    // aviso das tarefas no celular (ntfy), na hora que ela escolher
    const tsalA = (email, id, txt, pr, para, aviso) => r1(email, `select public.tarefa_salvar($1, $2, $3, $4::date, $5::timestamp) j`, [id, txt, pr, para, aviso]);
    const agoraSP = async (min) => (await nq(`select to_char(public.agora_sp() + ($1 || ' minutes')::interval, 'YYYY-MM-DD"T"HH24:MI') t`, [String(min)]))[0].t;
    const avisar = async () => (await nq(`select public.avisar_tarefas() n`))[0].n;
    const topA = (await nq(`select ntfy_topico t from profissionais where id = 'amanda'`))[0].t;
    ok((await tsalA(EMAIL_ADMIN, null, 'x', 2, null, await agoraSP(-30))).r === 'aviso' && (await tsalA(EMAIL_ADMIN, null, 'x', 2, null, await agoraSP(60 * 24 * 800))).r === 'aviso', 'tarefas: aviso no passado (ou longe demais) é recusado');
    const av30 = await agoraSP(30);
    const ta = await tsalA(EMAIL_ADMIN, null, 'Ligar para a Carla 11 98765-4321', 1, hoje, av30);
    tl = await tlis(EMAIL_ADMIN);
    const tA = tl.pendentes.find((t) => t.id === ta.id);
    ok(ta.r === 'ok' && tA.aviso === av30 && tA.avisado === false && tl.celular === true, 'tarefas: guarda o dia e a hora do aviso (horário de Brasília) e sabe que o celular dela está ligado');
    ok(await avisar() === 0, 'tarefas: antes da hora, nenhum aviso sai');
    await nq(`update tarefas set avisar_em = date_trunc('minute', now()) - interval '1 minute' where id = $1`, [ta.id]);
    ok(await avisar() === 1, 'tarefas: na hora marcada, o aviso sai');
    const avB = (await nq(`select body from net.enviados order by id desc limit 1`))[0].body;
    ok(avB.title === 'Tarefa urgente' && avB.priority === 5 && avB.message === 'Ligar para a Carla (número)' && avB.topic === topA, 'tarefas: o aviso chega no celular dela, urgente, com o texto da tarefa e sem o número de telefone');
    ok(await avisar() === 0 && (await tlis(EMAIL_ADMIN)).pendentes.find((t) => t.id === ta.id).avisado === true, 'tarefas: cada aviso sai uma vez só');
    const avJa = (await tlis(EMAIL_ADMIN)).pendentes.find((t) => t.id === ta.id).aviso;
    ok((await tsalA(EMAIL_ADMIN, ta.id, 'Ligar para a Carla hoje', 1, hoje, avJa)).r === 'ok' && (await tlis(EMAIL_ADMIN)).pendentes.find((t) => t.id === ta.id).avisado === true, 'tarefas: mudar só o texto de uma tarefa já avisada funciona (e não avisa de novo)');
    const av90 = await agoraSP(90);
    ok((await tsalA(EMAIL_ADMIN, ta.id, 'Ligar para a Carla hoje', 1, hoje, av90)).r === 'ok' && (await tlis(EMAIL_ADMIN)).pendentes.find((t) => t.id === ta.id).avisado === false, 'tarefas: mudou o horário do aviso, ele vale de novo');
    await nq(`update tarefas set avisar_em = date_trunc('minute', now()) - interval '1 minute' where id = $1`, [ta.id]);
    await r1(EMAIL_ADMIN, `select public.tarefa_feita($1, true) j`, [ta.id]);
    const avFeita = await avisar();
    await r1(EMAIL_ADMIN, `select public.tarefa_feita($1, false) j`, [ta.id]);
    await nq(`update tarefas set avisar_em = now() - interval '7 hours' where id = $1`, [ta.id]);
    ok(avFeita === 0 && await avisar() === 0, 'tarefas: tarefa feita não avisa, nem aviso com mais de 6 horas de atraso');
    const jobT = (await nq(`select schedule, command from cron.job where jobname = 'amanda-avisar-tarefas'`))[0];
    ok(jobT && jobT.schedule === '* * * * *' && /avisar_tarefas/.test(jobT.command) && (await nq(`select count(*)::int n from cron.job where jobname = 'amanda-limpa-registro'`))[0].n === 1, 'tarefas: o banco confere os avisos a cada minuto (e limpa o registro disso uma vez por dia)');
    ok((await comoQ(EMAIL_ADMIN, `select public.enviar_resumo_agora() r`))[0].r === 'enviado', 'resumo das 6h: com tarefas para hoje, o resumo vai');
    const rsT = (await nq(`select body from net.enviados order by id desc limit 1`))[0].body.message;
    ok(/Tarefas para hoje:\n• Ligar para o fornecedor \(urgente\)\n• Ligar para a Carla hoje \(urgente\)$/.test(rsT) && !/Pagar a conta|Organizar|Comprar algodão/.test(rsT), 'resumo das 6h: traz as tarefas de hoje e as urgentes, as mais importantes primeiro (e não as que ficam para depois)');
    ok(!!(await tentaQ(EMAIL_ADMIN, `select public.avisar_tarefas()`)).erro && !!(await tentaQ(null, `select public.avisar_tarefas()`)).erro, 'tarefas: ninguém dispara os avisos pelo painel ou pelo site');

    // produto sem validade (luva, algodão): só a quantidade, sem lote nem validade
    const prodV = (email, id, nome, un, min, vence) => r1(email, `select public.produto_salvar($1, $2, $3, $4, null, $5) j`, [id, nome, un, min, vence]);
    const entradaC = (email, pid, lote, val, qtd, data, mot, custo) => r1(email, `select public.estoque_entrada($1, $2, $3::date, $4, $5::date, $6, $7) j`, [pid, lote, val, qtd, data, mot, custo]);
    const saiA = (email, pid, qtd, data, mot) => r1(email, `select public.estoque_saida_auto($1, $2, $3::date, $4) j`, [pid, qtd, data, mot]);
    const estP = async (id) => (await r1(EMAIL_ADMIN, `select public.estoque_lista() j`)).produtos.find((p) => p.id === id);
    const pLuva = await prodV(EMAIL_ADMIN, null, 'Luvas', 'par', 10, false);
    const eL = await entradaC(EMAIL_ADMIN, pLuva.id, null, null, 50, hoje, 'Compra', 25);
    let luv = await estP(pLuva.id);
    ok(pLuva.r === 'ok' && eL.r === 'ok' && luv.vence === false && Number(luv.total) === 50 && Number(luv.custo_un) === 0.5, 'estoque: produto sem validade entra só com a quantidade, e o custo de 1 par sai do que ela pagou (R$ 25 por 50 = R$ 0,50)');
    ok((await entradaC(EMAIL_ADMIN, pLuva.id, 'QUALQUER', '2020-01-01', 10, hoje, 'Compra', null)).r === 'ok' && (luv = await estP(pLuva.id)).lotes.length === 1 && luv.lotes[0].validade === null && Number(luv.total) === 60 && Number(luv.custo_un) === 0.5, 'estoque: no produto sem validade, tudo fica junto, sem data (entrada sem preço não muda o custo)');
    const sA = await saiA(EMAIL_ADMIN, pLuva.id, 4, hoje, 'Uso em atendimento');
    ok(sA.r === 'ok' && sA.auds.length === 1 && Number((await estP(pLuva.id)).total) === 56, 'estoque: saída sem escolher lote');
    ok((await saiA(EMAIL_ADMIN, pLuva.id, 100, hoje, 'Uso em atendimento')).r === 'sem_saldo' && (await saiA(BIA, pLuva.id, 1, hoje, 'Uso')).r === 'sem_acesso', 'estoque: a saída sem lote também nunca passa do que tem, e a parceira não mexe');
    const svL = await r1(EMAIL_ADMIN, `select public.supervisao() j`);
    ok(!svL.some((a) => a.tipo === 'sem_validade') && !svL.some((a) => /geral/.test(a.item)), 'supervisão: produto sem validade não vira alerta de "lote sem validade"');
    ok((await prodV(EMAIL_ADMIN, pLuva.id, 'Luvas', 'par', 10, true)).r === 'sem_validade' && (await estP(pLuva.id)).vence === false, 'estoque: só passa a controlar a validade quando não há estoque sem data');

    // material de cada procedimento e "Finalizar atendimento"
    const kitS = (email, sv, itens) => r1(email, `select public.kit_salvar($1, $2::jsonb) j`, [sv, JSON.stringify(itens)]);
    const pMasc = await prodV(EMAIL_ADMIN, null, 'Máscara de argila', 'sachê', 0, true);
    await entradaC(EMAIL_ADMIN, pMasc.id, 'MC-1', await dmais(200), 3, hoje, 'Compra', 36);
    await entradaC(EMAIL_ADMIN, pMasc.id, 'MC-0', await dmais(-5), 2, hoje, 'Compra', null);
    const pOleo = await prod(BIA, null, 'Óleo da Bia', 'frasco', 0);
    ok((await kitS(EMAIL_ADMIN, 'limpeza', [{ produto: pLuva.id, quantidade: 2 }, { produto: pMasc.id, quantidade: 1 }])).r === 'ok', 'material: a Amanda diz o que usa na limpeza de pele (2 pares de luvas e 1 máscara)');
    ok((await kitS(EMAIL_ADMIN, 'limpeza', [{ produto: pLuva.id, quantidade: 0 }])).r === 'dados' && (await kitS(EMAIL_ADMIN, 'limpeza', [{ produto: 'x', quantidade: 1 }])).r === 'dados'
       && (await kitS(EMAIL_ADMIN, 'limpeza', [{ produto: pLuva.id, quantidade: 1 }, { produto: pLuva.id, quantidade: 2 }])).r === 'dados'
       && (await kitS(EMAIL_ADMIN, 'limpeza', [{ produto: pOleo.id, quantidade: 1 }])).r === 'dados', 'material: quantidade zero, produto que não existe, repetido ou de outra profissional são recusados');
    ok((await kitS(BIA, 'limpeza', [])).r === 'sem_acesso' && (await r1(BIA, `select public.kits_lista('amanda') j`)).every((k) => k.profissional === 'bia'), 'material: a parceira não vê nem mexe no material da Amanda');
    const kLimp = (await r1(EMAIL_ADMIN, `select public.kits_lista('amanda') j`)).find((k) => k.servico === 'limpeza');
    ok(kLimp && kLimp.itens.length === 2 && Number(kLimp.itens.find((i) => i.nome === 'Luvas').custo_un) === 0.5 && Number(kLimp.itens.find((i) => i.nome === 'Máscara de argila').custo_un) === 12, 'material: a lista diz quanto custa cada item (luva R$ 0,50, máscara R$ 12)');
    await nq(`alter table horarios disable trigger trg_horario_passado`);
    await nq(`insert into horarios (data, hora, status, nome, telefone, servico, profissional, pedido_em, valor) values
      ((public.agora_sp())::date - 1, '14:00', 'confirmado', 'Fina Lizada', '11955550111', 'Limpeza de pele', 'amanda', now(), 75),
      ((public.agora_sp())::date - 1, '15:00', 'confirmado', 'Gabi Faltou Mascara', '11955550112', 'Limpeza de pele', 'amanda', now(), 75),
      ((public.agora_sp())::date - 1, '16:00', 'confirmado', 'Hana Outra', '11955550113', 'Limpeza de pele', 'amanda', now(), 75)`);
    await nq(`alter table horarios enable trigger trg_horario_passado`);
    const hid = async (n) => (await nq(`select id from horarios where nome = $1`, [n]))[0].id;
    const hF = await hid('Fina Lizada'), hG = await hid('Gabi Faltou Mascara'), hH = await hid('Hana Outra');
    const fin = (email, h, valor, forma, obs, baixa) => r1(email, `select public.finalizar_atendimento($1, $2, $3, $4, $5) j`, [h, valor, forma, obs, baixa]);
    const fz1 = await fin(EMAIL_ADMIN, hF, 75, 'pix', 'Pele sensível', true);
    ok(fz1.r === 'ok' && fz1.baixas.length === 2 && fz1.faltou.length === 0 && Number(fz1.material) === 13 && fz1.auds.length === 3, 'finalizar: lança no caixa e dá baixa do material de uma vez (material R$ 13: 2 pares de luvas e 1 máscara)');
    const cxF = (await nq(`select * from caixa where horario_id = $1`, [hF]))[0];
    ok(cxF && Number(cxF.valor) === 75 && cxF.forma === 'pix' && cxF.obs === 'Pele sensível' && cxF.categoria === 'Atendimento' && cxF.descricao === 'Limpeza de pele profunda · Fina Lizada', 'finalizar: a entrada no caixa leva o valor, a forma de pagamento e a observação (com o nome de hoje do serviço)');
    const mF = await nq(`select m.quantidade, l.codigo, m.motivo from estoque_mov m join lotes l on l.id = m.lote_id where m.horario_id = $1`, [hF]);
    ok(mF.length === 2 && mF.some((m) => m.codigo === 'MC-1') && !mF.some((m) => m.codigo === 'MC-0') && mF.every((m) => m.motivo === 'Uso em atendimento (Limpeza de pele profunda)'), 'finalizar: a máscara sai do lote dentro da validade, nunca do vencido (atendimento marcado com o nome antigo acha o material)');
    ok((await fin(EMAIL_ADMIN, hF, 75, 'pix', null, true)).r === 'duplicado' && (await nq(`select count(*)::int n from estoque_mov where horario_id = $1`, [hF]))[0].n === 2, 'finalizar: o mesmo atendimento não é finalizado duas vezes (nem baixa o material de novo)');
    await kitS(EMAIL_ADMIN, 'limpeza', [{ produto: pLuva.id, quantidade: 2 }, { produto: pMasc.id, quantidade: 5 }]);
    const luvAntes = Number((await estP(pLuva.id)).total), mascAntes = Number((await estP(pMasc.id)).total);
    const fz2 = await fin(EMAIL_ADMIN, hG, 80, 'dinheiro', null, true);
    ok(fz2.r === 'ok' && fz2.baixas.length === 1 && fz2.faltou.length === 1 && fz2.faltou[0].nome === 'Máscara de argila' && Number(fz2.faltou[0].tem) === 2 && Number((await estP(pMasc.id)).total) === mascAntes && (await nq(`select count(*)::int n from lotes where quantidade < 0`))[0].n === 0, 'finalizar: o que não tem no estoque (ou só tem vencido) não é baixado, o estoque nunca fica negativo e ela fica sabendo');
    const dz = [];
    for (const a of [...fz2.auds].reverse()) dz.push((await r1(EMAIL_ADMIN, `select public.desfazer($1) j`, [a])).r);
    ok(dz.length === 2 && dz.every((r) => r === 'ok') && !(await nq(`select 1 from caixa where horario_id = $1 and apagado_em is null`, [hG])).length && Number((await estP(pLuva.id)).total) === luvAntes, 'finalizar: o "Desfazer" tira do caixa e devolve o material ao estoque');
    const fz3 = await fin(EMAIL_ADMIN, hG, 80, 'dinheiro', null, false);
    ok(fz3.r === 'ok' && fz3.baixas.length === 0 && fz3.material === null && Number((await estP(pLuva.id)).total) === luvAntes, 'finalizar: dá para lançar só no caixa, sem baixar o material');
    await kitS(EMAIL_ADMIN, 'limpeza', [{ produto: pLuva.id, quantidade: 2 }, { produto: pMasc.id, quantidade: 1 }]);
    const fz4 = await fin(EMAIL_ADMIN, hH, 75, 'credito', null, true);
    const svF = await r1(EMAIL_ADMIN, `select public.supervisao() j`);
    ok(fz4.r === 'ok' && fz4.baixas.length === 2 && !svF.some((a) => a.tipo === 'duplicado' && /Luvas|argila/.test(a.item)), 'supervisão: dois atendimentos no mesmo dia com o mesmo material não parecem lançamento repetido');
    ok((await fin(BIA, hH, 75, 'pix', null, true)).r === 'sem_acesso' && !!(await tentaQ(null, `select public.finalizar_atendimento(null, 1)`)).erro && !!(await tentaQ(EMAIL_ADMIN, `select * from kits`)).erro && !!(await tentaQ(null, `select public.kits_lista()`)).erro, 'finalizar: a parceira não finaliza atendimento da Amanda, o site não consegue chamar e a tabela do material não abre direto');

    // ideias de vídeo
    const vids = await r1(EMAIL_ADMIN, `select public.videos_ideias() j`);
    ok(vids.length === 12 && vids.every((v) => v.tema && v.porque && v.roteiro.length >= 3 && v.angulo && v.luz && v.som && v.duracao && v.comeco), 'vídeos: 12 ideias, cada uma com tema, por quê, roteiro, ângulo, luz, som, duração e começo');
    ok(!/coren|r\$|promo|desconto|agende|agendar|\bvagas?\b|agulha|preço/i.test(JSON.stringify(vids)), 'vídeos: nenhuma ideia fala de COREN, preço, promoção, vaga ou chamada para agendar');
    ok(!!(await tentaQ(null, `select public.videos_ideias()`)).erro && (await comoQ('outra@pessoa.com', `select public.videos_ideias() j`))[0].j === null && !!(await tentaQ(BIA, `select * from videos_ideias`)).erro, 'vídeos: só quem entra no painel vê as ideias');
  }

  // a atualização roda de novo sem estragar nada
  const rr = await tenta(sal.db.exec(fs.readFileSync(path.join(RAIZ, 'supabase/atualizacao.sql'), 'utf8')));
  ok(!rr.erro && (await nq(`select count(*)::int n from profissionais`))[0].n === 3 && (await nq(`select recurso from servicos where id = 'limpeza'`))[0].recurso === 'maca', 'rodar a atualização de novo mantém as profissionais e os recursos' + (rr.erro ? ': ' + rr.erro : ''));
  ok((await comoQ(BIA, `select profissional from horarios`)).every((r) => r.profissional === 'bia'), 'e as regras de acesso continuam valendo');
  ok((await nq(`select count(*)::int n from retornos`))[0].n === 3 && (await nq(`select count(*)::int n from retornos where mensagem is not null`))[0].n === 1, 'rodar a atualização de novo mantém os retornos (e as mensagens)');
  ok((await nq(`select count(*)::int n from caixa`))[0].n >= 7 && (await nq(`select sum(quantidade)::numeric q from lotes l join produtos p on p.id = l.produto_id where p.nome = 'Algodão'`))[0].q == 1 && (await nq(`select nascimento::text n from clientes where chave = '11955550101'`))[0].n === '1992-03-14' && (await nq(`select count(*)::int n from auditoria`))[0].n > 5 && (await nq(`select count(*)::int n from videos_ideias`))[0].n === 12, 'rodar a atualização de novo mantém o caixa, o estoque, as fichas, o histórico e as ideias de vídeo');
  ok((await nq(`select count(*)::int n from tarefas`))[0].n === 6 && (await nq(`select count(*)::int n from tarefas where avisar_em is not null`))[0].n === 1, 'rodar a atualização de novo mantém as tarefas (e os avisos)');
  ok((await nq(`select count(*)::int n from kits`))[0].n === 2 && (await nq(`select vence from produtos where nome = 'Luvas'`))[0].vence === false && (await nq(`select count(*)::int n from estoque_mov where custo is not null`))[0].n === 2, 'rodar a atualização de novo mantém o material de cada procedimento, os produtos sem validade e os custos');
  ok((await nq(`select count(*)::int n from sugestoes`))[0].n === 22 && (await nq(`select email from desenvolvedor`))[0].email === 'kevin@teste.com', 'rodar a atualização de novo mantém as sugestões e o e-mail do Kevin');
}

// 13. "Limpeza de pele profunda": o nome muda e os horários já marcados continuam certos
{
  const lp = await criarBanco();
  const nq = async (s, p) => (await lp.db.query(s, p)).rows;
  const comoQ = (email, s, p) => lp.como(email ? 'authenticated' : 'anon', email, () => nq(s, p));
  const tentaQ = (email, s, p) => lp.como(email ? 'authenticated' : 'anon', email, () => tenta(nq(s, p)));
  const relogio = () => lp.db.exec(`create or replace function public.agora_sp() returns timestamp language sql stable set search_path = '' as $$ select timestamp '2026-12-23 15:00' $$`);
  const serv = async () => (await nq(`select nome, nomes_antigos, detalhe, descricao, duracao, preco from servicos where id = 'limpeza'`))[0];
  const s0 = await serv();
  ok(s0.nome === 'Limpeza de pele profunda' && s0.nomes_antigos.join() === 'Limpeza de pele', 'banco novo: a limpeza já nasce como "Limpeza de pele profunda" e guarda o nome antigo');

  // volta ao jeito que o Supabase está hoje (antes desta atualização), com o texto que a Amanda escreveu
  const TXT_AMANDA = 'Limpeza profunda: Remove impurezas, cravos e células mortas. A pele fica mais limpa, leve e com viço. Um momento de relaxamento só seu.';
  await nq(`update servicos set nome = 'Limpeza de pele' where id = 'limpeza'`);
  await nq(`update servicos set nomes_antigos = '{}', desde = null, duracao = 90, preco = 85, recurso = 'maca', detalhe = 'Pele limpa, renovada e com viço', descricao = $1 where id = 'limpeza'`, [TXT_AMANDA]);
  await nq(`update guardiao set max_10min = 1000, max_hora = 1000, max_origem_hora = 1000`);
  await relogio();
  await lp.db.exec(`alter table horarios disable trigger all`);
  await nq(`insert into horarios (data, hora, status, nome, telefone, servico, pedido_em, valor) values
    ('2026-12-05', '10:00', 'confirmado', 'Lia Passada', '11933330001', 'Limpeza de pele', now(), 75),
    ('2026-12-12', '10:00', 'confirmado', 'Rita Sem Valor', '11933330002', 'Limpeza de pele', now(), null),
    ('2026-12-28', '10:00', 'confirmado', 'Bia Futura', '11933330003', 'Limpeza de pele', now(), 85),
    ('2026-12-28', '11:00', 'livre', null, null, null, null, null),
    ('2026-12-28', '12:00', 'livre', null, null, null, null, null),
    ('2026-12-29', '10:00', 'livre', null, null, null, null, null)`);
  await lp.db.exec(`alter table horarios enable trigger all`);
  const hid = async (n) => (await nq(`select id from horarios where nome = $1`, [n]))[0].id;
  const livre = async (d, h) => (await nq(`select id from horarios where data = $1 and hora = $2`, [d, h]))[0].id;
  await comoQ(EMAIL_ADMIN, `select public.salvar_retorno($1, '2027-01-10'::date, 'a sua pele') j`, [await hid('Lia Passada')]);
  await comoQ(EMAIL_ADMIN, `select public.salvar_cliente('11933330001', 'Pele sensível') r`);
  const foto = async () => JSON.stringify(await nq(`select
      (select json_agg(h order by h.id) from horarios h) h, (select json_agg(r order by r.id) from retornos r) r,
      (select json_agg(c order by c.chave) from clientes c) c, (select json_agg(p order by p.id) from profissionais p) p`));
  const antes = await foto();

  const r = await tenta(lp.db.exec(ATUALIZACAO));
  ok(!r.erro, 'limpeza profunda: a atualização roda em cima do banco de hoje sem erro' + (r.erro ? ': ' + r.erro : ''));
  await relogio();
  const s1 = await serv();
  ok(s1.nome === 'Limpeza de pele profunda' && s1.nomes_antigos.join() === 'Limpeza de pele' && s1.duracao === 90 && Number(s1.preco) === 85, 'limpeza profunda: o nome muda; preço (R$ 85) e duração (1h30) continuam os mesmos');
  ok((await foto()) === antes, 'limpeza profunda: nenhum horário, retorno, cliente ou profissional é alterado');
  ok(s1.detalhe === 'Com extração dos cravos' && /^Vai além do creme: inclui a extração dos cravos/.test(s1.descricao) && !/viço/.test(s1.descricao), 'limpeza profunda: o texto do serviço fala da extração, sem prometer resultado');
  ok((await nq(`select public.duracao_de('amanda', 'Limpeza de pele') d, public.recurso_de('amanda', 'limpeza de pele ') m`))[0].d === 90 && (await nq(`select public.recurso_de('amanda', 'Limpeza de pele') m`))[0].m === 'maca', 'limpeza profunda: horário marcado com o nome antigo continua com 1h30 e usando a maca');
  const pede = (id, sv, nome, tel) => comoQ(null, `select public.pedir_horario($1, $2, $3, $4) r`, [id, sv, nome, tel]).then((x) => x[0].r);
  ok((await pede(await livre('2026-12-28', '11:00'), 'Auriculoterapia', 'Nova Cliente', '11944440001')) === 'conflito', 'limpeza profunda: ninguém marca por cima de uma limpeza antiga (10h + 1h30 ainda ocupa as 11h)');
  ok((await pede(await livre('2026-12-28', '12:00'), 'Limpeza de pele', 'Site Antigo', '11944440002')) === 'ok' && (await nq(`select servico, valor from horarios where nome = 'Site Antigo'`)).map((x) => x.servico + ':' + Number(x.valor)).join() === 'Limpeza de pele profunda:85', 'limpeza profunda: quem estava com o site aberto antes da troca consegue pedir, e o pedido já fica com o nome novo e R$ 85');
  ok((await pede(await livre('2026-12-29', '10:00'), 'Limpeza de pele profunda', 'Nome Novo', '11944440003')) === 'ok', 'limpeza profunda: o pedido com o nome novo funciona');
  const n = (await comoQ(EMAIL_ADMIN, `select public.meus_numeros() j`))[0].j;
  ok(n.servicos.map((x) => x.servico + ':' + x.atendimentos + ':' + Number(x.faturamento)).join() === 'Limpeza de pele profunda:2:160', 'limpeza profunda: nos números do mês, as limpezas antigas e as novas ficam juntas (a sem valor usa o preço do serviço)');
  const cx = (await comoQ(EMAIL_ADMIN, `select public.caixa_resumo() j`))[0].j;
  ok(cx.pendentes.some((x) => x.nome === 'Rita Sem Valor' && Number(x.valor) === 85), 'limpeza profunda: no caixa, o atendimento antigo sem valor aparece com o preço do serviço');
  const fz = (await comoQ(EMAIL_ADMIN, `select public.finalizar_atendimento($1, 85, 'pix') j`, [await hid('Rita Sem Valor')]))[0].j;
  ok(fz.r === 'ok' && (await nq(`select descricao from caixa where horario_id = $1`, [await hid('Rita Sem Valor')]))[0].descricao === 'Limpeza de pele profunda · Rita Sem Valor', 'limpeza profunda: ao finalizar, o caixa já mostra o nome novo');
  ok(!!(await tentaQ(null, `select public.servico_do('amanda', 'x')`)).erro && !!(await tentaQ(EMAIL_ADMIN, `select public.serv_bate('a', '{}', 'a')`)).erro, 'limpeza profunda: as funções novas não ficam abertas para o site nem para o painel');

  // a Amanda muda o nome pelo painel: a atualização não desfaz o que ela escolheu
  await comoQ(EMAIL_ADMIN, `update servicos set nome = 'Limpeza facial' where id = 'limpeza'`);
  ok((await serv()).nomes_antigos.join() === 'Limpeza de pele,Limpeza de pele profunda' && (await nq(`select public.duracao_de('amanda', 'Limpeza de pele') d`))[0].d === 90, 'nome mudado pela Amanda: os nomes anteriores ficam guardados e os horários antigos continuam certos');
  await lp.db.exec(ATUALIZACAO);
  ok((await serv()).nome === 'Limpeza facial', 'rodar a atualização de novo não sobrescreve o nome que a Amanda escolheu');
  await comoQ(EMAIL_ADMIN, `update servicos set nome = 'Limpeza de pele', detalhe = 'Meu texto' where id = 'limpeza'`);
  await lp.db.exec(ATUALIZACAO);
  const s2 = await serv();
  ok(s2.nome === 'Limpeza de pele' && s2.detalhe === 'Meu texto' && s2.nomes_antigos.join() === 'Limpeza de pele profunda,Limpeza facial', 'nem quando ela volta ao nome antigo: o nome e o texto dela ficam, e o nome atual nunca fica na lista dos antigos');
  ok((await foto()) !== antes && (await nq(`select count(*)::int n from horarios where servico = 'Limpeza de pele'`))[0].n === 3, 'os horários antigos continuam guardados como foram marcados');
}

// 14. Acessos antigos: a lista "Aparelhos conectados" não cresce para sempre (limpeza semanal; o painel fica aberto 30 dias)
{
  const la = await criarBanco();
  const nq = async (s, p) => (await la.db.query(s, p)).rows;
  const amanda = (await nq(`select id from auth.users where email = $1`, [EMAIL_ADMIN]))[0].id;
  const IPH = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Version/18.2 Mobile/15E148 Safari/604.1';
  const ses = async (dias, user = amanda) => (await nq(`insert into auth.sessions (user_id, user_agent, created_at, updated_at)
      values ($1, $2, now() - $3::int * interval '1 day', now() - $3::int * interval '1 day') returning id`, [user, IPH, dias]))[0].id;
  const existe = async (id) => (await nq(`select count(*)::int n from auth.sessions where id = $1`, [id]))[0].n === 1;
  const atual = await ses(0);
  const sit = async () => (await la.como('authenticated', EMAIL_ADMIN, () => nq('select public.situacao_guardiao() s'), { sessao: atual }))[0].s;
  await sit();
  const foto = async () => JSON.stringify(await nq(`select (select count(*) from horarios) h, (select count(*) from clientes) c, (select count(*) from profissionais) p, (select count(*) from retornos) r`));
  const antes = await foto();
  // cada login deixou uma sessão pendurada
  const recentes = [await ses(1), await ses(8), await ses(20), await ses(29)];
  const velhas = [await ses(31), await ses(40), await ses(60), await ses(90)];
  // alertas: "Novo acesso" antigo e recente, grave antigo ainda não visto, aviso antigo já visto
  await nq(`insert into alertas (em, tipo, nivel, titulo, detalhe, chave, visto_em) values
    (now() - interval '8 days', 'aparelho', 'aviso', 'Novo acesso ao painel', $1, 'teste:ap-velho', null),
    (now() - interval '2 days', 'aparelho', 'aviso', 'Novo acesso ao painel', $1, 'teste:ap-novo', null),
    (now() - interval '100 days', 'cancelamentos', 'grave', 'Muitos cancelamentos', null, 'teste:grave', null),
    (now() - interval '100 days', 'sondagem', 'aviso', 'Tentativas estranhas', null, 'teste:visto', now() - interval '99 days')`, [IPH]);
  // memória de aparelhos: uma de sessão que já sumiu há tempo (sai) e uma de sessão que ainda existe (fica)
  await nq(`insert into aparelhos_vistos (session_id, visto_em) values (gen_random_uuid(), now() - interval '40 days'), ($1, now() - interval '40 days')
            on conflict (session_id) do update set visto_em = excluded.visto_em`, [recentes[3]]);
  const g = await sit();
  ok(!(await existe(velhas[0])) && !(await existe(velhas[1])) && !(await existe(velhas[2])) && !(await existe(velhas[3])), 'acessos: ao abrir o painel, as sessões com mais de 30 dias saem');
  ok((await Promise.all(recentes.map(existe))).every(Boolean) && await existe(atual) && g.aparelhos.length === 5, 'acessos: as dos últimos 30 dias e a deste aparelho ficam (ninguém é desconectado antes dos 30 dias)');
  const chaves = (await nq(`select chave from alertas where chave like 'teste:%' order by chave`)).map((x) => x.chave).join();
  ok(chaves === 'teste:ap-novo,teste:grave', 'acessos: o aviso "Novo acesso" com mais de 7 dias sai; o alerta grave ainda não visto fica; aviso já visto há 90 dias sai');
  ok((await nq(`select count(*)::int n from aparelhos_vistos where visto_em < now() - interval '30 days'`))[0].n === 1, 'acessos: a memória de aparelhos esquece sessões que já sumiram e guarda as que ainda existem');
  // a sessão em uso nunca sai pelo painel, mesmo antiga
  await nq(`update auth.sessions set updated_at = now() - interval '40 days', created_at = now() - interval '40 days' where id = $1`, [atual]);
  await sit();
  ok(await existe(atual), 'acessos: a sessão que está abrindo o painel nunca é apagada por ele');
  // toda semana pelo pg_cron (sem ninguém logado), para todas as contas
  await nq(`insert into auth.users (email) values ('parceira@teste.com')`);
  const outra = (await nq(`select id from auth.users where email = 'parceira@teste.com'`))[0].id;
  const oV = await ses(35, outra), oN = await ses(25, outra);
  const job = (await nq(`select schedule, command from cron.job where jobname = 'amanda-limpa-acessos'`))[0];
  ok(job && job.schedule === '23 6 * * 1' && job.command === 'select public.limpar_acessos()', 'acessos: a limpeza está agendada toda segunda de madrugada');
  await la.db.exec(job.command);
  ok(!(await existe(oV)) && await existe(oN) && !(await existe(atual)), 'acessos: a limpeza da semana vale para todas as contas (mais de 30 dias sai; o resto fica)');
  ok((await foto()) === antes, 'acessos: horários, clientes, profissionais e retornos não são tocados');
  ok(!!(await la.como('anon', null, () => tenta(nq('select public.limpar_acessos()')))).erro && !!(await la.como('authenticated', EMAIL_ADMIN, () => tenta(nq('select public.limpar_acessos()')))).erro, 'acessos: ninguém chama a limpeza por fora (só o painel e o agendamento)');
}

fim('banco');
