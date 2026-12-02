import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import { __setQueryImpl, runSetupBatch, executeQuery, contextoDaSessao } from "../src/server/data-engine.ts";
const pg = new PGlite(); __setQueryImpl(async (q, p) => (await pg.query(q, p as any[])).rows as any[]);
const sql = fs.readFileSync(new URL("../src/db/setup.sql", import.meta.url), "utf8");
let off: number | null = 0; while (off !== null) { const r = await runSetupBatch(sql, off, 40); off = r.next; }
const base = { filters: [], order: [] } as any; const run = (c: any, r: any) => executeQuery({ ...base, ...r }, c);
const rpc = (c: any, fn: string, args: any) => run(c, { table: "", op: "rpc", rpc: { fn, args } });
let fail = 0; const ok = (n: string, c: boolean, x?: any) => { if (!c) fail++; console.log(c ? "PASS" : "FAIL", n, c ? "" : JSON.stringify(x)); };

const eq = (col: string, val: any) => ({ k: "f", col, op: "eq", val });
const n = async (sql: string, p: any[] = []) => Number(((await pg.query(sql, p)).rows[0] as any).n);
for (const [i, r] of [["E1","empresa"],["A","operador"],["B","operador"],["S","operador"],["T","operador"],["D1","entregador"]]) await pg.query(`insert into "user" (id,name,email,role) values ($1,$1,$1||'@x.com',$2)`, [i, r]);
await pg.query(`insert into empresas (id,razao_social) values ('E1','Matriz Ltda')`);
await pg.query(`insert into entregadores (id,nome_completo,status) values ('D1','Parceiro','ativo')`);
const F1 = ((await pg.query(`insert into filiais (empresa_id,nome,ativa,pendente_aprovacao) values ('E1','Guarujá',true,false) returning id`)).rows[0] as any).id;
// equipe: A só matriz, B só Guarujá, S supervisor só Guarujá, T supervisor com tudo
await pg.query(`insert into equipe_empresa (user_id,empresa_id,nome,email,cargo,todas_unidades,unidades) values ('A','E1','Ana','a@x.com','funcionario',false,'{matriz}'),('B','E1','Beto','b@x.com','funcionario',false,ARRAY['${F1}']),('S','E1','Sara','s@x.com','supervisor',false,ARRAY['${F1}']),('T','E1','Tito','t@x.com','supervisor',true,'{}')`);
await pg.query(`insert into aprovacoes_cadastro (user_id,status,tipo) values ('A','aprovado','funcionario'),('B','aprovado','funcionario'),('S','aprovado','funcionario'),('T','aprovado','funcionario') on conflict do nothing`);
const op = async (filial: string | null) => ((await pg.query(`insert into operacoes (empresa_id,data_operacao,total_pacotes_sistema,total_pacotes_contados,total_paradas,valor_por_pacote,status,origem,filial_id) values ('E1','2027-01-10',10,10,0,1.8,'draft','manual',$1) returning id`, [filial])).rows[0] as any).id;
const opM = await op(null), opF = await op(F1);
const build = async (opId: string, nome: string) => {
  const of = ((await pg.query(`insert into ofertas (empresa_id,operacao_id,titulo,tipo,status,data_trabalho,quantidade_pacotes) values ('E1',$1,$2,'distribuicao','open','2027-01-10',5) returning id`, [opId, nome])).rows[0] as any).id;
  const rt = ((await pg.query(`insert into rotas_operacao (operacao_id,empresa_id,nome,quantidade_pacotes,oferta_id,status) values ($1,'E1',$2,5,$3,'open') returning id`, [opId, nome, of])).rows[0] as any).id;
  await pg.query(`insert into alocacoes (operacao_id,rota_id,entregador_id,oferta_id,empresa_id,status) values ($1,$2,'D1',$3,'E1','allocated')`, [opId, rt, of]);
  await pg.query(`insert into entregas_pacotes (oferta_id,operacao_id,numero_pacote,status) values ($1,$2,1,'pending')`, [of, opId]);
  return { of, rt };
};
const M = await build(opM, "Rota Matriz"), G = await build(opF, "Rota Guarujá");
const ctx = (autor: string, unidades: string[] | null, operador = true) => ({ userId: "E1", role: "empresa", operador, equipe: true, autor, unidades });
const dono = { userId: "E1", role: "empresa" }, cA = ctx("A", ["matriz"]), cB = ctx("B", [F1]), cT = ctx("T", null, false);

