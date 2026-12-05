import { useEffect, useState } from "react";
import { Building2, Check, ChevronDown, Loader2, Plus } from "lucide-react";
import { toast } from "sonner";
import { format, startOfMonth, endOfMonth, subMonths } from "date-fns";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { useEmpresaAtiva, setEmpresaAtiva } from "@/lib/empresa-ativa";
import { exportToExcel } from "@/lib/export";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

export type EmpresaGrupo = { id: string; nome: string; principal: boolean };
const brl = (n: number) => Number(n || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/** Empresas do mesmo dono (a principal e as criadas como "nova empresa"). Só o dono enxerga; funcionários não. */
export function useGrupo() {
  const { role, isEquipe, isImpersonating, realUserId, user } = useAuth();
  const [grupo, setGrupo] = useState<EmpresaGrupo[]>([]);
  const [versao, setVersao] = useState(0);
  const pode = role === "empresa" && !isEquipe && !isImpersonating;
  useEffect(() => {
    if (!pode) { setGrupo([]); return; }
    (supabase as any).rpc("meu_grupo", {}).then(({ data }: any) => setGrupo(Array.isArray(data) ? data : []));
  }, [pode, user?.id, versao]);
  return { grupo, pode, recarregar: () => setVersao((v) => v + 1), donoId: realUserId ?? user?.id ?? null };
}

function entrarNa(e: EmpresaGrupo, donoId: string | null) {
  if (!donoId) return;
  setEmpresaAtiva(e.principal ? null : { dono: donoId, empresa: e.id, nome: e.nome });
  window.location.assign("/dashboard");
}

/** Troca de empresa no topo da tela (só aparece quando o dono tem mais de uma). */
export function EmpresaSwitcher() {
  const { grupo, pode, donoId } = useGrupo();
  const { user } = useAuth();
  if (!pode || grupo.length < 2) return null;
  const atual = grupo.find((g) => g.id === user?.id) ?? grupo[0];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="flex h-9 max-w-[9rem] items-center gap-1.5 rounded-full border border-primary/50 bg-primary/10 px-3 text-xs font-bold press-scale">
          <Building2 className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{atual.nome}</span><ChevronDown className="h-3 w-3 shrink-0" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {grupo.map((g) => (
          <DropdownMenuItem key={g.id} onClick={() => g.id !== atual.id && entrarNa(g, donoId)}>
            {g.id === atual.id ? <Check className="mr-2 h-4 w-4" /> : <span className="mr-2 w-4" />}{g.nome}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Em Configurações: lista as empresas do dono e cria uma nova (cadastro novo, tudo separado). */
export function GrupoEmpresasCard() {
  const { grupo, pode, recarregar, donoId } = useGrupo();
  const { user } = useAuth();
  const [form, setForm] = useState({ nome: "", cnpj: "", cidade: "", estado: "", whatsapp: "" });
  const [aberto, setAberto] = useState(false);
  const [saving, setSaving] = useState(false);
  const [antigas, setAntigas] = useState<{ id: string; nome: string; ativa: boolean; pendente_aprovacao: boolean; recusada_motivo?: string | null }[]>([]);
  const [convertendo, setConvertendo] = useState<string | null>(null);
  useEffect(() => {
    if (!pode || !user?.id) return;
    (supabase as any).from("filiais").select("id, nome, ativa, pendente_aprovacao, recusada_motivo").eq("empresa_id", user.id)
      .then(({ data }: any) => setAntigas(data ?? []));
  }, [pode, user?.id, grupo.length]);
  async function converter(f: { id: string; nome: string }) {
    if (!confirm(`Transformar a filial "${f.nome}" numa empresa separada? Todas as rotas, pagamentos e lançamentos dela vão junto. Isso não dá para desfazer.`)) return;
    setConvertendo(f.id);
    const { data, error } = await (supabase as any).rpc("converter_filial", { _filial_id: f.id });
    setConvertendo(null);
    if (error) return toast.error(error.message);
    toast.success(`"${data.nome}" virou uma empresa: ${data.ofertas} rota(s) e ${data.lanc} lançamento(s) passaram para ela.`);
    setAntigas((a) => a.filter((x) => x.id !== f.id));
    recarregar();
  }
  if (!pode) return null;
  const principal = grupo.find((g) => g.principal);
  // uma empresa criada dentro do grupo não cria outras: só a principal vê o botão
  const euSouPrincipal = !!principal && principal.id === user?.id;

  async function criar() {
    if (!form.nome.trim()) return toast.error("Informe o nome da empresa");
    setSaving(true);
    const { data, error } = await (supabase as any).rpc("criar_empresa_grupo", form);
    setSaving(false);
    if (error) return toast.error(error.message);
    toast.success("Empresa criada. Ela começa vazia e separada: equipe, operações e financeiro próprios.");
    setForm({ nome: "", cnpj: "", cidade: "", estado: "", whatsapp: "" });
    setAberto(false);
    recarregar();
    if (data?.id && confirm(`Entrar em "${data.nome}" agora?`)) entrarNa({ id: data.id, nome: data.nome, principal: false }, donoId);
  }

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between space-y-0">
        <CardTitle className="flex items-center gap-2 text-base"><Building2 className="h-4 w-4" /> Minhas empresas</CardTitle>
        {euSouPrincipal && <Button size="sm" variant="outline" onClick={() => setAberto((v) => !v)}><Plus className="mr-1 h-3 w-3" /> Nova empresa</Button>}
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">
          Cada empresa é um cadastro separado: tem a própria equipe, rotas, financeiro, pagamentos e caixa. Você troca de uma para outra no topo da tela e vê o resultado de todas juntas no Financeiro.
        </p>
        {aberto && (
          <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="sm:col-span-2"><Label className="text-xs">Nome da empresa *</Label><Input value={form.nome} onChange={(e) => setForm({ ...form, nome: e.target.value })} placeholder="Ex: APN Logística — Guarujá" /></div>
              <div><Label className="text-xs">CNPJ (o de quem recebe do Mercado Livre)</Label><Input value={form.cnpj} onChange={(e) => setForm({ ...form, cnpj: e.target.value })} /></div>
              <div><Label className="text-xs">WhatsApp</Label><Input value={form.whatsapp} onChange={(e) => setForm({ ...form, whatsapp: e.target.value })} /></div>
              <div><Label className="text-xs">Cidade</Label><Input value={form.cidade} onChange={(e) => setForm({ ...form, cidade: e.target.value })} /></div>
              <div><Label className="text-xs">Estado</Label><Input maxLength={2} value={form.estado} onChange={(e) => setForm({ ...form, estado: e.target.value.toUpperCase() })} /></div>
            </div>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setAberto(false)}>Cancelar</Button>
              <Button size="sm" onClick={criar} disabled={saving}>{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Criar empresa"}</Button>
            </div>
          </div>
        )}
        {antigas.length > 0 && euSouPrincipal && (
          <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <div className="font-semibold">Filiais do modelo antigo</div>
            {antigas.map((f) => (
              <div key={f.id} className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate">{f.nome}</span>
                {f.pendente_aprovacao ? <span className="text-xs">aguardando aprovação da TuEntrega</span>
                  : f.ativa ? <Button size="sm" disabled={convertendo === f.id} onClick={() => converter(f)}>{convertendo === f.id ? <Loader2 className="h-4 w-4 animate-spin" /> : "Transformar em empresa"}</Button>
                  : <span className="text-xs">{f.recusada_motivo ? `recusada: ${f.recusada_motivo}` : "inativa"}</span>}
              </div>
            ))}
          </div>
        )}
        <div className="divide-y rounded-lg border">
          {grupo.map((g) => (
            <div key={g.id} className="flex items-center justify-between gap-2 p-3 text-sm">
              <div className="min-w-0"><div className="truncate font-medium">{g.nome}</div><div className="text-xs text-muted-foreground">{g.principal ? "Empresa principal" : "Empresa do grupo"}</div></div>
              {g.id === user?.id ? <span className="text-xs font-semibold text-primary">Você está aqui</span> : <Button size="sm" variant="outline" onClick={() => entrarNa(g, donoId)}>Entrar</Button>}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

type Linha = EmpresaGrupo & { entradas: number; saidas: number; saldo: number; a_receber: number; a_pagar: number };

/** Demonstrativo final: caixa de cada empresa separado + o total do grupo. */
export function DemonstrativoGrupo() {
  const { grupo, pode } = useGrupo();
  const [mes, setMes] = useState<"este" | "passado">("este");
  const [linhas, setLinhas] = useState<Linha[] | null>(null);
  useEffect(() => {
    if (!pode || grupo.length < 2) return;
    const base = mes === "este" ? new Date() : subMonths(new Date(), 1);
    (supabase as any).rpc("demonstrativo_grupo", { _de: format(startOfMonth(base), "yyyy-MM-dd"), _ate: format(endOfMonth(base), "yyyy-MM-dd") })
      .then(({ data }: any) => setLinhas(Array.isArray(data) ? data : []));
  }, [pode, grupo.length, mes]);
  if (!pode || grupo.length < 2 || !linhas) return null;
  const tot = linhas.reduce((a, l) => ({ e: a.e + l.entradas, s: a.s + l.saidas, r: a.r + l.a_receber, p: a.p + l.a_pagar }), { e: 0, s: 0, r: 0, p: 0 });
  const baixar = () => exportToExcel(`demonstrativo-grupo-${mes}`, ["Empresa", "Entradas", "Saídas", "Saldo", "A receber", "A pagar"], [
    ...linhas.map((l) => [l.nome, l.entradas, l.saidas, l.saldo, l.a_receber, l.a_pagar]),
    ["TOTAL DO GRUPO", tot.e, tot.s, tot.e - tot.s, tot.r, tot.p],
  ]);
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-semibold">Demonstrativo do grupo <span className="text-xs font-normal text-muted-foreground">(cada empresa tem o seu caixa; aqui só somamos)</span></div>
          <div className="flex gap-2">
            <Button size="sm" variant={mes === "este" ? "default" : "outline"} onClick={() => setMes("este")}>Este mês</Button>
            <Button size="sm" variant={mes === "passado" ? "default" : "outline"} onClick={() => setMes("passado")}>Mês passado</Button>
            <Button size="sm" variant="outline" onClick={baixar}>Baixar Excel</Button>
          </div>
        </div>
        <div className="divide-y text-sm">
          {linhas.map((l) => (
            <div key={l.id} className="space-y-1 py-2">
              <div className="flex justify-between font-medium"><span>{l.nome}</span><span className="tabular-nums">{brl(l.saldo)}</span></div>
              <div className="flex flex-wrap gap-x-4 text-xs text-muted-foreground">
                <span className="text-green-700">entrou {brl(l.entradas)}</span><span className="text-red-700">saiu {brl(l.saidas)}</span>
                <span>a receber {brl(l.a_receber)}</span><span>a pagar {brl(l.a_pagar)}</span>
              </div>
            </div>
          ))}
          <div className="space-y-1 py-2 font-bold">
            <div className="flex justify-between"><span>Total do grupo</span><span className="tabular-nums">{brl(tot.e - tot.s)}</span></div>
            <div className="flex flex-wrap gap-x-4 text-xs font-normal">
              <span className="text-green-700">entrou {brl(tot.e)}</span><span className="text-red-700">saiu {brl(tot.s)}</span>
              <span>a receber {brl(tot.r)}</span><span>a pagar {brl(tot.p)}</span>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
