import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export type Habilitacao = { todas: boolean; unidades: string[] };
export type FilialLeve = { id: string; nome: string };

export function useFiliaisAtivas(empresaId?: string) {
  const [filiais, setFiliais] = useState<FilialLeve[]>([]);
  useEffect(() => {
    if (!empresaId) return;
    (supabase as any).from("filiais").select("id, nome").eq("empresa_id", empresaId).eq("ativa", true).order("nome").then(({ data }: any) => setFiliais(data ?? []));
  }, [empresaId]);
  return filiais;
}

export function resumoHabilitacao(h: Habilitacao, filiais: FilialLeve[]): string {
  if (h.todas) return "todas as unidades";
  const nomes = h.unidades.map((u) => (u === "matriz" ? "Matriz" : filiais.find((f) => f.id === u)?.nome)).filter(Boolean);
  return nomes.length ? nomes.join(" + ") : "nenhuma unidade";
}

/** Marca em quais unidades (matriz e filiais) a pessoa pode trabalhar. */
export function SeletorHabilitacao({ value, onChange, filiais }: { value: Habilitacao; onChange: (v: Habilitacao) => void; filiais: FilialLeve[] }) {
  const alterna = (id: string) => onChange({ todas: false, unidades: value.unidades.includes(id) ? value.unidades.filter((x) => x !== id) : [...value.unidades, id] });
  return (
    <div className="space-y-2 text-sm">
      <label className="flex items-center gap-2"><input type="checkbox" checked={value.todas} onChange={(e) => onChange({ todas: e.target.checked, unidades: value.unidades })} />Todas as unidades (inclusive as que forem criadas depois)</label>
      {!value.todas && (
        <div className="space-y-1 rounded-md border p-2">
          <label className="flex items-center gap-2"><input type="checkbox" checked={value.unidades.includes("matriz")} onChange={() => alterna("matriz")} />Matriz</label>
          {filiais.map((f) => <label key={f.id} className="flex items-center gap-2"><input type="checkbox" checked={value.unidades.includes(f.id)} onChange={() => alterna(f.id)} />{f.nome}</label>)}
          {value.unidades.length === 0 && <p className="text-xs text-red-600">Sem nenhuma unidade marcada, a pessoa não enxerga nada.</p>}
        </div>
      )}
    </div>
  );
}

export function UnidadesMembroDialog({ membro, filiais, onClose, onSaved }: {
  membro: { user_id: string; nome: string | null; todas_unidades?: boolean | null; unidades?: string[] | null } | null; filiais: FilialLeve[]; onClose: () => void; onSaved: () => void;
}) {
  const [h, setH] = useState<Habilitacao>({ todas: true, unidades: [] });
  const [saving, setSaving] = useState(false);
  useEffect(() => { if (membro) setH({ todas: membro.todas_unidades !== false, unidades: membro.unidades ?? [] }); }, [membro]);
  async function salvar() {
    if (!membro) return;
    setSaving(true);
    const { error } = await (supabase as any).from("equipe_empresa").update({ todas_unidades: h.todas, unidades: h.unidades }).eq("user_id", membro.user_id);
    setSaving(false);
    if (error) return toast.error(error.message);
    toast.success("Habilitações salvas. Vale na próxima vez que a pessoa abrir o app."); onSaved(); onClose();
  }
  return (
    <Dialog open={!!membro} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader><DialogTitle>Unidades de {membro?.nome}</DialogTitle><DialogDescription>Em quais unidades esta pessoa trabalha. Ela só vê as rotas, operações e pacotes dessas unidades. Quem trabalha em duas, marque as duas.</DialogDescription></DialogHeader>
        <SeletorHabilitacao value={h} onChange={setH} filiais={filiais} />
        <DialogFooter className="gap-2"><Button variant="outline" onClick={onClose}>Cancelar</Button><Button onClick={salvar} disabled={saving || (!h.todas && h.unidades.length === 0)}>{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Salvar"}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
