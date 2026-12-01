// =============================================================================
// Gestão de anfitriões — tabela, filtros, modal "novo", gaveta de detalhe.
// =============================================================================
import {
  iniciarPagina, esc, debounce, formatarData, slugify, gerarSlugAnfitriao, telParaWhatsApp,
  abrirModal, abrirGaveta, fecharGaveta, abrirMenu, toast, confirmar, icone, htmlHistoricoMov,
} from "./ui.js";
import {
  listEstagios, listGrupos, listAnfitrioes, listarEquipe, listTiposIngresso,
  listConvidadosDoAnfitriao, salvar, remover, inserirLote, atualizarEmLote, removerEmLote,
  reSincCategoriaAnfitriao, reSincResponsavelAnfitriao,
  sincAnfitriaoParticipante, desvincularAoExcluirAnfitriao,
  listParticipantesDeAnfitrioes, participanteDeCadaAnfitriao, definirSituacaoDoAnfitriao,
  listUltimasMovimentacoes, listMovimentacoes,
} from "./supabase.js";
import { APP, TIPOS_ANFITRIAO } from "./config.js";
import { multiSelects, valoresDe, casa } from "./multiselect.js";
import { montarObservacoes } from "./observacoes.js";
import { parsearTabela, lerXlsx, baixarXLSX, baixarModeloXLSX } from "./tabela.js";
import { baixarQR } from "./cracha.js";
import { avaliarPrazo, fmtDuracao, ROTULO_NIVEL, textoPrazo, resumirPrazos } from "./prazo.js";

const _iniciando = iniciarPagina("anfitrioes");
const el = (id) => document.getElementById(id);

let CTX = null;
let estagios = [], grupos = [], membrosOrg = [], tiposIngresso = [], lista = [];
// situação do anfitrião = a do participante dele: { [anfitriao_id]: situacao } e, pra gravar, { [anfitriao_id]: participante_id }
let situacoes = {}, partDe = {}, partsAnf = [];
function aplicarSituacoes() {
  const mapa = participanteDeCadaAnfitriao(lista, partsAnf);
  situacoes = Object.fromEntries(Object.entries(mapa).map(([id, p]) => [id, p.situacao || "Confirmado"]));
  partDe = Object.fromEntries(Object.entries(mapa).map(([id, p]) => [id, p.id]));
}
// Grava a situação no participante do anfitrião. Só atualiza a tela se gravou de verdade.
async function gravarSituacao(a, situacao) {
  if (!(await definirSituacaoDoAnfitriao({ ...a, participante_id: partDe[a.id] }, situacao))) return false;
  situacoes[a.id] = situacao;
  const p = partsAnf.find((x) => x.id === partDe[a.id]);
  if (p) p.situacao = situacao;
  return true;
}
// Quem não está em Participantes precisa entrar lá para ter situação. Pergunta antes, porque inclui a pessoa.
async function incluirEmParticipantes(a, situacao) {
  if (!confirmar(`${a.nome} ainda não está em Participantes.\n\nMarcar "Vai ao evento" e incluir lá com a situação "${situacao}"?`)) return false;
  const atual = a.vai === false ? await salvar("anfitrioes", { id: a.id, vai: true }) : a;
  const participanteId = await sincAnfitriaoParticipante(atual);
  if (!participanteId) throw new Error("Não foi possível incluir em Participantes.");
  await recarregarLista();
  partDe[a.id] = participanteId;
  if (!(await gravarSituacao(lista.find((x) => x.id === a.id) || atual, situacao))) {
    throw new Error("A pessoa foi incluída, mas a situação não foi gravada.");
  }
  return true;
}
// última movimentação de estágio de cada anfitrião: { [id]: { de, para, em } }
let movs = {};
const nomeEstagioMov = (id) => estagios.find((s) => s.id === id)?.nome || "Sem estágio";
// atualiza na hora o que o card mostra (o banco já gravou por trigger)
function registrarMovLocal(id, estagioAnterior, estagioNovo) {
  if ((estagioAnterior || null) === (estagioNovo || null)) return;
  movs[id] = { de: nomeEstagioMov(estagioAnterior), para: nomeEstagioMov(estagioNovo), em: new Date().toISOString() };
}
const textoMov = (id) => (movs[id] ? `${movs[id].de ? "Movido para" : "Entrou em"} ${movs[id].para} em ${formatarData(movs[id].em, true)}${movs[id].est ? " (estimado)" : ""}` : "");
// prazo do estágio atual: conta desde que o card ENTROU no estágio (última
// movimentação/entrada registrada) — não desde o cadastro. Sem registro de
// entrada → nivel "sem-data". Quem "não vai" e quem está sem estágio não contam.
function prazoDe(a) {
  if (!a.estagio_id || a.vai === false) return null;
  const r = avaliarPrazo(estagios.find((s) => s.id === a.estagio_id), movs[a.id]?.em);
  if (r) r.estimada = !!movs[a.id]?.est;
  return r;
}
const SITUACOES = ["Confirmado", "Pendente", "Fila de espera", "Pré-inscrito", "Desativado"];
const badgeSituacao = (s) =>
  ({ Confirmado: "badge-ok", Pendente: "badge-alerta", "Fila de espera": "badge-info",
     "Pré-inscrito": "badge-neutro", Desativado: "badge-erro" }[s] || "badge-neutro");
let aba = "todos";
let vista = "lista";
// filtros de lista aceitam VÁRIOS valores (arrays; [] = sem filtro)
const FILTROS_MULTI = ["grupo", "categoria", "categoriaConvidado", "responsavel", "estagio", "situacao", "prazo"];
const filtrosVazio = () => ({
  busca: "", grupo: [], categoria: [], categoriaConvidado: [], responsavel: [], estagio: [], presenca: "",
  situacao: [], prazo: [], dataDe: "", dataAte: "",
});
const filtros = filtrosVazio();
// responsável: "_nenhum_" = sem responsável; prazo: "atrasados" = amarelo + vermelho
const casaResp = (sel, uid) => !sel.length || sel.some((v) => (v === "_nenhum_" ? !uid : uid === v));
const casaPrazo = (sel, nivel) => !sel.length || sel.some((v) => (v === "atrasados" ? nivel === "amarelo" || nivel === "vermelho" : nivel === v));
const selecionados = new Set();

// Pipeline (Kanban) — mesmo padrão de Participantes, com o Estágio do funil
// já existente em Anfitriões como as colunas.
const ORDENACOES = [
  { valor: "", rotulo: "Ordem padrão" },
  { valor: "nome-asc", rotulo: "Nome (A → Z)" },
  { valor: "nome-desc", rotulo: "Nome (Z → A)" },
  { valor: "email-asc", rotulo: "E-mail (A → Z)" },
  { valor: "cadastro-desc", rotulo: "Cadastro (mais novo)" },
  { valor: "cadastro-asc", rotulo: "Cadastro (mais antigo)" },
];
let ordemPipe = {};
try { ordemPipe = JSON.parse(localStorage.getItem("anf_pipe_ordem") || "{}") || {}; } catch {}
const salvarOrdemPipe = () => { try { localStorage.setItem("anf_pipe_ordem", JSON.stringify(ordemPipe)); } catch {} };
let arrastandoEstagioId = null;

// Colunas opcionais da lista (Nome e ações são fixas). Ordem + visibilidade
// ficam salvas no navegador.
const COLUNAS = {
  tipo:      "Tipo",
  email:     "E-mail",
  telefone:  "Telefone",
  categoria: "Categoria de ingresso",
  categoriaConvidado: "Categoria liberada",
  responsavel: "Responsável",
  estagio:   "Estágio",
  situacao:  "Situação",
  presenca:  "Presença",
  enviados:  "Enviados",
  aprovados: "Aprovados",
  cadastro:  "Cadastro",
};
const COLUNAS_PADRAO = ["tipo", "email", "telefone", "situacao", "presenca", "enviados", "aprovados"];
let colunas = [...COLUNAS_PADRAO];
try {
  const s = JSON.parse(localStorage.getItem("anf_colunas") || "null");
  if (Array.isArray(s) && s.length) colunas = s.filter((c) => COLUNAS[c]);
} catch {}
const salvarColunas = () => { try { localStorage.setItem("anf_colunas", JSON.stringify(colunas)); } catch {} };

_iniciando.then((ctx) => { if (ctx) { CTX = ctx; carregar(ctx); } });

async function carregar() {
  try {
    [estagios, grupos, membrosOrg, tiposIngresso, lista, partsAnf, movs] = await Promise.all([
      listEstagios(), listGrupos(),
      CTX?.org?.id ? listarEquipe(CTX.org.id).catch(() => []) : Promise.resolve([]),
      listTiposIngresso().catch(() => []),
      listAnfitrioes(),
      listParticipantesDeAnfitrioes().catch(() => []),
      listUltimasMovimentacoes("anfitriao"),
    ]);
    aplicarSituacoes();
    el("f-situacao").innerHTML = `<option value="">Todas as situações</option>` +
      SITUACOES.map((s) => `<option>${esc(s)}</option>`).join("");
    preencherSelect(el("f-grupo"), grupos, "Todos os tipos");
    preencherSelect(el("f-estagio"), estagios, "Todos os estágios");
    el("f-categoria").innerHTML = `<option value="">Todas as categorias</option>` +
      categoriasIngresso().map((c) => `<option>${esc(c)}</option>`).join("");
    el("f-categoria-convidado").innerHTML = `<option value="">Toda categoria liberada</option>` +
      categoriasUsadas().map((c) => `<option>${esc(c)}</option>`).join("");
    el("f-responsavel").innerHTML = `<option value="">Todos os responsáveis</option>` +
      `<option value="_nenhum_">— sem responsável —</option>` +
      membrosOrg.map((m) => `<option value="${esc(m.user_id)}">${esc(m.nome || m.email)}</option>`).join("");
    el("carregando").hidden = true;
    render();
  } catch (e) {
    el("carregando").textContent = "Erro ao carregar: " + e.message;
  }
}

