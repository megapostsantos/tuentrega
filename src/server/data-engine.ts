import { OPERADOR_NEGADAS, OPERADOR_SEM_ESCRITA, OPERADOR_RPC_NEGADAS, mascarado, preencheFinanceiro, removeMascaradas } from "./operador";
import { neon } from "@neondatabase/serverless";
import { is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import * as schema from "../db/schema";
import type { Filter, QueryReq, QueryResp } from "../lib/query-builder";
import { POLICIES, ruleFor, type Role } from "./policies";

export interface EngineCtx {
  userId: string | null;
  role: string | null;
  internal?: boolean;
  /** funcionário da empresa: userId já é o id da empresa; sem valores e sem exclusões */
  operador?: boolean;
  /** funcionário OU supervisor: não mexe em dados da empresa, equipe e exclusões (só o dono) */
  equipe?: boolean;
  /** id real de quem está logado (para registrar autoria) */
  autor?: string;
  /** unidades que a pessoa da equipe pode ver ("matriz" e/ou ids de filial). null/ausente = todas */
  unidades?: string[] | null;
  /** dono (login real) quando está atuando numa empresa do próprio grupo */
  dono?: string;
}

type Fk = { col: string; table: string; refCol: string };
type TableInfo = { cols: Map<string, string>; pk: string[]; fks: Fk[] };
const registry = new Map<string, TableInfo>();

for (const v of Object.values(schema)) {
  if (!is(v, PgTable)) continue;
  const cfg = getTableConfig(v as PgTable);
  const cols = new Map<string, string>();
  const pk: string[] = [];
  for (const c of cfg.columns) {
    cols.set(c.name, c.getSQLType());
    if (c.primary) pk.push(c.name);
  }
  for (const p of cfg.primaryKeys) for (const c of p.columns) pk.push(c.name);
  const fks: Fk[] = [];
  for (const f of cfg.foreignKeys) {
    const ref = f.reference();
    if (ref.columns.length === 1)
      fks.push({ col: ref.columns[0].name, table: getTableConfig(ref.foreignTable as PgTable).name, refCol: ref.foreignColumns[0].name });
  }
  registry.set(cfg.name, { cols, pk, fks });
}

const BLOCKED = new Set(["user", "session", "account", "verification"]);
interface Scope {
  dono?: string;
  uid: string;
  role: Role;
  P: (v: unknown) => string;
  operador?: boolean;
  equipe?: boolean;
  autor?: string;
  unidades?: string[] | null;
}

function makeScope(ctx: EngineCtx, params: unknown[]): Scope | null {
  if (ctx.internal || ctx.role === "admin") return null;
  const role = ctx.role as Role;
  if (!ctx.userId) throw Object.assign(new Error("Não autenticado"), { code: "401" });
  if ((role as string) === "pendente") throw Object.assign(new Error("Seu cadastro está aguardando a aprovação da TuEntrega."), { code: "403" });
  if ((role as string) === "recusado") throw Object.assign(new Error("Seu cadastro não foi aprovado. Fale com a TuEntrega."), { code: "403" });
  if (role !== "empresa" && role !== "entregador" && role !== "dispatcher")
    throw Object.assign(new Error("Sem permissão"), { code: "403" });
  return { uid: ctx.userId, role, P: (v) => `$${params.push(v)}`, operador: !!ctx.operador, equipe: !!ctx.equipe || !!ctx.operador, autor: ctx.autor, unidades: ctx.unidades ?? null, dono: ctx.dono };
}

function forbidden(msg = "Sem permissão"): never {
  throw Object.assign(new Error(msg), { code: "403" });
}

// ---------- unidades (matriz e filiais) ----------
// Cada filial funciona como uma empresa apartada: quem não tem a habilitação não vê, não altera nem cria nada nela.
const UNIDADE_DIRETA = new Set(["operacoes", "rotas_operacao", "ofertas", "alocacoes", "financeiro_lancamentos", "pagamentos", "pagamentos_equipe", "recorrencias", "sugestoes_valor", "antecipacoes", "agenda_previsoes", "zonas_empresa", "saidas_nex", "eventos_agenda", "extratos_mensais", "dispatcher_team"]);
// tabelas financeiras da EMPRESA (não de uma unidade): supervisor limitado a algumas unidades não acessa
const SO_DONO_OU_TODAS = new Set<string>([]);
const UNIDADE_VIA_OFERTA = new Set(["entregas_pacotes", "candidaturas", "ofertas_recusas", "entregas_ocorrencias", "ofertas_privadas_config", "fechamentos_gestor", "dispatcher_commissions"]);
const UNIDADE_VIA_OPERACAO = new Set(["dispatcher_alocacoes", "auditoria_faixas"]);
const UNIDADE_VIA_PREVISAO = new Set(["agenda_previsao_zonas", "agenda_compromissos", "agenda_zona_candidaturas"]);

/** Condição SQL que limita a linha às unidades habilitadas da pessoa (null = sem limite). */
function unidadeSql(table: string, alias: string, scope: Scope | null): string | null {
  if (!scope?.unidades || scope.role !== "empresa") return null;
  const direta = UNIDADE_DIRETA.has(table), viaOferta = UNIDADE_VIA_OFERTA.has(table);
  if (table === "recorrencias_puladas") return `exists (select 1 from "recorrencias" _ur where _ur."id" = "${alias}"."recorrencia_id" and coalesce(_ur."filial_id"::text, 'matriz') = any(${scope.P(scope.unidades)}::text[]))`;
  const viaOp = UNIDADE_VIA_OPERACAO.has(table);
  if (table === "config_pagamento") return `"${alias}"."unidade" = any(${scope.P(scope.unidades)}::text[])`;
  const viaPrev = UNIDADE_VIA_PREVISAO.has(table);
  if (!direta && !viaOferta && !viaOp && !viaPrev && table !== "filiais") return null; // só cria o parâmetro quando a tabela é mesmo limitada
  const u = `${scope.P(scope.unidades)}::text[]`;
  if (direta) return `coalesce("${alias}"."filial_id"::text, 'matriz') = any(${u})`;
  if (table === "filiais") return `"${alias}"."id"::text = any(${u})`;
  if (viaPrev) return `exists (select 1 from "agenda_previsoes" _ua where _ua."id"::text = "${alias}"."previsao_id"::text and coalesce(_ua."filial_id"::text, 'matriz') = any(${u}))`;
  if (viaOp) return `exists (select 1 from "operacoes" _up where _up."id"::text = "${alias}"."operacao_id"::text and coalesce(_up."filial_id"::text, 'matriz') = any(${u}))`;
  return `exists (select 1 from "ofertas" _uo where _uo."id"::text = "${alias}"."oferta_id"::text and coalesce(_uo."filial_id"::text, 'matriz') = any(${u}))`;
}

const unidadePermitida = (scope: Scope, filial: unknown) => !scope.unidades || scope.unidades.includes(filial == null || filial === "" ? "matriz" : String(filial));

/** Bloqueia criar linha em unidade que a pessoa não tem. */
async function exigirUnidadeLinha(table: string, row: Record<string, unknown>, scope: Scope) {
  if (!scope.unidades || scope.role !== "empresa") return;
  const nega = () => forbidden("Você não tem acesso a esta unidade");
  if (table === "config_pagamento") { if (!unidadePermitida(scope, row.unidade)) nega(); return; }
  if (["agenda_previsoes", "zonas_empresa", "saidas_nex", "eventos_agenda", "extratos_mensais", "dispatcher_team", "sugestoes_valor"].includes(table)) { if (!unidadePermitida(scope, row.filial_id)) nega(); return; }
  if (UNIDADE_VIA_PREVISAO.has(table) && row.previsao_id) { const r = await query(`select "filial_id" from "agenda_previsoes" where "id"::text = $1 and "empresa_id" = $2`, [String(row.previsao_id), scope.uid]); if (r[0] && !unidadePermitida(scope, r[0].filial_id)) nega(); return; }
  if (table === "antecipacoes") { if (!unidadePermitida(scope, row.filial_id)) nega(); return; }
  if (table === "operacoes" || table === "financeiro_lancamentos" || table === "pagamentos" || table === "pagamentos_equipe" || table === "recorrencias") { if (!unidadePermitida(scope, row.filial_id)) nega(); return; }
  if (table === "recorrencias_puladas" && row.recorrencia_id) { const r = await query(`select "filial_id" from "recorrencias" where "id"::text = $1 and "empresa_id" = $2`, [String(row.recorrencia_id), scope.uid]); if (r[0] && !unidadePermitida(scope, r[0].filial_id)) nega(); return; }
  if (table === "rotas_operacao" || table === "ofertas" || table === "alocacoes") {
    if (row.filial_id != null && !unidadePermitida(scope, row.filial_id)) nega();
    if (row.operacao_id) {
      const r = await query(`select "filial_id" from "operacoes" where "id"::text = $1 and "empresa_id" = $2`, [String(row.operacao_id), scope.uid]);
      if (r[0] && !unidadePermitida(scope, r[0].filial_id)) nega();
    }
    return;
  }
  if (table === "entregas_pacotes" && row.oferta_id) {
    const r = await query(`select "filial_id" from "ofertas" where "id"::text = $1 and "empresa_id" = $2`, [String(row.oferta_id), scope.uid]);
    if (r[0] && !unidadePermitida(scope, r[0].filial_id)) nega();
  }
}

/** Funções (RPC) que recebem ids de rota/oferta/operação/pacote/candidatura: confere a unidade antes de executar. */
async function exigirUnidadesRpc(scope: Scope, args: Record<string, unknown>, fn?: string) {
  if (!scope.unidades || scope.role !== "empresa") return;
  const lista = (v: unknown) => (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]).map(String).filter(Boolean);
  const checa = async (sql: string, ids: string[]) => {
    if (!ids.length) return;
    const r = await query(sql, [ids, scope.uid]);
    for (const x of r) if (!unidadePermitida(scope, x.filial_id)) forbidden("Você não tem acesso a esta unidade");
  };
  await checa(`select "filial_id" from "rotas_operacao" where "id"::text = any($1::text[]) and "empresa_id" = $2`, [...lista(args._rota_id), ...lista(args._rota_ids), ...lista(args._rota_origem), ...lista(args._rota_destino)]);
  await checa(`select "filial_id" from "ofertas" where "id"::text = any($1::text[]) and "empresa_id" = $2`, lista(args._oferta_id));
  await checa(`select "filial_id" from "operacoes" where "id"::text = any($1::text[]) and "empresa_id" = $2`, lista(args._operacao_id));
  await checa(`select o."filial_id" from "entregas_pacotes" p join "ofertas" o on o."id"::text = p."oferta_id"::text where p."id"::text = any($1::text[]) and o."empresa_id" = $2`, lista(args._pacote_ids));
  if (fn === "decidir_sugestao_valor") await checa(`select "filial_id" from "sugestoes_valor" where "id"::text = any($1::text[]) and "empresa_id" = $2`, lista(args.id));
  await checa(`select o."filial_id" from "candidaturas" c join "ofertas" o on o."id"::text = c."oferta_id"::text where c."id"::text = any($1::text[]) and o."empresa_id" = $2`, lista(args._candidatura_id));
}

function readGuard(table: string, alias: string, scope: Scope | null): { deny: boolean; sql?: string } {
  if (!scope) return { deny: false };
  if (scope.operador && OPERADOR_NEGADAS.has(table)) return { deny: true };
  if (scope.unidades && scope.role === "empresa" && SO_DONO_OU_TODAS.has(table)) return { deny: true };
  const rule = ruleFor(POLICIES[table]?.read, scope.role);
  if (rule === undefined || rule === false) return { deny: true };
  const partes: string[] = [];
  if (typeof rule === "function") partes.push(rule(alias, scope.P, scope.uid));
  const un = unidadeSql(table, alias, scope);
  if (un) partes.push(un);
  // quem é da equipe só enxerga o próprio cadastro na lista da equipe (não vê os outros nem os salários)
  if (table === "equipe_empresa" && scope.equipe && scope.autor) partes.push(`"${alias}"."user_id" = ${scope.P(scope.autor)}`);
  return partes.length ? { deny: false, sql: partes.map((s) => `(${s})`).join(" and ") } : { deny: false };
}

function maskExpr(table: string, alias: string, col: string, scope: Scope | null): string | null {
  if (!scope) return null;
  if (scope.operador && mascarado(table, col)) return "null";
  const m = ruleFor(POLICIES[table]?.mask, scope.role);
  if (!m || !m.cols.includes(col)) return null;
  return m.unless ? `(case when ${m.unless(alias, scope.P, scope.uid)} then "${alias}"."${col}" else null end)` : "null";
}

function colRef(table: string, alias: string, col: string, scope: Scope | null): string {
  return maskExpr(table, alias, col, scope) ?? `${q(alias)}.${q(col)}`;
}

