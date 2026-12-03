import { useSyncExternalStore } from "react";

/** Unidade em foco na tela: "todas", "matriz" ou o id de uma filial. É só um filtro de visualização; quem manda no acesso é o servidor. */
const KEY = "tu_unidade";
const EVENTO = "tu_unidade_changed";

export function getUnidade(): string {
  if (typeof window === "undefined") return "todas";
  try { return localStorage.getItem(KEY) || "todas"; } catch { return "todas"; }
}
export function setUnidade(u: string) {
  try { localStorage.setItem(KEY, u); } catch { /* ignore */ }
  window.dispatchEvent(new Event(EVENTO));
}
function subscribe(cb: () => void) {
  window.addEventListener(EVENTO, cb);
  window.addEventListener("storage", cb);
  return () => { window.removeEventListener(EVENTO, cb); window.removeEventListener("storage", cb); };
}
export function useUnidade(): string {
  return useSyncExternalStore(subscribe, getUnidade, () => "todas");
}

/** Aplica o filtro de unidade numa consulta que tem a coluna filial_id. */
export function aplicaUnidade<T extends { is: (c: string, v: null) => T; eq: (c: string, v: string) => T }>(q: T, unidade: string): T {
  if (unidade === "todas") return q;
  return unidade === "matriz" ? q.is("filial_id", null) : q.eq("filial_id", unidade);
}

/** Esta linha entra na unidade escolhida? (para filtrar listas já carregadas) */
export function naUnidade(unidade: string, filialId: string | null | undefined): boolean {
  return unidade === "todas" || (unidade === "matriz" ? !filialId : filialId === unidade);
}

/** Em que unidade um cadastro novo deve nascer: a que está em foco; em "todas", a Matriz (ou a primeira habilitada). Retorna o filial_id (null = Matriz). */
export function filialParaCriar(filtro: string, permitidas: string[] | null | undefined): string | null {
  const alvo = filtro !== "todas" ? filtro : (!permitidas || permitidas.includes("matriz") ? "matriz" : permitidas[0]);
  return alvo === "matriz" || !alvo ? null : alvo;
}
