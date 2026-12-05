import { createFileRoute, Navigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { format, startOfMonth, endOfMonth, subMonths, startOfDay, endOfDay, eachDayOfInterval } from "date-fns";
import { ptBR } from "date-fns/locale";
import {
  TrendingUp, TrendingDown, Wallet, Plus, Pencil, Trash2, Upload, Loader2,
  CalendarIcon, FileText, ArrowDownCircle, ArrowUpCircle, Download, AlertTriangle,
} from "lucide-react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, Legend } from "recharts";
import { exportToExcel } from "@/lib/export";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { PageHeader } from "@/components/PageHeader";
import { FinanceiroStats } from "@/components/summaries/FinanceiroStats";
import { SeletorUnidade } from "@/components/SeletorUnidade";
import { DemonstrativoGrupo } from "@/components/GrupoEmpresas";
import { naUnidade, useUnidade } from "@/lib/unidade";
import { useFiliaisAtivas } from "@/components/UnidadesMembro";

import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/financeiro")({
  component: FinanceiroPage,
});

type Tipo = "entrada" | "saida";

type Lancamento = {
  id: string;
  empresa_id: string;
  tipo: Tipo;
  categoria: string;
  descricao: string | null;
  valor: number;
  data_lancamento: string;
  comprovante_url: string | null;
  entregador_id: string | null;
  created_at: string;
  recorrencia_id?: string | null;
  filial_id?: string | null;
};

const CAT_PAGAMENTO_ENTREGADOR = "Pagamento a entregadores";
const CAT_RECEBIMENTO = "Recebimento da origem";
const CAT_FUNCIONARIOS = "Pagamento a funcionários";

/** Linha do extrato: lançamento manual ou lançamento automático (pagamento feito / recebimento marcado). */
type Linha = Lancamento & { auto?: boolean };

const CATEGORIAS: Record<Tipo, string[]> = {
  entrada: [CAT_RECEBIMENTO, "Receita de cliente", "Adiantamento", "Outros recebimentos"],
  saida: [
    CAT_PAGAMENTO_ENTREGADOR,
    "Pagamento a funcionários",
    "Combustível", "Aluguel", "Salário", "Fornecedor",
    "Manutenção", "Impostos", "Marketing", "Outros",
  ],
};