async function recarregarLista() {
  [lista, partsAnf, movs] = await Promise.all([
    listAnfitrioes(),
    listParticipantesDeAnfitrioes().catch(() => partsAnf),
    listUltimasMovimentacoes("anfitriao"),
  ]);
  aplicarSituacoes();
}

function preencherSelect(sel, arr, placeholder, valorAtual) {
  sel.innerHTML = `<option value="">${esc(placeholder)}</option>` +
    arr.map((x) => `<option value="${x.id}" ${[].concat(valorAtual ?? []).includes(x.id) ? "selected" : ""}>${esc(x.nome)}</option>`).join("");
}

/* ---- filtros ---- */
el("busca").addEventListener("input", debounce((e) => { filtros.busca = e.target.value.toLowerCase(); render(); }, 200));
const CAMPO_DO_FILTRO = {
  "f-grupo": "grupo", "f-categoria": "categoria", "f-categoria-convidado": "categoriaConvidado",
  "f-responsavel": "responsavel", "f-estagio": "estagio", "f-presenca": "presenca",
  "f-situacao": "situacao", "f-prazo": "prazo", "f-data-de": "dataDe", "f-data-ate": "dataAte",
};
multiSelects(Object.keys(CAMPO_DO_FILTRO).filter((id) => FILTROS_MULTI.includes(CAMPO_DO_FILTRO[id])));
Object.keys(CAMPO_DO_FILTRO).forEach((id) => {
  el(id).addEventListener("change", (e) => {
    const k = CAMPO_DO_FILTRO[id];
    filtros[k] = FILTROS_MULTI.includes(k) ? valoresDe(e.target) : e.target.value;
    render();
  });
});
function filtrosAtivos() {
  return Object.keys(filtrosVazio()).some((k) => (FILTROS_MULTI.includes(k) ? filtros[k].length : filtros[k]));
}
el("btn-toggle-filtros").onclick = () => {
  const painel = el("filtros-painel");
  painel.hidden = !painel.hidden;
  el("btn-toggle-filtros").setAttribute("aria-expanded", String(!painel.hidden));
};
el("btn-limpar-filtros").onclick = () => {
  Object.assign(filtros, filtrosVazio());
  ["busca", ...Object.keys(CAMPO_DO_FILTRO)].forEach((id) => (el(id).value = ""));  // nos de seleção múltipla, "" limpa as marcações
  render();
};
el("abas").querySelectorAll("button").forEach((b) => {
  b.onclick = () => {
    el("abas").querySelectorAll("button").forEach((x) => x.classList.remove("ativo"));
    b.classList.add("ativo");
    aba = b.dataset.aba;
    render();
  };
});
el("vistas").querySelectorAll("button").forEach((b) => {
  b.onclick = () => {
    el("vistas").querySelectorAll("button").forEach((x) => x.classList.remove("ativo"));
    b.classList.add("ativo");
    vista = b.dataset.vista;
    render();
  };
});
el("btn-nova-etapa").onclick = () => modalEstagio(null);
el("btn-novo").innerHTML = icone("mais") + "Novo anfitrião";
el("btn-novo").onclick = modalNovo;
el("btn-importar").innerHTML = icone("subir") + "Importar lista";
el("btn-importar").onclick = modalImportar;
el("btn-exportar").innerHTML = icone("baixar") + "Exportar Excel";
el("btn-exportar").onclick = () => exportar(filtrar());
el("btn-colunas").innerHTML = icone("filtro") + "Colunas";
el("btn-colunas").onclick = modalColunas;
el("barra-acoes").querySelectorAll("[data-acao]").forEach((b) => {
  b.onclick = () => acaoEmMassa(b.dataset.acao);
});

/* ---- render ---- */
function filtrar() {
  const diaDe = filtros.dataDe ? new Date(filtros.dataDe + "T00:00:00") : null;
  const diaAte = filtros.dataAte ? new Date(filtros.dataAte + "T23:59:59") : null;
  return lista.filter((a) => {
    if (aba === "ativos" && a.vai === false) return false;
    if (aba === "nao" && a.vai !== false) return false;
    // aba "todos": sem filtro por "vai"
    if (!casa(filtros.grupo, a.grupo_id)) return false;
    if (!casa(filtros.categoria, (a.ingresso || "").trim())) return false;
    if (!casa(filtros.categoriaConvidado, (a.categoria_convidado || "").trim())) return false;
    if (!casaResp(filtros.responsavel, a.responsavel_user_id)) return false;
    if (!casa(filtros.estagio, a.estagio_id)) return false;
    if (filtros.presenca === "sim" && !a.presenca) return false;
    if (filtros.presenca === "nao" && a.presenca) return false;
    if (!casa(filtros.situacao, situacaoExibida(a))) return false;
    if (filtros.prazo.length && !casaPrazo(filtros.prazo, prazoDe(a)?.nivel)) return false;
    if (diaDe && new Date(a.created_at) < diaDe) return false;
    if (diaAte && new Date(a.created_at) > diaAte) return false;
    if (filtros.busca) {
      const alvo = (a.nome + " " + (a.email || "")).toLowerCase();
      if (!alvo.includes(filtros.busca)) return false;
    }
    return true;
  });
}

// Situação mostrada pro anfitrião: a do participante dele; quem "não vai ao evento" e não está em
// Participantes aparece como Desativado.
function situacaoExibida(a) { return situacoes[a.id] || (a.vai === false ? "Desativado" : ""); }
function nomeGrupo(id) { return grupos.find((g) => g.id === id)?.nome; }
function nomeEstagio(id) { return estagios.find((s) => s.id === id)?.nome || "—"; }

// Ao entrar num estágio com "situação alvo", muda a situação do anfitrião
// (participante ligado) — igual às etapas de Participantes. Devolve a nova
// situação, ou null se não mudou nada (estágio sem alvo, já estava nela, ou
// anfitrião sem participante).
async function aplicarSituacaoDoEstagio(a, estagioId) {
  const alvo = estagios.find((s) => s.id === estagioId)?.situacao_alvo;
  if (!alvo || !partDe[a.id] || a.vai === false || situacoes[a.id] === alvo) return null;
  return (await gravarSituacao(a, alvo)) ? alvo : null;
}
function respDoGrupo(grupoId) { return grupos.find((g) => g.id === grupoId)?.responsavel_user_id || null; }

// Igual à Participantes: a categoria de ingresso manda primeiro (tem
// responsável mais específico); o Tipo é o fallback.
function responsavelAutomatico(grupoId, ingressoNome) {
  if (ingressoNome) {
    const t = tiposIngresso.find((x) => (x.nome || "").trim().toLowerCase() === ingressoNome.trim().toLowerCase());
    if (t?.responsavel_user_id) return t.responsavel_user_id;
  }
  return respDoGrupo(grupoId);
}

// Quem sobe como anfitrião entra com o Tipo "Anfitrião" por padrão — mesmo
// Tipo usado em Participantes. Cria o grupo na primeira vez que for preciso.
async function grupoAnfitriaoId() {
  const existente = grupos.find((g) => (g.nome || "").trim().toLowerCase() === "anfitrião");
  if (existente) return existente.id;
  const novo = await salvar("grupos", { nome: "Anfitrião" });
  grupos = [...grupos, novo];
  return novo.id;
}
function nomeMembro(uid) {
  const m = membrosOrg.find((x) => x.user_id === uid);
  return m ? (m.nome || m.email) : "";
}

function sincronizarBarra(dados) {
  const n = selecionados.size;
  el("barra-acoes").hidden = n === 0;
  el("sel-cont").textContent = `${n} selecionado${n === 1 ? "" : "s"}`;
  const todos = el("check-todos");
  const noFiltro = dados.filter((a) => selecionados.has(a.id)).length;
  todos.checked = dados.length > 0 && noFiltro === dados.length;
  todos.indeterminate = noFiltro > 0 && noFiltro < dados.length;
}

function renderCabecalho() {
  el("thead-anf").innerHTML =
    `<th class="col-check"><input type="checkbox" id="check-todos" aria-label="Selecionar todos" /></th>
     <th>Nome</th>
     ${colunas.map((c) => `<th>${esc(COLUNAS[c])}</th>`).join("")}
     <th></th>`;
  el("check-todos").onchange = (e) => {
    const dados = filtrar();
    if (e.target.checked) dados.forEach((a) => selecionados.add(a.id));
    else dados.forEach((a) => selecionados.delete(a.id));
    render();
  };
}

const lapis = () => `<span class="cel-lapis">${icone("editar")}</span>`;

