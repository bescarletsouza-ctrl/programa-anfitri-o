// =============================================================================
// Filtros de FATURAMENTO e dos CAMPOS PERSONALIZADOS na lista de Participantes.
// O grupo é montado sozinho a partir dos campos ativos do evento:
//   • escolha única / múltipla escolha → caixinhas (pode marcar vários);
//   • texto com poucas respostas diferentes → caixinhas; com muitas → "contém…".
// Um campo personalizado chamado "Faturamento" é somado ao filtro de Faturamento (não aparece repetido).
// =============================================================================
import { esc, debounce, normalizarFaturamento, ordenarFaixas } from "./ui.js";
import { multiSelect } from "./multiselect.js";

export const VAZIO = "_vazio_";
const ROTULO_VAZIO = "— não preenchido —";
const MAX_OPCOES_TEXTO = 30;

const semAcento = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const ehFaturamento = (campo) => semAcento(campo.nome) === "faturamento";

// respostas de um participante num campo, sempre como lista de textos ([] = não preenchido)
export function respostas(p, chave) {
  const v = p.campos_extra?.[chave];
  return (Array.isArray(v) ? v : [v]).map((x) => String(x ?? "").trim()).filter(Boolean);
}
// faturamento: o do cadastro; se vazio, o do campo personalizado "Faturamento" (quando existir)
export function faturamentoDe(p, campos) {
  const direto = normalizarFaturamento(p.faturamento);
  if (direto) return direto;
  for (const c of campos.filter(ehFaturamento)) {
    const v = normalizarFaturamento(respostas(p, c.chave)[0]);
    if (v) return v;
  }
  return "";
}

const camposFiltraveis = (campos) => campos.filter((c) => c.ativo && !ehFaturamento(c));

// o participante passa nos filtros? filtros = { faturamento: [], extras: { chave: [valores] | "texto" } }
export function passaNosCampos(p, filtros, campos) {
  if (filtros.faturamento?.length && !filtros.faturamento.includes(faturamentoDe(p, campos) || VAZIO)) return false;
  for (const [chave, escolha] of Object.entries(filtros.extras || {})) {
    if (!escolha?.length) continue;
    const dele = respostas(p, chave);
    if (typeof escolha === "string") {
      if (!semAcento(dele.join(" ")).includes(semAcento(escolha))) return false;
    } else if (!(dele.length ? dele.some((v) => escolha.includes(v)) : escolha.includes(VAZIO))) return false;
  }
  return true;
}

export const camposFiltrando = (filtros) =>
  !!(filtros.faturamento?.length || Object.values(filtros.extras || {}).some((v) => v?.length));

// o que cada filtro oferece: { id, nome, modo: "opcoes" | "texto", opcoes: [{valor, rotulo}] }
export function definirFiltros(participantes, campos) {
  const comVazio = (lista, temVazio) => [
    ...lista.map((v) => ({ valor: v, rotulo: v })),
    ...(temVazio ? [{ valor: VAZIO, rotulo: ROTULO_VAZIO }] : []),
  ];
  const faixas = new Set();
  let semFaturamento = false;
  participantes.forEach((p) => { const f = faturamentoDe(p, campos); if (f) faixas.add(f); else semFaturamento = true; });
  const defs = faixas.size
    ? [{ id: "faturamento", nome: "Faturamento", modo: "opcoes", opcoes: comVazio([...faixas].sort(ordenarFaixas), semFaturamento) }]
    : [];

  camposFiltraveis(campos).forEach((c) => {
    const usadas = new Set();
    let temVazio = false;
    participantes.forEach((p) => { const r = respostas(p, c.chave); if (r.length) r.forEach((v) => usadas.add(v)); else temVazio = true; });
    const escolha = c.tipo === "unica_escolha" || c.tipo === "multipla_escolha";
    if (!escolha && usadas.size > MAX_OPCOES_TEXTO) {
      defs.push({ id: `campo:${c.chave}`, chave: c.chave, nome: c.nome, modo: "texto", opcoes: [] });
      return;
    }
    // escolha: primeiro as opções configuradas (na ordem), depois respostas antigas que não estão mais nelas
    const configuradas = escolha ? (c.opcoes || []).map((o) => String(o).trim()).filter(Boolean) : [];
    const outras = [...usadas].filter((v) => !configuradas.includes(v)).sort((a, b) => a.localeCompare(b, "pt-BR", { numeric: true }));
    defs.push({ id: `campo:${c.chave}`, chave: c.chave, nome: c.nome, modo: "opcoes", opcoes: comVazio([...configuradas, ...outras], temVazio) });
  });
  return defs;
}

const opcoesHtml = (def) => `<option value="">Todos</option>`
  + def.opcoes.map((o) => `<option value="${esc(o.valor)}">${esc(o.rotulo)}</option>`).join("");

// cria (ou atualiza, mantendo o que está marcado) os filtros dentro de `grupo`; aoMudar() refiltra a lista
export function montarFiltrosCampos(grupo, participantes, campos, filtros, aoMudar) {
  const linha = grupo.querySelector(".filtros-linha");
  const defs = definirFiltros(participantes, campos);
  grupo.hidden = !defs.length;
  const assinatura = JSON.stringify(defs.map((d) => [d.id, d.modo, d.nome]));
  const guardar = (def, valor) => {
    if (def.id === "faturamento") filtros.faturamento = valor;
    else filtros.extras[def.chave] = valor;
  };

  if (linha.dataset.assinatura === assinatura) {
    defs.filter((d) => d.modo === "opcoes").forEach((d) => {
      const sel = linha.querySelector(`[data-filtro="${CSS.escape(d.id)}"]`);
      const html = opcoesHtml(d);
      if (sel.dataset.html === html) return;
      // uma resposta marcada pode ter deixado de existir: sai da seleção (senão o filtro esconderia todo mundo)
      const marcados = [...(sel.valores || [])].filter((v) => d.opcoes.some((o) => o.valor === v));
      sel.innerHTML = html;
      sel.dataset.html = html;
      sel.valores = marcados;
      guardar(d, marcados);
    });
    return;
  }

  linha.dataset.assinatura = assinatura;
  filtros.faturamento = [];
  filtros.extras = {};
  linha.innerHTML = defs.map((d) => `<div class="campo"><span>${esc(d.nome)}</span>${d.modo === "texto"
    ? `<input class="input" data-filtro="${esc(d.id)}" placeholder="contém…" aria-label="${esc(d.nome)}: contém" />`
    : `<select class="select" data-filtro="${esc(d.id)}" aria-label="${esc(d.nome)}"></select>`}</div>`).join("");
  defs.forEach((d) => {
    const el = linha.querySelector(`[data-filtro="${CSS.escape(d.id)}"]`);
    if (d.modo === "texto") {
      el.addEventListener("input", debounce(() => { guardar(d, el.value.trim()); aoMudar(); }, 200));
      return;
    }
    el.innerHTML = opcoesHtml(d);
    el.dataset.html = opcoesHtml(d);
    multiSelect(el);
    el.onchange = () => { guardar(d, [...el.valores]); aoMudar(); };
  });
}

// botão "Limpar tudo": zera os controles (o estado em `filtros` é zerado pela tela)
export function limparControlesCampos(grupo) {
  grupo.querySelectorAll("[data-filtro]").forEach((c) => { c.value = ""; });
}