ok("rota, oferta e alocação herdam a filial da operação (gatilho)", (await n(`select count(*)::int n from rotas_operacao where filial_id='${F1}'`)) === 1 && (await n(`select count(*)::int n from ofertas where filial_id='${F1}'`)) === 1 && (await n(`select count(*)::int n from alocacoes where filial_id='${F1}'`)) === 1);
const nomes = async (c: any, t: string, col = "id") => ((await run(c, { table: t, op: "select", columns: col, filters: [] })).data ?? []).length;
ok("dono vê as duas unidades", (await nomes(dono, "operacoes")) === 2 && (await nomes(dono, "ofertas")) === 2);
ok("funcionário da matriz só vê a matriz (operações, rotas, ofertas, alocações, pacotes)", (await nomes(cA, "operacoes")) === 1 && (await nomes(cA, "rotas_operacao")) === 1 && (await nomes(cA, "ofertas")) === 1 && (await nomes(cA, "alocacoes")) === 1 && (await nomes(cA, "entregas_pacotes")) === 1);
ok("funcionário de Guarujá só vê Guarujá", (await nomes(cB, "operacoes")) === 1 && (await nomes(cB, "ofertas")) === 1 && (await nomes(cB, "entregas_pacotes")) === 1);
let r: any = await run(cB, { table: "ofertas", op: "select", columns: "titulo", filters: [] });
ok("e vê a rota certa", r.data[0].titulo === "Rota Guarujá", r.data);
ok("quem tem todas as unidades vê tudo", (await nomes(cT, "operacoes")) === 2);

r = await run(cA, { table: "operacoes", op: "update", values: { status: "open" }, filters: [eq("id", opF)] });
ok("não altera operação de outra unidade", ((await pg.query(`select status from operacoes where id=$1`, [opF])).rows[0] as any).status === "draft", r);
r = await run(cA, { table: "rotas_operacao", op: "update", values: { nome: "HACK" }, filters: [eq("id", G.rt)] });
ok("não altera rota de outra unidade", ((await pg.query(`select nome from rotas_operacao where id=$1`, [G.rt])).rows[0] as any).nome === "Rota Guarujá", r);
r = await run(cA, { table: "ofertas", op: "delete", filters: [eq("id", G.of)] });
ok("não apaga oferta de outra unidade", (await n(`select count(*)::int n from ofertas where id=$1`, [G.of])) === 1, r);
r = await run(cA, { table: "operacoes", op: "insert", values: { data_operacao: "2026-12-02", total_pacotes_sistema: 1, total_pacotes_contados: 1, total_paradas: 0, valor_por_pacote: 1, status: "draft", origem: "manual", filial_id: F1 } });
ok("não cria operação em unidade que não tem", !!r.error, r);
r = await run(cA, { table: "operacoes", op: "insert", values: { data_operacao: "2026-12-02", total_pacotes_sistema: 1, total_pacotes_contados: 1, total_paradas: 0, valor_por_pacote: 1, status: "draft", origem: "manual" } });
ok("cria operação na própria unidade (matriz)", !r.error, r);
r = await run(cA, { table: "rotas_operacao", op: "insert", values: { operacao_id: opF, nome: "Intrusa", quantidade_pacotes: 1, status: "draft" } });
ok("não cria rota dentro da operação de outra unidade", !!r.error, r);

r = await rpc(cA, "editar_rota", { _rota_id: G.rt, _nome: "HACK" });
ok("função de rota (editar) bloqueada em outra unidade", !!r.error && /unidade/i.test(r.error.message), r);
r = await rpc(cA, "editar_rota", { _rota_id: M.rt, _nome: "Matriz renomeada" });
ok("função de rota funciona na própria unidade", !r.error, r);
r = await rpc(cA, "ajustar_pacotes_rota", { _rota_id: G.rt, _quantidade: 1 });
ok("ajustar pacotes bloqueado em outra unidade", !!r.error, r);
r = await rpc(cA, "publicar_rotas", { _rota_ids: [G.rt], _visibilidade: "publica" });
ok("publicar rota de outra unidade bloqueado", !!r.error, r);
r = await rpc(cB, "mover_pacotes", { _rota_origem: M.rt, _rota_destino: G.rt, _numeros: [1] });
ok("mover pacote entre unidades bloqueado", !!r.error, r);

r = await run(cA, { table: "equipe_empresa", op: "select", columns: "*", filters: [] });
if (!r.data) console.log("ERRO equipe:", JSON.stringify(r.error));
ok("funcionário só vê o próprio cadastro na equipe (não vê os outros nem salários)", r.data.length === 1 && r.data[0].user_id === "A", r.data?.map((x: any) => x.user_id));
r = await run(cA, { table: "filiais", op: "select", columns: "id", filters: [] });
ok("funcionário da matriz não enxerga a filial", r.data.length === 0, r.data);
r = await run(cB, { table: "filiais", op: "select", columns: "id", filters: [] });
ok("funcionário de Guarujá enxerga a filial dele", r.data.length === 1, r.data);

const cs = await contextoDaSessao({ id: "S", role: "operador" });
ok("supervisor limitado a uma unidade fica sem financeiro por enquanto (etapa 2)", cs.operador === true && cs.unidades?.[0] === F1, cs);
const ct = await contextoDaSessao({ id: "T", role: "operador" });
ok("supervisor com todas as unidades segue com financeiro e vê tudo", ct.operador === false && ct.unidades === null, ct);
const ca = await contextoDaSessao({ id: "A", role: "operador" });
ok("funcionário limitado carrega as unidades no contexto", JSON.stringify(ca.unidades) === JSON.stringify(["matriz"]), ca);
console.log(fail ? `${fail} FALHAS` : "✔ unidades.test.mts");
process.exit(fail ? 1 : 0);