function celulaHtml(a, c) {
  switch (c) {
    case "tipo": {
      const g = nomeGrupo(a.grupo_id);
      return `<td class="celula-edit" data-campo="tipo" title="Alterar tipo">${g ? `<span class="badge badge-laranja">${esc(g)}</span>` : `<span class="cel-tenue">—</span>`}${lapis()}</td>`;
    }
    case "email": return `<td>${esc(a.email || "—")}</td>`;
    case "telefone": return `<td>${esc(a.telefone || "—")}</td>`;
    case "categoria":
      return `<td class="celula-edit" data-campo="categoria" title="Alterar categoria de ingresso">${a.ingresso ? esc(a.ingresso) : `<span class="cel-tenue">—</span>`}${lapis()}</td>`;
    case "categoriaConvidado":
      return `<td class="celula-edit" data-campo="categoriaConvidado" title="Alterar categoria liberada">${a.categoria_convidado ? esc(a.categoria_convidado) : `<span class="cel-tenue">—</span>`}${lapis()}</td>`;
    case "responsavel": {
      const nome = nomeMembro(a.responsavel_user_id);
      return `<td class="celula-edit" data-campo="responsavel" title="Alterar responsável">${nome ? esc(nome) : `<span class="cel-tenue">—</span>`}${lapis()}</td>`;
    }
    case "estagio":
      return `<td class="celula-edit" data-campo="estagio" title="Alterar estágio"><span class="badge badge-neutro">${esc(nomeEstagio(a.estagio_id))}</span>${movs[a.id] ? `<span class="cel-sub">desde ${esc(formatarData(movs[a.id].em, true))}</span>` : ""}${(() => { const r = prazoDe(a); return r && (r.nivel === "amarelo" || r.nivel === "vermelho") ? `<span class="sla-tag ${r.nivel}" title="Amarelo após ${esc(fmtDuracao(r.prazo))}, vermelho após ${esc(fmtDuracao(r.critico))}">⏱ ${esc(fmtDuracao(r.horas))}</span>` : ""; })()}${lapis()}</td>`;
    case "situacao": {
      const s = situacaoExibida(a);
      if (!s) return `<td><span class="cel-tenue" title="Anfitrião sem participante ligado">—</span></td>`;
      if (!situacoes[a.id]) return `<td title="Não vai ao evento — marque “Vai ao evento” na gaveta para ter situação própria"><span class="badge ${badgeSituacao(s)}">${esc(s)}</span></td>`;
      return `<td class="celula-edit" data-campo="situacao" title="Alterar situação"><span class="badge ${badgeSituacao(s)}">${esc(s)}</span>${lapis()}</td>`;
    }
    case "presenca":
      return `<td class="celula-edit" data-campo="presenca" title="Alterar presença">${a.presenca ? '<span class="badge badge-ok">Sim</span>' : '<span class="badge badge-neutro">Não</span>'}${lapis()}</td>`;
    case "enviados": return `<td>${a.enviados || 0}</td>`;
    case "aprovados": return `<td>${a.aprovados || 0}</td>`;
    case "cadastro": return `<td>${esc(formatarData(a.created_at))}</td>`;
    default: return "<td>—</td>";
  }
}

async function editarCelula(id, campo, td) {
  const a = lista.find((x) => x.id === id);
  if (!a) return;
  let itens, atualValor;
  if (campo === "tipo") {
    itens = grupos.map((g) => ({ valor: g.id, rotulo: g.nome }));
    atualValor = a.grupo_id || "";
  } else if (campo === "categoria") {
    itens = [{ valor: "", rotulo: "— sem categoria —" }, ...tiposIngresso.map((t) => ({ valor: t.nome, rotulo: t.nome }))];
    atualValor = (a.ingresso || "").trim();
  } else if (campo === "categoriaConvidado") {
    itens = [{ valor: "", rotulo: "— sem categoria —" }, ...categoriasUsadas().map((c) => ({ valor: c, rotulo: c }))];
    atualValor = (a.categoria_convidado || "").trim();
  } else if (campo === "responsavel") {
    itens = [{ valor: "", rotulo: "— sem responsável —" }, ...membrosOrg.map((m) => ({ valor: m.user_id, rotulo: m.nome || m.email }))];
    atualValor = a.responsavel_user_id || "";
  } else if (campo === "estagio") {
    itens = [{ valor: "", rotulo: "Sem estágio" }, ...estagios.map((s) => ({ valor: s.id, rotulo: s.nome }))];
    atualValor = a.estagio_id || "";
  } else if (campo === "situacao") {
    itens = SITUACOES.map((s) => ({ valor: s, rotulo: s }));
    atualValor = situacaoExibida(a);
  } else if (campo === "presenca") {
    itens = [{ valor: "sim", rotulo: "Sim" }, { valor: "nao", rotulo: "Não" }];
    atualValor = a.presenca ? "sim" : "nao";
  }
  itens.forEach((it) => (it.atual = it.valor === atualValor));
  const escolha = await abrirMenu(td, itens);
  if (escolha === null || escolha === atualValor) return;
  td.classList.add("salvando");
  try {
    if (campo === "tipo") {
      const atualizado = await salvar("anfitrioes", {
        id, grupo_id: escolha || null, responsavel_user_id: responsavelAutomatico(escolha || null, a.ingresso),
      });
      Object.assign(a, atualizado);
      await sincAnfitriaoParticipante(atualizado).catch((e) => console.warn(e));
    } else if (campo === "categoria") {
      const atualizado = await salvar("anfitrioes", {
        id, ingresso: escolha || null, responsavel_user_id: responsavelAutomatico(a.grupo_id, escolha || null),
      });
      Object.assign(a, atualizado);
      await sincAnfitriaoParticipante(atualizado).catch((e) => console.warn(e));
    } else if (campo === "categoriaConvidado") {
      const atualizado = await salvar("anfitrioes", { id, categoria_convidado: escolha || null });
      Object.assign(a, atualizado);
      await reSincCategoriaAnfitriao(id, escolha || null).catch(() => {});
    } else if (campo === "responsavel") {
      const atualizado = await salvar("anfitrioes", { id, responsavel_user_id: escolha || null });
      Object.assign(a, atualizado);
      await reSincResponsavelAnfitriao(id, escolha || null).catch(() => {});
    } else if (campo === "estagio") {
      const estagioAntes = a.estagio_id;
      const atualizado = await salvar("anfitrioes", { id, estagio_id: escolha || null });
      Object.assign(a, atualizado);
      registrarMovLocal(id, estagioAntes, escolha || null);
      const novaSit = await aplicarSituacaoDoEstagio(a, escolha || null);
      if (novaSit) toast(`${a.nome}: situação → ${novaSit}.`, "ok");
    } else if (campo === "situacao") {
      if (partDe[id]) {
        if (!(await gravarSituacao(a, escolha))) throw new Error("A situação não foi gravada.");
      } else if (!(await incluirEmParticipantes(a, escolha))) {
        td.classList.remove("salvando");
        return;
      }
    } else if (campo === "presenca") {
      const atualizado = await salvar("anfitrioes", { id, presenca: escolha === "sim" });
      Object.assign(a, atualizado);
    }
    toast("Atualizado.", "ok");
    render();
  } catch (e) {
    toast(e.message, "erro");
    td.classList.remove("salvando");
  }
}

function render() {
  const noPipeline = vista === "pipeline";
  el("vista-lista").hidden = noPipeline;
  el("vista-pipeline").hidden = !noPipeline;
  el("btn-nova-etapa").hidden = !noPipeline;
  el("btn-colunas").hidden = noPipeline;
  noPipeline ? renderPipeline() : renderLista();
}

function renderLista() {
  renderCabecalho();
  const filtrada = filtrar();
  el("btn-toggle-filtros").classList.toggle("ativo", filtrosAtivos());
  el("contador").textContent = `Exibindo ${filtrada.length} de ${lista.length} anfitriões`;
  const vazio = filtrada.length === 0;
  el("wrap").hidden = vazio;
  el("vazio").hidden = !vazio;
  [...selecionados].forEach((id) => { if (!filtrada.some((a) => a.id === id)) selecionados.delete(id); });
  sincronizarBarra(filtrada);
  if (vazio) return;

  el("linhas").innerHTML = filtrada
    .map((a) => {
      return `<tr data-id="${a.id}">
        <td class="col-check"><input type="checkbox" data-check ${selecionados.has(a.id) ? "checked" : ""} /></td>
        <td><strong>${esc(a.nome)}</strong><div class="pagina-sub" style="margin:0;font-size:.75rem">${esc(a.tipo || "")}</div></td>
        ${colunas.map((c) => celulaHtml(a, c)).join("")}
        <td class="linha-acoes">
          <button class="icone-btn" data-editar title="Editar">${icone("editar")}</button>
          <button class="icone-btn so-admin" data-excluir title="Excluir">${icone("excluir")}</button>
        </td>
      </tr>`;
    })
    .join("");

  el("linhas").querySelectorAll("tr").forEach((tr) => {
    const id = tr.dataset.id;
    tr.querySelector("[data-check]").onclick = (e) => e.stopPropagation();
    tr.querySelector("[data-check]").onchange = (e) => {
      e.target.checked ? selecionados.add(id) : selecionados.delete(id);
      sincronizarBarra(filtrar());
    };
    tr.querySelectorAll(".celula-edit").forEach((td) => {
      td.onclick = (e) => { e.stopPropagation(); editarCelula(id, td.dataset.campo, td); };
    });
    tr.onclick = (e) => {
      if (e.target.closest("[data-excluir]")) return excluir(id);
      if (e.target.closest("[data-editar]")) return abrirGavetaDetalhe(id);
      if (e.target.closest("[data-check]")) return;
      abrirGavetaDetalhe(id);
    };
  });
}

/* ---- Pipeline (Kanban) ---- */
function ordenarCardsPipe(itens, chave) {
  const modo = ordemPipe[chave] || "";
  if (!modo) return itens;
  const [campo, dir] = modo.split("-");
  const mult = dir === "desc" ? -1 : 1;
  const val = (a) => campo === "cadastro"
    ? new Date(a.created_at).getTime()
    : (a[campo] || "").toString().toLowerCase();
  return [...itens].sort((a, b) => {
    const x = val(a), y = val(b);
    return (x < y ? -1 : x > y ? 1 : 0) * mult;
  });
}

function iniciaisDe(nome) {
  if (!nome) return "";
  const partes = nome.trim().split(/\s+/);
  return ((partes[0]?.[0] || "") + (partes.length > 1 ? partes[partes.length - 1][0] : "")).toUpperCase();
}

