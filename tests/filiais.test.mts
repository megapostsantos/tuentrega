import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import { __setQueryImpl, runSetupBatch, executeQuery } from "../src/server/data-engine.ts";
const pg = new PGlite(); __setQueryImpl(async (q, p) => (await pg.query(q, p as any[])).rows as any[]);
const sql = fs.readFileSync(new URL("../src/db/setup.sql", import.meta.url), "utf8");
let off: number | null = 0; while (off !== null) { const r = await runSetupBatch(sql, off, 40); off = r.next; }
const base = { filters: [], order: [] } as any; const run = (c: any, r: any) => executeQuery({ ...base, ...r }, c);
const rpc = (c: any, fn: string, args: any) => run(c, { table: "", op: "rpc", rpc: { fn, args } });
let fail = 0; const ok = (n: string, c: boolean, x?: any) => { if (!c) fail++; console.log(c ? "PASS" : "FAIL", n, c ? "" : JSON.stringify(x)); };
const eq = (col: string, val: any) => ({ k: "f", col, op: "eq", val });
const n = async (sql: string, p: any[] = []) => Number(((await pg.query(sql, p)).rows[0] as any).n);
for (const [i, r] of [["E1","empresa"],["E2","empresa"]]) await pg.query(`insert into "user" (id,name,email,role) values ($1,$1,$1||'@x.com',$2)`, [i, r]);
await pg.query(`insert into empresas (id,razao_social,nome_fantasia) values ('E1','A Ltda','APN Logística'),('E2','B','B')`);
const dono = { userId: "E1", role: "empresa" }, outra = { userId: "E2", role: "empresa" }, func = { userId: "E1", role: "empresa", operador: true, equipe: true }, admin = { userId: "ADM", role: "admin" };

// o buraco: empresa inserindo/aprovando a própria filial por fora da tela
let r: any = await run(dono, { table: "filiais", op: "insert", values: { nome: "Filial pirata", ativa: true, pendente_aprovacao: false }, returning: true, single: "single" });
ok("empresa NÃO cria filial já ativa por conta própria", !!r.error || (await n(`select count(*)::int n from filiais where nome='Filial pirata' and ativa`)) === 0, r);

r = await rpc(dono, "solicitar_filial", { nome: "  Filial Santos  ", cidade: "Santos", estado: "sp", responsavel: "João", whatsapp: "13999990000" });
const f = (await pg.query(`select id, nome, estado, ativa, pendente_aprovacao from filiais where nome like 'Filial Santos%'`)).rows[0] as any;
ok("solicitar filial cria pendente e inativa (nome limpo, UF maiúscula)", !r.error && f.nome === "Filial Santos" && f.estado === "SP" && f.ativa === false && f.pendente_aprovacao === true, [r, f]);
const nt = (await pg.query(`select title, body, link from admin_notifications order by created_at desc limit 1`)).rows[0] as any;
ok("o administrador recebe um aviso com a empresa e a filial", /Filial Santos/.test(nt?.body ?? "") && /APN/.test(nt?.body ?? "") && nt.link === "/admin/cadastros", nt);
r = await rpc(dono, "solicitar_filial", { nome: "" });
ok("nome é obrigatório", !!r.error, r);
r = await rpc(func, "solicitar_filial", { nome: "Do funcionário" });
ok("funcionário não solicita filial", !!r.error, r);

r = await run(dono, { table: "filiais", op: "update", values: { ativa: true, pendente_aprovacao: false }, filters: [eq("id", f.id)] });
const dep = (await pg.query(`select ativa, pendente_aprovacao from filiais where id=$1`, [f.id])).rows[0] as any;
ok("empresa NÃO consegue aprovar a própria filial", dep.ativa === false && dep.pendente_aprovacao === true, [r, dep]);
r = await run(dono, { table: "filiais", op: "update", values: { responsavel: "Maria" }, filters: [eq("id", f.id)] });
ok("empresa ainda edita os dados (responsável)", !r.error && ((await pg.query(`select responsavel from filiais where id=$1`, [f.id])).rows[0] as any).responsavel === "Maria", r);
r = await run(outra, { table: "filiais", op: "select", columns: "*", filters: [] });
ok("outra empresa não vê a filial", r.data.length === 0, r);
r = await run(admin, { table: "filiais", op: "update", values: { ativa: true, pendente_aprovacao: false }, filters: [eq("id", f.id)] });
ok("administrador aprova", !r.error && ((await pg.query(`select ativa from filiais where id=$1`, [f.id])).rows[0] as any).ativa === true, r);
r = await run(dono, { table: "filiais", op: "select", columns: "id,nome", filters: [eq("ativa", true)] });
ok("depois de aprovada, a empresa vê a filial ativa", r.data.length === 1, r);
console.log(fail ? `${fail} FALHAS` : "✔ filiais.test.mts");
process.exit(fail ? 1 : 0);
