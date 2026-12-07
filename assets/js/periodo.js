// =============================================================================
// Período do evento nos painéis. Os gráficos diários vão até HOJE; quando o evento já acabou, param no último dia
// dele (data de término ou, se vazia, a data de início). Sem a coluna data_fim no banco (migração 0057) nada muda.
// =============================================================================

// → { dia: Date (meia-noite local), iso: "AAAA-MM-DD", encerrado: boolean }
export function ultimoDiaDosGraficos(evento) {
  const hoje = new Date();
  hoje.setHours(0, 0, 0, 0);
  const fim = evento && "data_fim" in evento ? evento.data_fim || evento.data_evento : null;
  const dia = fim ? new Date(`${fim}T00:00:00`) : null;
  if (dia && dia < hoje) return { dia, iso: fim, encerrado: true };
  const p = (n) => String(n).padStart(2, "0");
  return { dia: hoje, iso: `${hoje.getFullYear()}-${p(hoje.getMonth() + 1)}-${p(hoje.getDate())}`, encerrado: false };
}

// "2026-12-05" → "05/12/2026" (sem passar por fuso, que jogaria a data pro dia anterior)
export const dataDoEventoBR = (iso) => (iso ? String(iso).slice(0, 10).split("-").reverse().join("/") : "");
