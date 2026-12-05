import { useSyncExternalStore } from "react";

/** Empresa do grupo em que o dono está atuando agora (cada unidade é uma empresa separada). Guardada junto com o id do dono para não valer em outro login. */
const KEY = "tu_empresa_ativa";
const EVENTO = "tu_empresa_ativa_changed";
export type EmpresaAtiva = { dono: string; empresa: string; nome: string } | null;

export function getEmpresaAtiva(): EmpresaAtiva {
  if (typeof window === "undefined") return null;
  try { const raw = localStorage.getItem(KEY); return raw ? (JSON.parse(raw) as EmpresaAtiva) : null; } catch { return null; }
}
export function setEmpresaAtiva(v: EmpresaAtiva) {
  try { if (v) localStorage.setItem(KEY, JSON.stringify(v)); else localStorage.removeItem(KEY); } catch { /* ignore */ }
  window.dispatchEvent(new Event(EVENTO));
}
function subscribe(cb: () => void) {
  window.addEventListener(EVENTO, cb);
  window.addEventListener("storage", cb);
  return () => { window.removeEventListener(EVENTO, cb); window.removeEventListener("storage", cb); };
}
let ultimoRaw: string | null = null, ultimoVal: EmpresaAtiva = null;
function snapshot(): EmpresaAtiva {
  let raw: string | null = null;
  try { raw = localStorage.getItem(KEY); } catch { /* ignore */ }
  if (raw !== ultimoRaw) { ultimoRaw = raw; try { ultimoVal = raw ? JSON.parse(raw) : null; } catch { ultimoVal = null; } }
  return ultimoVal;
}
export function useEmpresaAtiva(): EmpresaAtiva { return useSyncExternalStore(subscribe, snapshot, () => null); }