let _sql: ReturnType<typeof neon> | null = null;
function sqlClient() {
  if (!_sql) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL não configurada");
    _sql = neon(url);
  }
  return _sql;
}
let queryImpl: ((text: string, params: unknown[]) => Promise<any[]>) | null = null;
export function __setQueryImpl(fn: typeof queryImpl) {
  queryImpl = fn;
}
async function query(text: string, params: unknown[] = []): Promise<any[]> {
  if (queryImpl) return queryImpl(text, params);
  return (await (sqlClient() as any).query(text, params)) as any[];
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
function q(id: string): string {
  if (!IDENT.test(id)) throw new Error(`Identificador inválido: ${id}`);
  return `"${id}"`;
}
function tableInfo(name: string): TableInfo {
  const t = registry.get(name);
  if (!t || BLOCKED.has(name)) throw new Error(`Tabela não disponível: ${name}`);
  return t;
}

function singulars(name: string): string[] {
  const out = new Set<string>();
  if (name.endsWith("ores")) out.add(name.slice(0, -2));
  if (name.endsWith("es")) out.add(name.slice(0, -2));
  if (name.endsWith("s")) out.add(name.slice(0, -1));
  out.add(name);
  return [...out];
}

function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

let aliasN = 0;

function buildCols(table: string, alias: string, columns: string, extraWhere: string[], scope: Scope | null): string {
  const info = tableInfo(table);
  const out: string[] = [];
  for (const raw of splitTop(columns.trim() || "*")) {
    const p = raw.trim();
    if (!p) continue;
    if (p === "*") {
      const hasMask = scope && (scope.operador || ruleFor(POLICIES[table]?.mask, scope.role));
      if (hasMask) {
        for (const c of info.cols.keys()) {
          const m = maskExpr(table, alias, c, scope);
          out.push(m ? `${m} as ${q(c)}` : `${q(alias)}.${q(c)}`);
        }
      } else out.push(`${q(alias)}.*`);
      continue;
    }
    const emb = p.match(/^(?:([A-Za-z_][A-Za-z0-9_]*)\s*:\s*)?([A-Za-z_][A-Za-z0-9_]*)(?:!([A-Za-z_][A-Za-z0-9_]*))?\s*\(([\s\S]*)\)$/);
    if (emb) {
      const [, outAlias, rel, hintRaw, sub] = emb;
      const inner = hintRaw === "inner";
      const hint = hintRaw && hintRaw !== "inner" ? hintRaw : undefined;
      out.push(buildEmbed(table, info, alias, outAlias ?? rel, rel, hint, sub, inner, extraWhere, scope));
      continue;
    }
    const plain = p.match(/^(?:([A-Za-z_][A-Za-z0-9_]*)\s*:\s*)?([A-Za-z_][A-Za-z0-9_]*)(?:::[a-z]+)?$/);
    if (!plain) throw new Error(`Seleção inválida: ${p}`);
    const [, a, col] = plain;
    const masked = maskExpr(table, alias, col, scope);
    out.push(`${masked ?? `${q(alias)}.${q(col)}`}${a || masked ? ` as ${q(a ?? col)}` : ""}`);
  }
  return out.join(", ") || `${q(alias)}.*`;
}

function buildEmbed(
  parent: string,
  parentInfo: TableInfo,
  pAlias: string,
  outName: string,
  rel: string,
  hint: string | undefined,
  sub: string,
  inner: boolean,
  extraWhere: string[],
  scope: Scope | null,
): string {
  const childInfo = tableInfo(rel);
  const a = `e${++aliasN}`;
  const subList = buildCols(rel, a, sub || "*", [], scope);
  const g = readGuard(rel, a, scope);
  const guard = g.deny ? " and false" : g.sql ? ` and (${g.sql})` : "";

  const declaredM2o = parentInfo.fks.filter((f) => f.table === rel);
  const declaredO2m = childInfo.fks.filter((f) => f.table === parent);
  if (declaredM2o.length) {
    const f = declaredM2o.find((x) => x.col === hint || x.col === `${outName}_id`) ?? declaredM2o[0];
    if (inner) extraWhere.push(`exists (select 1 from ${q(rel)} z where z.${q(f.refCol)}::text = ${q(pAlias)}.${q(f.col)}::text)`);
    return `(select to_jsonb(x) from (select ${subList} from ${q(rel)} ${q(a)} where ${q(a)}.${q(f.refCol)}::text = ${q(pAlias)}.${q(f.col)}::text${guard} limit 1) x) as ${q(outName)}`;
  }
  if (declaredO2m.length) {
    const f = declaredO2m.find((x) => x.col === hint) ?? declaredO2m[0];
    if (inner) extraWhere.push(`exists (select 1 from ${q(rel)} z where z.${q(f.col)}::text = ${q(pAlias)}.${q(f.refCol)}::text)`);
    return `coalesce((select jsonb_agg(to_jsonb(x)) from (select ${subList} from ${q(rel)} ${q(a)} where ${q(a)}.${q(f.col)}::text = ${q(pAlias)}.${q(f.refCol)}::text${guard}) x), '[]'::jsonb) as ${q(outName)}`;
  }

  const fkCands = [hint, `${outName}_id`, ...singulars(rel).map((s) => `${s}_id`)].filter(
    (c): c is string => !!c && parentInfo.cols.has(c) && c !== "id",
  );
  if (fkCands.length) {
    const fk = fkCands[0];
    if (inner) extraWhere.push(`exists (select 1 from ${q(rel)} z where z."id"::text = ${q(pAlias)}.${q(fk)}::text)`);
    return `(select to_jsonb(x) from (select ${subList} from ${q(rel)} ${q(a)} where ${q(a)}."id"::text = ${q(pAlias)}.${q(fk)}::text${guard} limit 1) x) as ${q(outName)}`;
  }
  const cfkCands = [hint, ...singulars(parent).map((s) => `${s}_id`)].filter(
    (c): c is string => !!c && childInfo.cols.has(c),
  );
  if (cfkCands.length) {
    const cfk = cfkCands[0];
    if (inner) extraWhere.push(`exists (select 1 from ${q(rel)} z where z.${q(cfk)}::text = ${q(pAlias)}."id"::text)`);
    return `coalesce((select jsonb_agg(to_jsonb(x)) from (select ${subList} from ${q(rel)} ${q(a)} where ${q(a)}.${q(cfk)}::text = ${q(pAlias)}."id"::text${guard}) x), '[]'::jsonb) as ${q(outName)}`;
  }
  throw new Error(`Relação não encontrada entre ${parent} e ${rel}`);
}

function norm(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString();
  if (v && typeof v === "object") return JSON.stringify(v);
  return v;
}

function cond(colRef: string, op: string, val: unknown, params: unknown[]): string {
  const push = (v: unknown) => `$${params.push(norm(v))}`;
  switch (op) {
    case "eq":
      return val === null ? `${colRef} is null` : `${colRef} = ${push(val)}`;
    case "neq":
      return val === null ? `${colRef} is not null` : `${colRef} <> ${push(val)}`;
    case "gt":
      return `${colRef} > ${push(val)}`;
    case "gte":
      return `${colRef} >= ${push(val)}`;
    case "lt":
      return `${colRef} < ${push(val)}`;
    case "lte":
      return `${colRef} <= ${push(val)}`;
    case "like":
      return `${colRef}::text like ${push(val)}`;
    case "ilike":
      return `${colRef}::text ilike ${push(val)}`;
    case "is": {
      const s = String(val).toLowerCase();
      if (val === null || s === "null") return `${colRef} is null`;
      if (s === "true") return `${colRef} is true`;
      if (s === "false") return `${colRef} is false`;
      throw new Error(`Valor inválido para is: ${val}`);
    }
    case "in": {
      let arr: unknown[];
      if (Array.isArray(val)) arr = val;
      else {
        const s = String(val).trim().replace(/^\(/, "").replace(/\)$/, "");
        arr = s ? s.split(",").map((x) => x.trim().replace(/^"|"$/g, "")) : [];
      }
      if (!arr.length) return "false";
      params.push(arr.map((x) => String(x)));
      return `${colRef}::text = any($${params.length}::text[])`;
    }
    case "ov": {
      const arr = Array.isArray(val) ? val : String(val).replace(/^[{(]/, "").replace(/[})]$/, "").split(",");
      if (!arr.length) return "false";
      params.push(arr.map((x) => String(x).trim()));
      return `${colRef}::text[] && $${params.length}::text[]`;
    }
    default:
      throw new Error(`Operador não suportado: ${op}`);
  }
}

function parseGroup(expr: string, kind: "and" | "or", alias: string, params: unknown[], table: string, scope: Scope | null): string {
  const terms = splitTop(expr).map((t) => t.trim()).filter(Boolean);
  const parts = terms.map((t) => {
    const g = t.match(/^(and|or)\(([\s\S]*)\)$/);
    if (g) return parseGroup(g[2], g[1] as "and" | "or", alias, params, table, scope);
    const i = t.indexOf(".");
    if (i < 0) throw new Error(`Filtro inválido: ${t}`);
    const col = t.slice(0, i);
    let rest = t.slice(i + 1);
    let negate = false;
    if (rest.startsWith("not.")) {
      negate = true;
      rest = rest.slice(4);
    }
    const j = rest.indexOf(".");
    if (j < 0) throw new Error(`Filtro inválido: ${t}`);
    const c = cond(colRef(table, alias, col, scope), rest.slice(0, j), rest.slice(j + 1), params);
    return negate ? `not (${c})` : c;
  });
  return `(${parts.join(kind === "and" ? " and " : " or ")})`;
}

function buildWhere(filters: Filter[], alias: string, params: unknown[], table: string, scope: Scope | null): string[] {
  const out: string[] = [];
  for (const f of filters) {
    if (f.k === "f") out.push(cond(colRef(table, alias, f.col, scope), f.op, f.val, params));
    else if (f.k === "not") out.push(`not (${cond(colRef(table, alias, f.col, scope), f.op, f.val, params)})`);
    else out.push(parseGroup(f.expr, "or", alias, params, table, scope));
  }
  return out;
}

function encode(v: unknown, sqlType: string | undefined): unknown {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return sqlType?.endsWith("[]") ? v : JSON.stringify(v);
  if (typeof v === "object") return JSON.stringify(v);
  return v;
}

const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/;
function fixTs(v: any): any {
  if (typeof v === "string") return TS.test(v) ? `${v}Z` : v;
  if (Array.isArray(v)) return v.map(fixTs);
  if (v && typeof v === "object") {
    const o: any = {};
    for (const k of Object.keys(v)) o[k] = fixTs(v[k]);
    return o;
  }
  return v;
}

const PENALIDADE_RECUSA_TARDIA = -15;

function scoreStatements(entregadorId: string, pontos: number, evento: string, descricao: string) {
  return [
    {
      text: `insert into "confiabilidade_score" ("entregador_id","score","nivel","updated_at")
             values ($1, greatest(0, least(100, 100 + $2::int)), 'gold', now())
             on conflict ("entregador_id") do update
               set "score" = greatest(0, least(100, "confiabilidade_score"."score" + $2::int)), "updated_at" = now()`,
      params: [entregadorId, pontos],
    },
    {
      text: `update "confiabilidade_score" set "nivel" = case when "score" >= 80 then 'gold' when "score" >= 50 then 'silver' else 'bronze' end where "entregador_id" = $1`,
      params: [entregadorId],
    },
    {
      text: `insert into "confiabilidade_historico" ("entregador_id","tipo","delta","motivo") values ($1,$2,$3,$4)`,
      params: [entregadorId, evento, pontos, descricao],
    },
  ];
}

async function recusarRota(uid: string, args: Record<string, unknown>): Promise<QueryResp> {
  const ofertaId = String(args._oferta_id ?? "");
  const motivo = args._motivo == null ? null : String(args._motivo).slice(0, 200);
  const rows = await query(
    `select o."id", o."empresa_id", o."titulo",
            (o."data_trabalho" is not null
             and (((o."data_trabalho"::timestamp - interval '1 day') + interval '18 hours') at time zone 'America/Sao_Paulo') < now()) as tardia
       from "ofertas" o
      where o."id"::text = $1 and o."entregador_id"::text = $2 and o."status" = 'accepted'`,
    [ofertaId, uid],
  );
  if (!rows.length) throw new Error("Esta rota não está disponível para recusa");
  const o = rows[0];
  const tardia = !!o.tardia;
  const pontos = tardia ? PENALIDADE_RECUSA_TARDIA : 0;
  const stmts: { text: string; params: unknown[] }[] = [
    {
      text: `insert into "ofertas_recusas" ("oferta_id","empresa_id","entregador_id","origem","motivo","penalizada","pontos") values ($1,$2,$3,'entregador',$4,$5,$6)`,
      params: [ofertaId, o.empresa_id, uid, motivo, tardia, pontos || null],
    },
    {
      text: `update "alocacoes" set "status" = 'recusada' where "oferta_id"::text = $1 and "entregador_id"::text = $2`,
      params: [ofertaId, uid],
    },
    {
      text: `update "ofertas" set "status" = 'open', "entregador_id" = null, "atribuida_em" = null, "updated_at" = now()
              where "id"::text = $1 and "entregador_id"::text = $2 and "status" = 'accepted'`,
      params: [ofertaId, uid],
    },
  ];
  if (tardia) stmts.push(...scoreStatements(uid, pontos, "late_refusal", `Recusa tardia da rota ${o.titulo ?? ""}`.trim()));
  await runTransaction(stmts);
  return { data: { penalizado: tardia, pontos }, error: null, count: null };
}

async function infoAntecipacao(uid: string, empresaId: string, unidade = "matriz") {
  const rows = await query(
    `select
       coalesce((select sum("valor") from "ofertas" where "entregador_id"::text = $1 and "empresa_id"::text = $2
                  and coalesce("filial_id"::text,'matriz') = $3 and "status" in ('completed','closed') and coalesce("payment_status",'pending') = 'pending'), 0)::float as total,
       coalesce((select sum("valor_bruto") from "antecipacoes" where "entregador_id"::text = $1 and "empresa_id"::text = $2
                  and coalesce("filial_id"::text,'matriz') = $3 and "status" in ('solicitada','aprovada','paga') and "abatida_em" is null), 0)::float as aberto,
       (select to_jsonb(c) from "config_pagamento" c where c."empresa_id"::text = $2 and c."unidade" = $3) as cfg`,
    [uid, empresaId, unidade],
  );
  const r = rows[0] ?? {};
  const cfg = r.cfg ?? null;
  const ativa = !!cfg?.antecipacao_ativa;
  const total = Number(r.total ?? 0);
  const aberto = Number(r.aberto ?? 0);
  const limite = Number(cfg?.limite_percentual ?? 100);
  const disponivel = ativa ? Math.max(0, Math.round((total * limite) / 100 * 100 - aberto * 100) / 100) : 0;
  return {
    ativa, total, aberto, disponivel,
    minimo: Number(cfg?.valor_minimo ?? 50),
    percentual: Number(cfg?.antecipacao_percentual ?? 0),
  };
}

function calcAntecipacao(info: Awaited<ReturnType<typeof infoAntecipacao>>, valorIn: unknown) {
  if (!info.ativa) throw new Error("Esta empresa não oferece antecipação");
  const valor = Math.round(Number(valorIn) * 100) / 100;
  if (!(valor > 0)) throw new Error("Informe um valor");
  if (valor < info.minimo) throw new Error(`O valor mínimo para antecipar é R$ ${info.minimo.toFixed(2)}`);
  if (valor > info.disponivel + 0.001) throw new Error(`O máximo disponível é R$ ${info.disponivel.toFixed(2)}`);
  const desconto = Math.round(valor * info.percentual) / 100;
  return { valor, desconto, liquido: Math.round((valor - desconto) * 100) / 100 };
}

async function runAntecipacao(fn: string, uid: string, args: Record<string, unknown>): Promise<QueryResp> {
  const empresaId = String(args._empresa_id ?? "");
  if (!empresaId) throw new Error("Empresa não informada");
  const unidade = args._filial_id ? String(args._filial_id) : "matriz";
  const info = await infoAntecipacao(uid, empresaId, unidade);
  if (fn === "saldo_antecipacao") {
    return { data: { ativa: info.ativa, total: info.total, aberto: info.aberto, disponivel: info.disponivel, minimo: info.minimo }, error: null, count: null };
  }
  const c = calcAntecipacao(info, args._valor);
  if (fn === "simular_antecipacao") {
    return { data: { valor: c.valor, desconto: c.desconto, liquido: c.liquido }, error: null, count: null };
  }
  const rows = await query(
    `insert into "antecipacoes" ("empresa_id","entregador_id","valor_bruto","percentual","desconto","valor_liquido","filial_id")
     values ($1,$2,$3,$4,$5,$6,$7) returning "id"`,
    [empresaId, uid, c.valor, info.percentual, c.desconto, c.liquido, unidade === "matriz" ? null : unidade],
  );
  return { data: { id: rows[0]?.id, valor: c.valor, desconto: c.desconto, liquido: c.liquido }, error: null, count: null };
}

let lastExpire = 0;
async function expirarAtribuicoes() {
  const now = Date.now();
  if (now - lastExpire < 60_000) return;
  lastExpire = now;
  try {
    await query(
      `with alvo as (
         select "id", "empresa_id", "entregador_id" from "ofertas"
          where "status" = 'accepted' and "entregador_id" is not null
            and coalesce("atribuida_em", "updated_at") < now() - interval '2 hours'),
       rec as (
         insert into "ofertas_recusas" ("oferta_id","empresa_id","entregador_id","origem","motivo")
         select "id", "empresa_id", "entregador_id", 'sistema', 'Sem resposta em 2 horas' from alvo),
       aloc as (
         update "alocacoes" set "status" = 'recusada'
          where "status" = 'allocated' and "oferta_id" in (select "id" from alvo)),
       up as (
         update "ofertas" set "status" = 'open', "entregador_id" = null, "atribuida_em" = null, "updated_at" = now()
          where "id" in (select "id" from alvo))
       select count(*)::int as n from alvo`,
    );
    // vaga aberta de um dia que já passou, sem entregador: sai sozinha da lista (não fica "Sem entregador" para sempre)
    await query(
      `with alvo as (
         select "id" from "ofertas"
          where "status" = 'open' and "entregador_id" is null and "data_trabalho" is not null
            and "data_trabalho" < (now() at time zone 'America/Sao_Paulo')::date),
       r as (
         update "rotas_operacao" set "status" = 'cancelada', "updated_at" = now()
          where "oferta_id"::text in (select "id"::text from alvo))
       update "ofertas" set "status" = 'cancelled', "closing_notes" = 'Expirada: o dia passou sem entregador', "updated_at" = now()
        where "id" in (select "id" from alvo)`,
    );
    // despesas fixas, salários e pagamentos por entregas que venceram viram lançamentos sozinhos
    try { const { gerarRecorrencias } = await import("./recorrencias"); await gerarRecorrencias(); }
    catch (e) { console.error("[recorrencias] erro:", (e as Error)?.message); }
  } catch (e) {
    console.error("[expirar] erro:", (e as Error)?.message);
  }
}

async function moverPacotes(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  const origemId = String(args._rota_origem ?? "");
  const destId = String(args._rota_destino ?? "");
  if (!origemId || !destId || origemId === destId) throw new Error("Escolha duas rotas diferentes");
  const numeros = Array.isArray(args._numeros) ? (args._numeros as unknown[]).map(Number).filter((x) => Number.isInteger(x) && x > 0) : [];
  let qtd = Math.floor(Number(args._quantidade ?? 0));
  if (!numeros.length && !(qtd > 0)) throw new Error("Informe quantos pacotes mover");

  const rows = await query(
    `select r."id", r."operacao_id", r."status", r."quantidade_pacotes" as q, r."quantidade_paradas" as p, r."valor_total" as vt,
            r."oferta_id", o."status" as ostatus, o."valor_por_pacote" as ovp
       from "rotas_operacao" r left join "ofertas" o on o."id"::text = r."oferta_id"::text
      where r."id"::text = any($1::text[]) and ($2::text is null or r."empresa_id" = $2)`,
    [[origemId, destId], uid],
  );
  const o = rows.find((r) => String(r.id) === origemId);
  const d = rows.find((r) => String(r.id) === destId);
  if (!o || !d) throw new Error("Rota não encontrada");
  if (String(o.operacao_id) !== String(d.operacao_id)) throw new Error("As rotas precisam ser da mesma operação");
  for (const r of [o, d]) {
    if (r.status === "cancelada" || ["cancelled", "completed"].includes(String(r.ostatus ?? ""))) throw new Error("Uma das rotas já está encerrada");
  }

  const stmts: { text: string; params: unknown[] }[] = [];
  if (o.oferta_id && d.oferta_id) {
    const sel = numeros.length
      ? await query(
          `select "id" from "entregas_pacotes" where "oferta_id"::text = $1 and "status" = 'pending' and "numero_pacote" = any($2::int[]) order by "numero_pacote"`,
          [String(o.oferta_id), numeros],
        )
      : await query(
          `select "id" from "entregas_pacotes" where "oferta_id"::text = $1 and "status" = 'pending' order by "numero_pacote" desc limit $2`,
          [String(o.oferta_id), qtd],
        );
    const esperado = numeros.length ? numeros.length : qtd;
    if (sel.length < esperado) throw new Error(`Só há ${sel.length} pacote(s) pendente(s) disponíveis para mover`);
    qtd = sel.length;
    const mx = await query(`select coalesce(max("numero_pacote"), 0)::int as m from "entregas_pacotes" where "oferta_id"::text = $1`, [String(d.oferta_id)]);
    const base = Number(mx[0]?.m ?? 0);
    stmts.push({
      text: `update "entregas_pacotes" p set "oferta_id" = $1, "operacao_id" = $2, "numero_pacote" = v.n, "updated_at" = now()
               from unnest($3::uuid[], $4::int[]) as v(id, n) where p."id" = v.id`,
      params: [d.oferta_id, d.operacao_id, sel.map((x) => x.id), sel.map((_, i) => base + i + 1)],
    });
  } else if (qtd > Number(o.q)) {
    throw new Error(`A rota de origem só tem ${o.q} pacote(s)`);
  }

  const oq = Number(o.q), dq = Number(d.q), op = Number(o.p), dp = Number(d.p);
  let par = args._paradas == null || args._paradas === "" ? null : Math.floor(Number(args._paradas));
  if (par == null || !Number.isFinite(par)) par = qtd >= oq ? op : Math.round((qtd * op) / Math.max(1, oq));
  par = Math.max(0, Math.min(par, op));
  const vpO = oq > 0 ? Number(o.vt) / oq : Number(o.ovp ?? 0);
  const vpD = dq > 0 ? Number(d.vt) / dq : Number(d.ovp ?? vpO);
  const novo = (r: any, q: number, p: number, vp: number) => {
    stmts.push({
      text: `update "rotas_operacao" set "quantidade_pacotes" = $2, "quantidade_paradas" = $3, "valor_total" = $4, "updated_at" = now() where "id"::text = $1`,
      params: [r.id, q, p, Math.round(q * vp * 100) / 100],
    });
    if (r.oferta_id) {
      stmts.push({
        text: `update "ofertas" set "quantidade_pacotes" = $2, "quantidade_paradas" = $3, "valor" = $4, "updated_at" = now() where "id"::text = $1`,
        params: [r.oferta_id, q, p, Math.round(q * vp * 100) / 100],
      });
    }
  };
  novo(o, oq - qtd, op - par, vpO);
  novo(d, dq + qtd, dp + par, vpD);
  await runTransaction(stmts);
  return { data: { movidos: qtd, paradas: par }, error: null, count: null };
}

async function eliminarRota(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  const rotaId = String(args._rota_id ?? "");
  const motivo = String(args._motivo ?? "Rota eliminada pela empresa").slice(0, 200);
  const rows = await query(
    `select r."id", r."status", r."oferta_id", o."status" as ostatus
       from "rotas_operacao" r left join "ofertas" o on o."id"::text = r."oferta_id"::text
      where r."id"::text = $1 and ($2::text is null or r."empresa_id" = $2)`,
    [rotaId, uid],
  );
  const r = rows[0];
  if (!r) throw new Error("Rota não encontrada");
  if (args._apagar === true) {
    if (r.oferta_id) {
      const pg = await query(`select coalesce("payment_status",'pending') as ps from "ofertas" where "id"::text = $1`, [String(r.oferta_id)]);
      if (["paid", "pago"].includes(String(pg[0]?.ps ?? ""))) throw new Error("Esta rota já foi paga e não pode ser apagada");
    }
    const oid = r.oferta_id ? String(r.oferta_id) : null;
    const del: { text: string; params: unknown[] }[] = [];
    if (oid) {
      for (const t of ["entregas_pacotes", "entregas_ocorrencias", "entregador_localizacao", "ofertas_recusas", "entregas", "fechamentos_gestor"])
        del.push({ text: `delete from "${t}" where "oferta_id"::text = $1`, params: [oid] });
      del.push({ text: `delete from "alocacoes" where "oferta_id"::text = $1 or "rota_id"::text = $2`, params: [oid, rotaId] });
      del.push({ text: `delete from "ofertas" where "id"::text = $1`, params: [oid] });
    } else {
      del.push({ text: `delete from "alocacoes" where "rota_id"::text = $1`, params: [rotaId] });
    }
    del.push({ text: `delete from "rotas_operacao" where "id"::text = $1`, params: [rotaId] });
    await runTransaction(del);
    return { data: { ok: true, apagada: true }, error: null, count: null };
  }
  if (r.status === "cancelada") throw new Error("Esta rota já foi eliminada");
  if (r.ostatus === "completed") throw new Error("Esta rota já foi concluída");
  const stmts: { text: string; params: unknown[] }[] = [];
  if (r.oferta_id) {
    const ent = await query(`select count(*)::int as n from "entregas_pacotes" where "oferta_id"::text = $1 and "status" = 'delivered'`, [String(r.oferta_id)]);
    if (Number(ent[0]?.n ?? 0) > 0)
      throw new Error("Esta rota já tem pacotes entregues. Finalize a rota em vez de eliminá-la.");
    stmts.push(
      { text: `update "ofertas" set "status" = 'cancelled', "closing_notes" = $2, "updated_at" = now() where "id"::text = $1`, params: [r.oferta_id, motivo] },
      { text: `update "entregas_pacotes" set "status" = 'cancelado', "updated_at" = now() where "oferta_id"::text = $1 and "status" = 'pending'`, params: [r.oferta_id] },
    );
  }
  stmts.push(
    { text: `update "alocacoes" set "status" = 'removida' where "rota_id"::text = $1`, params: [rotaId] },
    { text: `update "rotas_operacao" set "status" = 'cancelada', "updated_at" = now() where "id"::text = $1`, params: [rotaId] },
  );
  await runTransaction(stmts);
  return { data: { ok: true }, error: null, count: null };
}

const DDL_LAZY: string[] = [
  `CREATE TABLE IF NOT EXISTS "entregadores_gerenciados" (
	"entregador_id" text PRIMARY KEY NOT NULL,
	"empresa_id" text NOT NULL,
	"criado_em" timestamp DEFAULT now() NOT NULL
);`,
  `ALTER TABLE "entregadores_gerenciados" ADD COLUMN IF NOT EXISTS "codigo_convite" text;`,
  `ALTER TABLE "entregadores" ADD COLUMN IF NOT EXISTS "dias_disponiveis" text[] DEFAULT '{}';`,
  `ALTER TABLE "entregadores" ADD COLUMN IF NOT EXISTS "obs_disponibilidade" text;`,
  `CREATE TABLE IF NOT EXISTS "entregador_documentos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entregador_id" text NOT NULL,
	"empresa_id" text NOT NULL,
	"tipo" text NOT NULL,
	"path" text NOT NULL,
	"nome_arquivo" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);`,
  `CREATE TABLE IF NOT EXISTS "fechamentos_gestor" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"oferta_id" text NOT NULL,
	"empresa_id" text NOT NULL,
	"entregador_id" text,
	"entregues" integer DEFAULT 0 NOT NULL,
	"insucessos" integer DEFAULT 0 NOT NULL,
	"pendentes" integer DEFAULT 0 NOT NULL,
	"observacao" text,
	"status" text DEFAULT 'a_conferir' NOT NULL,
	"nota" text,
	"criado_em" timestamp DEFAULT now() NOT NULL,
	"conferido_em" timestamp
);`,
  `CREATE TABLE IF NOT EXISTS "equipe_empresa" (
	"user_id" text PRIMARY KEY NOT NULL,
	"empresa_id" text NOT NULL,
	"nome" text,
	"email" text,
	"ativo" boolean DEFAULT true NOT NULL,
	"codigo_convite" text,
	"criado_em" timestamp DEFAULT now() NOT NULL
);`,
  `ALTER TABLE "equipe_empresa" ADD COLUMN IF NOT EXISTS "entregador" boolean DEFAULT false NOT NULL;`,
  `ALTER TABLE "entregas_pacotes" ADD COLUMN IF NOT EXISTS "cep" text;`,
  `ALTER TABLE "equipe_empresa" ADD COLUMN IF NOT EXISTS "salario_fixo" numeric DEFAULT 0 NOT NULL;`,
  `ALTER TABLE "equipe_empresa" ADD COLUMN IF NOT EXISTS "valor_por_entrega" numeric DEFAULT 0 NOT NULL;`,
  `CREATE TABLE IF NOT EXISTS "pagamentos_equipe" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"empresa_id" text NOT NULL,
	"membro_id" text NOT NULL,
	"tipo" text DEFAULT 'salario' NOT NULL,
	"referencia" text,
	"quantidade" integer,
	"valor" numeric NOT NULL,
	"data_pagamento" date DEFAULT current_date NOT NULL,
	"observacao" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);`,
  `ALTER TABLE "financeiro_lancamentos" ADD COLUMN IF NOT EXISTS "recorrencia_id" uuid;`,
  `ALTER TABLE "financeiro_lancamentos" ADD COLUMN IF NOT EXISTS "mes_ref" text;`,
  `ALTER TABLE "pagamentos_equipe" ADD COLUMN IF NOT EXISTS "recorrencia_id" uuid;`,
  `ALTER TABLE "pagamentos_equipe" ADD COLUMN IF NOT EXISTS "mes_ref" text;`,
  `CREATE TABLE IF NOT EXISTS "recorrencias" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"empresa_id" text NOT NULL,
	"alvo" text DEFAULT 'lancamento' NOT NULL,
	"tipo" text DEFAULT 'saida' NOT NULL,
	"categoria" text,
	"descricao" text,
	"valor" numeric DEFAULT 0 NOT NULL,
	"dia" integer DEFAULT 1 NOT NULL,
	"membro_id" text,
	"inicio" date DEFAULT current_date NOT NULL,
	"ativa" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);`,
  `CREATE TABLE IF NOT EXISTS "recorrencias_puladas" ("empresa_id" text NOT NULL, "recorrencia_id" uuid NOT NULL, "mes_ref" text NOT NULL, PRIMARY KEY ("recorrencia_id","mes_ref"));`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "fin_lanc_recorrencia_unique" ON "financeiro_lancamentos" ("recorrencia_id","mes_ref") WHERE "recorrencia_id" IS NOT NULL;`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "pag_equipe_recorrencia_unique" ON "pagamentos_equipe" ("recorrencia_id","mes_ref") WHERE "recorrencia_id" IS NOT NULL;`,
  `ALTER TABLE "rotas_operacao" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "alocacoes" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "equipe_empresa" ADD COLUMN IF NOT EXISTS "todas_unidades" boolean DEFAULT true NOT NULL;`,
  `ALTER TABLE "equipe_empresa" ADD COLUMN IF NOT EXISTS "unidades" text[] DEFAULT '{}' NOT NULL;`,
  `CREATE OR REPLACE FUNCTION tu_herdar_filial() RETURNS trigger AS $$ BEGIN IF NEW.filial_id IS NULL AND NEW.operacao_id IS NOT NULL THEN SELECT o.filial_id INTO NEW.filial_id FROM operacoes o WHERE o.id::text = NEW.operacao_id::text; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql;`,
  `DROP TRIGGER IF EXISTS tu_herdar_filial_rotas_operacao ON "rotas_operacao"`,
  `CREATE TRIGGER tu_herdar_filial_rotas_operacao BEFORE INSERT ON "rotas_operacao" FOR EACH ROW EXECUTE FUNCTION tu_herdar_filial();`,
  `DROP TRIGGER IF EXISTS tu_herdar_filial_ofertas ON "ofertas"`,
  `CREATE TRIGGER tu_herdar_filial_ofertas BEFORE INSERT ON "ofertas" FOR EACH ROW EXECUTE FUNCTION tu_herdar_filial();`,
  `DROP TRIGGER IF EXISTS tu_herdar_filial_alocacoes ON "alocacoes"`,
  `CREATE TRIGGER tu_herdar_filial_alocacoes BEFORE INSERT ON "alocacoes" FOR EACH ROW EXECUTE FUNCTION tu_herdar_filial();`,
  `UPDATE "rotas_operacao" r SET "filial_id" = o."filial_id" FROM "operacoes" o WHERE r."filial_id" IS NULL AND o."filial_id" IS NOT NULL AND o."id"::text = r."operacao_id"::text;`,
  `UPDATE "ofertas" r SET "filial_id" = o."filial_id" FROM "operacoes" o WHERE r."filial_id" IS NULL AND o."filial_id" IS NOT NULL AND o."id"::text = r."operacao_id"::text;`,
  `UPDATE "alocacoes" r SET "filial_id" = o."filial_id" FROM "operacoes" o WHERE r."filial_id" IS NULL AND o."filial_id" IS NOT NULL AND o."id"::text = r."operacao_id"::text;`,
  `ALTER TABLE "financeiro_lancamentos" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "pagamentos" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "pagamentos_equipe" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "recorrencias" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "sugestoes_valor" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `UPDATE "pagamentos" p SET "filial_id" = (SELECT o."filial_id" FROM "ofertas" o WHERE o."id" = p."ofertas_ids"[1]) WHERE p."filial_id" IS NULL AND cardinality(p."ofertas_ids") > 0;`,
  `ALTER TABLE "filiais" ADD COLUMN IF NOT EXISTS "recusada_motivo" text;`,
  `UPDATE "empresas" SET "trial_ends_at" = "created_at" + interval '14 days' WHERE "trial_ends_at" <= "created_at" + interval '1 minute';`,
  `ALTER TABLE "agenda_previsoes" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "zonas_empresa" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "saidas_nex" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "eventos_agenda" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "extratos_mensais" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "dispatcher_team" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "empresas" ADD COLUMN IF NOT EXISTS "grupo_dono_id" text;`,
  `ALTER TABLE "antecipacoes" ADD COLUMN IF NOT EXISTS "filial_id" uuid;`,
  `ALTER TABLE "config_pagamento" ADD COLUMN IF NOT EXISTS "unidade" text DEFAULT 'matriz' NOT NULL;`,
  `ALTER TABLE "config_pagamento" DROP CONSTRAINT IF EXISTS "config_pagamento_pkey";`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "uq_config_pagamento_unidade" ON "config_pagamento" ("empresa_id","unidade");`,
  `ALTER TABLE "pagamentos" ADD COLUMN IF NOT EXISTS "adicional" numeric DEFAULT 0 NOT NULL;`,
  `ALTER TABLE "pagamentos" ADD COLUMN IF NOT EXISTS "adicional_motivo" text;`,
  `ALTER TABLE "operacoes" ADD COLUMN IF NOT EXISTS "recebido_em" timestamp;`,
  `CREATE TABLE IF NOT EXISTS "limites_uso" ("chave" text NOT NULL, "janela" bigint NOT NULL, "n" integer DEFAULT 1 NOT NULL, PRIMARY KEY ("chave","janela"));`,
  `ALTER TABLE "equipe_empresa" ADD COLUMN IF NOT EXISTS "cargo" text DEFAULT 'funcionario' NOT NULL;`,
  `CREATE TABLE IF NOT EXISTS "sugestoes_valor" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"empresa_id" text NOT NULL,
	"autor_id" text,
	"autor_nome" text,
	"alvo_tipo" text NOT NULL,
	"alvo_id" text NOT NULL,
	"titulo" text,
	"quantidade_pacotes" integer DEFAULT 0 NOT NULL,
	"valor_por_pacote" numeric NOT NULL,
	"motivo" text,
	"status" text DEFAULT 'pendente' NOT NULL,
	"decidido_por" text,
	"criado_em" timestamp DEFAULT now() NOT NULL,
	"decidido_em" timestamp
);`,
  `ALTER TABLE "empresas" ADD COLUMN IF NOT EXISTS "aprovar_candidatos" boolean DEFAULT true NOT NULL;`,
  `CREATE TABLE IF NOT EXISTS "vinculos_empresa" (
	"entregador_id" text PRIMARY KEY NOT NULL,
	"empresa_id" text NOT NULL,
	"empresa_nome" text,
	"criado_em" timestamp DEFAULT now() NOT NULL
);`,
  `CREATE TABLE IF NOT EXISTS "candidaturas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"oferta_id" text NOT NULL,
	"entregador_id" text NOT NULL,
	"empresa_id" text NOT NULL,
	"status" text DEFAULT 'pendente' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"decidida_em" timestamp
);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "candidaturas_oferta_entregador_unique" ON "candidaturas" ("oferta_id","entregador_id");`,
  `ALTER TABLE "rotas_operacao" ADD COLUMN IF NOT EXISTS "pacotes_sistema" integer;`,
  `ALTER TABLE "rotas_operacao" ADD COLUMN IF NOT EXISTS "ajuste_motivo" text;`,
  `ALTER TABLE "rotas_operacao" ADD COLUMN IF NOT EXISTS "conferida" boolean DEFAULT false NOT NULL;`,
  `CREATE TABLE IF NOT EXISTS "zonas_empresa" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"empresa_id" text NOT NULL,
	"nome" text NOT NULL,
	"pacotes_tipicos" integer DEFAULT 0 NOT NULL,
	"ativa" boolean DEFAULT true NOT NULL,
	"criado_em" timestamp DEFAULT now() NOT NULL
);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "zonas_empresa_nome_unique" ON "zonas_empresa" ("empresa_id","nome");`,
  `CREATE TABLE IF NOT EXISTS "agenda_previsao_zonas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"previsao_id" text NOT NULL,
	"empresa_id" text NOT NULL,
	"nome" text NOT NULL,
	"pacotes_estimados" integer DEFAULT 0 NOT NULL,
	"entregador_id" text,
	"status" text DEFAULT 'aberta' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);`,
  `CREATE TABLE IF NOT EXISTS "agenda_zona_candidaturas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"zona_id" text NOT NULL,
	"previsao_id" text NOT NULL,
	"entregador_id" text NOT NULL,
	"empresa_id" text NOT NULL,
	"status" text DEFAULT 'pendente' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"decidida_em" timestamp
);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "agenda_zona_cand_unique" ON "agenda_zona_candidaturas" ("zona_id","entregador_id");`,
  `CREATE TABLE IF NOT EXISTS "aprovacoes_cadastro" (
	"user_id" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'pendente' NOT NULL,
	"tipo" text,
	"motivo" text,
	"decidido_por" text,
	"decidido_em" timestamp,
	"criado_em" timestamp DEFAULT now() NOT NULL
);`,
  `ALTER TABLE "ofertas" ADD COLUMN IF NOT EXISTS "visibilidade" text DEFAULT 'publica' NOT NULL;`,
  `ALTER TABLE "agenda_previsoes" ADD COLUMN IF NOT EXISTS "visibilidade" text DEFAULT 'publica' NOT NULL;`,
  `CREATE TABLE IF NOT EXISTS "cla_empresa" (
	"empresa_id" text NOT NULL,
	"entregador_id" text NOT NULL,
	"origem" text DEFAULT 'manual' NOT NULL,
	"criado_em" timestamp DEFAULT now() NOT NULL
);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "cla_empresa_unique" ON "cla_empresa" ("empresa_id","entregador_id");`,
  `CREATE TABLE IF NOT EXISTS "senhas_provisorias" ("user_id" text PRIMARY KEY NOT NULL, "criada_em" timestamp DEFAULT now() NOT NULL);`,
];
let tabelasGarantidas = false;
async function garantirTabelas() {
  if (tabelasGarantidas) return;
  tabelasGarantidas = true;
  try {
    for (const d of DDL_LAZY) await query(d);
    // migração única: quem já usava o sistema continua aprovado; só os cadastros novos passam pela aprovação manual.
    // (um registro-marcador evita refazer isso, mesmo que a tabela tenha sido criada antes pelo /api/db/setup)
    const feita = await query(`select 1 from "aprovacoes_cadastro" where "user_id" = '__migracao_v1__'`);
    if (!feita.length) {
      await query(
        `insert into "aprovacoes_cadastro" ("user_id","status","tipo","decidido_em","motivo")
         select u."id", 'aprovado', case when e."id" is not null then 'empresa' when en."id" is not null then 'entregador' else coalesce(u."role", 'outro') end, now(), 'cadastro anterior à aprovação manual'
           from "user" u left join "empresas" e on e."id" = u."id" left join "entregadores" en on en."id" = u."id"
         on conflict do nothing`,
      );
      await query(`insert into "aprovacoes_cadastro" ("user_id","status","tipo") values ('__migracao_v1__','meta','meta') on conflict do nothing`);
    }
  } catch (e) {
    tabelasGarantidas = false;
    console.error("[schema] não foi possível garantir as tabelas:", (e as Error)?.message);
  }
}

const PENALIDADE_OCORRENCIA: Record<string, number> = { address_not_visited: -20, lost: -30, damaged: -10 };

// Encerra a rota: libera o valor a receber, aplica nota e avisa o admin. Só é chamada quando não há pacotes pendentes de devolução.
async function completarRota(ofertaId: string, extraviados = 0) {
  const rows = await query(
    `select o."id", o."empresa_id", o."entregador_id", o."titulo", coalesce(o."valor_por_pacote", 0)::float as vpp
       from "ofertas" o where o."id"::text = $1`,
    [ofertaId],
  );
  const o = rows[0];
  if (!o) throw new Error("Oferta não encontrada");
  const c = await query(
    `select count(*) filter (where "status" <> 'cancelado')::int as total, count(*) filter (where "status" = 'delivered')::int as ent
       from "entregas_pacotes" where "oferta_id"::text = $1`,
    [ofertaId],
  );
  const total = Number(c[0]?.total ?? 0);
  const entregues = Number(c[0]?.ent ?? 0);
  const nao = total - entregues;
  const valor = Math.round(entregues * Number(o.vpp) * 100) / 100;
  const stmts: { text: string; params: unknown[] }[] = [
    {
      text: `update "ofertas" set "status" = 'completed', "pacotes_entregues" = $2, "pacotes_nao_entregues" = $3, "valor" = $4, "closed_at" = now(), "updated_at" = now() where "id"::text = $1`,
      params: [ofertaId, entregues, nao, valor],
    },
  ];
  if (o.entregador_id) {
    stmts.push({
      text: `insert into "entregas" ("oferta_id","empresa_id","entregador_id","valor","status") values ($1,$2,$3,$4,'pendente')
             on conflict ("oferta_id") do update set "valor" = excluded."valor", "updated_at" = now() where "entregas"."status" <> 'pago'`,
      params: [ofertaId, o.empresa_id, o.entregador_id, valor],
    });
    const occ = await query(
      `select "motivo", count(*)::int as n from "entregas_ocorrencias" where "oferta_id"::text = $1 and "motivo" is not null group by 1`,
      [ofertaId],
    );
    for (const r of occ) {
      const pts = (PENALIDADE_OCORRENCIA[String(r.motivo)] ?? 0) * Number(r.n);
      if (pts) stmts.push(...scoreStatements(String(o.entregador_id), Math.max(-60, pts), String(r.motivo), `${r.n} ocorrência(s) na rota ${o.titulo ?? ""}`.trim()));
    }
    if (extraviados > 0) {
      stmts.push(...scoreStatements(String(o.entregador_id), -30 * Math.min(2, extraviados), "lost", `${extraviados} pacote(s) não devolvido(s) na rota ${o.titulo ?? ""}`.trim()));
    } else if (total > 0) {
      const pct = entregues / total;
      if (pct >= 0.95) stmts.push(...scoreStatements(String(o.entregador_id), pct === 1 ? 10 : 5, "route_completed", `Rota ${o.titulo ?? ""} ${Math.round(pct * 100)}% entregue`.trim()));
    }
  }
  stmts.push({
    text: `insert into "admin_notifications" ("type","title","body","link") values ('route_closed', $1, $2, '/ofertas')`,
    params: [`Rota fechada: ${o.titulo ?? ""}`, `✅ ${entregues} entregues / ❌ ${nao} não entregues`],
  });
  await runTransaction(stmts);
  return { entregues, nao, valor };
}

async function finalizarRota(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  const ofertaId = String(args._oferta_id ?? "");
  const rows = await query(
    `select o."id", o."empresa_id", o."entregador_id", o."status",
            exists (select 1 from "entregadores_gerenciados" g where g."entregador_id" = o."entregador_id" and g."empresa_id" = o."empresa_id") as gerenciado
       from "ofertas" o where o."id"::text = $1`,
    [ofertaId],
  );
  const o = rows[0];
  if (!o) throw new Error("Rota não encontrada");
  if (uid !== null) {
    const ehEntregador = o.entregador_id && String(o.entregador_id) === uid;
    const ehGerente = o.gerenciado && String(o.empresa_id) === uid;
    if (!ehEntregador && !ehGerente) throw Object.assign(new Error("Sem permissão"), { code: "403" });
  }
  if (o.status !== "in_progress") throw new Error("A rota precisa estar em andamento para ser finalizada");
  // pacotes sem baixa viram não entregues (voltam para a empresa)
  await query(
    `update "entregas_pacotes" set "status" = 'not_delivered', "motivo_nao_entrega" = coalesce("motivo_nao_entrega", 'Sem baixa no fechamento'), "updated_at" = now()
      where "oferta_id"::text = $1 and "status" = 'pending'`,
    [ofertaId],
  );
  const c = await query(
    `select count(*) filter (where "status" <> 'cancelado')::int as total, count(*) filter (where "status" = 'delivered')::int as ent from "entregas_pacotes" where "oferta_id"::text = $1`,
    [ofertaId],
  );
  const total = Number(c[0]?.total ?? 0);
  const entregues = Number(c[0]?.ent ?? 0);
  const nao = total - entregues;
  if (nao > 0) {
    await query(
      `update "ofertas" set "status" = 'awaiting_return', "pacotes_entregues" = $2, "pacotes_nao_entregues" = $3, "updated_at" = now() where "id"::text = $1`,
      [ofertaId, entregues, nao],
    );
    return { data: { concluida: false, entregues, nao }, error: null, count: null };
  }
  const r = await completarRota(ofertaId);
  return { data: { concluida: true, entregues: r.entregues, nao: r.nao }, error: null, count: null };
}

/** Gestor encerra a rota pelo motorista (fim do dia): informa entregues/insucessos; o resto fica pendente para conferir no dia seguinte. */
async function fecharRotaGestor(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  const ofertaId = String(args._oferta_id ?? "");
  const rows = await query(`select "id", "empresa_id", "entregador_id", "status" from "ofertas" where "id"::text = $1`, [ofertaId]);
  const o = rows[0];
  if (!o) throw new Error("Rota não encontrada");
  if (uid !== null && String(o.empresa_id) !== uid) throw Object.assign(new Error("Sem permissão"), { code: "403" });
  if (!["in_progress", "accepted"].includes(String(o.status))) throw new Error("A rota precisa estar aceita ou em andamento");
  const num = (v: unknown) => Math.max(0, Math.floor(Number(v ?? 0)) || 0);
  const entregues = num(args._entregues), insucessos = num(args._insucessos);
  const obs = args._observacao == null || String(args._observacao).trim() === "" ? null : String(args._observacao).trim().slice(0, 500);
  const cur = await query(
    `select count(*) filter (where "status" = 'delivered')::int as d, count(*) filter (where "status" = 'not_delivered')::int as n,
            count(*) filter (where "status" = 'pending')::int as p from "entregas_pacotes" where "oferta_id"::text = $1`, [ofertaId]);
  const d0 = Number(cur[0]?.d ?? 0), n0 = Number(cur[0]?.n ?? 0), p0 = Number(cur[0]?.p ?? 0);
  if (entregues < d0 || insucessos < n0) throw new Error(`Já existem ${d0} entregues e ${n0} insucessos registrados; os números não podem ser menores`);
  const addD = entregues - d0, addN = insucessos - n0;
  if (addD + addN > p0) throw new Error(`Só há ${p0} pacotes sem baixa; entregues + insucessos passam do total da rota`);
  const pendentes = p0 - addD - addN;
  const lote = (n: number, status: string, motivo: string | null) => ({
    text: `update "entregas_pacotes" set "status" = $2, "motivo_nao_entrega" = $3, "updated_at" = now()
            where "id" in (select "id" from "entregas_pacotes" where "oferta_id"::text = $1 and "status" = 'pending' order by "numero_pacote" limit $4)`,
    params: [ofertaId, status, motivo, n],
  });
  const stmts: { text: string; params: unknown[] }[] = [];
  if (addD > 0) stmts.push(lote(addD, "delivered", null));
  if (addN > 0) stmts.push(lote(addN, "not_delivered", "Insucesso informado pelo gestor"));
  if (pendentes > 0) stmts.push(lote(pendentes, "not_delivered", "Sem baixa — encerrado pelo gestor"));
  stmts.push({
    text: `insert into "fechamentos_gestor" ("oferta_id","empresa_id","entregador_id","entregues","insucessos","pendentes","observacao") values ($1,$2,$3,$4,$5,$6,$7)`,
    params: [ofertaId, String(o.empresa_id), o.entregador_id ? String(o.entregador_id) : null, entregues, insucessos, pendentes, obs],
  });
  await runTransaction(stmts);
  const nao = insucessos + pendentes;
  if (nao > 0) {
    await query(
      `update "ofertas" set "status" = 'awaiting_return', "pacotes_entregues" = $2, "pacotes_nao_entregues" = $3, "updated_at" = now() where "id"::text = $1`,
      [ofertaId, entregues, nao]);
    return { data: { concluida: false, entregues, insucessos, pendentes }, error: null, count: null };
  }
  const r = await completarRota(ofertaId);
  return { data: { concluida: true, entregues: r.entregues, insucessos: 0, pendentes: 0 }, error: null, count: null };
}

async function receberDevolucao(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  const ofertaId = String(args._oferta_id ?? "");
  const rows = await query(`select "id", "empresa_id", "status" from "ofertas" where "id"::text = $1`, [ofertaId]);
  const o = rows[0];
  if (!o) throw new Error("Rota não encontrada");
  if (uid !== null && String(o.empresa_id) !== uid) throw Object.assign(new Error("Sem permissão"), { code: "403" });
  if (o.status !== "awaiting_return") throw new Error("Esta rota não está aguardando devolução");
  const ids = Array.isArray(args._pacote_ids) ? (args._pacote_ids as unknown[]).map(String) : null;
  let extraviados = 0;
  if (args._extraviar === true) {
    const r = await query(
      `update "entregas_pacotes" set "status" = 'extraviado', "updated_at" = now() where "oferta_id"::text = $1 and "status" = 'not_delivered' returning "id"`,
      [ofertaId],
    );
    extraviados = r.length;
  } else if (ids && ids.length) {
    await query(
      `update "entregas_pacotes" set "status" = 'devolvido', "updated_at" = now() where "oferta_id"::text = $1 and "status" = 'not_delivered' and "id"::text = any($2::text[])`,
      [ofertaId, ids],
    );
  } else {
    await query(`update "entregas_pacotes" set "status" = 'devolvido', "updated_at" = now() where "oferta_id"::text = $1 and "status" = 'not_delivered'`, [ofertaId]);
  }
  const rest = await query(`select count(*)::int as n from "entregas_pacotes" where "oferta_id"::text = $1 and "status" = 'not_delivered'`, [ofertaId]);
  const restantes = Number(rest[0]?.n ?? 0);
  if (restantes === 0) {
    await completarRota(ofertaId, extraviados);
    return { data: { restantes: 0, concluida: true, extraviados }, error: null, count: null };
  }
  return { data: { restantes, concluida: false, extraviados }, error: null, count: null };
}

async function cadastrarEntregadorGerenciado(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa responsável");
  const limpa = (v: unknown) => (v == null || String(v).trim() === "" ? null : String(v).trim());
  const nome = limpa(args.nome_completo);
  if (!nome) throw new Error("Informe o nome do entregador");
  const cpf = limpa(args.cpf)?.replace(/\D/g, "") || null;
  const email = limpa(args.email)?.toLowerCase() ?? null;
  const id = crypto.randomUUID().replace(/-/g, "");
  const emailFinal = email ?? `gerenciado-${id}@sem-acesso.tuentrega.local`;
  if (email) {
    const e = await query(`select 1 from "user" where lower("email") = $1`, [email]);
    if (e.length) throw new Error("Já existe uma conta com este e-mail. Convide a pessoa em vez de cadastrá-la sem acesso.");
  }
  if (cpf) {
    const c = await query(`select 1 from "entregadores" where "cpf" = $1`, [cpf]);
    if (c.length) throw new Error("Este CPF já está cadastrado");
  }
  const enumVeic = ["walker", "biker", "motoboy", "carro", "caminhao", "moto_eletrica"];
  const enumPix = ["cpf", "cnpj", "email", "telefone", "aleatoria"];
  const veic = enumVeic.includes(String(args.tipo_veiculo)) ? String(args.tipo_veiculo) : null;
  const pix = enumPix.includes(String(args.pix_tipo)) ? String(args.pix_tipo) : null;
  const alfa = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const codigo = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => alfa[b % alfa.length]).join("");
  const lista = (v: unknown, ok: string[]) => (Array.isArray(v) ? [...new Set(v.map(String).filter((x) => ok.includes(x)))] : []);
  const dias = lista(args.dias_disponiveis, ["seg", "ter", "qua", "qui", "sex", "sab", "dom"]);
  const turnos = lista(args.turnos, ["manha", "tarde", "noite", "madrugada"]);
  const bairros = Array.isArray(args.bairros) ? args.bairros.map((b) => String(b).trim().slice(0, 60)).filter(Boolean).slice(0, 30) : [];
  const obsDisp = limpa(args.obs_disponibilidade)?.slice(0, 500) ?? null;
  const stmts: { text: string; params: unknown[] }[] = [
    { text: `insert into "user" ("id","name","email","emailVerified","role") values ($1,$2,$3,false,'entregador')`, params: [id, nome, emailFinal] },
    { text: `insert into "profiles" ("id","full_name","phone") values ($1,$2,$3) on conflict do nothing`, params: [id, nome, limpa(args.whatsapp)] },
    { text: `insert into "user_roles" ("user_id","role") values ($1,'entregador'::app_role) on conflict do nothing`, params: [id] },
    {
      text: `insert into "entregadores" ("id","nome_completo","cpf","whatsapp","email","tipo_veiculo","marca_veiculo","modelo_veiculo","placa","pix_tipo","pix_chave","status","dias_disponiveis","turnos","bairros","obs_disponibilidade","cep","rua","numero","complemento","bairro","cidade","estado")
             values ($1,$2,$3,$4,$5,$6::veiculo_tipo,$7,$8,$9,$10::pix_tipo,$11,'ativo',$12::text[],$13::text[],$14::text[],$15,$16,$17,$18,$19,$20,$21,$22)`,
      params: [id, nome, cpf, limpa(args.whatsapp), email, veic, limpa(args.marca_veiculo), limpa(args.modelo_veiculo), limpa(args.placa)?.toUpperCase() ?? null, pix, limpa(args.pix_chave), dias, turnos, bairros, obsDisp,
        limpa(args.cep)?.replace(/\D/g, "") ?? null, limpa(args.rua), limpa(args.numero), limpa(args.complemento), limpa(args.bairro), limpa(args.cidade), limpa(args.estado)?.toUpperCase().slice(0, 2) ?? null],
    },
    { text: `insert into "entregadores_gerenciados" ("entregador_id","empresa_id","codigo_convite") values ($1,$2,$3)`, params: [id, uid, codigo] },
    { text: `insert into "aprovacoes_cadastro" ("user_id","status","tipo","motivo","decidido_em") values ($1,'aprovado','entregador','convidado por empresa',now()) on conflict do nothing`, params: [id] },
  ];
  await runTransaction(stmts);
  return { data: { id, codigo: email ? codigo : null }, error: null, count: null };
}