function cardAnf(a) {
  const g = nomeGrupo(a.grupo_id);
  const nomeResp = nomeMembro(a.responsavel_user_id);
  const prazo = prazoDe(a);
  return `<div class="card-part ${a.vai === false ? "card-desativado" : ""} ${prazo && (prazo.nivel === "amarelo" || prazo.nivel === "vermelho") ? "sla-" + prazo.nivel : ""}" data-id="${a.id}" draggable="true">
    <div class="card-corpo">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:start">
        <strong style="font-size:.9rem">${esc(a.nome)}</strong>
        <span style="display:flex;gap:6px;align-items:center;flex-shrink:0">
          ${g ? `<span class="badge badge-laranja" style="font-size:.65rem">${esc(g)}</span>` : ""}
          ${nomeResp ? `<span title="Responsável: ${esc(nomeResp)}" style="display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:var(--cinza-100);color:var(--texto-suave);font-size:.62rem;font-weight:700;flex-shrink:0">${esc(iniciaisDe(nomeResp))}</span>` : ""}
        </span>
      </div>
      ${(a.ingresso || "").trim() ? `<div style="margin-top:5px"><span class="chip-cat" style="font-size:.66rem">${esc(a.ingresso.trim())}</span></div>` : ""}
      <div class="pagina-sub" style="margin:2px 0 0;font-size:.72rem">${esc(a.email || a.telefone || "")}</div>
      <div style="margin-top:6px;display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        ${situacaoExibida(a) ? `<span class="badge ${badgeSituacao(situacaoExibida(a))}" style="font-size:.65rem">${esc(situacaoExibida(a))}</span>` : ""}
        ${a.presenca ? `<span class="badge badge-ok" style="font-size:.65rem">Presente</span>` : ""}
        <span class="pagina-sub" style="margin:0;font-size:.68rem">${formatarData(a.created_at)}</span>
      </div>
      ${movs[a.id] ? `<div class="pagina-sub" style="margin:6px 0 0;font-size:.68rem" title="${esc(`${movs[a.id].de} → ${movs[a.id].para}`)}">↪ ${esc(textoMov(a.id))}</div>` : ""}
      ${prazo ? `<div style="margin-top:6px"><span class="sla-tag ${prazo.nivel}" title="${esc(`${ROTULO_NIVEL[prazo.nivel]} — amarelo após ${fmtDuracao(prazo.prazo)}, vermelho após ${fmtDuracao(prazo.critico)}`)}">${esc(textoPrazo(prazo))}</span></div>` : ""}
    </div>
    <select class="select" data-mover style="margin-top:8px;font-size:.8rem;padding:6px 8px">
      <option value="">Sem estágio</option>
      ${estagios.map((s) => `<option value="${s.id}" ${s.id === a.estagio_id ? "selected" : ""}>${esc(s.nome)}</option>`).join("")}
    </select>
  </div>`;
}

function renderPipeline() {
  const dados = filtrar();
  el("btn-toggle-filtros").classList.toggle("ativo", filtrosAtivos());
  el("contador").textContent = `Exibindo ${dados.length} de ${lista.length} anfitriões`;

  const semEstagio = dados.filter((a) => !a.estagio_id);
  const colunasPipe = estagios.map((s) => ({ et: s, chave: s.id, itens: dados.filter((a) => a.estagio_id === s.id) }));
  if (semEstagio.length) colunasPipe.unshift({ et: null, chave: "sem", itens: semEstagio });

  el("kanban").innerHTML = colunasPipe
    .map(({ et, chave, itens }) => {
      const cor = et?.cor || "var(--cinza-400)";
      const ind = ordemPipe[chave] ? (ordemPipe[chave].endsWith("desc") ? " ▼" : " ▲") : "";
      const ordenados = ordenarCardsPipe(itens, chave);
      return `<div class="coluna" data-chave="${esc(chave)}">
        <div class="coluna-topo">
          ${et ? `<span class="coluna-grip so-admin" draggable="true" title="Arraste para reordenar">⠿</span>` : ""}
          <button type="button" class="coluna-titulo" data-ordenar="${esc(chave)}" title="Ordenar cards">
            <span class="ponto" style="background:${esc(cor)}"></span>
            ${esc(et ? et.nome : "Sem estágio")}<span class="ind-ordem">${ind}</span>
          </button>
          <span class="qtd">${itens.length}</span>
          ${et ? `<span class="linha-acoes coluna-acoes">
            <button type="button" class="icone-btn so-admin" data-editar-etapa="${et.id}" title="Editar estágio">${icone("editar")}</button>
            <button type="button" class="icone-btn so-admin" data-excluir-etapa="${et.id}" title="Excluir estágio">${icone("excluir")}</button>
          </span>` : ""}
        </div>
        ${et?.situacao_alvo ? `<div class="coluna-vinculo" title="Ao mover para cá, a situação vira ${esc(et.situacao_alvo)}">→ situação: <b>${esc(et.situacao_alvo)}</b></div>` : ""}
        ${et?.sla_horas ? cabecalhoPrazo(et, itens) : ""}
        <div class="coluna-corpo">
          ${ordenados.map((a) => cardAnf(a)).join("") || `<p class="pagina-sub" style="margin:8px 0;font-size:.78rem">—</p>`}
        </div>
      </div>`;
    })
    .join("") +
    `<button type="button" class="coluna coluna-nova" id="coluna-nova">${icone("mais")} Novo estágio</button>`;

  el("kanban").querySelector("#coluna-nova").onclick = () => modalEstagio(null);
  el("kanban").querySelectorAll("[data-ordenar]").forEach((b) => {
    b.onclick = () => escolherOrdemPipe(b, b.dataset.ordenar);
  });
  el("kanban").querySelectorAll("[data-editar-etapa]").forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); modalEstagio(estagios.find((x) => x.id === b.dataset.editarEtapa)); };
  });
  el("kanban").querySelectorAll("[data-excluir-etapa]").forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); excluirEstagio(estagios.find((x) => x.id === b.dataset.excluirEtapa)); };
  });

  el("kanban").querySelectorAll(".card-part").forEach((card) => {
    const id = card.dataset.id;
    card.querySelector("[data-mover]").onclick = (e) => e.stopPropagation();
    card.querySelector("[data-mover]").onchange = (e) => moverEstagio(id, e.target.value || null);
    card.querySelector(".card-corpo").onclick = () => abrirGavetaDetalhe(id);
    card.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("text/plain", id);
      e.dataTransfer.effectAllowed = "move";
      card.classList.add("arrastando");
    });
    card.addEventListener("dragend", () => card.classList.remove("arrastando"));
  });

  el("kanban").querySelectorAll(".coluna-grip").forEach((g) => {
    const col = g.closest(".coluna");
    g.addEventListener("dragstart", (e) => {
      arrastandoEstagioId = col.dataset.chave;
      e.dataTransfer.effectAllowed = "move";
      col.classList.add("etapa-arrastando");
    });
    g.addEventListener("dragend", () => {
      arrastandoEstagioId = null;
      el("kanban").querySelectorAll(".etapa-arrastando").forEach((c) => c.classList.remove("etapa-arrastando"));
    });
  });

  el("kanban").querySelectorAll(".coluna[data-chave]").forEach((col) => {
    col.addEventListener("dragover", (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; col.classList.add("drop-alvo"); });
    col.addEventListener("dragleave", (e) => { if (!col.contains(e.relatedTarget)) col.classList.remove("drop-alvo"); });
    col.addEventListener("drop", (e) => {
      e.preventDefault();
      col.classList.remove("drop-alvo");
      const chave = col.dataset.chave;
      if (arrastandoEstagioId) {
        reordenarEstagio(arrastandoEstagioId, chave);
        arrastandoEstagioId = null;
        return;
      }
      const id = e.dataTransfer.getData("text/plain");
      if (id) moverEstagio(id, chave === "sem" ? null : chave);
    });
  });
}

// linha do cabeçalho da coluna: prazo configurado + quantos cards estão em atenção/atrasados
function cabecalhoPrazo(et, itens) {
  const c = resumirPrazos(itens.map(prazoDe));
  const crit = Number(et.sla_critico_horas) > Number(et.sla_horas) ? Number(et.sla_critico_horas) : Number(et.sla_horas) * 2;
  return `<div class="coluna-vinculo coluna-prazo" title="Amarelo depois de ${fmtDuracao(Number(et.sla_horas))}, vermelho depois de ${fmtDuracao(crit)} no estágio">
    <span>⏱ prazo <b>${fmtDuracao(Number(et.sla_horas))}</b> · crítico <b>${fmtDuracao(crit)}</b></span>
    ${c.amarelo ? `<span class="sla-tag amarelo">${c.amarelo} em atenção</span>` : ""}
    ${c.vermelho ? `<span class="sla-tag vermelho">${c.vermelho} atrasado${c.vermelho === 1 ? "" : "s"}</span>` : ""}
    ${c["sem-data"] ? `<span class="sla-tag sem-data" title="Sem registro de quando entraram no estágio — o prazo começa a contar na próxima movimentação">${c["sem-data"]} sem data</span>` : ""}
  </div>`;
}

async function reordenarEstagio(dragChave, alvoChave) {
  if (dragChave === alvoChave || dragChave === "sem") return;
  const ordenados = [...estagios].sort((a, b) => (a.ordem || 0) - (b.ordem || 0));
  const from = ordenados.findIndex((e) => e.id === dragChave);
  if (from < 0) return;
  const [movido] = ordenados.splice(from, 1);
  let to = alvoChave === "sem" ? 0 : ordenados.findIndex((e) => e.id === alvoChave);
  if (to < 0) to = ordenados.length;
  ordenados.splice(to, 0, movido);

  const mudou = [];
  ordenados.forEach((e, i) => { if ((e.ordem || 0) !== i) { e.ordem = i; mudou.push(e); } });
  estagios = ordenados;
  renderPipeline();
  try {
    for (const e of mudou) await salvar("estagios", { id: e.id, ordem: e.ordem });
    preencherSelect(el("f-estagio"), estagios, "Todos os estágios", filtros.estagio);
  } catch (err) {
    toast(err.message, "erro");
    estagios = await listEstagios();
    renderPipeline();
  }
}

