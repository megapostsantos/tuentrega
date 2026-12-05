import { useEffect, useState } from "react";
import { Building2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { setUnidade, useUnidade } from "@/lib/unidade";

/** Escolhe qual unidade (matriz ou filial) aparece na tela. Só aparece quando a empresa tem filial ativa e a pessoa tem 2 ou mais unidades. */
export function SeletorUnidade({ className = "" }: { className?: string }) {
  const { user, unidades, role } = useAuth();
  const ativa = useUnidade();
  const [filiais, setFiliais] = useState<{ id: string; nome: string }[]>([]);
  useEffect(() => {
    if (!user?.id || role !== "empresa") return;
    (supabase as any).from("filiais").select("id, nome").eq("empresa_id", user.id).eq("ativa", true).order("nome").then(({ data }: any) => setFiliais(data ?? []));
  }, [user?.id, role]);
  const permitidas = [
    ...(!unidades || unidades.includes("matriz") ? [{ id: "matriz", nome: "Matriz" }] : []),
    ...filiais.filter((f) => !unidades || unidades.includes(f.id)),
  ];
  return null; // unidades agora são empresas separadas (grupo); o seletor antigo não é mais usado
  // eslint-disable-next-line no-unreachable
  if (filiais.length === 0 || permitidas.length < 2) return null;
  const opcoes = [{ id: "todas", nome: unidades ? "Todas as minhas" : "Todas as unidades" }, ...permitidas];
  const valida = opcoes.some((o) => o.id === ativa) ? ativa : "todas";
  return (
    <div className={`flex items-center gap-2 overflow-x-auto ${className}`} role="group" aria-label="Unidade">
      <Building2 className="h-4 w-4 shrink-0 text-muted-foreground" />
      {opcoes.map((o) => (
        <button key={o.id} type="button" onClick={() => setUnidade(o.id)} aria-pressed={valida === o.id}
          className={`whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium ${valida === o.id ? "border-primary bg-primary text-primary-foreground" : "border-border bg-background"}`}>
          {o.nome}
        </button>
      ))}
    </div>
  );
}