const brl = (n: number) =>
  Number(n || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

type Periodo = "este_mes" | "mes_passado" | "ultimos_3" | "personalizado";

function periodRange(p: Periodo, custom?: { from?: Date; to?: Date }) {
  const now = new Date();
  if (p === "este_mes") return { from: startOfMonth(now), to: endOfMonth(now) };
  if (p === "mes_passado") {
    const d = subMonths(now, 1);
    return { from: startOfMonth(d), to: endOfMonth(d) };
  }
  if (p === "ultimos_3") return { from: startOfMonth(subMonths(now, 2)), to: endOfMonth(now) };
  return {
    from: custom?.from ? startOfDay(custom.from) : startOfMonth(now),
    to: custom?.to ? startOfDay(custom.to) : endOfMonth(now),
  };
}

function FinanceiroPage() {
  const { role, loading, user, isOperador } = useAuth();
  if (isOperador) return <div className="p-6 text-muted-foreground">Esta área é restrita ao dono da empresa.</div>;

  if (loading) {
    return (
      <div className="p-6 flex items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (role !== "empresa") return <Navigate to="/dashboard" />;
  if (!user) return null;

  return <FinanceiroEmpresa empresaId={user.id} />;
}

/** Quanto a origem (Mercado Livre, Shopee…) ainda vai pagar à empresa pelas operações do período; ao receber, entra sozinho nas entradas. */
function ReceberDaOrigem({ empresaId, range, unidade }: { empresaId: string; range: { from: Date; to: Date }; unidade: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [valores, setValores] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const key = ["financeiro-previsto", empresaId, range.from.toISOString(), range.to.toISOString()];
  const { data: todasOps = [] } = useQuery({
    queryKey: key,
    queryFn: async () => {
      const { data } = await (supabase as any).from("operacoes")
        .select("id, data_operacao, origem, total_pacotes_sistema, valor_ml_por_pacote, filial_id")
        .eq("empresa_id", empresaId).is("recebido_em", null)
        .gte("data_operacao", format(range.from, "yyyy-MM-dd")).lte("data_operacao", format(range.to, "yyyy-MM-dd"))
        .order("data_operacao", { ascending: false });
      return (data ?? []) as { id: string; data_operacao: string; origem: string | null; total_pacotes_sistema: number; valor_ml_por_pacote: number; filial_id: string | null }[];
    },
  });
  const ops = todasOps.filter((o) => naUnidade(unidade, o.filial_id));
  const vp = (o: { id: string; valor_ml_por_pacote: number }) => Number(String(valores[o.id] ?? o.valor_ml_por_pacote).replace(",", ".")) || 0;
  const previsto = ops.reduce((s, o) => s + o.total_pacotes_sistema * Number(o.valor_ml_por_pacote || 0), 0);

  async function receber(o: (typeof ops)[number]) {
    setBusy(o.id);
    const { error } = await (supabase as any).from("operacoes").update({ valor_ml_por_pacote: vp(o), recebido_em: new Date().toISOString() }).eq("id", o.id);
    setBusy(null);
    if (error) return toast.error(error.message);
    toast.success("Recebimento registrado. Já entrou nas entradas.");
    qc.invalidateQueries({ queryKey: ["financeiro-previsto", empresaId] });
    qc.invalidateQueries({ queryKey: ["financeiro-recebimentos", empresaId] });
  }

  return (
    <>
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div>
            <p className="text-xs font-medium text-muted-foreground">A receber da origem (previsto)</p>
            <p className="text-2xl font-bold tabular-nums text-primary">{brl(previsto)}</p>
            <p className="text-xs text-muted-foreground">{ops.length} operaç{ops.length === 1 ? "ão" : "ões"} do período ainda sem recebimento marcado</p>
          </div>
          <Button variant="outline" disabled={ops.length === 0} onClick={() => setOpen(true)}>Marcar recebido…</Button>
        </CardContent>
      </Card>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Marcar recebido</DialogTitle>
            <DialogDescription>Confira o valor por pacote que a origem pagou e toque em Receber. O valor entra nas entradas do Financeiro.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {ops.map((o) => (
              <div key={o.id} className="rounded-lg border p-3 text-sm">
                <div className="flex items-center justify-between">
                  <span className="font-medium">{o.origem ?? "Origem"} · {format(new Date(o.data_operacao + "T00:00"), "dd/MM/yyyy")}</span>
                  <span className="text-xs text-muted-foreground">{o.total_pacotes_sistema} pacotes</span>
                </div>
                <div className="mt-2 flex items-end gap-2">
                  <div className="w-28">
                    <Label className="text-xs">R$ por pacote</Label>
                    <Input inputMode="decimal" value={valores[o.id] ?? String(o.valor_ml_por_pacote).replace(".", ",")} onChange={(e) => setValores((v) => ({ ...v, [o.id]: e.target.value }))} />
                  </div>
                  <div className="flex-1 text-right font-semibold tabular-nums">{brl(o.total_pacotes_sistema * vp(o))}</div>
                  <Button size="sm" disabled={busy === o.id} onClick={() => receber(o)}>{busy === o.id ? <Loader2 className="h-4 w-4 animate-spin" /> : "Receber"}</Button>
                </div>
              </div>
            ))}
          </div>
          <DialogFooter><Button variant="outline" onClick={() => setOpen(false)}>Fechar</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Despesas e receitas fixas que se repetem sozinhas todo mês. */
function RecorrenciasCard({ empresaId, unidade, filiais }: { empresaId: string; unidade: string; filiais: { id: string; nome: string }[] }) {
  const qc = useQueryClient();
  const { data: todasRegras = [] } = useQuery({
    queryKey: ["financeiro-recorrencias", empresaId],
    queryFn: async () => {
      const sb = supabase as any;
      // gera na hora o que já venceu, para a tela refletir o dia de hoje
      const g = await sb.rpc("gerar_recorrencias", {});
      if ((g.data?.criados ?? 0) > 0) qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith("financeiro") && q.queryKey[0] !== "financeiro-recorrencias" });
      const { data } = await sb.from("recorrencias").select("*").eq("empresa_id", empresaId).order("created_at", { ascending: false });
      const rs = (data ?? []) as any[];
      const ids = Array.from(new Set(rs.map((r) => r.membro_id).filter(Boolean)));
      const nomes = new Map<string, string>();
      if (ids.length) { const { data: eq } = await sb.from("equipe_empresa").select("user_id, nome").in("user_id", ids); (eq ?? []).forEach((e: any) => nomes.set(e.user_id, e.nome)); }
      return rs.map((r) => ({ ...r, nome: nomes.get(r.membro_id) }));
    },
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["financeiro-recorrencias", empresaId] });
  async function alternar(r: any) {
    const { error } = await (supabase as any).from("recorrencias").update({ ativa: !r.ativa }).eq("id", r.id);
    if (error) return toast.error(error.message);
    toast.success(r.ativa ? "Pausada: não lança mais até você retomar." : "Retomada."); refresh();
  }
  async function excluir(r: any) {
    if (!confirm("Excluir esta recorrência? O que já foi lançado continua no extrato.")) return;
    const { error } = await (supabase as any).from("recorrencias").delete().eq("id", r.id);
    if (error) return toast.error(error.message);
    toast.success("Recorrência excluída."); refresh();
  }
  const regras = todasRegras.filter((r: any) => naUnidade(unidade, r.filial_id));
  if (regras.length === 0) return null;
  const nomeUnidade = (r: any) => (r.filial_id ? filiais.find((f) => f.id === r.filial_id)?.nome ?? "Filial" : "Matriz");
  const rotulo = (r: any) => r.alvo === "salario" ? `Salário — ${r.nome ?? "funcionário"}` : r.alvo === "entregas" ? `Pagamento por entregas — ${r.nome ?? "funcionário"}` : (r.descricao || r.categoria);
  const detalhe = (r: any) => (r.alvo === "entregas" ? `todo dia ${r.dia}, as entregas do mês anterior` : `${brl(Number(r.valor))} · todo dia ${r.dia}`) + (filiais.length > 0 ? ` · ${nomeUnidade(r)}` : "");
  return (
    <Card>
      <CardContent className="space-y-2 p-4">
        <div className="text-sm font-semibold">Lançamentos recorrentes</div>
        <ul className="divide-y">
          {regras.map((r: any) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <div className="min-w-0">
                <div className="flex items-center gap-2"><span className="truncate font-medium">{rotulo(r)}</span>{!r.ativa && <Badge variant="outline">pausada</Badge>}<Badge variant="secondary" className="text-[10px]">{r.tipo === "entrada" ? "entrada" : "saída"}</Badge></div>
                <div className="text-xs text-muted-foreground">{detalhe(r)}</div>
              </div>
              <div className="flex gap-1">
                <Button size="sm" variant="outline" onClick={() => alternar(r)}>{r.ativa ? "Pausar" : "Retomar"}</Button>
                <Button size="icon" variant="ghost" aria-label="Excluir recorrência" onClick={() => excluir(r)}><Trash2 className="h-4 w-4 text-red-600" /></Button>
              </div>
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">Cada mês, no dia marcado, o valor entra sozinho no extrato como lançamento automático.</p>
      </CardContent>
    </Card>
  );
}

/** Entradas, saídas e saldo de cada unidade; a soma das linhas é o total da empresa. */
function PorFilial({ linhas, filiais, permitidas }: { linhas: Linha[]; filiais: { id: string; nome: string }[]; permitidas: string[] | null }) {
  const vistos = new Set(linhas.map((l) => l.filial_id ?? "matriz"));
  const unidades = [{ id: "matriz", nome: "Matriz" }, ...filiais].filter((u) => !permitidas || permitidas.includes(u.id));
  const por = unidades.map((u) => {
    const ls = linhas.filter((l) => (l.filial_id ?? "matriz") === u.id);
    const e = ls.filter((l) => l.tipo === "entrada").reduce((s, l) => s + Number(l.valor), 0);
    const s = ls.filter((l) => l.tipo === "saida").reduce((x, l) => x + Number(l.valor), 0);
    return { ...u, e, s, saldo: e - s };
  }).filter((u) => unidades.length <= 1 || u.e !== 0 || u.s !== 0 || u.id === "matriz");
  const tot = por.reduce((a, u) => ({ e: a.e + u.e, s: a.s + u.s }), { e: 0, s: 0 });
  if (filiais.length === 0) return null;
  function baixar() {
    const rows: (string | number)[][] = [];
    for (const u of por) {
      rows.push([u.nome, "TOTAL", u.e, u.s, u.e - u.s]);
      const cats = new Map<string, { e: number; s: number }>();
      for (const l of linhas.filter((x) => (x.filial_id ?? "matriz") === u.id)) {
        const c = cats.get((l as any).categoria ?? "outros") ?? { e: 0, s: 0 };
        if (l.tipo === "entrada") c.e += Number(l.valor); else c.s += Number(l.valor);
        cats.set((l as any).categoria ?? "outros", c);
      }
      for (const [k, c] of cats) rows.push([u.nome, k, c.e, c.s, c.e - c.s]);
    }
    rows.push([permitidas ? "Total das minhas unidades" : "Total da empresa", "TOTAL", tot.e, tot.s, tot.e - tot.s]);
    exportToExcel("demonstrativo-por-unidade", ["Unidade", "Categoria", "Entradas", "Saídas", "Saldo"], rows);
  }
  return (
    <Card>
      <CardContent className="space-y-2 p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm font-semibold">Demonstrativo por unidade <span className="text-xs font-normal text-muted-foreground">(período e filtros escolhidos)</span></div>
          <Button size="sm" variant="outline" onClick={baixar}>Baixar Excel</Button>
        </div>
        <div className="divide-y text-sm">
          {por.map((u) => (
            <div key={u.id} className="grid grid-cols-[1fr_auto] gap-x-3 py-2 sm:grid-cols-[1fr_repeat(3,auto)]">
              <div className="font-medium">{u.nome}</div>
              <div className="text-right font-semibold tabular-nums sm:order-4">{brl(u.saldo)}</div>
              <div className="col-span-2 flex gap-4 text-xs text-muted-foreground sm:col-span-1 sm:contents">
                <span className="text-green-700 sm:text-right">entrou {brl(u.e)}</span>
                <span className="text-red-700 sm:text-right">saiu {brl(u.s)}</span>
              </div>
            </div>
          ))}
          <div className="grid grid-cols-[1fr_auto] gap-x-3 py-2 font-bold sm:grid-cols-[1fr_repeat(3,auto)]">
            <div>{permitidas ? "Total das minhas unidades" : "Total da empresa"}</div>
            <div className="text-right tabular-nums sm:order-4">{brl(tot.e - tot.s)}</div>
            <div className="col-span-2 flex gap-4 text-xs sm:col-span-1 sm:contents"><span className="text-green-700 sm:text-right">entrou {brl(tot.e)}</span><span className="text-red-700 sm:text-right">saiu {brl(tot.s)}</span></div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function FinanceiroEmpresa({ empresaId }: { empresaId: string }) {
  const qc = useQueryClient();
  const [periodo, setPeriodo] = useState<Periodo>("este_mes");
  const [custom, setCustom] = useState<{ from?: Date; to?: Date }>({});
  const [tipoFilter, setTipoFilter] = useState<"todos" | Tipo>("todos");
  const [catFilter, setCatFilter] = useState<string>("todas");
  const [dayFilter, setDayFilter] = useState<string | null>(null); // yyyy-MM-dd
  const unidade = useUnidade();
  const { unidades: unidadesPermitidas } = useAuth();
  const filiais = useFiliaisAtivas(empresaId);

  const [openDialog, setOpenDialog] = useState(false);
  const [editing, setEditing] = useState<Lancamento | null>(null);
  const [toDelete, setToDelete] = useState<Lancamento | null>(null);
  const [showPjList, setShowPjList] = useState(false);

  const range = useMemo(() => periodRange(periodo, custom), [periodo, custom]);

  const { data: lancamentos = [], isLoading } = useQuery({
    queryKey: ["financeiro", empresaId, range.from.toISOString(), range.to.toISOString(), tipoFilter, catFilter],
    queryFn: async () => {
      let q = supabase
        .from("financeiro_lancamentos")
        .select("*")
        .eq("empresa_id", empresaId)
        .gte("data_lancamento", format(range.from, "yyyy-MM-dd"))
        .lte("data_lancamento", format(range.to, "yyyy-MM-dd"))
        .order("data_lancamento", { ascending: false })
        .order("created_at", { ascending: false });
      if (tipoFilter !== "todos") q = q.eq("tipo", tipoFilter);
      if (catFilter !== "todas") q = q.eq("categoria", catFilter);
      const { data, error } = await q;
      if (error) throw error;
      return (data ?? []) as Lancamento[];
    },
  });


  // Pagamentos feitos aos entregadores entram sozinhos como saída (com adicional/bônus, se houver)
  const { data: pagamentosLinhas = [] } = useQuery({
    queryKey: ["financeiro-pagamentos", empresaId, range.from.toISOString(), range.to.toISOString()],
    queryFn: async () => {
      const sb = supabase as any;
      const { data } = await sb.from("pagamentos")
        .select("id, entregador_id, valor_total, adicional, adicional_motivo, data_pagamento, ofertas_ids, filial_id")
        .eq("empresa_id", empresaId)
        .gte("data_pagamento", startOfDay(range.from).toISOString())
        .lte("data_pagamento", endOfDay(range.to).toISOString());
      const pg = (data ?? []) as any[];
      const ids = Array.from(new Set(pg.map((p) => p.entregador_id).filter(Boolean)));
      const nomes = new Map<string, string>();
      if (ids.length) {
        const { data: ents } = await sb.from("entregadores").select("id, nome_completo").in("id", ids);
        (ents ?? []).forEach((e: any) => nomes.set(e.id, e.nome_completo));
      }
      return pg.map((p): Linha => {
        const n = (p.ofertas_ids ?? []).length;
        const adic = Number(p.adicional || 0);
        return {
          id: `pg:${p.id}`, empresa_id: empresaId, tipo: "saida", categoria: CAT_PAGAMENTO_ENTREGADOR,
          descricao: `${nomes.get(p.entregador_id) ?? "Entregador"} · ${n} rota${n === 1 ? "" : "s"}${adic > 0 ? ` · inclui adicional de ${brl(adic)}${p.adicional_motivo ? ` (${p.adicional_motivo})` : ""}` : ""}`,
          valor: Number(p.valor_total || 0), data_lancamento: format(new Date(p.data_pagamento), "yyyy-MM-dd"),
          comprovante_url: null, entregador_id: p.entregador_id, created_at: p.data_pagamento, auto: true, filial_id: p.filial_id ?? null,
        };
      });
    },
  });

  // Pagamentos à equipe (salário, por entregas, bônus) entram sozinhos como saída
  const { data: equipeLinhas = [] } = useQuery({
    queryKey: ["financeiro-equipe", empresaId, range.from.toISOString(), range.to.toISOString()],
    queryFn: async () => {
      const sb = supabase as any;
      const { data } = await sb.from("pagamentos_equipe").select("*").eq("empresa_id", empresaId)
        .gte("data_pagamento", format(range.from, "yyyy-MM-dd")).lte("data_pagamento", format(range.to, "yyyy-MM-dd"));
      const pg = (data ?? []) as any[];
      const ids = Array.from(new Set(pg.map((p) => p.membro_id)));
      const nomes = new Map<string, string>();
      if (ids.length) { const { data: eq } = await sb.from("equipe_empresa").select("user_id, nome").in("user_id", ids); (eq ?? []).forEach((e: any) => nomes.set(e.user_id, e.nome)); }
      const tipo: Record<string, string> = { salario: "Salário", entregas: "Por entregas", bonus: "Bônus / adicional", outro: "Outro" };
      return pg.map((p): Linha => ({
        id: `eq:${p.id}`, empresa_id: empresaId, tipo: "saida", categoria: CAT_FUNCIONARIOS,
        descricao: `${nomes.get(p.membro_id) ?? "Funcionário"} · ${tipo[p.tipo] ?? p.tipo}${p.referencia ? ` · ${p.referencia}` : ""}${p.quantidade ? ` · ${p.quantidade} entregas` : ""}${p.observacao ? ` · ${p.observacao}` : ""}`,
        valor: Number(p.valor || 0), data_lancamento: String(p.data_pagamento).slice(0, 10), comprovante_url: null, entregador_id: null, created_at: p.created_at, auto: true, filial_id: p.filial_id ?? null,
      }));
    },
  });

  // Recebimentos já marcados como recebidos entram sozinhos como entrada
  const { data: recebimentosLinhas = [] } = useQuery({
    queryKey: ["financeiro-recebimentos", empresaId, range.from.toISOString(), range.to.toISOString()],
    queryFn: async () => {
      const { data } = await (supabase as any).from("operacoes")
        .select("id, data_operacao, origem, total_pacotes_sistema, valor_ml_por_pacote, recebido_em, filial_id")
        .eq("empresa_id", empresaId)
        .gte("recebido_em", startOfDay(range.from).toISOString())
        .lte("recebido_em", endOfDay(range.to).toISOString());
      return ((data ?? []) as any[]).map((o): Linha => ({
        id: `rc:${o.id}`, empresa_id: empresaId, tipo: "entrada", categoria: CAT_RECEBIMENTO,
        descricao: `${o.origem ?? "Origem"} · operação de ${format(new Date(o.data_operacao + "T00:00"), "dd/MM")} · ${o.total_pacotes_sistema} pacotes × ${brl(Number(o.valor_ml_por_pacote || 0))}`,
        valor: Number(o.total_pacotes_sistema || 0) * Number(o.valor_ml_por_pacote || 0), data_lancamento: format(new Date(o.recebido_em), "yyyy-MM-dd"),
        comprovante_url: null, entregador_id: null, created_at: o.recebido_em, auto: true, filial_id: o.filial_id ?? null,
      }));
    },
  });

  // Tudo junto: lançamentos manuais + automáticos (respeitando os filtros de tipo e categoria)
  const linhasTodas = useMemo<Linha[]>(() => {
    const auto = [...pagamentosLinhas, ...equipeLinhas, ...recebimentosLinhas].filter((l) =>
      (tipoFilter === "todos" || l.tipo === tipoFilter) && (catFilter === "todas" || l.categoria === catFilter));
    return [...lancamentos, ...auto].sort((a, b) =>
      b.data_lancamento.localeCompare(a.data_lancamento) || String(b.created_at).localeCompare(String(a.created_at)));
  }, [lancamentos, pagamentosLinhas, equipeLinhas, recebimentosLinhas, tipoFilter, catFilter]);
  // o que aparece na tela segue a unidade escolhida; o quadro "Por filial" usa tudo
  const linhasUnidade = useMemo(() => linhasTodas.filter((l) => naUnidade(unidade, l.filial_id)), [linhasTodas, unidade]);

  // Lançamentos filtrados pelo dia (se selecionado no gráfico)
  const linhasAll = linhasUnidade;
  const lancamentosFiltrados = useMemo(
    () => dayFilter ? linhasAll.filter(l => l.data_lancamento === dayFilter) : linhasAll,
    [linhasAll, dayFilter],
  );

  const { totalEntradas, totalSaidas, saldo } = useMemo(() => {
    let e = 0, s = 0;
    for (const l of lancamentosFiltrados) {
      if (l.tipo === "entrada") e += Number(l.valor);
      else s += Number(l.valor);
    }
    return { totalEntradas: e, totalSaidas: s, saldo: e - s };
  }, [lancamentosFiltrados]);

  // Dados do gráfico (todos os dias do período, sempre baseado em lancamentos completos)
  const chartData = useMemo(() => {
    const days = eachDayOfInterval({ start: range.from, end: range.to });
    const map = new Map<string, { date: string; entradas: number; saidas: number }>();
    days.forEach(d => {
      const key = format(d, "yyyy-MM-dd");
      map.set(key, { date: key, entradas: 0, saidas: 0 });
    });
    linhasAll.forEach(l => {
      const row = map.get(l.data_lancamento);
      if (!row) return;
      if (l.tipo === "entrada") row.entradas += Number(l.valor);
      else row.saidas += Number(l.valor);
    });
    return Array.from(map.values()).map(r => ({
      ...r,
      label: format(new Date(r.date + "T00:00"), "dd/MM"),
    }));
  }, [linhasAll, range]);

  // Alerta fiscal: entregadores PJ com pendente > R$500 no mês atual
  const now = new Date();
  const rangeFromIso = format(startOfMonth(now), "yyyy-MM-dd");
  const rangeToIso = format(endOfMonth(now), "yyyy-MM-dd");
  const { data: pjAlerts = [] } = useQuery({
    queryKey: ["financeiro-pj-alerts", empresaId, rangeFromIso, rangeToIso],
    queryFn: async () => {
      const sb = supabase as any;
      const { data: ofs } = await sb.from("ofertas")
        .select("id, entregador_id, valor, status, data_trabalho")
        .eq("empresa_id", empresaId)
        .in("status", ["completed", "closed"])
        .gte("data_trabalho", rangeFromIso)
        .lte("data_trabalho", rangeToIso);
      const ofertas = (ofs ?? []) as Array<{ id: string; entregador_id: string | null; valor: number }>;
      const entIds = Array.from(new Set(ofertas.map(o => o.entregador_id).filter(Boolean))) as string[];
      if (!entIds.length) return [];
      const { data: ents } = await sb.from("entregadores")
        .select("id, nome_completo, cnpj, tipo_pessoa").in("id", entIds);
      const pjIds = new Set(
        (ents ?? [])
          .filter((e: any) => e.tipo_pessoa === "pj" || (e.cnpj && String(e.cnpj).trim().length > 0))
          .map((e: any) => e.id as string)
      );
      const nameById = new Map<string, string>((ents ?? []).map((e: any) => [e.id, e.nome_completo]));
      if (!pjIds.size) return [];

      // pagamentos for these PJ entregadores from this empresa
      const { data: pgs } = await sb.from("pagamentos")
        .select("entregador_id, ofertas_ids, nf_numero")
        .eq("empresa_id", empresaId)
        .in("entregador_id", Array.from(pjIds));
      const paidOfertaIds = new Set<string>();
      const nfByOferta = new Map<string, string | null>();
      (pgs ?? []).forEach((p: any) => {
        (p.ofertas_ids ?? []).forEach((oid: string) => {
          paidOfertaIds.add(oid);
          nfByOferta.set(oid, p.nf_numero ?? null);
        });
      });

      const pendingByEnt = new Map<string, number>();
      ofertas.forEach(o => {
        if (!o.entregador_id || !pjIds.has(o.entregador_id)) return;
        // "sem NF" = pagamento existe mas sem nf_numero, OU pagamento ainda não gerado
        const hasNf = paidOfertaIds.has(o.id) && !!nfByOferta.get(o.id);
        if (!hasNf) {
          pendingByEnt.set(o.entregador_id, (pendingByEnt.get(o.entregador_id) ?? 0) + Number(o.valor || 0));
        }
      });
      return Array.from(pendingByEnt.entries())
        .map(([id, valor]) => ({ id, nome: nameById.get(id) ?? "Entregador", valor }))
        .filter(p => p.valor > 500)
        .sort((a, b) => b.valor - a.valor);
    },
  });
  const pjAlertTotal = pjAlerts.reduce((s: number, p: any) => s + p.valor, 0);

  const allCategorias = useMemo(
    () => Array.from(new Set([...CATEGORIAS.entrada, ...CATEGORIAS.saida])),
    [],
  );

  const deleteMut = useMutation({
    mutationFn: async (l: Lancamento) => {
      if (l.comprovante_url) {
        const idx = l.comprovante_url.indexOf("/financeiro-comprovantes/");
        if (idx >= 0) {
          const path = l.comprovante_url.substring(idx + "/financeiro-comprovantes/".length);
          await supabase.storage.from("financeiro-comprovantes").remove([path]);
        }
      }
      if (l.recorrencia_id) {
        // lançamento que veio de uma recorrência: lembra que este mês foi excluído para não gerar de novo
        const mes = String(l.data_lancamento).slice(0, 7);
        const { error: e0 } = await (supabase as any).from("recorrencias_puladas").insert({ empresa_id: empresaId, recorrencia_id: l.recorrencia_id, mes_ref: mes });
        if (e0 && !/duplicate|unique/i.test(e0.message)) throw e0;
      }
      const { error } = await supabase.from("financeiro_lancamentos").delete().eq("id", l.id);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Lançamento excluído");
      qc.invalidateQueries({ queryKey: ["financeiro", empresaId] });
      setToDelete(null);
    },
    onError: (e: any) => toast.error(e.message ?? "Erro ao excluir"),
  });

  function handleExport() {
    const headers = ["Data", "Tipo", "Categoria", "Descrição", "Valor"];
    const rows: (string | number)[][] = lancamentosFiltrados.map((l) => [
      format(new Date(l.data_lancamento + "T00:00"), "dd/MM/yyyy"),
      l.tipo === "entrada" ? "Entrada" : "Saída",
      l.categoria,
      l.descricao ?? "",
      Number(l.valor),
    ]);
    rows.push(["", "", "", "", ""]);
    rows.push(["", "", "", "Total Entradas", totalEntradas]);
    rows.push(["", "", "", "Total Saídas", totalSaidas]);
    rows.push(["", "", "", "Saldo", saldo]);
    exportToExcel(`financeiro-${format(range.from, "yyyy-MM-dd")}_${format(range.to, "yyyy-MM-dd")}`, headers, rows);
  }

  return (
    <div className="p-4 sm:p-6 space-y-6">
      <PageHeader
        title="Financeiro"
        description="Controle suas entradas e saídas"
        action={
          <div className="flex gap-2">
            <Button variant="outline" onClick={handleExport} disabled={linhasAll.length === 0}>
              <Download className="h-4 w-4 mr-2" /> Exportar
            </Button>
            <Button onClick={() => { setEditing(null); setOpenDialog(true); }}>
              <Plus className="h-4 w-4 mr-2" /> Novo lançamento
            </Button>
          </div>
        }
      />

      <DemonstrativoGrupo />

      <FinanceiroStats empresaId={empresaId} unidade={unidade} />

      <ReceberDaOrigem empresaId={empresaId} range={range} unidade={unidade} />

      <PorFilial linhas={linhasTodas} filiais={filiais} permitidas={unidadesPermitidas} />

      <RecorrenciasCard empresaId={empresaId} unidade={unidade} filiais={filiais} />



      {/* Alertas fiscais — PJ com pendência > R$500 */}
      {pjAlerts.length > 0 && (
        <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
          <CardContent className="p-4 flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 text-amber-600 mt-0.5 shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold text-amber-900">
                ⚠️ {pjAlerts.length} entregador{pjAlerts.length > 1 ? "es" : ""} PJ com NF pendente — valor total: {brl(pjAlertTotal)}
              </p>
              <p className="text-xs text-amber-800/80 mt-0.5">
                Pagamentos pendentes acima de R$ 500,00 no mês atual.
              </p>
            </div>
            <Button size="sm" variant="outline" onClick={() => setShowPjList(true)}>
              Ver lista
            </Button>
          </CardContent>
        </Card>
      )}

      {/* Cards de resumo */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">

        <SummaryCard
          label="Total Entradas"
          value={brl(totalEntradas)}
          icon={<TrendingUp className="h-5 w-5" />}
          tone="green"
        />
        <SummaryCard
          label="Total Saídas"
          value={brl(totalSaidas)}
          icon={<TrendingDown className="h-5 w-5" />}
          tone="red"
        />
        <SummaryCard
          label="Saldo"
          value={brl(saldo)}
          icon={<Wallet className="h-5 w-5" />}
          tone={saldo < 0 ? "red" : "blue"}
        />
      </div>

      {/* Filtros */}
      <Card>
        <CardContent className="p-4 grid grid-cols-1 md:grid-cols-4 gap-3">
          <div>
            <Label className="text-xs">Período</Label>
            <Select value={periodo} onValueChange={(v) => setPeriodo(v as Periodo)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="este_mes">Este mês</SelectItem>
                <SelectItem value="mes_passado">Mês passado</SelectItem>
                <SelectItem value="ultimos_3">Últimos 3 meses</SelectItem>
                <SelectItem value="personalizado">Personalizado</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {periodo === "personalizado" && (
            <div className="md:col-span-1">
              <Label className="text-xs">Intervalo</Label>
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="outline" className="w-full justify-start text-left font-normal">
                    <CalendarIcon className="h-4 w-4 mr-2" />
                    {custom.from
                      ? `${format(custom.from, "dd/MM")} – ${custom.to ? format(custom.to, "dd/MM") : "?"}`
                      : "Selecione"}
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-auto p-0 pointer-events-auto" align="start">
                  <Calendar
                    mode="range"
                    selected={{ from: custom.from, to: custom.to }}
                    onSelect={(r) => setCustom({ from: r?.from, to: r?.to })}
                    locale={ptBR}
                    className="p-3 pointer-events-auto"
                  />
                </PopoverContent>
              </Popover>
            </div>
          )}

          <div>
            <Label className="text-xs">Tipo</Label>
            <Select value={tipoFilter} onValueChange={(v) => setTipoFilter(v as any)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="todos">Todos</SelectItem>
                <SelectItem value="entrada">Entradas</SelectItem>
                <SelectItem value="saida">Saídas</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div>
            <Label className="text-xs">Categoria</Label>
            <Select value={catFilter} onValueChange={setCatFilter}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="todas">Todas</SelectItem>
                {allCategorias.map((c) => (
                  <SelectItem key={c} value={c}>{c}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      {/* Gráfico diário */}
      <Card>
        <CardContent className="p-4">
          <div className="flex items-center justify-between mb-2">
            <p className="text-sm font-medium">Entradas vs Saídas por dia</p>
            {dayFilter && (
              <Button size="sm" variant="ghost" onClick={() => setDayFilter(null)}>
                Limpar filtro de dia ({format(new Date(dayFilter + "T00:00"), "dd/MM")})
              </Button>
            )}
          </div>
          <div className="w-full h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chartData} onClick={(e: any) => {
                const p = e?.activePayload?.[0]?.payload;
                if (p?.date) setDayFilter(prev => prev === p.date ? null : p.date);
              }}>
                <CartesianGrid strokeDasharray="3 3" opacity={0.3} />
                <XAxis dataKey="label" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} tickFormatter={(v) => `R$${v}`} />
                <Tooltip
                  formatter={(v: any) => brl(Number(v))}
                  labelFormatter={(l) => `Dia ${l}`}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="entradas" name="Entradas" fill="#16a34a" cursor="pointer" />
                <Bar dataKey="saidas" name="Saídas" fill="#dc2626" cursor="pointer" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </CardContent>
      </Card>

      {/* Lista */}
      <Card>
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-8 flex justify-center">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : lancamentosFiltrados.length === 0 ? (
            <div className="p-12 text-center text-muted-foreground">
              <FileText className="h-10 w-10 mx-auto mb-3 opacity-50" />
              {dayFilter ? "Nenhum lançamento neste dia" : "Nenhum lançamento no período"}
            </div>
          ) : (
            <ul className="divide-y">
              {lancamentosFiltrados.map((l) => (
                <li key={l.id} className="p-4 flex items-center gap-3 hover:bg-muted/40">
                  <div className={cn(
                    "h-10 w-10 rounded-full flex items-center justify-center shrink-0",
                    l.tipo === "entrada" ? "bg-green-100 text-green-700" : "bg-red-100 text-red-700",
                  )}>
                    {l.tipo === "entrada"
                      ? <ArrowUpCircle className="h-5 w-5" />
                      : <ArrowDownCircle className="h-5 w-5" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Badge variant="outline">{l.categoria}</Badge>
                      <span className="text-xs text-muted-foreground">
                        {format(new Date(l.data_lancamento + "T00:00"), "dd MMM yyyy", { locale: ptBR })}
                      </span>
                      {l.auto && <Badge variant="secondary" className="text-[10px]">automático</Badge>}
                      {l.recorrencia_id && <Badge variant="secondary" className="text-[10px]">recorrente</Badge>}
                      {l.comprovante_url && (
                        <a
                          href={l.comprovante_url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-xs text-primary underline"
                        >
                          comprovante
                        </a>
                      )}
                    </div>
                    {l.descricao && (
                      <p className="text-sm text-foreground/80 truncate mt-0.5">{l.descricao}</p>
                    )}
                  </div>
                  <div className={cn(
                    "font-semibold tabular-nums whitespace-nowrap",
                    l.tipo === "entrada" ? "text-green-600" : "text-red-600",
                  )}>
                    {l.tipo === "entrada" ? "+" : "−"} {brl(Number(l.valor))}
                  </div>
                  {!l.auto && (
                    <div className="flex gap-1">
                      <Button size="icon" variant="ghost" aria-label="Editar lançamento" onClick={() => { setEditing(l); setOpenDialog(true); }}>
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button size="icon" variant="ghost" aria-label="Excluir lançamento" onClick={() => setToDelete(l)}>
                        <Trash2 className="h-4 w-4 text-red-600" />
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <LancamentoDialog
        open={openDialog}
        onOpenChange={setOpenDialog}
        empresaId={empresaId}
        editing={editing}
        filiais={filiais}
        onSaved={() => { qc.invalidateQueries({ queryKey: ["financeiro", empresaId] }); qc.invalidateQueries({ queryKey: ["financeiro-recorrencias", empresaId] }); }}
      />

      <AlertDialog open={!!toDelete} onOpenChange={(o) => !o && setToDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir lançamento?</AlertDialogTitle>
            <AlertDialogDescription>
              Esta ação não pode ser desfeita.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => toDelete && deleteMut.mutate(toDelete)}
              className="bg-red-600 hover:bg-red-700"
            >
              Excluir
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={showPjList} onOpenChange={setShowPjList}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Entregadores PJ com NF pendente</DialogTitle>
            <DialogDescription>
              Pagamentos pendentes acima de R$ 500 no mês atual.
            </DialogDescription>
          </DialogHeader>
          <ul className="divide-y max-h-80 overflow-auto">
            {pjAlerts.map((p: any) => (
              <li key={p.id} className="py-2 flex justify-between items-center">
                <span className="text-sm truncate">{p.nome}</span>
                <span className="font-semibold text-amber-700 tabular-nums">{brl(p.valor)}</span>
              </li>
            ))}
          </ul>
          <DialogFooter>
            <div className="flex w-full justify-between items-center">
              <span className="text-sm text-muted-foreground">Total</span>
              <span className="font-bold">{brl(pjAlertTotal)}</span>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>

  );
}

function SummaryCard({
  label, value, icon, tone,
}: {
  label: string; value: string; icon: React.ReactNode;
  tone: "green" | "red" | "blue";
}) {
  const map = {
    green: "bg-green-50 text-green-700 border-green-200",
    red: "bg-red-50 text-red-700 border-red-200",
    blue: "bg-blue-50 text-blue-700 border-blue-200",
  } as const;
  return (
    <Card className={cn("border", map[tone])}>
      <CardContent className="p-5 flex items-center gap-4">
        <div className={cn("h-12 w-12 rounded-full flex items-center justify-center bg-white/70")}>
          {icon}
        </div>
        <div>
          <p className="text-xs uppercase tracking-wide opacity-80">{label}</p>
          <p className="text-2xl font-bold tabular-nums">{value}</p>
        </div>
      </CardContent>
    </Card>
  );
}

/* ============== Dialog criar/editar ============== */

const formSchema = z.object({
  tipo: z.enum(["entrada", "saida"]),
  categoria: z.string().min(1, "Selecione uma categoria"),
  descricao: z.string().max(500).optional().or(z.literal("")),
  valor: z.number({ invalid_type_error: "Informe o valor" }).positive("Valor deve ser maior que 0"),
  data_lancamento: z.date({ required_error: "Selecione a data" }),
  entregador_id: z.string().nullable().optional(),
});
type FormValues = z.infer<typeof formSchema>;

function parseBRLInput(s: string): number {
  const clean = s.replace(/[^\d]/g, "");
  if (!clean) return 0;
  return Number(clean) / 100;
}

function LancamentoDialog({
  open, onOpenChange, empresaId, editing, onSaved, filiais,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  empresaId: string;
  editing: Lancamento | null;
  onSaved: () => void;
  filiais: { id: string; nome: string }[];
}) {
  const { unidades } = useAuth();
  const unidadeFoco = useUnidade();
  const opcoesUnidade = [
    ...(!unidades || unidades.includes("matriz") ? [{ id: "matriz", nome: "Matriz" }] : []),
    ...filiais.filter((f) => !unidades || unidades.includes(f.id)),
  ];
  const [unidadeLanc, setUnidadeLanc] = useState("matriz");
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [entSearch, setEntSearch] = useState("");
  const [repetir, setRepetir] = useState(false);
  const [diaRep, setDiaRep] = useState("");

  const {
    register, handleSubmit, watch, setValue, reset, formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      tipo: "entrada",
      categoria: "",
      descricao: "",
      valor: 0,
      data_lancamento: new Date(),
      entregador_id: null,
    },
  });

  const tipo = watch("tipo");
  const valor = watch("valor");
  const data = watch("data_lancamento");
  const categoria = watch("categoria");
  const entregadorId = watch("entregador_id");

  // Carrega entregadores quando categoria for "Pagamento a entregadores"
  const { data: entregadoresList = [] } = useQuery({
    queryKey: ["entregadores-empresa", empresaId],
    queryFn: async () => {
      const sb = supabase as any;
      // pega entregadores que já trabalharam com a empresa
      const { data: ofs } = await sb.from("ofertas")
        .select("entregador_id").eq("empresa_id", empresaId).not("entregador_id", "is", null);
      const ids = Array.from(new Set((ofs ?? []).map((o: any) => o.entregador_id))) as string[];
      if (!ids.length) return [] as { id: string; nome: string; tipo_pessoa: string | null }[];
      const { data: ents } = await sb.from("entregadores")
        .select("id, nome_completo, tipo_pessoa, cnpj").in("id", ids);
      return (ents ?? []).map((e: any) => ({
        id: e.id, nome: e.nome_completo,
        tipo_pessoa: e.tipo_pessoa ?? (e.cnpj ? "pj" : "pf"),
      }));
    },
    enabled: open && categoria === CAT_PAGAMENTO_ENTREGADOR,
  });

  const entregadoresFiltrados = useMemo(() =>
    entregadoresList.filter((e: any) =>
      e.nome.toLowerCase().includes(entSearch.toLowerCase())
    ).slice(0, 20),
    [entregadoresList, entSearch],
  );

  // reset on open
  useMemo(() => {
    if (!open) return;
    if (editing) {
      reset({
        tipo: editing.tipo,
        categoria: editing.categoria,
        descricao: editing.descricao ?? "",
        valor: Number(editing.valor),
        data_lancamento: new Date(editing.data_lancamento + "T00:00"),
        entregador_id: editing.entregador_id ?? null,
      });
    } else {
      reset({
        tipo: "entrada", categoria: "", descricao: "", valor: 0,
        data_lancamento: new Date(), entregador_id: null,
      });
    }
    setUnidadeLanc(editing ? (editing.filial_id ?? "matriz") : (opcoesUnidade.some((o) => o.id === unidadeFoco) ? unidadeFoco : opcoesUnidade[0]?.id ?? "matriz"));
    setFile(null);
    setEntSearch("");
    setRepetir(false);
    setDiaRep("");
  }, [open, editing, reset]);

  const onSubmit = async (values: FormValues) => {
    try {
      let comprovante_url = editing?.comprovante_url ?? null;
      if (file) {
        setUploading(true);
        const ext = file.name.split(".").pop() || "bin";
        const path = `${empresaId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
        const { error: upErr } = await supabase.storage
          .from("financeiro-comprovantes")
          .upload(path, file, { upsert: false, contentType: file.type });
        if (upErr) throw upErr;
        const { data: signed } = await supabase.storage
          .from("financeiro-comprovantes")
          .createSignedUrl(path, 60 * 60 * 24 * 365);
        comprovante_url = signed?.signedUrl ?? null;
        setUploading(false);
      }

      const payload = {
        empresa_id: empresaId,
        tipo: values.tipo,
        categoria: values.categoria,
        descricao: values.descricao || null,
        valor: values.valor,
        data_lancamento: format(values.data_lancamento, "yyyy-MM-dd"),
        comprovante_url,
        entregador_id: values.categoria === CAT_PAGAMENTO_ENTREGADOR ? (values.entregador_id ?? null) : null,
        filial_id: unidadeLanc === "matriz" ? null : unidadeLanc,
      };

      if (editing) {
        const { error } = await (supabase as any)
          .from("financeiro_lancamentos")
          .update(payload)
          .eq("id", editing.id);
        if (error) throw error;
        toast.success("Lançamento atualizado");
      } else {
        const { error } = await (supabase as any).from("financeiro_lancamentos").insert(payload);
        if (error) throw error;
        if (repetir) {
          // próximos meses saem sozinhos, no mesmo dia (o lançamento de agora já foi feito)
          const dia = Math.min(28, Math.max(1, Math.round(Number(diaRep) || values.data_lancamento.getDate())));
          const proximo = new Date(values.data_lancamento.getFullYear(), values.data_lancamento.getMonth() + 1, 1);
          const { error: e2 } = await (supabase as any).from("recorrencias").insert({
            empresa_id: empresaId, alvo: "lancamento", tipo: values.tipo, categoria: values.categoria,
            descricao: values.descricao || null, valor: values.valor, dia, inicio: format(proximo, "yyyy-MM-dd"), filial_id: unidadeLanc === "matriz" ? null : unidadeLanc,
          });
          if (e2) throw e2;
          toast.success(`Lançamento criado. Vai se repetir todo mês, no dia ${dia}.`);
        } else toast.success("Lançamento criado");
      }

      onSaved();
      onOpenChange(false);
    } catch (e: any) {
      setUploading(false);
      toast.error(e.message ?? "Erro ao salvar");
    }
  };

  const categoriasDisponiveis = CATEGORIAS[tipo];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{editing ? "Editar lançamento" : "Novo lançamento"}</DialogTitle>
          <DialogDescription>Registre uma entrada ou saída financeira.</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
          {/* Toggle Entrada / Saída */}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => { setValue("tipo", "entrada"); setValue("categoria", ""); }}
              className={cn(
                "p-3 rounded-lg border-2 flex items-center justify-center gap-2 font-medium transition",
                tipo === "entrada"
                  ? "border-green-500 bg-green-50 text-green-700"
                  : "border-muted text-muted-foreground hover:border-green-300",
              )}
            >
              <ArrowUpCircle className="h-5 w-5" /> Entrada
            </button>
            <button
              type="button"
              onClick={() => { setValue("tipo", "saida"); setValue("categoria", ""); }}
              className={cn(
                "p-3 rounded-lg border-2 flex items-center justify-center gap-2 font-medium transition",
                tipo === "saida"
                  ? "border-red-500 bg-red-50 text-red-700"
                  : "border-muted text-muted-foreground hover:border-red-300",
              )}
            >
              <ArrowDownCircle className="h-5 w-5" /> Saída
            </button>
          </div>

          {filiais.length > 0 && opcoesUnidade.length > 0 && (
            <div>
              <Label htmlFor="lanc-unidade">Unidade</Label>
              <select id="lanc-unidade" className="h-10 w-full rounded-md border bg-background px-2 text-sm" value={unidadeLanc} onChange={(e) => setUnidadeLanc(e.target.value)}>
                {opcoesUnidade.map((o) => <option key={o.id} value={o.id}>{o.nome}</option>)}
              </select>
              <p className="mt-1 text-xs text-muted-foreground">Em qual conta este lançamento entra.</p>
            </div>
          )}

          <div>
            <Label>Categoria</Label>
            <Select value={categoria} onValueChange={(v) => setValue("categoria", v, { shouldValidate: true })}>
              <SelectTrigger><SelectValue placeholder="Selecione..." /></SelectTrigger>
              <SelectContent>
                {categoriasDisponiveis.map((c) => (
                  <SelectItem key={c} value={c}>{c}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errors.categoria && <p className="text-xs text-red-600 mt-1">{errors.categoria.message}</p>}
          </div>

          {tipo === "saida" && categoria === CAT_PAGAMENTO_ENTREGADOR && (
            <div>
              <Label>Entregador</Label>
              <Input
                placeholder="Buscar por nome..."
                value={entSearch}
                onChange={(e) => setEntSearch(e.target.value)}
              />
              <div className="mt-2 max-h-40 overflow-auto rounded border divide-y">
                {entregadoresFiltrados.length === 0 ? (
                  <p className="p-2 text-xs text-muted-foreground">Nenhum entregador encontrado</p>
                ) : entregadoresFiltrados.map((e: any) => (
                  <button
                    type="button"
                    key={e.id}
                    onClick={() => setValue("entregador_id", e.id, { shouldValidate: true })}
                    className={cn(
                      "w-full text-left p-2 text-sm hover:bg-muted/50 flex items-center justify-between",
                      entregadorId === e.id && "bg-primary/10"
                    )}
                  >
                    <span className="truncate">{e.nome}</span>
                    <Badge variant="outline" className="text-[10px] ml-2">
                      {e.tipo_pessoa === "pj" ? "PJ" : "PF"}
                    </Badge>
                  </button>
                ))}
              </div>
              {entregadorId && (
                <p className="text-[11px] text-muted-foreground mt-1">
                  Selecionado: {entregadoresList.find((e: any) => e.id === entregadorId)?.nome ?? "—"}
                </p>
              )}
            </div>
          )}

          <div>
            <Label>Valor</Label>
            <Input
              inputMode="numeric"
              value={brl(valor || 0)}
              onChange={(e) => setValue("valor", parseBRLInput(e.target.value), { shouldValidate: true })}
            />
            {errors.valor && <p className="text-xs text-red-600 mt-1">{errors.valor.message}</p>}
          </div>

          <div>
            <Label>Data</Label>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="outline" className="w-full justify-start text-left font-normal">
                  <CalendarIcon className="h-4 w-4 mr-2" />
                  {data ? format(data, "PPP", { locale: ptBR }) : "Selecione"}
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-auto p-0 pointer-events-auto" align="start">
                <Calendar
                  mode="single"
                  selected={data}
                  onSelect={(d) => d && setValue("data_lancamento", d, { shouldValidate: true })}
                  locale={ptBR}
                  initialFocus
                  className="p-3 pointer-events-auto"
                />
              </PopoverContent>
            </Popover>
            {errors.data_lancamento && (
              <p className="text-xs text-red-600 mt-1">{errors.data_lancamento.message}</p>
            )}
          </div>

          <div>
            <Label>Descrição (opcional)</Label>
            <Textarea {...register("descricao")} rows={2} placeholder="Detalhes do lançamento" />
          </div>

          <div>
            <Label>Comprovante (PDF ou imagem)</Label>
            <div className="flex items-center gap-2">
              <Input
                type="file"
                accept="application/pdf,image/*"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
              {file && <Upload className="h-4 w-4 text-green-600" />}
            </div>
            {editing?.comprovante_url && !file && (
              <a
                href={editing.comprovante_url}
                target="_blank"
                rel="noreferrer"
                className="text-xs text-primary underline mt-1 inline-block"
              >
                Ver comprovante atual
              </a>
            )}
          </div>

          {!editing && (
            <div className="rounded-lg border p-3 text-sm">
              <label className="flex items-center gap-2"><input type="checkbox" checked={repetir} onChange={(e) => setRepetir(e.target.checked)} />Repetir todo mês (aluguel, assinatura, salário fixo…)</label>
              {repetir && (
                <div className="mt-2 flex items-center gap-2">
                  <Label htmlFor="rep-dia" className="text-xs">No dia</Label>
                  <Input id="rep-dia" className="h-9 w-20" inputMode="numeric" placeholder={String(data.getDate())} value={diaRep} onChange={(e) => setDiaRep(e.target.value)} />
                  <span className="text-xs text-muted-foreground">do mês (1 a 28). Pode pausar ou excluir depois.</span>
                </div>
              )}
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancelar
            </Button>
            <Button type="submit" disabled={isSubmitting || uploading}>
              {(isSubmitting || uploading) && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Salvar
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