async function moverEstagio(id, estagioId) {
  const a = lista.find((x) => x.id === id);
  if (!a) return;
  if ((a.estagio_id || null) === (estagioId || null)) return;

  const anterior = a.estagio_id;
  a.estagio_id = estagioId; // otimista: card pula na hora
  renderPipeline();
  try {
    await salvar("anfitrioes", { id, estagio_id: estagioId });
    registrarMovLocal(id, anterior, estagioId);
    const novaSit = await aplicarSituacaoDoEstagio(a, estagioId);
    if (novaSit) toast(`${a.nome}: situação → ${novaSit}.`, "ok");
    renderPipeline();
  } catch (err) {
    a.estagio_id = anterior;
    renderPipeline();
    toast(err.message, "erro");
  }
}

async function escolherOrdemPipe(anchor, chave) {
  const itens = ORDENACOES.map((o) => ({ ...o, atual: (ordemPipe[chave] || "") === o.valor }));
  const escolha = await abrirMenu(anchor, itens);
  if (escolha === null) return;
  if (escolha) ordemPipe[chave] = escolha;
  else delete ordemPipe[chave];
  salvarOrdemPipe();
  renderPipeline();
}

function modalEstagio(et) {
  abrirModal({
    titulo: et ? "Editar estágio" : "Novo estágio",
    textoConfirmar: et ? "Salvar" : "Criar",
    corpoHtml: `
      <label class="campo"><span>Nome *</span><input class="input" name="nome" required value="${esc(et?.nome || "")}" placeholder="Ex.: Novo, Em contato, Confirmado" /></label>
      <label class="campo"><span>Ordem</span><input class="input" name="ordem" type="number" value="${et?.ordem ?? estagios.length}" /></label>
      <label class="campo"><span>Cor</span><input class="input" name="cor" type="color" value="${esc(et?.cor || "#9aa0a6")}" style="height:40px;padding:4px" /></label>
      <label class="campo"><span>Ao mover um card para este estágio, mudar a situação para</span>
        <select class="select" name="situacao_alvo">
          <option value="">Não mudar</option>
          ${SITUACOES.map((s) => `<option ${s === (et?.situacao_alvo || "") ? "selected" : ""}>${s}</option>`).join("")}
        </select></label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <label class="campo"><span>Prazo neste estágio (horas)</span>
          <input class="input" name="sla_horas" type="number" min="0" step="any" value="${esc(et?.sla_horas ?? "")}" placeholder="Ex.: 24" /></label>
        <label class="campo"><span>Vira vermelho após (horas)</span>
          <input class="input" name="sla_critico_horas" type="number" min="0" step="any" value="${esc(et?.sla_critico_horas ?? "")}" placeholder="Ex.: 48" /></label>
      </div>
      <span class="cel-tenue" style="font-size:.72rem">O card fica <b>amarelo</b> ao passar do prazo e <b>vermelho</b> ao passar do limite crítico (vazio = o dobro do prazo). Conta horas corridas desde que entrou no estágio. Deixe em branco se o estágio não tem prazo.</span>
      ${et && divergentesDoEstagio(et).length ? `<div class="aviso" style="margin:8px 0 0">
        <b>${divergentesDoEstagio(et).length}</b> anfitrião(ões) que já estão neste estágio estão com outra situação que não <b>${esc(et.situacao_alvo)}</b>
        (a regra só vale pra quem entra no estágio depois de configurada).
        <button type="button" class="btn btn-secundario btn-sm" id="etapa-aplicar-sit" style="margin-top:8px">Aplicar “${esc(et.situacao_alvo)}” a eles agora</button>
      </div>` : ""}
      ${et ? `<button type="button" class="btn btn-perigo btn-sm" id="etapa-excluir" style="margin-top:6px">Excluir estágio</button>` : ""}`,
    aoMontar: (root) => {
      root.querySelector("#etapa-excluir")?.addEventListener("click", () => {
        root.closest(".modal-fundo")?.remove();
        excluirEstagio(et);
      });
      root.querySelector("#etapa-aplicar-sit")?.addEventListener("click", () => {
        root.closest(".modal-fundo")?.remove();
        aplicarSituacaoNoEstagio(et);
      });
    },
    onConfirmar: async (form) => {
      const f = Object.fromEntries(new FormData(form));
      const horas = (v) => (Number(v) > 0 ? Number(v) : null);
      const reg = {
        nome: f.nome.trim(), ordem: Number(f.ordem) || 0, cor: f.cor || null, situacao_alvo: f.situacao_alvo || null,
        sla_horas: horas(f.sla_horas), sla_critico_horas: horas(f.sla_critico_horas),
      };
      if (reg.sla_horas && reg.sla_critico_horas && reg.sla_critico_horas <= reg.sla_horas) {
        toast("O limite vermelho precisa ser maior que o prazo (ou deixe vazio).", "erro");
        return false;
      }
      if (et) reg.id = et.id;
      try {
        await salvar("estagios", reg);
        toast("Estágio salvo.", "ok");
      } catch (e) {
        // coluna nova ainda não existe: salva sem ela e avisa pra rodar a migração
        if (/sla_horas|sla_critico/i.test(e.message || "")) {
          delete reg.sla_horas; delete reg.sla_critico_horas;
          await salvar("estagios", reg);
          toast("Estágio salvo (rode a migração 0038 para ativar o prazo).", "erro");
        } else if (/situacao_alvo|schema cache|could not find/i.test(e.message || "")) {
          delete reg.situacao_alvo;
          await salvar("estagios", reg);
          toast("Estágio salvo (rode a migração 0033 para vincular a situação).", "erro");
        } else throw e;
      }
      estagios = await listEstagios();
      preencherSelect(el("f-estagio"), estagios, "Todos os estágios", filtros.estagio);
      render();
    },
  });
}

// quem já está no estágio mas com situação diferente da que o estágio define
// (desativados ficam de fora: não ressuscita cancelamento)
function divergentesDoEstagio(et) {
  if (!et?.situacao_alvo) return [];
  return lista.filter((a) => a.estagio_id === et.id && partDe[a.id] && a.vai !== false
    && situacoes[a.id] && situacoes[a.id] !== et.situacao_alvo && situacoes[a.id] !== "Desativado");
}

// Aplica de uma vez a situação do estágio a quem já estava nele. Não dispara as
// integrações (são vários de uma vez e não é uma movimentação).
async function aplicarSituacaoNoEstagio(et) {
  const alvos = divergentesDoEstagio(et);
  if (!alvos.length) { toast("Todos já estão com essa situação.", "ok"); return; }
  if (!confirmar(`Mudar a situação de ${alvos.length} anfitrião(ões) do estágio "${et.nome}" para ${et.situacao_alvo}? As integrações não serão disparadas.`)) return;
  try {
    await atualizarEmLote("participantes", alvos.map((a) => partDe[a.id]), { situacao: et.situacao_alvo });
    toast(`${alvos.length} anfitrião(ões) agora em ${et.situacao_alvo}.`, "ok");
    await recarregarLista();
    render();
  } catch (e) { toast(e.message, "erro"); }
}

async function excluirEstagio(et) {
  if (!et) return;
  const n = lista.filter((a) => a.estagio_id === et.id).length;
  if (!confirmar(`Excluir o estágio "${et.nome}"?${n ? ` ${n} anfitrião(ões) ficam sem estágio.` : ""}`)) return;
  try {
    await remover("estagios", et.id);
    delete ordemPipe[et.id];
    salvarOrdemPipe();
    toast("Estágio excluído.", "ok");
    estagios = await listEstagios();
    filtros.estagio = filtros.estagio.filter((id) => id !== et.id);
    preencherSelect(el("f-estagio"), estagios, "Todos os estágios", filtros.estagio);
    render();
  } catch (e) { toast(e.message, "erro"); }
}

function modalColunas() {
  let ordem = [...colunas, ...Object.keys(COLUNAS).filter((c) => !colunas.includes(c))];
  const visiveis = new Set(colunas);
  const corpo = () => ordem.map((c, i) => `
    <div class="col-cfg" data-c="${c}">
      <label><input type="checkbox" data-vis ${visiveis.has(c) ? "checked" : ""} /> ${esc(COLUNAS[c])}</label>
      <span class="linha-acoes">
        <button type="button" class="icone-btn" data-mv="-1" ${i === 0 ? "disabled" : ""} aria-label="Subir">▲</button>
        <button type="button" class="icone-btn" data-mv="1" ${i === ordem.length - 1 ? "disabled" : ""} aria-label="Descer">▼</button>
      </span>
    </div>`).join("");

  abrirModal({
    titulo: "Colunas da lista",
    textoConfirmar: "Aplicar",
    corpoHtml: `<p class="pagina-sub" style="margin:0 0 12px">Marque as colunas que aparecem e use ▲ ▼ para reordenar. Nome fica sempre visível.</p>
      <div id="col-lista">${corpo()}</div>
      <button type="button" class="btn btn-fantasma btn-sm" id="col-reset" style="margin-top:8px">Restaurar padrão</button>`,
    aoMontar: (root) => {
      const redraw = () => { root.querySelector("#col-lista").innerHTML = corpo(); wire(); };
      const wire = () => {
        root.querySelectorAll(".col-cfg").forEach((row) => {
          const c = row.dataset.c;
          row.querySelector("[data-vis]").onchange = (e) => {
            e.target.checked ? visiveis.add(c) : visiveis.delete(c);
          };
          row.querySelectorAll("[data-mv]").forEach((b) => {
            b.onclick = () => {
              const i = ordem.indexOf(c);
              const j = i + Number(b.dataset.mv);
              if (j < 0 || j >= ordem.length) return;
              [ordem[i], ordem[j]] = [ordem[j], ordem[i]];
              redraw();
            };
          });
        });
      };
      wire();
      root.querySelector("#col-reset").onclick = () => {
        ordem = [...COLUNAS_PADRAO, ...Object.keys(COLUNAS).filter((c) => !COLUNAS_PADRAO.includes(c))];
        visiveis.clear();
        COLUNAS_PADRAO.forEach((c) => visiveis.add(c));
        redraw();
      };
    },
    onConfirmar: () => {
      colunas = ordem.filter((c) => visiveis.has(c));
      if (!colunas.length) colunas = [...COLUNAS_PADRAO];
      salvarColunas();
      render();
    },
  });
}

