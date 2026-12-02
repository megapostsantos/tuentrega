import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import { __setQueryImpl, runSetupBatch, executeQuery, contextoDaSessao } from "../src/server/data-engine.ts";
const pg = new PGlite(); __setQueryImpl(async (q, p) => (await pg.query(q, p as any[])).rows as any[]);
const sql = fs.readFileSync(new URL("../src/db/setup.sql", import.meta.url), "utf8");
let off: number | null = 0; while (off !== null) { const r = await runSetupBatch(sql, off, 40); off = r.next; }
const base = { filters: [], order: [] } as any; const run = (c: any, r: any) => executeQuery({ ...base, ...r }, c);
const rpc = (c: any, fn: string, args: any) => run(c, { table: "", op: "rpc", rpc: { fn, args } });
let fail = 0; const ok = (n: string, c: boolean, x?: any) => { if (!c) fail++; console.log(c ? "PASS" : "FAIL", n, c ? "" : JSON.stringify(x)); };
import { gerarRecorrencias } from "../src/server/recorrencias.ts";
const eq = (col: string, val: any) => ({ k: "f", col, op: "eq", val });
const n = async (sql: string, p: any[] = []) => Number(((await pg.query(sql, p)).rows[0] as any).n);
for (const [i, r] of [["E1","empresa"],["S","operador"],["T","operador"],["D1","entregador"]]) await pg.query(`insert into "user" (id,name,email,role) values ($1,$1,$1||'@x.com',$2)`, [i, r]);
await pg.query(`insert into empresas (id,razao_social) values ('E1','Matriz Ltda')`);
await pg.query(`insert into entregadores (id,nome_completo,status) values ('D1','Parceiro','ativo')`);
const F1 = ((await pg.query(`insert into filiais (empresa_id,nome,ativa,pendente_aprovacao) values ('E1','Guarujá',true,false) returning id`)).rows[0] as any).id;
await pg.query(`insert into equipe_empresa (user_id,empresa_id,nome,email,cargo,todas_unidades,unidades) values ('S','E1','Sara','s@x.com','supervisor',false,ARRAY['${F1}']),('T','E1','Tito','t@x.com','supervisor',true,'{}')`);
const dono = { userId: "E1", role: "empresa" };
const sup = (u: string[] | null) => ({ userId: "E1", role: "empresa", operador: false, equipe: true, autor: "S", unidades: u });
const cS = sup([F1]), cT = sup(null);
const lanc = async (c: any, filial: string | null, valor: number) => run(c, { table: "financeiro_lancamentos", op: "insert", values: { tipo: "saida", categoria: "Outros", descricao: "x", valor, data_lancamento: "2026-12-01", filial_id: filial }, returning: true, single: "single" });
let r: any = await lanc(dono, null, 100); r = await lanc(dono, F1, 40); r = await lanc(dono, F1, 10);
const total = async (c: any, t = "financeiro_lancamentos") => ((await run(c, { table: t, op: "select", columns: "*", filters: [] })).data ?? []);
ok("dono vê o financeiro das duas unidades (3 lançamentos)", (await total(dono)).length === 3);
ok("supervisor de Guarujá vê só os lançamentos de Guarujá", (await total(cS)).length === 2 && (await total(cS)).every((l: any) => l.filial_id === F1));
ok("supervisor com todas as unidades vê tudo", (await total(cT)).length === 3);
r = await lanc(cS, null, 5);
ok("supervisor de Guarujá não lança na matriz", !!r.error, r);
r = await lanc(cS, F1, 7);
ok("supervisor de Guarujá lança na própria unidade", !r.error, r);
r = await run(cS, { table: "financeiro_lancamentos", op: "delete", filters: [eq("valor", 100)] });
ok("supervisor de Guarujá não apaga lançamento da matriz", (await n(`select count(*)::int n from financeiro_lancamentos where valor=100`)) === 1, r);
// somas por unidade batem com o consolidado
const soma = async (sql: string) => Number(((await pg.query(sql)).rows[0] as any).s);
ok("matriz + filial = total da empresa", (await soma(`select coalesce(sum(valor),0)::float s from financeiro_lancamentos where filial_id is null`)) + (await soma(`select coalesce(sum(valor),0)::float s from financeiro_lancamentos where filial_id='${F1}'`)) === (await soma(`select coalesce(sum(valor),0)::float s from financeiro_lancamentos`)));

