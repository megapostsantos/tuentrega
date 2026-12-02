import { useCallback, useEffect, useState } from "react";
import { Building2, Check, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

type Pendente = { id: string; empresa_id: string; nome: string; cidade: string | null; estado: string | null; responsavel: string | null; whatsapp: string | null; created_at: string; empresa?: string };

/** Filiais que as empresas solicitaram e aguardam a aprovação do administrador da plataforma. */
export function FiliaisPendentesAdmin() {
  const [lista, setLista] = useState<Pendente[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const carregar = useCallback(async () => {
    const sb = supabase as any;
    const { data } = await sb.from("filiais").select("*").eq("pendente_aprovacao", true).order("created_at", { ascending: true });
    const rows = (data ?? []) as Pendente[];
    const ids = Array.from(new Set(rows.map((r) => r.empresa_id)));
    const nomes = new Map<string, string>();
    if (ids.length) { const { data: emps } = await sb.from("empresas").select("id, nome_fantasia, razao_social").in("id", ids); (emps ?? []).forEach((e: any) => nomes.set(e.id, e.nome_fantasia || e.razao_social)); }
    setLista(rows.map((r) => ({ ...r, empresa: nomes.get(r.empresa_id) ?? "Empresa" })));
  }, []);
  useEffect(() => { carregar(); }, [carregar]);

  async function decidir(f: Pendente, aprovar: boolean) {
    let motivo: string | null = null;
    if (!aprovar) { motivo = prompt(`Motivo para recusar a filial ${f.nome} (aparece para a empresa):`); if (motivo === null) return; }
    setBusy(f.id);
    const sb = supabase as any;
    const { error } = await sb.from("filiais").update(aprovar
      ? { pendente_aprovacao: false, ativa: true, recusada_motivo: null }
      : { pendente_aprovacao: false, ativa: false, recusada_motivo: motivo?.trim() || "Solicitação não aprovada" }).eq("id", f.id);
    if (!error) await sb.from("user_notifications").insert({ user_id: f.empresa_id, titulo: aprovar ? "Filial aprovada ✅" : "Filial não aprovada", corpo: aprovar ? `A filial ${f.nome} foi aprovada e já pode ser usada nas operações.` : (motivo?.trim() || "Fale com a TuEntrega para saber mais."), link: "/configuracoes" });
    setBusy(null);
    if (error) return toast.error(error.message);
    toast.success(aprovar ? `Filial ${f.nome} aprovada.` : `Filial ${f.nome} recusada.`);
    carregar();
  }

  if (!lista || lista.length === 0) return null;
  return (
    <div className="rounded-2xl border-2 border-primary/50 bg-primary/5 p-4">
      <div className="mb-2 flex items-center gap-2 text-sm font-bold"><Building2 className="h-4 w-4" />Filiais aguardando a sua aprovação <Badge>{lista.length}</Badge></div>
      <div className="space-y-2">
        {lista.map((f) => (
          <div key={f.id} className="rounded-xl border bg-card p-3 text-sm">
            <div className="font-semibold">{f.nome} <span className="font-normal text-muted-foreground">· {f.empresa}</span></div>
            <div className="text-xs text-muted-foreground">{[[f.cidade, f.estado].filter(Boolean).join("/"), f.responsavel && `resp. ${f.responsavel}`, f.whatsapp].filter(Boolean).join(" · ") || "Sem outros dados"} · pedida em {new Date(f.created_at).toLocaleDateString("pt-BR")}</div>
            <div className="mt-2 flex gap-2">
              <Button size="sm" disabled={busy === f.id} onClick={() => decidir(f, true)}>{busy === f.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="mr-1 h-4 w-4" />}Aprovar</Button>
              <Button size="sm" variant="outline" className="text-red-600" disabled={busy === f.id} onClick={() => decidir(f, false)}><X className="mr-1 h-4 w-4" />Recusar</Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