// sugestões pro campo "Categoria liberada": os Tipos de ingresso cadastrados
// + qualquer valor antigo que já tenha sido usado (mesmo que não seja mais
// um tipo de ingresso ativo)
const categoriasUsadas = () =>
  [...new Set([
    ...tiposIngresso.map((t) => (t.nome || "").trim()),
    ...lista.map((a) => (a.categoria_convidado || "").trim()),
  ].filter(Boolean))].sort();

// Categorias de ingresso do PRÓPRIO anfitrião (campo "ingresso") — pro filtro
const categoriasIngresso = () =>
  [...new Set([
    ...lista.map((a) => (a.ingresso || "").trim()),
    ...tiposIngresso.map((t) => (t.nome || "").trim()),
  ].filter(Boolean))].sort();

function emailDuplicado(email, idExcluir) {
  const alvo = (email || "").trim().toLowerCase();
  if (!alvo) return false;
  return lista.some((a) => a.id !== idExcluir && (a.email || "").trim().toLowerCase() === alvo);
}

/* ---- Novo anfitrião ---- */
function modalNovo() {
  const grupoAnfitriaoLocal = grupos.find((g) => (g.nome || "").trim().toLowerCase() === "anfitrião")?.id || "";
  abrirModal({
    titulo: "Novo anfitrião",
    textoConfirmar: "Criar",
    corpoHtml: `
      <label class="campo"><span>Papel</span>
        <select class="select" name="tipo">${TIPOS_ANFITRIAO.map((t) => `<option>${t}</option>`).join("")}</select></label>
      <label class="campo"><span>Nome completo *</span><input class="input" name="nome" required /></label>
      <label class="campo"><span>E-mail</span><input class="input" name="email" type="email" /></label>
      <label class="campo"><span>Telefone</span><input class="input" name="telefone" /></label>
      <label class="campo"><span>Tipo</span>
        <select class="select" name="grupo_id">
          ${grupoAnfitriaoLocal ? "" : `<option value="" selected>Anfitrião</option>`}
          ${grupos.map((g) => `<option value="${g.id}" ${g.id === grupoAnfitriaoLocal ? "selected" : ""}>${esc(g.nome)}</option>`).join("")}</select>
        <span class="cel-tenue" style="font-size:.72rem">Por padrão, todo anfitrião entra com o Tipo "Anfitrião" — mesmo Tipo usado em Participantes.</span></label>
      <label class="campo"><span>Categoria de ingresso</span>
        <select class="select" name="ingresso"><option value="">— sem categoria —</option>
          ${tiposIngresso.map((t) => `<option>${esc(t.nome)}</option>`).join("")}</select>
        <span class="cel-tenue" style="font-size:.72rem">A categoria dele mesmo — vai junto para Participantes.</span></label>
      <label class="campo"><span>Categoria liberada para os convidados dele</span>
        <input class="input" name="categoria_convidado" list="cats-anf" placeholder="Ex.: VIP, GOLD…" />
        <datalist id="cats-anf">${categoriasUsadas().map((c) => `<option value="${esc(c)}">`).join("")}</datalist></label>
      <label class="campo"><span>Responsável</span>
        <select class="select" name="responsavel_user_id"><option value="">—</option>
          ${membrosOrg.map((m) => `<option value="${esc(m.user_id)}">${esc(m.nome || m.email)}</option>`).join("")}</select>
        <span class="cel-tenue" style="font-size:.72rem">Preenchido sozinho conforme a Categoria de ingresso ou o Tipo, se algum deles tiver um responsável.</span></label>`,
    aoMontar: (root) => {
      const selTipo = root.querySelector('[name="grupo_id"]');
      const selIngresso = root.querySelector('[name="ingresso"]');
      const selResp = root.querySelector('[name="responsavel_user_id"]');
      const atualizarResp = () => {
        const r = responsavelAutomatico(selTipo.value, selIngresso.value || null);
        if (r) selResp.value = r;
      };
      selTipo.onchange = atualizarResp;
      selIngresso.onchange = atualizarResp;
      atualizarResp();
    },
    onConfirmar: async (form) => {
      const f = Object.fromEntries(new FormData(form));
      const email = f.email.trim();
      if (email && emailDuplicado(email, null)) {
        toast("Já existe um anfitrião cadastrado com esse e-mail.", "erro");
        return false;
      }
      const nome = f.nome.trim();
      const grupoId = f.grupo_id || (await grupoAnfitriaoId());
      const dados = {
        tipo: f.tipo, nome, email: email || null, telefone: f.telefone || null,
        grupo_id: grupoId, ingresso: f.ingresso || null, responsavel_user_id: f.responsavel_user_id || null,
        categoria_convidado: f.categoria_convidado.trim() || null,
        estagio_id: estagios[0]?.id || null,
      };
      let novo;
      for (let tentativa = 0; ; tentativa++) {
        try {
          novo = await salvar("anfitrioes", { ...dados, slug: gerarSlugAnfitriao(nome) });
          break;
        } catch (e) {
          if (tentativa < 4 && /duplicate key.*slug/i.test(e.message || "")) continue; // slug já existia, tenta outro
          throw e;
        }
      }
      await sincAnfitriaoParticipante(novo).catch((e) => console.warn(e));
      toast("Anfitrião criado.", "ok");
      await recarregarLista();
      render();
      abrirGavetaDetalhe(novo.id);
    },
  });
}

/* ---- Importar lista ---- */
const MODELO_LINHAS = [
  ["nome", "email", "telefone", "tipo", "grupo", "categoria", "categoria_convidados"],
  ["Maria Silva", "maria@exemplo.com", "11999990000", "Titular", "Turma 1", "VIP", "GOLD"],
  ["João Souza", "joao@exemplo.com", "11988887777", "Titular", "Turma 1", "", ""],
];

const ALIAS = {
  "nome completo": "nome", "e-mail": "email",
  whatsapp: "telefone", celular: "telefone", fone: "telefone",
  turma: "grupo", ingresso: "categoria", "categoria de ingresso": "categoria",
  categoria_convidados: "categoria_convidado", "categoria dos convidados": "categoria_convidado",
  "categoria liberada": "categoria_convidado", "categoria liberada para convidados": "categoria_convidado",
  "ingresso dos convidados": "categoria_convidado", "ingresso liberado": "categoria_convidado",
};

function modalImportar() {
  abrirModal({
    titulo: "Importar lista de anfitriões",
    textoConfirmar: "Importar",
    corpoHtml: `
      <p class="pagina-sub" style="margin:0 0 10px">
        Cole uma tabela (do Excel/Sheets) ou selecione um arquivo Excel (.xlsx).
        Colunas aceitas: <b>nome</b> (obrigatória), email, telefone, tipo, grupo,
        categoria (a categoria de ingresso do próprio anfitrião) e
        categoria_convidados (a categoria liberada para os convidados dele).
        Grupo (Tipo) é criado automaticamente se ainda não existir — sem essa
        coluna, o anfitrião entra com o Tipo "Anfitrião". O responsável é
        atribuído sozinho a partir da categoria de ingresso ou do Tipo, se
        algum dos dois já tiver um responsável cadastrado em Configurações.
      </p>
      <button type="button" id="imp-modelo" style="font-size:.8rem;font-weight:600;color:var(--cor-laranja-forte);background:none;border:none;padding:0;cursor:pointer;text-decoration:underline">↓ baixar modelo</button>
      <label class="campo" style="margin-top:12px"><span>Colar tabela</span>
        <textarea class="input" name="texto" rows="7" placeholder="nome,email,telefone,tipo,grupo&#10;Maria Silva,maria@exemplo.com,..."></textarea></label>
      <label class="campo"><span>…ou arquivo Excel (.xlsx)</span>
        <input class="input" type="file" name="arquivo" accept=".xlsx,.xls" /></label>
      <div class="pagina-sub" id="imp-status" style="margin:0"></div>`,
    aoMontar: (root) => {
      root.querySelector("#imp-modelo").onclick = () => baixarModeloXLSX("modelo-anfitrioes.xlsx", MODELO_LINHAS);
    },
    onConfirmar: async (form) => {
      const arquivo = form.querySelector('[name="arquivo"]').files[0];
      const linhas = arquivo
        ? await lerXlsx(arquivo, ALIAS)
        : parsearTabela(form.querySelector('[name="texto"]').value, ALIAS);
      const validas = linhas.filter((l) => (l.nome || "").trim());
      if (!validas.length) {
        toast("Nenhuma linha com nome encontrada. Confira o cabeçalho.", "erro");
        return false;
      }

      // resolve/cria grupos (Tipo) por nome; sem grupo na planilha, usa "Anfitrião"
      const mapaGrupo = new Map(grupos.map((g) => [g.nome.toLowerCase(), g.id]));
      let criouAux = false;

      for (const l of validas) {
        if (l.grupo && !mapaGrupo.has(l.grupo.toLowerCase())) {
          const g = await salvar("grupos", { nome: l.grupo.trim() });
          mapaGrupo.set(g.nome.toLowerCase(), g.id);
          grupos = [...grupos, g];
          criouAux = true;
        }
      }
      const grupoPadraoId = validas.some((l) => !l.grupo) ? await grupoAnfitriaoId() : null;
      if (grupoPadraoId) criouAux = true;

      const registros = validas.map((l) => {
        const grupoId = l.grupo ? mapaGrupo.get(l.grupo.toLowerCase()) || null : grupoPadraoId;
        const ingresso = (l.categoria || "").trim() || null;
        const nome = l.nome.trim();
        return {
          nome,
          slug: gerarSlugAnfitriao(nome),
          email: (l.email || "").trim() || null,
          telefone: (l.telefone || "").trim() || null,
          tipo: TIPOS_ANFITRIAO.includes((l.tipo || "").trim()) ? l.tipo.trim() : "Titular",
          grupo_id: grupoId,
          ingresso,
          categoria_convidado: (l.categoria_convidado || "").trim() || null,
          responsavel_user_id: responsavelAutomatico(grupoId, ingresso),
          estagio_id: estagios[0]?.id || null,
        };
      });

      const criados = await inserirLote("anfitrioes", registros);
      // anfitrião que "vai ao evento" (padrão) também entra em Participantes
      for (const novo of criados.filter((a) => a.vai !== false)) {
        await sincAnfitriaoParticipante(novo).catch((e) => console.warn(e));
      }
      const ignoradas = linhas.length - validas.length;
      toast(
        `${registros.length} anfitrião(ões) importado(s).` +
          (ignoradas ? ` ${ignoradas} linha(s) sem nome ignorada(s).` : ""),
        "ok"
      );
      if (criouAux) grupos = await listGrupos();
      preencherSelect(el("f-grupo"), grupos, "Todos os tipos", filtros.grupo);
      await recarregarLista();
      render();
    },
  });
}