// pagamentos a entregadores
await pg.query(`insert into pagamentos (empresa_id,entregador_id,valor_total,filial_id) values ('E1','D1',200,null),('E1','D1',80,'${F1}')`);
ok("supervisor de Guarujá vê só pagamento da filial", (await total(cS, "pagamentos")).length === 1 && Number((await total(cS, "pagamentos"))[0].valor_total) === 80);
r = await run(cS, { table: "pagamentos", op: "insert", values: { entregador_id: "D1", valor_total: 9, filial_id: null } });
ok("não registra pagamento na matriz", !!r.error, r);
r = await run(cS, { table: "pagamentos", op: "insert", values: { entregador_id: "D1", valor_total: 9, filial_id: F1 } });
ok("registra pagamento na própria unidade", !r.error, r);

// salários e despesas recorrentes
await pg.query(`insert into pagamentos_equipe (empresa_id,membro_id,tipo,valor,filial_id) values ('E1','S','salario',1000,null),('E1','S','salario',1500,'${F1}')`);
ok("pagamento de equipe também é por unidade", (await total(cS, "pagamentos_equipe")).length === 1 && Number((await total(cS, "pagamentos_equipe"))[0].valor) === 1500);
const hoje = ((await pg.query(`select (now() at time zone 'America/Sao_Paulo')::date as d`)).rows[0] as any).d as Date;
const mes1 = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), 1)).toISOString().slice(0, 10);
await pg.query(`insert into recorrencias (empresa_id,alvo,tipo,categoria,descricao,valor,dia,inicio,filial_id) values ('E1','lancamento','saida','Aluguel','Aluguel Guarujá',900,1,$1,$2),('E1','lancamento','saida','Aluguel','Aluguel Matriz',2000,1,$1,null)`, [mes1, F1]);
await gerarRecorrencias("E1");
const g = (await pg.query(`select descricao, filial_id from financeiro_lancamentos where recorrencia_id is not null order by descricao`)).rows as any[];
ok("o aluguel recorrente gera o lançamento na unidade certa", g.length === 2 && g.find((x) => x.descricao === "Aluguel Guarujá")?.filial_id === F1 && g.find((x) => x.descricao === "Aluguel Matriz")?.filial_id === null, g);
ok("supervisor de Guarujá vê só a recorrência da filial", (await total(cS, "recorrencias")).length === 1);

// o que é da empresa toda não é para supervisor limitado
await pg.query(`insert into config_pagamento (empresa_id) values ('E1') on conflict do nothing`).catch(() => {});
r = await run(cS, { table: "config_pagamento", op: "select", columns: "*", filters: [] });
ok("configuração de pagamento da empresa não aparece para supervisor limitado", (r.data ?? []).length === 0, r);
r = await run(cT, { table: "config_pagamento", op: "select", columns: "*", filters: [] });
ok("supervisor com todas as unidades enxerga a configuração", !r.error, r);

// sugestão de valor herda a unidade e só quem tem a unidade decide
const opF = ((await pg.query(`insert into operacoes (empresa_id,data_operacao,total_pacotes_sistema,total_pacotes_contados,total_paradas,valor_por_pacote,status,origem,filial_id) values ('E1','2027-01-10',10,10,0,1.8,'draft','manual',$1) returning id`, [F1])).rows[0] as any).id;
const ofM = ((await pg.query(`insert into ofertas (empresa_id,titulo,tipo,status,data_trabalho,quantidade_pacotes) values ('E1','Rota matriz','distribuicao','open','2027-01-10',5) returning id`)).rows[0] as any).id;
const ofF = ((await pg.query(`insert into ofertas (empresa_id,operacao_id,titulo,tipo,status,data_trabalho,quantidade_pacotes) values ('E1',$1,'Rota filial','distribuicao','open','2027-01-10',5) returning id`, [opF])).rows[0] as any).id;
await rpc(dono, "sugerir_valor", { alvo_tipo: "oferta", alvo_id: ofM, valor_por_pacote: 3 });
await rpc(dono, "sugerir_valor", { alvo_tipo: "oferta", alvo_id: ofF, valor_por_pacote: 4 });
const sg = (await pg.query(`select id, alvo_id, filial_id from sugestoes_valor order by titulo`)).rows as any[];
ok("sugestão herda a unidade da rota", sg.find((x) => x.alvo_id === ofF)?.filial_id === F1 && sg.find((x) => x.alvo_id === ofM)?.filial_id === null, sg);
ok("supervisor de Guarujá vê só a sugestão da filial", (await total(cS, "sugestoes_valor")).length === 1);
r = await rpc(cS, "decidir_sugestao_valor", { id: sg.find((x) => x.alvo_id === ofM).id, aprovar: true });
ok("não decide sugestão da matriz", !!r.error, r);
r = await rpc(cS, "decidir_sugestao_valor", { id: sg.find((x) => x.alvo_id === ofF).id, aprovar: true });
ok("decide a sugestão da própria unidade", !r.error, r);
console.log(fail ? `${fail} FALHAS` : "✔ financeiro-filial.test.mts");
process.exit(fail ? 1 : 0);