/** Salva, de uma vez, a ordem (e a localização) das paradas da rota. Entregador da rota ou a empresa dona. */
async function salvarOrdemRota(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Não autenticado");
  const ofertaId = String(args.oferta_id ?? "");
  const dono = await query(`select 1 from "ofertas" where "id"::text = $1 and ("entregador_id"::text = $2 or "empresa_id"::text = $2)`, [ofertaId, uid]);
  if (!dono.length) throw Object.assign(new Error("Rota não encontrada"), { code: "403" });
  const itens = (Array.isArray(args.itens) ? args.itens : []).slice(0, 5000).map((x: any) => ({
    id: String(x?.id ?? ""),
    ordem: Math.trunc(Number(x?.ordem)),
    lat: x?.lat == null || !Number.isFinite(Number(x.lat)) ? null : Number(x.lat),
    lng: x?.lng == null || !Number.isFinite(Number(x.lng)) ? null : Number(x.lng),
    dist: x?.dist == null || !Number.isFinite(Number(x.dist)) ? null : Math.round(Number(x.dist)),
  })).filter((x) => x.id && Number.isFinite(x.ordem));
  if (!itens.length) return { data: { atualizados: 0 }, error: null, count: null };
  const r = await query(
    `with v as (select * from jsonb_to_recordset($2::jsonb) as t("id" text, "ordem" int, "lat" numeric, "lng" numeric, "dist" numeric))
     update "entregas_pacotes" e set "ordem_otimizada" = v."ordem", "lat" = coalesce(v."lat", e."lat"), "lng" = coalesce(v."lng", e."lng"),
            "distancia_anterior_metros" = v."dist", "updated_at" = now()
       from v where e."id"::text = v."id" and e."oferta_id"::text = $1 returning e."id"`,
    [ofertaId, JSON.stringify(itens)],
  );
  return { data: { atualizados: r.length }, error: null, count: null };
}