/* ---- Exportar ---- */
async function exportar(dados) {
  if (!dados.length) { toast("Nada para exportar.", "erro"); return; }
  await baixarXLSX("anfitrioes.xlsx", dados, [
    { chave: "nome", rotulo: "Nome" },
    { chave: "tipo", rotulo: "Papel" },
    { rotulo: "Tipo", valor: (a) => nomeGrupo(a.grupo_id) || "" },
    { chave: "ingresso", rotulo: "Categoria de ingresso" },
    { chave: "email", rotulo: "E-mail" },
    { chave: "telefone", rotulo: "Telefone" },
    { rotulo: "Responsável", valor: (a) => nomeMembro(a.responsavel_user_id) },
    { rotulo: "Estágio", valor: (a) => nomeEstagio(a.estagio_id) },
    { rotulo: "Situação", valor: (a) => situacaoExibida(a) },
    { rotulo: "No estágio desde", valor: (a) => (movs[a.id]?.em ? formatarData(movs[a.id].em, true) : "") },
    { rotulo: "Tempo no estágio (h)", valor: (a) => { const r = prazoDe(a); return r && r.horas != null ? Math.round(r.horas * 10) / 10 : ""; } },
    { rotulo: "Prazo do estágio", valor: (a) => { const r = prazoDe(a); return r ? ROTULO_NIVEL[r.nivel] : ""; } },
    { chave: "categoria_convidado", rotulo: "Categoria liberada" },
    { rotulo: "Vai ao evento", valor: (a) => (a.vai !== false ? "Sim" : "Não") },
    { rotulo: "Presença", valor: (a) => (a.presenca ? "Sim" : "Não") },
    { rotulo: "Enviados", valor: (a) => a.enviados || 0 },
    { rotulo: "Aprovados", valor: (a) => a.aprovados || 0 },
    { rotulo: "Confirmados", valor: (a) => a.confirmados || 0 },
    { rotulo: "Cadastro", valor: (a) => formatarData(a.created_at) },
  ]);
  toast("Arquivo gerado.", "ok");
}

/* ---- Gaveta de detalhe ---- */
async function abrirGavetaDetalhe(id) {
  const a = lista.find((x) => x.id === id);
  if (!a) return;
  const convidados = await listConvidadosDoAnfitriao(id).catch(() => []);
  // organização com domínio próprio (Plataforma → editar organização) gera os
  // links de convite/painel nesse domínio, em vez do domínio padrão da plataforma
  const base = CTX?.org?.dominio
    ? `https://${CTX.org.dominio}`
    : location.origin + location.pathname.replace(/\/admin\/.*/, "");
  const linkConvite = `${base}${APP.urlConvitePublico}-${a.slug}` +
    `?utm_source=anfitriao&utm_medium=${slugify(a.nome)}` +
    (a.grupo_id ? `&utm_campaign=${slugify(nomeGrupo(a.grupo_id) || "")}` : "");
  const linkPainel = `${base}${APP.urlPainelAnfitriao}-${a.slug}`;

  abrirGaveta(
    `${esc(a.nome)}`,
    `
    <div class="secao">
      <span class="badge badge-laranja">${esc(nomeEstagio(a.estagio_id))}</span>
      ${a.grupo_id ? `<span class="badge badge-neutro">${esc(nomeGrupo(a.grupo_id))}</span>` : ""}
      ${a.participante_id ? `<span class="badge badge-info" title="Sincronizado pela chave e-mail">Também em Participantes</span>` : ""}
      <span class="badge badge-neutro">Criado em ${formatarData(a.created_at)}</span>
    </div>

    <div class="secao">
      <h4>Contato</h4>
      <label class="campo"><span>E-mail</span><input class="input" id="d-email" value="${esc(a.email || "")}" /></label>
      <label class="campo"><span>Telefone</span><input class="input" id="d-telefone" value="${esc(a.telefone || "")}" /></label>
      ${telParaWhatsApp(a.telefone) ? `<a class="btn btn-secundario" href="${telParaWhatsApp(a.telefone)}" target="_blank" rel="noopener">Abrir WhatsApp</a>` : ""}
    </div>

    <div class="secao">
      <h4>Gestão</h4>
      <label class="campo"><span>Responsável</span>
        <select class="select" id="d-resp"><option value="">—</option>
          ${membrosOrg.map((m) => `<option value="${esc(m.user_id)}" ${m.user_id === a.responsavel_user_id ? "selected" : ""}>${esc(m.nome || m.email)}</option>`).join("")}
          ${a.responsavel_user_id && !membrosOrg.some((m) => m.user_id === a.responsavel_user_id) ? `<option value="${esc(a.responsavel_user_id)}" selected>Responsável atual</option>` : ""}</select></label>
      <label class="campo"><span>Tipo</span>
        <select class="select" id="d-grupo"><option value="">—</option>
          ${grupos.map((g) => `<option value="${g.id}" ${g.id === a.grupo_id ? "selected" : ""}>${esc(g.nome)}</option>`).join("")}</select></label>
      <label class="campo"><span>Categoria de ingresso</span>
        <select class="select" id="d-ingresso"><option value="">— sem categoria —</option>
          ${tiposIngresso.map((t) => `<option ${t.nome === a.ingresso ? "selected" : ""}>${esc(t.nome)}</option>`).join("")}</select></label>
      <label class="campo"><span>Categoria liberada para os convidados dele</span>
        <input class="input" id="d-categoria-convidado" list="cats-anf" value="${esc(a.categoria_convidado || "")}" placeholder="Ex.: VIP, GOLD…" />
        <datalist id="cats-anf">${categoriasUsadas().map((c) => `<option value="${esc(c)}">`).join("")}</datalist></label>
      <label class="campo"><span>Estágio do funil</span>
        <select class="select" id="d-estagio"><option value="">—</option>
          ${estagios.map((s) => `<option value="${s.id}" ${s.id === a.estagio_id ? "selected" : ""}>${esc(s.nome)}</option>`).join("")}</select></label>
      <div class="campo"><span>Movimentações no funil</span>
        <div id="d-historico-mov"><p class="pagina-sub" style="margin:0">Carregando…</p></div></div>
      ${situacoes[a.id] ? `<label class="campo"><span>Situação</span>
        <select class="select" id="d-situacao">
          ${SITUACOES.map((s) => `<option ${s === situacoes[a.id] ? "selected" : ""}>${s}</option>`).join("")}</select></label>`
        : a.vai === false ? `<div class="campo"><span>Situação</span>
        <div><span class="badge ${badgeSituacao("Desativado")}">Desativado</span></div>
        <span class="cel-tenue" style="font-size:.72rem">Não vai ao evento e não está em Participantes. Marque “Vai ao evento” e salve para ter situação própria.</span></div>` : ""}
      <label class="campo" style="display:flex;gap:8px;align-items:center">
        <input type="checkbox" id="d-vai" ${a.vai !== false ? "checked" : ""} /> <span style="margin:0">Vai ao evento</span></label>
      <label class="campo" style="display:flex;gap:8px;align-items:center">
        <input type="checkbox" id="d-presenca" ${a.presenca ? "checked" : ""} /> <span style="margin:0">Presença confirmada</span></label>
      <button class="btn btn-primario" id="d-salvar">Salvar alterações</button>
    </div>

    <div class="secao">
      <h4>Observações</h4>
      <div id="d-obs-box"></div>
    </div>

    <div class="secao">
      <h4>Links</h4>
      ${linkBox("Link de convite", linkConvite, true)}
      ${linkBox("Painel do anfitrião", linkPainel)}
    </div>

    <div class="secao">
      <h4>Convidados (${convidados.length})</h4>
      ${
        convidados.length
          ? convidados
              .map(
                (c) => `<div style="display:flex;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid var(--cinza-100)">
          <span style="font-size:.85rem">${esc(c.nome || "—")}</span>
          <span class="badge ${badgeStatus(c.status)}">${esc(c.status)}</span></div>`
              )
              .join("")
          : `<p class="pagina-sub" style="margin:0">Nenhum convidado ainda.</p>`
      }
    </div>

    <div class="secao zona-perigo so-admin">
      <p>Excluir remove o anfitrião e todos os convidados dele.</p>
      <button class="btn btn-perigo" id="d-excluir">Excluir anfitrião</button>
    </div>`
  );

  const g = document.getElementById("gaveta");
  listMovimentacoes("anfitriao", a.id)
    .then((hist) => { const box = g.querySelector("#d-historico-mov"); if (box) box.innerHTML = htmlHistoricoMov(hist, nomeMembro); })
    .catch(() => { const box = g.querySelector("#d-historico-mov"); if (box) box.innerHTML = `<p class="pagina-sub" style="margin:0">Histórico indisponível (rode a migração 0037).</p>`; });
  montarObservacoes(g.querySelector("#d-obs-box"), { tipo: "anfitriao", id: a.id, tabela: "anfitrioes", legado: a.observacao });
  const atualizarRespGaveta = () => {
    const r = responsavelAutomatico(g.querySelector("#d-grupo").value, g.querySelector("#d-ingresso").value || null);
    if (r) g.querySelector("#d-resp").value = r;
  };
  g.querySelector("#d-grupo").onchange = atualizarRespGaveta;
  g.querySelector("#d-ingresso").onchange = atualizarRespGaveta;
  g.querySelector("#d-salvar").onclick = async () => {
    try {
      const emailNovo = g.querySelector("#d-email").value.trim();
      if (emailNovo && emailDuplicado(emailNovo, a.id)) {
        toast("Já existe outro anfitrião cadastrado com esse e-mail.", "erro");
        return;
      }
      const catConv = g.querySelector("#d-categoria-convidado").value.trim() || null;
      const atualizado = await salvar("anfitrioes", {
        id: a.id,
        email: emailNovo || null,
        telefone: g.querySelector("#d-telefone").value.trim() || null,
        responsavel_user_id: g.querySelector("#d-resp").value || null,
        grupo_id: g.querySelector("#d-grupo").value || null,
        ingresso: g.querySelector("#d-ingresso").value || null,
        categoria_convidado: catConv,
        estagio_id: g.querySelector("#d-estagio").value || null,
        vai: g.querySelector("#d-vai").checked,
        presenca: g.querySelector("#d-presenca").checked,
      });
      if (catConv !== (a.categoria_convidado || null)) {
        await reSincCategoriaAnfitriao(a.id, catConv).catch(() => {});
      }
      if (atualizado.responsavel_user_id !== (a.responsavel_user_id || null)) {
        await reSincResponsavelAnfitriao(a.id, atualizado.responsavel_user_id).catch(() => {});
      }
      await sincAnfitriaoParticipante(atualizado).catch((e) => console.warn(e));
      // situação escolhida à mão manda; senão, mudar de estágio aplica o alvo dele
      const sitEscolhida = g.querySelector("#d-situacao")?.value;
      const sitAntes = situacoes[a.id];
      const mudouEstagio = (a.estagio_id || null) !== (atualizado.estagio_id || null);
      await recarregarLista();
      const fresco = lista.find((x) => x.id === a.id) || atualizado;
      if (sitEscolhida && sitEscolhida !== sitAntes) {
        if (!(await gravarSituacao(fresco, sitEscolhida))) {
          toast("Os outros dados foram salvos, mas a situação não: a pessoa não está mais em Participantes.", "erro");
          render();
          fecharGaveta();
          return;
        }
      } else if (mudouEstagio) {
        await aplicarSituacaoDoEstagio(fresco, atualizado.estagio_id || null).catch((e) => console.warn(e));
      }
      toast("Anfitrião atualizado.", "ok");
      render();
      fecharGaveta();
    } catch (e) {
      toast(e.message, "erro");
    }
  };
  g.querySelector("#d-excluir").onclick = () => excluir(a.id);
  g.querySelectorAll("[data-copiar]").forEach((b) => {
    b.onclick = () => {
      navigator.clipboard.writeText(b.dataset.copiar).then(() => toast("Link copiado.", "ok"));
    };
  });
  g.querySelectorAll("[data-baixar-qr]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      const ok = await baixarQR(b.dataset.baixarQr, `convite-${a.slug}.gif`).catch(() => false);
      b.disabled = false;
      if (!ok) toast("Não foi possível gerar o QR Code.", "erro");
    };
  });
}

function linkBox(rotulo, url, comQr) {
  return `<div class="campo">
    <span>${esc(rotulo)}</span>
    <div style="display:flex;gap:6px">
      <input class="input" readonly value="${esc(url)}" style="font-size:.78rem" />
      <button class="icone-btn" data-copiar="${esc(url)}" title="Copiar link" aria-label="Copiar link">${icone("copiar")}</button>
      <a class="icone-btn" href="${esc(url)}" target="_blank" rel="noopener" title="Abrir em outra aba" aria-label="Abrir em outra aba" style="text-decoration:none">${icone("externo")}</a>
      ${comQr ? `<button class="icone-btn" data-baixar-qr="${esc(url)}" title="Baixar QR Code" aria-label="Baixar QR Code">${icone("baixar")}</button>` : ""}
    </div>
  </div>`;
}

async function excluir(id) {
  const a = lista.find((x) => x.id === id);
  if (!confirmar(`Excluir "${a?.nome}" e seus convidados?`)) return;
  try {
    await desvincularAoExcluirAnfitriao(a).catch(() => {});
    await remover("anfitrioes", id);
    toast("Anfitrião excluído.", "ok");
    fecharGaveta();
    await recarregarLista();
    render();
  } catch (e) {
    toast(e.message, "erro");
  }
}

/* ---- Ações em massa ---- */
async function acaoEmMassa(acao) {
  const ids = [...selecionados];
  if (!ids.length && acao !== "limpar") return;

  if (acao === "limpar") { selecionados.clear(); render(); return; }

  if (acao === "exportar") {
    exportar(lista.filter((a) => selecionados.has(a.id)));
    return;
  }

  if (acao === "excluir") {
    if (!confirmar(`Excluir ${ids.length} anfitrião(ões) e seus convidados?`)) return;
    try {
      for (const id of ids) {
        await desvincularAoExcluirAnfitriao(lista.find((x) => x.id === id)).catch(() => {});
      }
      await removerEmLote("anfitrioes", ids);
      selecionados.clear();
      toast(`${ids.length} anfitrião(ões) excluído(s).`, "ok");
      await recarregarLista();
      render();
    } catch (e) { toast(e.message, "erro"); }
    return;
  }

  if (acao === "presente" || acao === "ausente") {
    try {
      await atualizarEmLote("anfitrioes", ids, { presenca: acao === "presente" });
      selecionados.clear();
      toast(`Presença atualizada para ${ids.length} anfitrião(ões).`, "ok");
      await recarregarLista();
      render();
    } catch (e) { toast(e.message, "erro"); }
    return;
  }

  // tipo / categoria / responsável / estágio / vai ao evento → menu ancorado no botão
  const btn = el("barra-acoes").querySelector(`[data-acao="${acao}"]`);
  let itens;
  if (acao === "tipo") itens = grupos.map((g) => ({ valor: g.id, rotulo: g.nome }));
  else if (acao === "categoria") itens = [{ valor: "", rotulo: "— sem categoria —" }, ...tiposIngresso.map((t) => ({ valor: t.nome, rotulo: t.nome }))];
  else if (acao === "estagio") itens = [{ valor: "", rotulo: "Sem estágio" }, ...estagios.map((s) => ({ valor: s.id, rotulo: s.nome }))];
  else if (acao === "vai") itens = [{ valor: "sim", rotulo: "Sim" }, { valor: "nao", rotulo: "Não" }];
  else itens = [{ valor: "", rotulo: "Sem responsável" }, ...membrosOrg.map((m) => ({ valor: m.user_id, rotulo: m.nome || m.email }))];
  const escolha = await abrirMenu(btn, itens);
  if (escolha === null) return;
  try {
    if (acao === "responsavel") {
      await atualizarEmLote("anfitrioes", ids, { responsavel_user_id: escolha || null });
    } else if (acao === "estagio") {
      await atualizarEmLote("anfitrioes", ids, { estagio_id: escolha || null });
      for (const a of lista.filter((x) => selecionados.has(x.id))) {
        await aplicarSituacaoDoEstagio(a, escolha || null).catch((e) => console.warn(e));
      }
    } else if (acao === "vai") {
      await atualizarEmLote("anfitrioes", ids, { vai: escolha === "sim" });
      await recarregarLista();
      for (const a of lista.filter((x) => selecionados.has(x.id))) {
        await sincAnfitriaoParticipante(a).catch((e) => console.warn(e));
      }
    } else {
      // tipo/categoria: o responsável (que depende dos dois juntos) é
      // recalculado por linha, igual em Participantes
      const patch = acao === "tipo" ? { grupo_id: escolha || null } : { ingresso: escolha || null };
      await atualizarEmLote("anfitrioes", ids, patch);
      await recarregarLista();
      for (const a of lista.filter((x) => selecionados.has(x.id))) {
        const atualizado = await salvar("anfitrioes", {
          id: a.id, responsavel_user_id: responsavelAutomatico(a.grupo_id, a.ingresso),
        }).catch((e) => { console.warn(e); return null; });
        if (atualizado) await sincAnfitriaoParticipante(atualizado).catch((e) => console.warn(e));
      }
    }
    selecionados.clear();
    toast(`${ids.length} anfitrião(ões) atualizado(s).`, "ok");
    await recarregarLista();
    render();
  } catch (e) { toast(e.message, "erro"); }
}

function badgeStatus(s) {
  return { Pendente: "badge-alerta", Aprovado: "badge-info", Recusado: "badge-erro", Confirmado: "badge-ok" }[s] || "badge-neutro";
}