/** Funcionário sugere outro valor por pacote para uma vaga/rota; supervisor ou dono aprova. */
async function sugerirValor(uid: string | null, autor: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa");
  const tipo = args.alvo_tipo === "rota" ? "rota" : "oferta";
  const id = String(args.alvo_id ?? "");
  const v = Math.round(Number(args.valor_por_pacote) * 100) / 100;
  if (!(v > 0 && v < 1000)) throw new Error("Informe um valor por pacote válido");
  const alvo = tipo === "rota"
    ? await query(`select "nome" as titulo, "quantidade_pacotes" as q, "filial_id" from "rotas_operacao" where "id"::text = $1 and "empresa_id" = $2 and "status" in ('draft','open')`, [id, uid])
    : await query(`select "titulo", "quantidade_pacotes" as q, "filial_id" from "ofertas" where "id"::text = $1 and "empresa_id" = $2 and "status" = 'open'`, [id, uid]);
  if (!alvo[0]) throw new Error("Rota ou vaga não encontrada, ou já fechada");
  const nome = autor ? ((await query(`select "name" from "user" where "id" = $1`, [autor]))[0]?.name ?? null) : null;
  await query(`update "sugestoes_valor" set "status" = 'substituida' where "alvo_tipo" = $1 and "alvo_id" = $2 and "status" = 'pendente'`, [tipo, id]);
  await query(
    `insert into "sugestoes_valor" ("empresa_id","autor_id","autor_nome","alvo_tipo","alvo_id","titulo","quantidade_pacotes","valor_por_pacote","motivo","filial_id")
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [uid, autor, nome, tipo, id, alvo[0].titulo, Number(alvo[0].q ?? 0), v, args.motivo ? String(args.motivo).trim().slice(0, 300) : null, alvo[0].filial_id ?? null],
  );
  return { data: { ok: true }, error: null, count: null };
}

/** Supervisor ou dono aprova (aplica o valor) ou recusa a sugestão. */
async function decidirSugestaoValor(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa");
  const sg = await query(`select * from "sugestoes_valor" where "id"::text = $1 and "empresa_id" = $2 and "status" = 'pendente'`, [String(args.id ?? ""), uid]);
  const x = sg[0] as any;
  if (!x) throw new Error("Sugestão não encontrada ou já decidida");
  const aprovar = args.aprovar === true;
  const stmts: { text: string; params: unknown[] }[] = [];
  if (aprovar) {
    const v = Number(x.valor_por_pacote);
    const upOferta = (cond: string, p: unknown[]) => ({ text: `update "ofertas" set "valor_por_pacote" = $1, "valor" = round("quantidade_pacotes" * $1::numeric, 2) where ${cond} and "empresa_id" = $2 and "status" = 'open'`, params: [v, uid, ...p] });
    if (x.alvo_tipo === "oferta") stmts.push(upOferta(`"id"::text = $3`, [x.alvo_id]));
    else {
      stmts.push({ text: `update "rotas_operacao" set "valor_total" = round("quantidade_pacotes" * $1::numeric, 2), "updated_at" = now() where "id"::text = $3 and "empresa_id" = $2 and "status" in ('draft','open')`, params: [v, uid, x.alvo_id] });
      stmts.push(upOferta(`"id"::text = (select "oferta_id"::text from "rotas_operacao" where "id"::text = $3)`, [x.alvo_id]));
    }
  }
  stmts.push({ text: `update "sugestoes_valor" set "status" = $2, "decidido_em" = now() where "id" = $1::uuid`, params: [x.id, aprovar ? "aprovada" : "recusada"] });
  await runTransaction(stmts);
  return { data: { ok: true }, error: null, count: null };
}

/** Dono remove um parceiro: se ainda não ativou a conta, apaga o pré-cadastro; se já ativou, só tira da sua empresa (a conta dele continua). */
async function removerParceiro(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa");
  const id = String(args.entregador_id ?? "");
  if (!id) throw new Error("Informe o parceiro");
  const ger = await query(`select 1 from "entregadores_gerenciados" where "entregador_id" = $1 and "empresa_id" = $2`, [id, uid]);
  if (ger.length) {
    const { excluirConta } = await import("./limpeza");
    await excluirConta(id, uid);
    return { data: { apagado: true }, error: null, count: null };
  }
  const meu = await query(
    `select 1 where exists (select 1 from "vinculos_empresa" where "entregador_id" = $1 and "empresa_id" = $2)
        or exists (select 1 from "cla_empresa" where "entregador_id" = $1 and "empresa_id" = $2)
        or exists (select 1 from "dispatchers" where "entregador_id" = $1 and "empresa_id" = $2)`, [id, uid]);
  if (!meu.length) throw Object.assign(new Error("Parceiro não encontrado na sua empresa"), { code: "403" });
  await runTransaction([
    { text: `delete from "vinculos_empresa" where "entregador_id" = $1 and "empresa_id" = $2`, params: [id, uid] },
    { text: `delete from "cla_empresa" where "entregador_id" = $1 and "empresa_id" = $2`, params: [id, uid] },
    { text: `delete from "dispatchers" where "entregador_id" = $1 and "empresa_id" = $2`, params: [id, uid] },
  ]);
  return { data: { apagado: false }, error: null, count: null };
}

/** Dono remove um funcionário (a conta dele é apagada). */
async function removerMembroEquipe(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa");
  const id = String(args.user_id ?? "");
  const m = await query(`select 1 from "equipe_empresa" where "user_id" = $1 and "empresa_id" = $2`, [id, uid]);
  if (!m.length) throw Object.assign(new Error("Funcionário não encontrado"), { code: "403" });
  const { excluirConta } = await import("./limpeza");
  await excluirConta(id, uid);
  return { data: { apagado: true }, error: null, count: null };
}

/** Corrige o e-mail de quem ainda não ativou o convite (parceiro pré-cadastrado ou funcionário). Devolve o código para reenviar. */
async function atualizarEmailConvite(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa");
  const id = String(args.user_id ?? "");
  const email = String(args.email ?? "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Informe um e-mail válido");
  const g = await query(`select "codigo_convite" from "entregadores_gerenciados" where "entregador_id" = $1 and "empresa_id" = $2`, [id, uid]);
  const q2 = g.length ? [] : await query(`select "codigo_convite" from "equipe_empresa" where "user_id" = $1 and "empresa_id" = $2 and "codigo_convite" is not null`, [id, uid]);
  const alvo = (g[0] ?? q2[0]) as any;
  if (!alvo) throw new Error("Só dá para editar o e-mail de quem ainda não ativou o convite");
  if (g.length && !alvo.codigo_convite) {
    const alfa = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    alvo.codigo_convite = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => alfa[b % alfa.length]).join("");
    await query(`update "entregadores_gerenciados" set "codigo_convite" = $3 where "entregador_id" = $1 and "empresa_id" = $2`, [id, uid, alvo.codigo_convite]);
  }
  const ja = await query(`select 1 from "user" where lower("email") = $1 and "id" <> $2`, [email, id]);
  if (ja.length) throw new Error("Já existe uma conta com este e-mail");
  const stmts: { text: string; params: unknown[] }[] = [
    { text: `update "user" set "email" = $2 where "id" = $1`, params: [id, email] },
    { text: `update "entregadores" set "email" = $2 where "id" = $1`, params: [id, email] },
    { text: `update "equipe_empresa" set "email" = $2 where "user_id" = $1`, params: [id, email] },
  ];
  await runTransaction(stmts);
  return { data: { codigo: alvo.codigo_convite ?? null, email }, error: null, count: null };
}

/** Dono cadastra um funcionário (operador). Ele ativa a conta pela aba Convite, com e-mail e código. */
async function cadastrarMembroEquipe(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa");
  const nome = String(args.nome_completo ?? "").trim();
  const email = String(args.email ?? "").trim().toLowerCase();
  if (!nome) throw new Error("Informe o nome");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Informe um e-mail válido");
  const ja = await query(`select 1 from "user" where lower("email") = $1`, [email]);
  if (ja.length) throw new Error("Já existe uma conta com este e-mail");
  const id = crypto.randomUUID().replace(/-/g, "");
  const alfa = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const codigo = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => alfa[b % alfa.length]).join("");
  const fone = args.whatsapp == null || String(args.whatsapp).trim() === "" ? null : String(args.whatsapp).trim();
  const tambemEntregador = args.tambem_entregador === true;
  const cargo = args.cargo === "supervisor" ? "supervisor" : "funcionario";
  const todasUnidades = args.todas_unidades !== false;
  const unidades = Array.isArray(args.unidades) ? [...new Set(args.unidades.map(String).filter((x) => x === "matriz" || /^[0-9a-f-]{36}$/i.test(x)))] : [];
  const stmts: { text: string; params: unknown[] }[] = [
    { text: `insert into "user" ("id","name","email","emailVerified","role") values ($1,$2,$3,false,'operador')`, params: [id, nome, email] },
    { text: `insert into "profiles" ("id","full_name","phone") values ($1,$2,$3) on conflict do nothing`, params: [id, nome, fone] },
    { text: `insert into "equipe_empresa" ("user_id","empresa_id","nome","email","codigo_convite","entregador","cargo","todas_unidades","unidades") values ($1,$2,$3,$4,$5,$6,$7,$8,$9::text[])`, params: [id, uid, nome, email, codigo, tambemEntregador, cargo, todasUnidades, unidades] },
  ];
  stmts.push({ text: `insert into "aprovacoes_cadastro" ("user_id","status","tipo","motivo","decidido_em") values ($1,'aprovado','funcionario','convidado por empresa',now()) on conflict do nothing`, params: [id] });
  if (tambemEntregador) stmts.push({ text: `insert into "entregadores" ("id","nome_completo","whatsapp","email","status") values ($1,$2,$3,$4,'ativo')`, params: [id, nome, fone, email] });
  await runTransaction(stmts);
  return { data: { id, codigo }, error: null, count: null };
}

/** Dono liga/desliga o perfil de entregador de um funcionário (ele alterna entre Gestão e Entregador). */
async function definirMembroEntregador(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa");
  const userId = String(args._user_id ?? "");
  const ligar = args._ativo === true;
  const m = await query(`select "nome","email" from "equipe_empresa" where "user_id" = $1 and "empresa_id" = $2`, [userId, uid]);
  if (!m[0]) throw new Error("Funcionário não encontrado");
  const stmts: { text: string; params: unknown[] }[] = [
    { text: `update "equipe_empresa" set "entregador" = $2 where "user_id" = $1`, params: [userId, ligar] },
  ];
  if (ligar) {
    stmts.push({
      text: `insert into "entregadores" ("id","nome_completo","email","status") values ($1,$2,$3,'ativo') on conflict ("id") do update set "status" = 'ativo'`,
      params: [userId, m[0].nome, m[0].email],
    });
  } else {
    stmts.push({ text: `update "entregadores" set "status" = 'inativo' where "id" = $1`, params: [userId] });
  }
  await runTransaction(stmts);
  return { data: { ok: true }, error: null, count: null };
}

/** Vínculo exclusivo: quem entrou por convite de uma empresa só vê as ofertas dela até ser desvinculado. */
export async function criarVinculo(entregadorId: string, empresaId: string) {
  const e = await query(`select coalesce("nome_fantasia","razao_social") as nome from "empresas" where "id" = $1`, [empresaId]);
  await query(
    `insert into "vinculos_empresa" ("entregador_id","empresa_id","empresa_nome") values ($1,$2,$3) on conflict ("entregador_id") do nothing`,
    [entregadorId, empresaId, e[0]?.nome ?? null],
  );
  await query(`insert into "cla_empresa" ("empresa_id","entregador_id","origem") values ($1,$2,'vinculo') on conflict do nothing`, [empresaId, entregadorId]);
}

const notificar = (userId: string, titulo: string, corpo: string, link: string) => ({
  text: `insert into "user_notifications" ("user_id","titulo","corpo","link") values ($1,$2,$3,$4)`,
  params: [userId, titulo, corpo, link],
});

/** Atribui a rota a um entregador de forma atômica: se outro chegou antes, falha (ninguém fica com a rota duplicada). */
async function atribuirOferta(ofertaId: string, entregadorId: string): Promise<{ empresa_id: string; titulo: string }> {
  const r = await query(
    `update "ofertas" set "entregador_id" = $2, "status" = 'accepted', "atribuida_em" = now(), "updated_at" = now()
      where "id"::text = $1 and "entregador_id" is null and "status" = 'open'
      returning "empresa_id", "titulo", "operacao_id", "rota_operacao_id", "quantidade_pacotes"`,
    [ofertaId, entregadorId],
  );
  const o = r[0];
  if (!o) throw new Error("Esta rota já foi atribuída a outro entregador.");
  const stmts: { text: string; params: unknown[] }[] = [
    { text: `update "candidaturas" set "status" = case when "entregador_id" = $2 then 'aprovada' else 'recusada' end, "decidida_em" = now() where "oferta_id" = $1 and "status" = 'pendente'`, params: [ofertaId, entregadorId] },
    { text: `insert into "entregas_pacotes" ("oferta_id","operacao_id","numero_pacote","status") select $1, $2, g, 'pending' from generate_series(1, $3::int) g
             where not exists (select 1 from "entregas_pacotes" where "oferta_id"::text = $4::text)`, params: [ofertaId, o.operacao_id ?? null, Number(o.quantidade_pacotes ?? 0), ofertaId] },
  ];
  if (o.rota_operacao_id && o.operacao_id)
    stmts.push({
      text: `insert into "alocacoes" ("operacao_id","rota_id","entregador_id","oferta_id","empresa_id","status")
             select $1,$2,$3,$4,$5,'allocated' where not exists (select 1 from "alocacoes" where "rota_id"::text = $6::text and "status" not in ('recusada','removida'))`,
      params: [o.operacao_id, o.rota_operacao_id, entregadorId, ofertaId, o.empresa_id, String(o.rota_operacao_id)],
    });
  await runTransaction(stmts);
  return { empresa_id: String(o.empresa_id), titulo: String(o.titulo ?? "") };
}

/** Entregador quer fazer uma rota aberta. Com aprovação ligada (padrão) vira candidatura; sem ela, a rota é dele na hora. */
async function candidatarOferta(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Não autenticado");
  const ofertaId = String(args._oferta_id ?? "");
  const rows = await query(
    `select o."id", o."empresa_id", o."titulo", o."status", o."entregador_id", coalesce(o."tipo",'normal') as tipo, coalesce(e."aprovar_candidatos", true) as aprovar,
            exists (select 1 from "ofertas_privadas_config" c where c."oferta_id"::text = o."id"::text and c."entregador_id"::text = $2) as convidado,
            exists (select 1 from "ofertas_recusas" rc where rc."oferta_id"::text = o."id"::text and rc."entregador_id"::text = $2 and rc."origem" <> 'sistema') as recusada,
            exists (select 1 from "vinculos_empresa" v where v."entregador_id"::text = $2 and v."empresa_id"::text <> o."empresa_id"::text) as de_outra_empresa,
            (coalesce(o."visibilidade", 'publica') = 'publica'
              or (o."visibilidade" = 'cla' and exists (select 1 from "cla_empresa" c where c."empresa_id"::text = o."empresa_id"::text and c."entregador_id"::text = $2))
              or (o."visibilidade" = 'equipe' and exists (select 1 from "equipe_empresa" q where q."empresa_id"::text = o."empresa_id"::text and q."user_id"::text = $2 and q."ativo" and q."entregador"))) as audiencia_ok
       from "ofertas" o left join "empresas" e on e."id" = o."empresa_id" where o."id"::text = $1`,
    [ofertaId, uid],
  );
  const o = rows[0] as any;
  if (!o) throw new Error("Oferta não encontrada");
  if (o.status !== "open" || o.entregador_id) throw new Error("Esta rota não está mais disponível.");
  if (o.de_outra_empresa) throw new Error("Você está vinculado a outra empresa e só pode aceitar as ofertas dela.");
  if (o.tipo === "private" && !o.convidado) throw new Error("Esta oferta é privada.");
  if (!o.audiencia_ok && !o.convidado) throw new Error("Esta vaga é restrita à equipe ou aos funcionários da empresa.");
  if (o.recusada) throw new Error("Você já recusou esta rota.");
  const me = await query(`select "nome_completo", "status", "suspended_at" from "entregadores" where "id" = $1`, [uid]);
  if (!me[0]) throw new Error("Complete o seu cadastro de entregador.");
  if (me[0].suspended_at || me[0].status === "suspenso") throw new Error("Seu cadastro está suspenso.");

  if (!o.aprovar) {
    const r = await atribuirOferta(ofertaId, uid);
    await runTransaction([notificar(r.empresa_id, "Rota aceita", `${me[0].nome_completo} aceitou ${r.titulo}`, "/rotas")]);
    return { data: { modo: "aceita" }, error: null, count: null };
  }
  const ja = await query(`select "status" from "candidaturas" where "oferta_id" = $1 and "entregador_id" = $2`, [ofertaId, uid]);
  if (ja[0]?.status === "recusada") throw new Error("A empresa já recusou a sua candidatura para esta rota.");
  if (ja[0]?.status === "pendente") return { data: { modo: "pendente" }, error: null, count: null };
  await runTransaction([
    {
      text: `insert into "candidaturas" ("oferta_id","entregador_id","empresa_id") values ($1,$2,$3)
             on conflict ("oferta_id","entregador_id") do update set "status" = 'pendente', "created_at" = now(), "decidida_em" = null`,
      params: [ofertaId, uid, String(o.empresa_id)],
    },
    notificar(String(o.empresa_id), "Novo candidato", `${me[0].nome_completo} quer fazer ${o.titulo ?? "uma rota"}. Aprove ou recuse.`, "/rotas"),
  ]);
  return { data: { modo: "pendente" }, error: null, count: null };
}

async function cancelarCandidatura(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Não autenticado");
  await query(`update "candidaturas" set "status" = 'cancelada', "decidida_em" = now() where "oferta_id" = $1 and "entregador_id" = $2 and "status" = 'pendente'`, [String(args._oferta_id ?? ""), uid]);
  return { data: { ok: true }, error: null, count: null };
}

/** A empresa decide quem faz a rota: aprova um candidato (os outros são recusados) ou recusa. */
async function decidirCandidatura(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  const id = String(args._candidatura_id ?? "");
  const rows = await query(
    `select c."id", c."oferta_id", c."entregador_id", c."status", c."empresa_id", o."titulo" from "candidaturas" c join "ofertas" o on o."id"::text = c."oferta_id"
      where c."id"::text = $1 and ($2::text is null or c."empresa_id" = $2)`,
    [id, uid],
  );
  const c = rows[0] as any;
  if (!c) throw new Error("Candidatura não encontrada");
  if (c.status !== "pendente") throw new Error("Esta candidatura já foi decidida.");
  if (args._aprovar === true) {
    await atribuirOferta(String(c.oferta_id), String(c.entregador_id));
    await runTransaction([notificar(String(c.entregador_id), "Rota aprovada ✅", `Você foi escolhido para ${c.titulo ?? "a rota"}. Abra Rotas para iniciar.`, "/rotas")]);
    return { data: { aprovada: true }, error: null, count: null };
  }
  await runTransaction([
    { text: `update "candidaturas" set "status" = 'recusada', "decidida_em" = now() where "id"::text = $1`, params: [id] },
    notificar(String(c.entregador_id), "Candidatura não aprovada", `A empresa escolheu outro entregador para ${c.titulo ?? "a rota"}.`, "/ofertas"),
  ]);
  return { data: { aprovada: false }, error: null, count: null };
}

/** Dono apaga o histórico (operações, rotas, ofertas, pacotes, ocorrências...) da própria empresa. Cadastros ficam. */
async function limparMeusDados(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa");
  if (args._confirmar !== "APAGAR") throw new Error("Confirmação inválida");
  const { limparEmpresa } = await import("./limpeza");
  const r = await limparEmpresa(uid);
  return { data: r, error: null, count: null };
}



/** Empresa solicita uma filial: fica pendente até o administrador aprovar, e o administrador é avisado. */
async function solicitarFilial(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa");
  const t = (v: unknown, max: number) => { const s = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max); return s || null; };
  const nome = t(args.nome, 80);
  if (!nome) throw new Error("Informe o nome da filial");
  const emp = await query(`select coalesce("nome_fantasia","razao_social") as nome from "empresas" where "id" = $1`, [uid]);
  if (!emp.length) throw new Error("Empresa não encontrada");
  const dup = await query(`select 1 from "filiais" where "empresa_id" = $1 and lower("nome") = lower($2) and ("pendente_aprovacao" or "ativa")`, [uid, nome]);
  if (dup.length) throw new Error("Já existe uma filial (ou solicitação) com este nome");
  await runTransaction([
    { text: `insert into "filiais" ("empresa_id","nome","cidade","estado","responsavel","whatsapp","ativa","pendente_aprovacao") values ($1,$2,$3,$4,$5,$6,false,true)`,
      params: [uid, nome, t(args.cidade, 60), t(args.estado, 2)?.toUpperCase() ?? null, t(args.responsavel, 80), t(args.whatsapp, 30)] },
    { text: `insert into "admin_notifications" ("type","title","body","link") values ('filial_solicitada',$1,$2,'/admin/cadastros')`, params: ["Filial aguardando aprovação", `${emp[0].nome} solicitou a filial ${nome}`] },
  ]);
  return { data: { ok: true }, error: null, count: null };
}

// ---------- grupo de empresas: cada unidade é uma empresa de verdade, ligada ao mesmo dono ----------
async function runGrupo(fn: string, dono: string, args: Record<string, unknown>): Promise<QueryResp> {
  await garantirTabelas();
  const meu = await query(`select "id", coalesce("nome_fantasia","razao_social") as nome, "grupo_dono_id" from "empresas" where "id" = $1`, [dono]);
  if (!meu[0]) throw new Error("Empresa não encontrada");
  if (meu[0].grupo_dono_id) throw new Error("Esta empresa faz parte de um grupo e não pode criar outras");
  const lista = async () => [
    { id: String(meu[0].id), nome: String(meu[0].nome), principal: true },
    ...(await query(`select "id", coalesce("nome_fantasia","razao_social") as nome from "empresas" where "grupo_dono_id" = $1 order by "created_at"`, [dono])).map((r: any) => ({ id: String(r.id), nome: String(r.nome), principal: false })),
  ];
  if (fn === "converter_filial") return await converterFilial(dono, args);
  if (fn === "meu_grupo") return { data: await lista(), error: null, count: null };
  if (fn === "criar_empresa_grupo") {
    const t = (v: unknown, max: number) => { const x = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max); return x || null; };
    const nome = t(args.nome, 80);
    if (!nome) throw new Error("Informe o nome da empresa");
    const dup = (await lista()).some((e) => e.nome.toLowerCase() === nome.toLowerCase());
    if (dup) throw new Error("Você já tem uma empresa com esse nome");
    const id = crypto.randomUUID();
    const email = `empresa-${id}@grupo.tuentrega.local`;
    const cnpj = t(args.cnpj, 18);
    if (cnpj) { const c = await query(`select 1 from "empresas" where "cnpj" = $1`, [cnpj]); if (c.length) throw new Error("Já existe uma empresa com esse CNPJ"); }
    await runTransaction([
      { text: `insert into "user" ("id","name","email","emailVerified","role") values ($1,$2,$3,true,'empresa')`, params: [id, nome, email] },
      { text: `insert into "empresas" ("id","razao_social","nome_fantasia","cnpj","cidade","estado","whatsapp","responsavel","grupo_dono_id","trial_ends_at","plano")
               select $1,$2,$2,$3,$4,$5,$6,"responsavel",$7,"trial_ends_at","plano" from "empresas" where "id" = $7`, params: [id, nome, cnpj, t(args.cidade, 60), t(args.estado, 2)?.toUpperCase() ?? null, t(args.whatsapp, 30), dono] },
      { text: `insert into "aprovacoes_cadastro" ("user_id","status","tipo","motivo","decidido_em") values ($1,'aprovado','empresa','criada pelo dono no grupo',now()) on conflict do nothing`, params: [id] },
    ]);
    return { data: { id, nome }, error: null, count: null };
  }
  // demonstrativo_grupo: caixa de cada empresa no período + o total do grupo
  const de = String(args._de ?? ""), ate = String(args._ate ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(de) || !/^\d{4}-\d{2}-\d{2}$/.test(ate)) throw new Error("Período inválido");
  const empresas = await lista();
  const ids = empresas.map((e) => e.id);
  const rows = await query(
    `select e."id",
       (coalesce((select sum("valor") from "financeiro_lancamentos" where "empresa_id" = e."id" and "tipo" = 'entrada' and "data_lancamento" between $2::date and $3::date), 0)
        + coalesce((select sum(coalesce("total_pacotes_sistema",0) * coalesce("valor_ml_por_pacote",0)) from "operacoes" where "empresa_id" = e."id" and "recebido_em" is not null and ("recebido_em" at time zone 'America/Sao_Paulo')::date between $2::date and $3::date), 0))::float as entradas,
       (coalesce((select sum("valor") from "financeiro_lancamentos" where "empresa_id" = e."id" and "tipo" = 'saida' and "data_lancamento" between $2::date and $3::date), 0)
        + coalesce((select sum("valor_total") from "pagamentos" where "empresa_id" = e."id" and ("data_pagamento" at time zone 'America/Sao_Paulo')::date between $2::date and $3::date), 0)
        + coalesce((select sum("valor") from "pagamentos_equipe" where "empresa_id" = e."id" and "data_pagamento" between $2::date and $3::date), 0))::float as saidas,
       coalesce((select sum(coalesce("total_pacotes_sistema",0) * coalesce("valor_ml_por_pacote",0)) from "operacoes" where "empresa_id" = e."id" and "recebido_em" is null), 0)::float as a_receber,
       coalesce((select sum("valor") from "ofertas" where "empresa_id" = e."id" and "status" in ('completed','closed') and coalesce("payment_status",'pending') = 'pending'), 0)::float as a_pagar
     from "empresas" e where e."id" = any($1::text[])`, [ids, de, ate]);
  const por = empresas.map((e) => {
    const r: any = rows.find((x: any) => String(x.id) === e.id) ?? {};
    const entradas = Number(r.entradas ?? 0), saidas = Number(r.saidas ?? 0);
    return { ...e, entradas, saidas, saldo: entradas - saidas, a_receber: Number(r.a_receber ?? 0), a_pagar: Number(r.a_pagar ?? 0) };
  });
  return { data: por, error: null, count: null };
}

// Converte uma filial do modelo antigo em empresa do grupo, levando junto todos os dados dela.
const TABELAS_FILIAL_DIRETAS = ["operacoes", "rotas_operacao", "ofertas", "alocacoes", "financeiro_lancamentos", "pagamentos", "pagamentos_equipe", "recorrencias", "sugestoes_valor", "antecipacoes", "agenda_previsoes", "zonas_empresa", "saidas_nex", "eventos_agenda", "dispatcher_team"];
const TABELAS_FILHAS: [string, string, string][] = [
  ["candidaturas", "oferta_id", "ofertas"], ["ofertas_recusas", "oferta_id", "ofertas"], ["entregas_ocorrencias", "oferta_id", "ofertas"], ["ofertas_privadas_config", "oferta_id", "ofertas"],
  ["fechamentos_gestor", "oferta_id", "ofertas"], ["entregas", "oferta_id", "ofertas"], ["dispatcher_commissions", "oferta_id", "ofertas"],
  ["dispatcher_alocacoes", "operacao_id", "operacoes"], ["auditoria_faixas", "operacao_id", "operacoes"],
  ["agenda_previsao_zonas", "previsao_id", "agenda_previsoes"], ["agenda_compromissos", "previsao_id", "agenda_previsoes"], ["agenda_zona_candidaturas", "previsao_id", "agenda_previsoes"],
];
async function converterFilial(dono: string, args: Record<string, unknown>): Promise<QueryResp> {
  const fid = String(args._filial_id ?? "");
  const f = await query(`select "id", "nome", "cidade", "estado", "whatsapp", "ativa", "pendente_aprovacao" from "filiais" where "id"::text = $1 and "empresa_id" = $2`, [fid, dono]);
  if (!f[0]) throw new Error("Filial não encontrada");
  if (f[0].pendente_aprovacao) throw new Error("Esta filial ainda está aguardando aprovação");
  const criada: any = await runGrupo("criar_empresa_grupo", dono, { nome: f[0].nome, cidade: f[0].cidade, estado: f[0].estado, whatsapp: f[0].whatsapp, cnpj: args.cnpj });
  const novo = String(criada.data.id);
  const stmts: { text: string; params: unknown[] }[] = [];
  for (const t of TABELAS_FILIAL_DIRETAS) stmts.push({ text: `update "${t}" set "empresa_id" = $1, "filial_id" = null where "empresa_id" = $2 and "filial_id"::text = $3`, params: [novo, dono, fid] });
  for (const [t, col, pai] of TABELAS_FILHAS) stmts.push({ text: `update "${t}" c set "empresa_id" = $1 where c."empresa_id" = $2 and exists (select 1 from "${pai}" p where p."id"::text = c."${col}"::text and p."empresa_id" = $1)`, params: [novo, dono] });
  stmts.push({ text: `update "recorrencias_puladas" c set "empresa_id" = $1 where c."empresa_id" = $2 and exists (select 1 from "recorrencias" p where p."id"::text = c."recorrencia_id"::text and p."empresa_id" = $1)`, params: [novo, dono] });
  stmts.push({ text: `insert into "config_pagamento" ("empresa_id","unidade","ciclo","antecipacao_ativa","antecipacao_percentual","limite_percentual","valor_minimo") select $1,'matriz',"ciclo","antecipacao_ativa","antecipacao_percentual","limite_percentual","valor_minimo" from "config_pagamento" where "empresa_id" = $2 and "unidade" = $3 on conflict do nothing`, params: [novo, dono, fid] });
  stmts.push({ text: `insert into "cla_empresa" ("empresa_id","entregador_id","origem") select distinct $1, o."entregador_id", 'vinculo' from "ofertas" o where o."empresa_id" = $1 and o."entregador_id" is not null on conflict do nothing`, params: [novo] });
  stmts.push({ text: `update "filiais" set "ativa" = false where "id"::text = $1`, params: [fid] });
  await runTransaction(stmts);
  const n = await query(`select (select count(*) from "ofertas" where "empresa_id" = $1)::int as ofertas, (select count(*) from "financeiro_lancamentos" where "empresa_id" = $1)::int as lanc`, [novo]);
  return { data: { id: novo, nome: f[0].nome, ...n[0] }, error: null, count: null };
}

/** Edita uma rota que ainda não saiu: troca o nome e/ou o parceiro (ou devolve ao mercado). */
async function editarRota(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa");
  const rotaId = String(args._rota_id ?? "");
  const rows = await query(
    `select r."id", r."nome", r."operacao_id", r."status", r."oferta_id", o."status" as ostatus, o."entregador_id" as oent
       from "rotas_operacao" r left join "ofertas" o on o."id"::text = r."oferta_id"::text
      where r."id"::text = $1 and r."empresa_id" = $2`, [rotaId, uid]);
  const r = rows[0] as any;
  if (!r) throw Object.assign(new Error("Rota não encontrada"), { code: "403" });
  if (r.status === "cancelada") throw new Error("Esta rota foi eliminada");
  if (["in_progress", "awaiting_return", "completed"].includes(String(r.ostatus ?? ""))) throw new Error("A rota já saiu para entrega e não pode mais ser editada");
  const stmts: { text: string; params: unknown[] }[] = [];
  const nome = args._nome == null ? null : String(args._nome).replace(/\s+/g, " ").trim().slice(0, 80);
  if (nome && nome !== r.nome) {
    stmts.push({ text: `update "rotas_operacao" set "nome" = $2, "updated_at" = now() where "id"::text = $1`, params: [rotaId, nome] });
    if (r.oferta_id) stmts.push({ text: `update "ofertas" set "titulo" = replace("titulo", $2, $3), "updated_at" = now() where "id"::text = $1`, params: [String(r.oferta_id), String(r.nome), nome] });
  }
  if ("_entregador_id" in args) {
    const novo = args._entregador_id == null || String(args._entregador_id) === "" ? null : String(args._entregador_id);
    if (novo) {
      const e = await query(`select 1 from "entregadores" where "id" = $1 and "status" = 'ativo'`, [novo]);
      if (!e.length) throw new Error("Parceiro não encontrado ou inativo");
      const outra = await query(
        `select 1 where exists (select 1 from "vinculos_empresa" where "entregador_id" = $1 and "empresa_id" <> $2)
            or exists (select 1 from "entregadores_gerenciados" where "entregador_id" = $1 and "empresa_id" <> $2)`, [novo, uid]);
      if (outra.length) throw new Error("Este parceiro é exclusivo de outra empresa");
    }
    const velho = r.oent ? String(r.oent) : null;
    if (novo !== velho || (novo && !velho)) {
      stmts.push({ text: `update "alocacoes" set "status" = 'removida' where "rota_id"::text = $1 and "status" not in ('recusada','removida')`, params: [rotaId] });
      if (novo) {
        stmts.push({ text: `insert into "alocacoes" ("operacao_id","rota_id","entregador_id","oferta_id","empresa_id","status") values ($1::uuid,$2::uuid,$3,$4::uuid,$5,'allocated')`,
          params: [String(r.operacao_id), rotaId, novo, r.oferta_id ? String(r.oferta_id) : null, uid] });
        if (r.oferta_id) {
          stmts.push({ text: `update "ofertas" set "entregador_id" = $2, "status" = 'accepted', "atribuida_em" = now(), "updated_at" = now() where "id"::text = $1 and "status" in ('open','accepted')`, params: [String(r.oferta_id), novo] });
          stmts.push({ text: `update "candidaturas" set "status" = 'recusada', "decidida_em" = now() where "oferta_id"::text = $1 and "status" = 'pendente'`, params: [String(r.oferta_id)] });
        }
        stmts.push({ text: `insert into "user_notifications" ("user_id","titulo","corpo","link") values ($1,'Nova rota para você',$2,'/rotas')`, params: [novo, `A empresa atribuiu a rota ${nome ?? r.nome} a você.`] });
      } else if (r.oferta_id) {
        stmts.push({ text: `update "ofertas" set "entregador_id" = null, "status" = 'open', "atribuida_em" = null, "updated_at" = now() where "id"::text = $1 and "status" in ('open','accepted')`, params: [String(r.oferta_id)] });
      }
      if (velho && velho !== novo)
        stmts.push({ text: `insert into "user_notifications" ("user_id","titulo","corpo","link") values ($1,'Rota removida',$2,'/rotas')`, params: [velho, `A rota ${nome ?? r.nome} foi passada para outro parceiro.`] });
    }
  }
  if (stmts.length) await runTransaction(stmts);
  return { data: { ok: true, alterado: stmts.length > 0 }, error: null, count: null };
}

/** Limpa só o histórico de rotas (operações, rotas, ofertas e pacotes). Mantém pagamentos, financeiro, parceiros e equipe. */
async function limparHistoricoRotas(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Informe a empresa");
  const simular = args._simular === true;
  if (!simular && args._confirmar !== "LIMPAR") throw new Error("Confirmação inválida");
  const { limparHistoricoRotas: limpar } = await import("./limpeza");
  const r = await limpar(uid, { ate: args._ate === "tudo" ? "tudo" : "antes_de_hoje", incluirNaoPagas: args._incluir_nao_pagas === true, simular });
  return { data: r, error: null, count: null };
}

/** Zona de uma previsão: atribui de forma atômica a um entregador (e registra o compromisso na agenda). */
async function atribuirZona(zonaId: string, entregadorId: string): Promise<{ empresa_id: string; nome: string }> {
  const r = await query(
    `update "agenda_previsao_zonas" set "entregador_id" = $2, "status" = 'atribuida' where "id"::text = $1 and "entregador_id" is null returning "empresa_id", "nome", "previsao_id", "pacotes_estimados"`,
    [zonaId, entregadorId],
  );
  const z = r[0];
  if (!z) throw new Error("Esta zona já foi atribuída a outro entregador.");
  await runTransaction([
    { text: `update "agenda_zona_candidaturas" set "status" = case when "entregador_id" = $2 then 'aprovada' else 'recusada' end, "decidida_em" = now() where "zona_id" = $1 and "status" = 'pendente'`, params: [zonaId, entregadorId] },
    {
      text: `insert into "agenda_compromissos" ("previsao_id","empresa_id","entregador_id","pacotes_comprometidos","status") select $1::uuid, $2, $3, $4::int, 'confirmado'
             where not exists (select 1 from "agenda_compromissos" where "previsao_id"::text = $5::text and "entregador_id" = $3)`,
      params: [z.previsao_id, z.empresa_id, entregadorId, Number(z.pacotes_estimados ?? 0), String(z.previsao_id)],
    },
  ]);
  return { empresa_id: String(z.empresa_id), nome: String(z.nome) };
}

/** Entregador se postula a uma zona da previsão; a empresa decide (ou, com aprovação desligada, o primeiro leva). */
async function postularZona(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Não autenticado");
  const zonaId = String(args._zona_id ?? "");
  const rows = await query(
    `select z."id", z."empresa_id", z."nome", z."entregador_id", z."previsao_id", pv."status" as pstatus, pv."data_prevista" >= current_date as futura,
            coalesce(e."aprovar_candidatos", true) as aprovar,
            exists (select 1 from "vinculos_empresa" v where v."entregador_id"::text = $2 and v."empresa_id"::text <> z."empresa_id"::text) as de_outra,
            (coalesce(pv."visibilidade", 'publica') = 'publica'
              or (pv."visibilidade" = 'cla' and exists (select 1 from "cla_empresa" c where c."empresa_id"::text = pv."empresa_id"::text and c."entregador_id"::text = $2))
              or (pv."visibilidade" = 'equipe' and exists (select 1 from "equipe_empresa" q where q."empresa_id"::text = pv."empresa_id"::text and q."user_id"::text = $2 and q."ativo" and q."entregador"))) as audiencia_ok
       from "agenda_previsao_zonas" z join "agenda_previsoes" pv on pv."id"::text = z."previsao_id"::text left join "empresas" e on e."id" = z."empresa_id"
      where z."id"::text = $1`, [zonaId, uid]);
  const z = rows[0] as any;
  if (!z) throw new Error("Zona não encontrada");
  if (z.pstatus !== "aberta" || !z.futura) throw new Error("Esta previsão não está mais aberta.");
  if (z.entregador_id) throw new Error("Esta zona já tem entregador.");
  if (z.de_outra) throw new Error("Você está vinculado a outra empresa e só pode se postular às zonas dela.");
  if (!z.audiencia_ok) throw new Error("Esta previsão é restrita à equipe ou aos funcionários da empresa.");
  const me = await query(`select "nome_completo", "status", "suspended_at" from "entregadores" where "id" = $1`, [uid]);
  if (!me[0]) throw new Error("Complete o seu cadastro de entregador.");
  if (me[0].suspended_at || me[0].status === "suspenso") throw new Error("Seu cadastro está suspenso.");
  const ja = await query(`select "status" from "agenda_zona_candidaturas" where "zona_id" = $1 and "entregador_id" = $2`, [zonaId, uid]);
  if (ja[0]?.status === "recusada") throw new Error("A empresa já recusou a sua postulação para esta zona.");
  if (!z.aprovar) {
    await runTransaction([{
      text: `insert into "agenda_zona_candidaturas" ("zona_id","previsao_id","entregador_id","empresa_id") values ($1,$2,$3,$4) on conflict ("zona_id","entregador_id") do update set "status" = 'pendente'`,
      params: [zonaId, String(z.previsao_id), uid, String(z.empresa_id)],
    }]);
    const r = await atribuirZona(zonaId, uid);
    await runTransaction([notificar(r.empresa_id, "Zona preenchida", `${me[0].nome_completo} ficou com a zona ${r.nome}`, "/agenda")]);
    return { data: { modo: "aceita" }, error: null, count: null };
  }
  if (ja[0]?.status === "pendente") return { data: { modo: "pendente" }, error: null, count: null };
  await runTransaction([
    {
      text: `insert into "agenda_zona_candidaturas" ("zona_id","previsao_id","entregador_id","empresa_id") values ($1,$2,$3,$4)
             on conflict ("zona_id","entregador_id") do update set "status" = 'pendente', "created_at" = now(), "decidida_em" = null`,
      params: [zonaId, String(z.previsao_id), uid, String(z.empresa_id)],
    },
    notificar(String(z.empresa_id), "Novo interessado em zona", `${me[0].nome_completo} quer a zona ${z.nome}. Aprove ou recuse.`, "/agenda"),
  ]);
  return { data: { modo: "pendente" }, error: null, count: null };
}

async function cancelarPostulacaoZona(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  if (!uid) throw new Error("Não autenticado");
  await query(`update "agenda_zona_candidaturas" set "status" = 'cancelada', "decidida_em" = now() where "zona_id" = $1 and "entregador_id" = $2 and "status" = 'pendente'`, [String(args._zona_id ?? ""), uid]);
  return { data: { ok: true }, error: null, count: null };
}

async function decidirZona(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  const id = String(args._candidatura_id ?? "");
  const rows = await query(
    `select c."id", c."zona_id", c."entregador_id", c."status", z."nome" from "agenda_zona_candidaturas" c join "agenda_previsao_zonas" z on z."id"::text = c."zona_id"
      where c."id"::text = $1 and ($2::text is null or c."empresa_id" = $2)`, [id, uid]);
  const c = rows[0] as any;
  if (!c) throw new Error("Postulação não encontrada");
  if (c.status !== "pendente") throw new Error("Esta postulação já foi decidida.");
  if (args._aprovar === true) {
    await atribuirZona(String(c.zona_id), String(c.entregador_id));
    await runTransaction([notificar(String(c.entregador_id), "Zona aprovada ✅", `Você ficou com a zona ${c.nome}.`, "/agenda")]);
    return { data: { aprovada: true }, error: null, count: null };
  }
  await runTransaction([
    { text: `update "agenda_zona_candidaturas" set "status" = 'recusada', "decidida_em" = now() where "id"::text = $1`, params: [id] },
    notificar(String(c.entregador_id), "Postulação não aprovada", `A empresa escolheu outra pessoa para a zona ${c.nome}.`, "/agenda"),
  ]);
  return { data: { aprovada: false }, error: null, count: null };
}

/** Conferência final: ajusta a quantidade de pacotes de uma rota (o galpão não mandou, veio avariado...). Mantém o valor por pacote. */
async function ajustarPacotesRota(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  const rotaId = String(args._rota_id ?? "");
  const qtd = Math.floor(Number(args._quantidade));
  if (!Number.isFinite(qtd) || qtd < 0 || qtd > 100000) throw new Error("Quantidade inválida");
  const motivo = args._motivo == null || String(args._motivo).trim() === "" ? null : String(args._motivo).trim().slice(0, 200);
  const rows = await query(
    `select r."id", r."operacao_id", r."status", r."quantidade_pacotes" as q, r."quantidade_paradas" as p, r."valor_total" as vt, r."pacotes_sistema" as ps,
            r."oferta_id", o."status" as ostatus
       from "rotas_operacao" r left join "ofertas" o on o."id"::text = r."oferta_id"::text
      where r."id"::text = $1 and ($2::text is null or r."empresa_id" = $2)`, [rotaId, uid]);
  const r = rows[0] as any;
  if (!r) throw new Error("Rota não encontrada");
  if (r.status === "cancelada") throw new Error("Esta rota foi eliminada");
  if (["in_progress", "awaiting_return", "completed"].includes(String(r.ostatus ?? ""))) throw new Error("A rota já está em andamento ou concluída e não pode mais ser ajustada");
  const q0 = Number(r.q), vt0 = Number(r.vt);
  const vpp = q0 > 0 ? vt0 / q0 : 0;
  const vt1 = Math.round(vpp * qtd * 100) / 100;
  const paradas = q0 > 0 ? Math.round((Number(r.p) * qtd) / q0) : Number(r.p);
  const stmts: { text: string; params: unknown[] }[] = [
    { text: `update "rotas_operacao" set "pacotes_sistema" = coalesce("pacotes_sistema", $2), "quantidade_pacotes" = $3, "quantidade_paradas" = $4, "valor_total" = $5,
                  "ajuste_motivo" = $6, "conferida" = $7, "updated_at" = now() where "id"::text = $1`,
      params: [rotaId, q0, qtd, paradas, vt1, motivo, args._conferida !== false] },
  ];
  if (r.oferta_id) {
    stmts.push({ text: `update "ofertas" set "quantidade_pacotes" = $2, "quantidade_paradas" = $3, "valor" = $4, "updated_at" = now() where "id"::text = $1`, params: [String(r.oferta_id), qtd, paradas, vt1] });
    const have = await query(`select count(*)::int as n from "entregas_pacotes" where "oferta_id"::text = $1 and "status" <> 'cancelado'`, [String(r.oferta_id)]);
    const n = Number(have[0]?.n ?? 0);
    if (qtd < n)
      stmts.push({ text: `delete from "entregas_pacotes" where "id" in (select "id" from "entregas_pacotes" where "oferta_id"::text = $1 and "status" = 'pending' order by "numero_pacote" desc limit $2)`, params: [String(r.oferta_id), n - qtd] });
    else if (qtd > n)
      stmts.push({ text: `insert into "entregas_pacotes" ("oferta_id","operacao_id","numero_pacote","status") select $1, $2, g, 'pending' from generate_series($3::int, $4::int) g`, params: [String(r.oferta_id), String(r.operacao_id), n + 1, qtd] });
  }
  stmts.push({
    text: `update "operacoes" o set "total_pacotes_contados" = s.c, "pacotes_faltando" = greatest(0, o."total_pacotes_sistema" - s.c), "pacotes_a_mais" = greatest(0, s.c - o."total_pacotes_sistema")
             from (select coalesce(sum("quantidade_pacotes"), 0)::int as c from "rotas_operacao" where "operacao_id"::text = $1 and "status" <> 'cancelada') s where o."id"::text = $1`,
    params: [String(r.operacao_id)],
  });
  await runTransaction(stmts);
  return { data: { quantidade: qtd, valor_total: vt1 }, error: null, count: null };
}

/** Publica de uma vez todas as rotas da operação que ainda não têm oferta (uma única transação). */
async function publicarRotas(uid: string | null, args: Record<string, unknown>): Promise<QueryResp> {
  const opId = String(args._operacao_id ?? "");
  const ops = await query(
    `select * from "operacoes" where "id"::text = $1 and ($2::text is null or "empresa_id" = $2)`, [opId, uid]);
  const op = ops[0] as any;
  if (!op) throw new Error("Operação não encontrada");
  const only = Array.isArray(args._rota_ids) ? (args._rota_ids as unknown[]).map(String) : null;
  const visibilidade = ["publica", "cla", "equipe"].includes(String(args._visibilidade)) ? String(args._visibilidade) : "publica";
  const rotas = await query(
    `select r.*, a."entregador_id" as dono from "rotas_operacao" r
       left join lateral (select "entregador_id" from "alocacoes" x where x."rota_id"::text = r."id"::text and x."status" not in ('recusada','removida') limit 1) a on true
      where r."operacao_id"::text = $1 and r."oferta_id" is null and r."status" <> 'cancelada'
        and ($2::text[] is null or r."id"::text = any($2::text[]))`, [opId, only]);
  if (!rotas.length) return { data: { publicadas: 0 }, error: null, count: null };
  const stmts: { text: string; params: unknown[] }[] = [];
  const dataOp = op.data_operacao instanceof Date ? op.data_operacao.toISOString().slice(0, 10) : String(op.data_operacao).slice(0, 10);
  const dataFmt = dataOp.split("-").reverse().join("/");
  for (const r of rotas as any[]) {
    const qtd = Number(r.quantidade_pacotes || 0);
    const vp = qtd > 0 && Number(r.valor_total) > 0 ? Number(r.valor_total) / qtd : Number(op.valor_por_pacote || 0);
    const id = crypto.randomUUID();
    const dono = r.dono ? String(r.dono) : null;
    stmts.push({
      text: `insert into "ofertas" ("id","empresa_id","titulo","descricao","quantidade_pacotes","quantidade_paradas","valor","valor_por_pacote","status","entregador_id","atribuida_em","tipo_entrega","operacao_id","rota_operacao_id","data_trabalho","visibilidade")
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'package_delivery',$12,$13,$14,$15)`,
      params: [id, op.empresa_id, `${op.origem || "Operação"} · ${r.nome} - ${dataFmt}`, op.observacoes || null, qtd, Number(r.quantidade_paradas || 0),
        Number(r.valor_total || qtd * vp), vp, dono ? "accepted" : "open", dono, dono ? new Date().toISOString() : null, opId, String(r.id), dataOp, visibilidade],
    });
    if (qtd > 0)
      stmts.push({
        text: `insert into "entregas_pacotes" ("oferta_id","operacao_id","numero_pacote","status") select $1, $2, g, 'pending' from generate_series(1, $3::int) g`,
        params: [id, opId, qtd],
      });
    stmts.push({ text: `update "rotas_operacao" set "oferta_id" = $1, "status" = 'open' where "id"::text = $2`, params: [id, String(r.id)] });
    if (dono) stmts.push({ text: `update "alocacoes" set "oferta_id" = $1 where "rota_id"::text = $2 and "oferta_id" is null`, params: [id, String(r.id)] });
  }
  stmts.push({ text: `update "operacoes" set "status" = 'published' where "id"::text = $1`, params: [opId] });
  await runTransaction(stmts);
  return { data: { publicadas: rotas.length }, error: null, count: null };
}

async function runRpc(req: QueryReq, uid: string | null, autor?: string): Promise<QueryResp> {
  const { fn, args } = req.rpc!;
  if (fn === "publicar_rotas") return await publicarRotas(uid, args);
  if (fn === "ajustar_pacotes_rota") return await ajustarPacotesRota(uid, args);
  if (fn === "cadastrar_membro_equipe") return await cadastrarMembroEquipe(uid, args);
  if (fn === "limpar_meus_dados") return await limparMeusDados(uid, args);
  if (fn === "limpar_historico_rotas") return await limparHistoricoRotas(uid, args);
  if (fn === "editar_rota") return await editarRota(uid, args);
  if (fn === "solicitar_filial") return await solicitarFilial(uid, args);
  if (fn === "gerar_recorrencias") { if (!uid) throw new Error("Informe a empresa"); const { gerarRecorrencias } = await import("./recorrencias"); return { data: { criados: await gerarRecorrencias(uid) }, error: null, count: null }; }
  if (fn === "entregas_do_membro") { if (!uid) throw new Error("Informe a empresa"); const { entregasDoMembro } = await import("./recorrencias"); return { data: await entregasDoMembro(uid, String(args._membro_id ?? ""), String(args._mes ?? "")), error: null, count: null }; }
  if (fn === "candidatar_oferta") return await candidatarOferta(uid, args);
  if (fn === "postular_zona") return await postularZona(uid, args);
  if (fn === "cancelar_postulacao_zona") return await cancelarPostulacaoZona(uid, args);
  if (fn === "decidir_zona") return await decidirZona(uid, args);
  if (fn === "cancelar_candidatura") return await cancelarCandidatura(uid, args);
  if (fn === "decidir_candidatura") return await decidirCandidatura(uid, args);
  if (fn === "definir_membro_entregador") return await definirMembroEntregador(uid, args);
  if (fn === "fechar_rota_gestor") return await fecharRotaGestor(uid, args);
  if (fn === "finalizar_rota") return await finalizarRota(uid, args);
  if (fn === "receber_devolucao") return await receberDevolucao(uid, args);
  if (fn === "cadastrar_entregador_gerenciado") return await cadastrarEntregadorGerenciado(uid, args);
  if (fn === "salvar_ordem_rota") return await salvarOrdemRota(uid, args);
  if (fn === "sugerir_valor") return await sugerirValor(uid, autor ?? null, args);
  if (fn === "decidir_sugestao_valor") return await decidirSugestaoValor(uid, args);
  if (fn === "remover_parceiro") return await removerParceiro(uid, args);
  if (fn === "remover_membro_equipe") return await removerMembroEquipe(uid, args);
  if (fn === "atualizar_email_convite") return await atualizarEmailConvite(uid, args);
  if (fn === "mover_pacotes") return await moverPacotes(uid, args);
  if (fn === "eliminar_rota") return await eliminarRota(uid, args);
  if (fn === "recusar_rota") {
    if (!uid) throw Object.assign(new Error("Não autenticado"), { code: "401" });
    return await recusarRota(uid, args);
  }
  if (fn === "saldo_antecipacao" || fn === "simular_antecipacao" || fn === "solicitar_antecipacao") {
    if (!uid) throw Object.assign(new Error("Não autenticado"), { code: "401" });
    return await runAntecipacao(fn, uid, args);
  }
  if (fn === "apply_reliability_event") {
    const id = String(args._entregador_id);
    const pontos = Number(args._pontos ?? 0);
    const evento = String(args._evento ?? "");
    const desc = args._descricao == null ? null : String(args._descricao);
    const rows = await query(
      `insert into "confiabilidade_score" ("entregador_id","score","nivel","updated_at")
       values ($1, greatest(0, least(100, 100 + $2::int)), 'gold', now())
       on conflict ("entregador_id") do update
         set "score" = greatest(0, least(100, "confiabilidade_score"."score" + $2::int)), "updated_at" = now()
       returning "score"`,
      [id, pontos],
    );
    const score = Number(rows[0]?.score ?? 100);
    const nivel = score >= 80 ? "gold" : score >= 50 ? "silver" : "bronze";
    await query(`update "confiabilidade_score" set "nivel" = $2 where "entregador_id" = $1`, [id, nivel]);
    await query(
      `insert into "confiabilidade_historico" ("entregador_id","tipo","delta","motivo") values ($1,$2,$3,$4)`,
      [id, evento, pontos, desc],
    );
    return { data: score, error: null, count: null };
  }
  throw new Error(`Função não disponível: ${fn}`);
}

export async function executeQuery(req: QueryReq, ctx: EngineCtx): Promise<QueryResp> {
  try {
    if (!ctx.internal && !ctx.userId) throw Object.assign(new Error("Não autenticado"), { code: "401" });
    await garantirTabelas();
    const params: unknown[] = [];
    const scope = makeScope(ctx, params);

    if (req.op === "rpc") {
      if (scope) {
        const fn = req.rpc?.fn;
        if (scope.equipe && fn && OPERADOR_RPC_NEGADAS.has(fn) && (scope.operador || fn !== "decidir_sugestao_valor")) forbidden("Somente o dono da empresa pode fazer isso");
        if (fn === "apply_reliability_event") {
          const a = req.rpc?.args ?? {};
          const pontos = Number(a._pontos ?? 0);
          if (String(a._entregador_id) !== scope.uid || !(pontos >= -30 && pontos <= 10)) forbidden();
        } else if (fn === "recusar_rota" || fn === "postular_zona" || fn === "cancelar_postulacao_zona" || fn === "candidatar_oferta" || fn === "cancelar_candidatura" || fn === "saldo_antecipacao" || fn === "simular_antecipacao" || fn === "solicitar_antecipacao") {
          if (scope.role === "empresa") forbidden();
        } else if (fn === "meu_grupo" || fn === "criar_empresa_grupo" || fn === "demonstrativo_grupo" || fn === "converter_filial") {
          if (scope.role !== "empresa" || scope.equipe) forbidden("Somente o dono da empresa pode fazer isso");
          return await runGrupo(fn, scope.dono ?? scope.uid, (req.rpc?.args ?? {}) as Record<string, unknown>);
        } else if (fn === "salvar_ordem_rota") {
          if (scope.role !== "empresa" && scope.role !== "entregador") forbidden();
        } else if (fn === "mover_pacotes" || fn === "publicar_rotas" || fn === "ajustar_pacotes_rota" || fn === "fechar_rota_gestor" || fn === "cadastrar_membro_equipe" || fn === "decidir_zona" || fn === "decidir_candidatura" || fn === "limpar_meus_dados" || fn === "limpar_historico_rotas" || fn === "editar_rota" || fn === "solicitar_filial" || fn === "gerar_recorrencias" || fn === "entregas_do_membro" || fn === "definir_membro_entregador" || fn === "eliminar_rota" || fn === "receber_devolucao" || fn === "cadastrar_entregador_gerenciado" || fn === "sugerir_valor" || fn === "decidir_sugestao_valor" || fn === "remover_parceiro" || fn === "remover_membro_equipe" || fn === "atualizar_email_convite") {
          if (scope.role !== "empresa") forbidden();
        } else if (fn !== "finalizar_rota") forbidden();
      }
      if (scope) await exigirUnidadesRpc(scope, (req.rpc?.args ?? {}) as Record<string, unknown>, req.rpc?.fn);
      return await runRpc(req, scope?.uid ?? null, scope?.autor);
    }

    if (req.table === "ofertas" && req.op === "select") await expirarAtribuicoes();

    const info = tableInfo(req.table);
    const T = q(req.table);
    const pol = POLICIES[req.table];

    if (req.op === "select") {
      const alias = "t0";
      const g = readGuard(req.table, alias, scope);
      if (g.deny) {
        return { data: req.head || req.single ? null : [], error: null, count: req.count ? 0 : null };
      }
      const extra: string[] = [];
      const list = buildCols(req.table, alias, req.columns ?? "*", extra, scope);
      const where = [...buildWhere(req.filters, alias, params, req.table, scope), ...extra];
      if (g.sql) where.push(g.sql);
      const whereSql = where.length ? ` where ${where.join(" and ")}` : "";

      let count: number | null = null;
      if (req.count) {
        const cp: unknown[] = [];
        const cs = makeScope(ctx, cp);
        const cg = readGuard(req.table, alias, cs);
        const cw = buildWhere(req.filters, alias, cp, req.table, cs);
        if (cg.sql) cw.push(cg.sql);
        const rows = await query(
          `select count(*)::int as c from ${T} ${q(alias)}${cw.length ? ` where ${cw.join(" and ")}` : ""}`,
          cp,
        );
        count = Number(rows[0]?.c ?? 0);
      }
      if (req.head) return { data: null, error: null, count };

      const orderSql = req.order.length
        ? ` order by ${req.order.map((o) => `${colRef(req.table, alias, o.col, scope)} ${o.asc ? "asc" : "desc"}`).join(", ")}`
        : "";
      let limit = req.limit;
      if (req.single && limit == null) limit = 2;
      const limSql = (limit != null ? ` limit ${Math.max(0, Math.floor(limit))}` : "") +
        (req.offset ? ` offset ${Math.max(0, Math.floor(req.offset))}` : "");
      const rows = await query(
        `select to_jsonb(r) as r from (select ${list} from ${T} ${q(alias)}${whereSql}${orderSql}${limSql}) r`,
        params,
      );
      const data = rows.map((x) => fixTs(x.r));
      if (req.single === "single") {
        if (data.length !== 1)
          return {
            data: null,
            error: { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" },
            count,
          };
        return { data: data[0], error: null, count };
      }
      if (req.single === "maybe") {
        if (data.length > 1)
          return { data: null, error: { message: "multiple rows returned", code: "PGRST116" }, count };
        return { data: data[0] ?? null, error: null, count };
      }
      return { data, error: null, count };
    }

    // ----- escritas -----
    if (scope?.equipe) {
      if (OPERADOR_SEM_ESCRITA.has(req.table) || req.op === "delete") forbidden("Somente o dono da empresa pode fazer isso");
      if (scope.operador && OPERADOR_NEGADAS.has(req.table)) forbidden("Somente o dono ou o supervisor podem fazer isso");
      if (scope.unidades && SO_DONO_OU_TODAS.has(req.table)) forbidden("Somente o dono ou quem tem todas as unidades pode fazer isso");
    }
    let vpOperador = 0;
    if (scope?.operador && ["operacoes", "rotas_operacao", "ofertas", "agenda_previsoes"].includes(req.table) && (req.op === "insert" || req.op === "upsert")) {
      const e = await query(`select "tms_valor_padrao_pacote" as v from "empresas" where "id" = $1`, [scope.uid]);
      vpOperador = Number(e[0]?.v ?? 0) || 0;
    }
    const forced = scope ? ruleFor(pol?.force, scope.role) : undefined;
    const allowedCols = scope ? ruleFor(pol?.updateCols, scope.role) : undefined;

    function updPred(): string | null {
      if (!scope) return null;
      const r = ruleFor(pol?.update, scope.role);
      if (r === undefined || r === false) return forbidden();
      const base = r === true ? null : r(req.table, scope.P, scope.uid);
      const un = unidadeSql(req.table, req.table, scope);
      return [base, un].filter(Boolean).map((s) => `(${s})`).join(" and ") || null;
    }

    let stmt: string;
    if (req.op === "insert" || req.op === "upsert") {
      const rows = ((Array.isArray(req.values) ? req.values : [req.values]) as Record<string, unknown>[]).map((r) => ({ ...r }));
      if (!rows.length || !rows[0]) return { data: req.returning ? [] : null, error: null, count: null };
      if (scope?.operador && vpOperador >= 0 && ["operacoes", "rotas_operacao", "ofertas", "agenda_previsoes"].includes(req.table)) {
        for (const r of rows) preencheFinanceiro(req.table, r, vpOperador);
      }
      if (scope) {
        const ins = ruleFor(pol?.insert, scope.role);
        if (ins === undefined || ins === false) forbidden();
        for (const r of rows) {
          if (forced) for (const c of Object.keys(forced)) if (r[c] === undefined || r[c] === null) r[c] = scope.uid;
          await exigirUnidadeLinha(req.table, r, scope);
          if (typeof ins === "function") {
            const err = await ins(r, scope.uid, query);
            if (err) forbidden(err);
          }
        }
      }
      const cols = [...new Set(rows.flatMap((r) => Object.keys(r).filter((k) => r[k] !== undefined)))];
      cols.forEach(q);
      if (!cols.length) throw new Error("Nenhum valor para inserir");
      const valuesSql = rows
        .map(
          (r) =>
            `(${cols
              .map((c) => (r[c] === undefined ? "default" : `$${params.push(encode(r[c], info.cols.get(c)))}`))
              .join(", ")})`,
        )
        .join(", ");
      stmt = `insert into ${T} (${cols.map(q).join(", ")}) values ${valuesSql}`;
      if (req.op === "upsert") {
        const conflict = req.onConflict ? req.onConflict.split(",").map((x) => x.trim()) : info.pk;
        if (req.table === "config_pagamento" && !conflict.includes("unidade")) conflict.push("unidade"); // chave agora é (empresa, unidade)
        if (!conflict.length) throw new Error("upsert sem chave de conflito");
        let upd = cols.filter((c) => !conflict.includes(c));
        let pred: string | null = null;
        let canUpdate = true;
        if (scope) {
          const r = ruleFor(pol?.update, scope.role);
          if (r === undefined || r === false) canUpdate = false;
          else {
            if (typeof r === "function") pred = r(req.table, scope.P, scope.uid);
            if (allowedCols) upd = upd.filter((c) => allowedCols.includes(c));
            if (forced) upd = upd.filter((c) => !(c in forced));
          }
        }
        stmt += ` on conflict (${conflict.map(q).join(", ")}) ` +
          (req.ignoreDuplicates || !upd.length || !canUpdate
            ? "do nothing"
            : `do update set ${upd.map((c) => `${q(c)} = excluded.${q(c)}`).join(", ")}${pred ? ` where ${pred}` : ""}`);
      }
    } else if (req.op === "update") {
      const vals = (req.values ?? {}) as Record<string, unknown>;
      const keys = Object.keys(vals).filter((k) => vals[k] !== undefined && !(scope?.operador && mascarado(req.table, k)));
      if (!keys.length) {
        if (scope?.operador) return { data: null, error: null, count: null };
        throw new Error("Nenhum valor para atualizar");
      }
      const pred = updPred();
      if (scope) {
        if (allowedCols) for (const k of keys) if (!allowedCols.includes(k)) forbidden(`Coluna não permitida: ${k}`);
        if (forced) for (const c of Object.keys(forced)) if (vals[c] !== undefined && String(vals[c]) !== scope.uid) forbidden(`Coluna protegida: ${c}`);
        const chk = ruleFor(pol?.updateCheck, scope.role);
        const err = chk?.(vals, scope.uid);
        if (err) forbidden(err);
      }
      const sets = keys.map((k) => `${q(k)} = $${params.push(encode(vals[k], info.cols.get(k)))}`);
      const where = buildWhere(req.filters, req.table, params, req.table, scope);
      if (!where.length) throw new Error("update sem filtro não é permitido");
      if (pred) where.push(pred);
      stmt = `update ${T} set ${sets.join(", ")} where ${where.join(" and ")}`;
    } else if (req.op === "delete") {
      let pred: string | null = null;
      if (scope) {
        const r = ruleFor(pol?.delete, scope.role);
        if (r === undefined || r === false) forbidden();
        if (typeof r === "function") pred = r(req.table, scope.P, scope.uid);
        const un = unidadeSql(req.table, req.table, scope);
        if (un) pred = pred ? `(${pred}) and (${un})` : un;
      }
      const where = buildWhere(req.filters, req.table, params, req.table, scope);
      if (!where.length) throw new Error("delete sem filtro não é permitido");
      if (pred) where.push(pred);
      stmt = `delete from ${T} where ${where.join(" and ")}`;
    } else {
      throw new Error(`Operação inválida: ${req.op}`);
    }

    if (!req.returning) {
      await query(stmt, params);
      return { data: null, error: null, count: null };
    }
    const rows = await query(`with m as (${stmt} returning *) select to_jsonb(m) as r from m`, params);
    const data = rows.map((x) => (scope?.operador ? removeMascaradas(req.table, fixTs(x.r)) : fixTs(x.r)));
    if (req.single === "single" || req.single === "maybe") return { data: data[0] ?? null, error: null, count: null };
    return { data, error: null, count: null };
  } catch (e: any) {
    const msg = e?.message ?? String(e);
    console.error("[db] erro:", msg, req.table, req.op);
    // erros do banco (código SQLSTATE) não devem expor nomes de tabelas, colunas ou restrições ao navegador
    if (typeof e?.code === "string" && /^[0-9A-Z]{5}$/.test(e.code)) {
      const amigavel: Record<string, string> = {
        "23505": "Registro duplicado (duplicate key): esse item já existe.",
        "23502": "Falta preencher um campo obrigatório.",
        "23503": "Este registro depende de outro que não existe.",
        "22P02": "Valor em formato inválido.",
        "22001": "Texto longo demais para o campo.",
      };
      return { data: null, error: { message: amigavel[e.code] ?? "Não foi possível concluir a operação.", code: e.code }, count: null };
    }
    return { data: null, error: { message: msg, code: e?.code }, count: null };
  }
}

export async function runSetupSql(sqlText: string): Promise<{ ok: number; failed: { stmt: string; error: string }[] }> {
  const parts = sqlText.split(/^-- @@\s*$/m).map((s) => s.trim()).filter(Boolean);
  let ok = 0;
  const failed: { stmt: string; error: string }[] = [];
  for (const stmt of parts) {
    try {
      await query(stmt);
      ok++;
    } catch (e: any) {
      failed.push({ stmt: stmt.slice(0, 160), error: e?.message ?? String(e) });
    }
  }
  return { ok, failed };
}

export async function runSetupBatch(sqlText: string, offset: number, limit: number) {
  const parts = sqlText.split(/^-- @@\s*$/m).map((x) => x.trim()).filter(Boolean);
  const slice = parts.slice(offset, offset + limit);
  const failed: { stmt: string; error: string }[] = [];
  if (slice.length) {
    let done = false;
    if (!queryImpl) {
      try {
        await (sqlClient() as any).transaction((t: any) => slice.map((x) => t.query(x)));
        done = true;
      } catch {
        /* cai para execução individual para achar o comando com erro */
      }
    }
    if (!done) {
      for (const stmt of slice) {
        try {
          await query(stmt);
        } catch (e: any) {
          failed.push({ stmt: stmt.slice(0, 160), error: e?.message ?? String(e) });
        }
      }
    }
  }
  const nextOffset = offset + limit;
  return { total: parts.length, offset, processed: slice.length, next: nextOffset < parts.length ? nextOffset : null, failed };
}

export async function runTransaction(stmts: { text: string; params: unknown[] }[]) {
  if (queryImpl) {
    await queryImpl("begin", []);
    try {
      for (const st of stmts) await queryImpl(st.text, st.params);
      await queryImpl("commit", []);
    } catch (e) {
      await queryImpl("rollback", []);
      throw e;
    }
    return;
  }
  await (sqlClient() as any).transaction((t: any) => stmts.map((st) => t.query(st.text, st.params)));
}

const VEICULOS = ["walker", "biker", "motoboy", "carro", "caminhao", "moto_eletrica"];
const PIX_TIPOS = ["cpf", "cnpj", "email", "telefone", "aleatoria"];
const EMPRESA_FIELDS = ["razao_social", "cnpj", "nome_fantasia", "segmento", "cep", "rua", "numero", "complemento", "bairro", "cidade", "estado", "whatsapp", "responsavel"];
const ENTREGADOR_FIELDS = ["nome_completo", "cpf", "cnpj", "whatsapp", "tipo_veiculo", "marca_veiculo", "modelo_veiculo", "placa", "pix_tipo", "pix_chave", "banco", "data_nascimento", "cep", "rua", "numero", "complemento", "bairro", "cidade", "estado"];

function clean(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const t = String(v).trim();
  return t === "" ? null : t;
}

function insertStmt(table: string, obj: Record<string, unknown>, onConflictNothing = false) {
  const cols = Object.keys(obj);
  const text = `insert into ${q(table)} (${cols.map(q).join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})${onConflictNothing ? " on conflict do nothing" : ""}`;
  return { text, params: cols.map((c) => obj[c]) };
}

export async function registerProfile(
  user: { id: string; name: string; role: string | null },
  role: string,
  data: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  if (role !== "empresa" && role !== "entregador") return { ok: false, status: 400, message: "Perfil inválido" };
  if (user.role && user.role !== "entregador") return { ok: false, status: 409, message: "Perfil já cadastrado" };
  const exists = await query(
    `select 1 from "empresas" where "id" = $1 union all select 1 from "entregadores" where "id" = $1 limit 1`,
    [user.id],
  );
  if (exists.length) return { ok: false, status: 409, message: "Perfil já cadastrado" };

  const stmts: { text: string; params: unknown[] }[] = [
    { text: `update "user" set "role" = $1, "updatedAt" = now() where "id" = $2`, params: [role, user.id] },
    insertStmt("profiles", { id: user.id, full_name: clean(data.responsavel) ?? clean(data.nome_completo) ?? user.name, phone: clean(data.whatsapp), company_name: clean(data.razao_social) }, true),
    { text: `insert into "user_roles" ("user_id","role") values ($1, $2::app_role) on conflict do nothing`, params: [user.id, role] },
  ];

  if (role === "empresa") {
    const row: Record<string, unknown> = { id: user.id };
    for (const f of EMPRESA_FIELDS) row[f] = clean(data[f]);
    row.razao_social = row.razao_social ?? user.name;
    row.trial_ends_at = new Date(Date.now() + 14 * 86400000).toISOString(); // "14 dias grátis" prometidos no cadastro
    stmts.push(insertStmt("empresas", row));
  } else {
    const row: Record<string, unknown> = { id: user.id };
    for (const f of ENTREGADOR_FIELDS) row[f] = clean(data[f]);
    row.nome_completo = row.nome_completo ?? user.name;
    if (!VEICULOS.includes(String(row.tipo_veiculo))) row.tipo_veiculo = null;
    if (!PIX_TIPOS.includes(String(row.pix_tipo))) row.pix_tipo = null;
    if (Array.isArray(data.turnos)) row.turnos = data.turnos.map(String);
    if (Array.isArray(data.plataformas)) row.plataformas = data.plataformas.map(String);
    stmts.push(insertStmt("entregadores", row));
  }

  // cadastro novo entra como pendente: a TuEntrega aprova manualmente
  await garantirTabelas();
  stmts.push(
    { text: `insert into "aprovacoes_cadastro" ("user_id","status","tipo") values ($1,'pendente',$2) on conflict ("user_id") do nothing`, params: [user.id, role] },
    { text: `insert into "admin_notifications" ("type","title","body","link") values ('novo_cadastro',$1,$2,'/admin/cadastros')`, params: ["Novo cadastro aguardando aprovação", `${user.name} (${role === "empresa" ? "empresa" : "entregador"})`] },
  );
  try {
    await runTransaction(stmts);
  } catch (e: any) {
    const m = String(e?.message ?? e);
    if (/cnpj/i.test(m) && /unique|duplicate/i.test(m)) return { ok: false, status: 409, message: "Este CNPJ já está cadastrado" };
    if (/cpf/i.test(m) && /unique|duplicate/i.test(m)) return { ok: false, status: 409, message: "Este CPF já está cadastrado" };
    console.error("[register] erro:", m);
    return { ok: false, status: 500, message: "Não foi possível concluir o cadastro" };
  }
  return { ok: true };
}

export { query as rawQuery };


/** Limite de uso guardado no banco (vale para todas as instâncias do servidor). Devolve true se passou do limite. */
export async function limiteExcedido(chave: string, max: number, janelaSeg: number): Promise<boolean> {
  await garantirTabelas();
  const janela = Math.floor(Date.now() / 1000 / janelaSeg);
  const r = await query(
    `insert into "limites_uso" ("chave","janela","n") values ($1,$2,1) on conflict ("chave","janela") do update set "n" = "limites_uso"."n" + 1 returning "n"`,
    [chave.slice(0, 200), janela],
  );
  if (Math.random() < 0.02) await query(`delete from "limites_uso" where "janela" < $1`, [janela - 2]).catch(() => {});
  return Number(r[0]?.n ?? 1) > max;
}

const tentativasConvite = new Map<string, { n: number; ate: number }>();

/** Entregador pré-cadastrado pela empresa cria a própria senha e assume a conta (histórico preservado). */
export async function resgatarConvite(email: string, codigo: string, senha: string): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  const em = email.trim().toLowerCase();
  const t = tentativasConvite.get(em);
  if (t && t.ate > Date.now() && t.n >= 5) return { ok: false, status: 429, message: "Muitas tentativas. Aguarde alguns minutos." };
  if (senha.length < 6) return { ok: false, status: 400, message: "A senha precisa ter pelo menos 6 caracteres." };
  await garantirTabelas();
  let rows = await query(
    `select u."id", g."empresa_id", g."codigo_convite", 'entregador' as tipo from "user" u join "entregadores_gerenciados" g on g."entregador_id" = u."id"
     where lower(u."email") = $1`, [em]);
  if (!rows.length)
    rows = await query(
      `select u."id", g."empresa_id", g."codigo_convite", 'equipe' as tipo from "user" u join "equipe_empresa" g on g."user_id" = u."id"
       where lower(u."email") = $1 and g."ativo"`, [em]);
  const r = rows[0] as any;
  const cod = codigo.trim().toUpperCase();
  if (!r || !r.codigo_convite || r.codigo_convite !== cod) {
    tentativasConvite.set(em, { n: (t && t.ate > Date.now() ? t.n : 0) + 1, ate: Date.now() + 10 * 60_000 });
    return { ok: false, status: 400, message: "E-mail ou código de convite inválido." };
  }
  const { auth } = await import("@/lib/auth");
  const ctx: any = await auth.$context;
  const hash = await ctx.password.hash(senha);
  await ctx.internalAdapter.linkAccount({ userId: r.id, providerId: "credential", accountId: r.id, password: hash });
  await runTransaction(
    r.tipo === "equipe"
      ? [
          { text: `update "equipe_empresa" set "codigo_convite" = null where "user_id" = $1`, params: [r.id] },
          { text: `update "user" set "emailVerified" = true where "id" = $1`, params: [r.id] },
        ]
      : [
          { text: `delete from "entregadores_gerenciados" where "entregador_id" = $1`, params: [r.id] },
          { text: `insert into "dispatchers" ("entregador_id","empresa_id","valor_por_pacote","status") values ($1,$2,0,'ativo') on conflict do nothing`, params: [r.id, r.empresa_id] },
          { text: `update "user" set "emailVerified" = true where "id" = $1`, params: [r.id] },
        ],
  );
  if (r.tipo !== "equipe") await criarVinculo(String(r.id), String(r.empresa_id));
  tentativasConvite.delete(em);
  return { ok: true };
}


/** Funcionário ativo → id da empresa onde trabalha (ou null), e se ele também atua como entregador. */
export async function empresaDoOperador(userId: string): Promise<{ empresaId: string; nome: string | null; entregador: boolean; cargo: string; todasUnidades: boolean; unidades: string[] } | null> {
  await garantirTabelas();
  const r = await query(`select "empresa_id", "nome", "entregador", "cargo", "todas_unidades", "unidades" from "equipe_empresa" where "user_id" = $1 and "ativo"`, [userId]);
  return r[0] ? { empresaId: String(r[0].empresa_id), nome: r[0].nome ?? null, entregador: !!r[0].entregador, cargo: r[0].cargo === "supervisor" ? "supervisor" : "funcionario", todasUnidades: r[0].todas_unidades !== false, unidades: (r[0].unidades ?? []).map(String) } : null;
}

/** Empresa em que o dono está atuando: a dele ou uma empresa criada por ele (grupo). Qualquer outro id volta para a própria. */
export async function empresaAtuante(userId: string, alvo?: string | null): Promise<string> {
  if (!alvo || alvo === userId) return userId;
  await garantirTabelas();
  const r = await query(`select 1 from "empresas" where "id" = $1 and "grupo_dono_id" = $2`, [alvo, userId]);
  return r.length ? alvo : userId;
}

/** Contexto de acesso da sessão. Funcionário com perfil de entregador pode pedir o modo "entregador" (acesso só aos próprios dados). */
export async function contextoDaSessao(user: { id: string; role?: string | null } | null | undefined, modo?: string | null, empresaAlvo?: string | null): Promise<EngineCtx> {
  if (!user) return { userId: null, role: null };
  if (user.role !== "operador" && user.role !== "admin") {
    const st = await statusAprovacao(user.id);
    if (st !== "aprovado") return { userId: user.id, role: st === "recusado" ? "recusado" : "pendente" };
  }
  if (user.role !== "operador") {
    if (user.role === "empresa" && empresaAlvo && empresaAlvo !== user.id) {
      const alvo = await empresaAtuante(user.id, empresaAlvo);
      if (alvo !== user.id) return { userId: alvo, role: "empresa", autor: user.id, dono: user.id };
    }
    return { userId: user.id, role: user.role ?? null };
  }
  const emp = await empresaDoOperador(user.id);
  if (!emp) return { userId: user.id, role: "operador" };
  if (modo === "entregador" && emp.entregador) return { userId: user.id, role: "entregador" };
  const restrito = !emp.todasUnidades;
  // financeiro por unidade: supervisor limitado vê e lança só o dinheiro das unidades dele
  return { userId: emp.empresaId, role: "empresa", operador: emp.cargo !== "supervisor", equipe: true, autor: user.id, unidades: restrito ? emp.unidades : null };
}


// ---------- aprovação manual de cadastros (feita pelo admin da plataforma) ----------
const cacheAprov = new Map<string, { status: string; ate: number }>();

export type StatusAprovacao = "aprovado" | "pendente" | "recusado";

/** Sem registro = pendente (cadastro novo ainda sem aprovação). Quem já usava o sistema foi aprovado na migração. */
export async function statusAprovacao(userId: string): Promise<StatusAprovacao> {
  const c = cacheAprov.get(userId);
  if (c && c.ate > Date.now()) return c.status as StatusAprovacao;
  await garantirTabelas();
  const r = await query(`select "status" from "aprovacoes_cadastro" where "user_id" = $1`, [userId]);
  const st = (r[0]?.status ?? "pendente") as StatusAprovacao;
  cacheAprov.set(userId, { status: st, ate: Date.now() + 15_000 });
  return st;
}

export async function motivoAprovacao(userId: string): Promise<string | null> {
  const r = await query(`select "motivo" from "aprovacoes_cadastro" where "user_id" = $1`, [userId]);
  return r[0]?.motivo ?? null;
}

export async function decidirCadastro(adminId: string, userId: string, aprovar: boolean, motivo?: string | null): Promise<void> {
  await garantirTabelas();
  const u = await query(`select u."id", u."name", e."id" as emp, en."id" as ent from "user" u left join "empresas" e on e."id" = u."id" left join "entregadores" en on en."id" = u."id" where u."id" = $1`, [userId]);
  if (!u[0]) throw new Error("Usuário não encontrado");
  const tipo = u[0].emp ? "empresa" : u[0].ent ? "entregador" : "outro";
  const status = aprovar ? "aprovado" : "recusado";
  const mot = motivo && String(motivo).trim() ? String(motivo).trim().slice(0, 300) : null;
  await runTransaction([
    {
      text: `insert into "aprovacoes_cadastro" ("user_id","status","tipo","motivo","decidido_por","decidido_em") values ($1,$2,$3,$4,$5,now())
             on conflict ("user_id") do update set "status" = excluded."status", "motivo" = excluded."motivo", "decidido_por" = excluded."decidido_por", "decidido_em" = now()`,
      params: [userId, status, tipo, mot, adminId],
    },
    { text: `insert into "user_notifications" ("user_id","titulo","corpo","link") values ($1,$2,$3,'/dashboard')`, params: [userId, aprovar ? "Cadastro aprovado ✅" : "Cadastro não aprovado", aprovar ? "Seu cadastro foi aprovado. Já pode usar o TuEntrega." : (mot ?? "Fale com a TuEntrega para saber mais.")] },
    { text: `insert into "admin_logs" ("admin_id","action","target") values ($1,$2,$3)`, params: [adminId, aprovar ? "cadastro_aprovado" : "cadastro_recusado", userId] },
  ]);
  cacheAprov.delete(userId);
}

export async function listarCadastros(): Promise<any[]> {
  await garantirTabelas();
  return await query(
    `select u."id", u."name", u."email", u."createdAt" as criado_em, coalesce(a."status", 'pendente') as status, coalesce(a."tipo", case when e."id" is not null then 'empresa' when en."id" is not null then 'entregador' else 'incompleto' end) as tipo,
            a."motivo", coalesce(e."nome_fantasia", e."razao_social") as empresa, e."cnpj", e."whatsapp" as empresa_whatsapp,
            en."cpf", en."tipo_veiculo", en."whatsapp" as ent_whatsapp, v."empresa_nome" as vinculado_a,
            exists (select 1 from "entregadores_gerenciados" g where g."entregador_id" = u."id") as pre_cadastrado
       from "user" u left join "aprovacoes_cadastro" a on a."user_id" = u."id" left join "empresas" e on e."id" = u."id"
       left join "entregadores" en on en."id" = u."id" left join "vinculos_empresa" v on v."entregador_id" = u."id"
      where u."role" not in ('admin','operador')
      order by case coalesce(a."status",'pendente') when 'pendente' then 0 when 'recusado' then 1 else 2 end, u."createdAt" desc limit 300`,
  );
}
