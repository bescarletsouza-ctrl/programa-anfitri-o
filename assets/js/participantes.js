// =============================================================================
// Participantes do evento — visão Lista (tabela) e visão Pipeline (kanban).
// Lista manual. tipo "Anfitrião" também cria/vincula um registro em anfitrioes.
// Lista: edição inline (Tipo/Pagamento/Etapa), seleção múltipla + ações em
// massa, filtro de presença, paginação e crachá pela gaveta.
// =============================================================================
import {
  iniciarPagina, esc, debounce, formatarData, abrirModal, abrirGaveta,
  fecharGaveta, toast, confirmar, icone, abrirMenu, normalizarFaturamento, htmlHistoricoMov, souAgente,
} from "./ui.js";
import {
  listParticipantes, listEtapasParticipante, listAtividades, listCheckins, listTiposIngresso, listGrupos,
  listCamposPersonalizados,
  salvar, remover, inserirLote, atualizarEmLote, removerEmLote, registrarCheckin, listarEquipe,
  sincParticipanteAnfitriao, desvincularAoExcluirParticipante, dispararIntegracoes, definirStatusConvidado,
  listEventos, eventoAtivo, transferirParticipantes,
  listUltimasMovimentacoes, listMovimentacoes,
} from "./supabase.js";
import { STATUS_CONVIDADO } from "./config.js";
import { multiSelects, valoresDe, casa } from "./multiselect.js";
import { montarFiltrosCampos, limparControlesCampos, passaNosCampos, camposFiltrando } from "./filtros-campos.js";
import { montarObservacoes } from "./observacoes.js";
import { eventoNome, eventoId } from "./evento.js";
import { imprimirCracha, imprimirCrachas } from "./cracha.js";
import { parsearTabela, lerXlsx, baixarXLSX, baixarModeloXLSX, normalizarCab, colunasCamposExtras } from "./tabela.js";
import { abrirEnvioEmail } from "./email.js";
import { avaliarPrazo, fmtDuracao, ROTULO_NIVEL, textoPrazo, resumirPrazos } from "./prazo.js";

const _iniciando = iniciarPagina("participantes");
const el = (id) => document.getElementById(id);

const TIPOS_PADRAO = ["Convidado", "Anfitrião", "Acompanhante", "Comprador", "Membro", "Outro"];
let TIPOS = [...TIPOS_PADRAO];

// Tipos que o evento oferece: os cadastrados (grupos). Mas evento que só tem o
// "Anfitrião" (criado sozinho pela Gestão de anfitriões) ainda não configurou
// tipos próprios — nesse caso os padrões continuam disponíveis, senão o campo
// Tipo ficaria com uma única opção.
function tiposDisponiveis(grupos) {
  const nomes = grupos.map((g) => g.nome);
  const temProprios = nomes.some((n) => (n || "").trim().toLowerCase() !== "anfitrião");
  return temProprios ? nomes : [...new Set([...TIPOS_PADRAO, ...nomes])];
}
// "Externo" = veio de integração (webhook) sem confirmação de pagamento
const PAGAMENTOS = ["Gratuito", "Pago", "Convidado", "Externo", "Cancelado", "Reembolsado"];
const SITUACOES = ["Confirmado", "Pendente", "Fila de espera", "Pré-inscrito", "Desativado"];
const FAIXAS = [
  "Não faturo ainda", "Até 50 mil/mês", "50 mil – 150 mil/mês", "150 mil – 500 mil/mês",
  "500 mil – 1 milhão/mês", "1 milhão – 5 milhões/mês", "5 milhões – 10 milhões/mês",
  "Acima de 10 milhões/mês",
];
const POR_PAGINA = 50;

// Colunas opcionais da lista (Nome e ações são fixas). Ordem + visibilidade
// ficam salvas no navegador. Campos personalizados ativos entram como colunas
// extras ("campo_<chave>"), mescladas em COLUNAS depois de carregar (mesclarColunasCampos).
const COLUNAS_BASE = {
  codigo:     "Código",
  tipo:       "Tipo",
  categoria:  "Categoria",
  responsavel: "Responsável",
  situacao:   "Situação",
  statusConvite: "Status do convite",
  pagamento:  "Pagamento",
  valorpago:  "Valor pago",
  faturamento: "Faturamento",
  empresa:    "Empresa",
  telefone:   "Telefone",
  etapa:      "Etapa",
  presenca:   "Presença",
  cadastro:   "Cadastro",
  origem:     "Origem (transferência)",
  origemLead: "Origem do lead",
};
let COLUNAS = { ...COLUNAS_BASE };
const COLUNAS_PADRAO = ["codigo", "tipo", "categoria", "responsavel", "situacao", "statusConvite", "pagamento", "etapa", "presenca", "cadastro"];
let colunas = [...COLUNAS_PADRAO];
try {
  const s = JSON.parse(localStorage.getItem("part_colunas") || "null");
  if (Array.isArray(s) && s.length) colunas = s;
} catch {}
const salvarColunas = () => { try { localStorage.setItem("part_colunas", JSON.stringify(colunas)); } catch {} };
const chaveColCampo = (chave) => `campo_${chave}`;
function mesclarColunasCampos() {
  COLUNAS = {
    ...COLUNAS_BASE,
    ...Object.fromEntries(camposPersonalizados.filter((c) => c.ativo).map((c) => [chaveColCampo(c.chave), c.nome])),
  };
  colunas = colunas.filter((c) => COLUNAS[c]);
}
const COL_DB = { categoria: "ingresso" };
const ALIAS_IMPORT = {
  "nome completo": "nome", "e-mail": "email", whatsapp: "telefone", celular: "telefone",
  fone: "telefone", turma: "tipo", categoria: "tipo", "forma de pagamento": "pagamento",
  status: "pagamento", qtd: "quantidade", quantidade: "quantidade",
  "tipo de ingresso": "ingresso", empresa: "empresa", "razão social": "empresa",
  "situação": "situacao", situacao: "situacao",
};
const normSituacao = (v) => {
  const n = String(v || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
  return SITUACOES.find((s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "") === n) || null;
};

let CTX = null;
let participantes = [], etapas = [], atividades = [], checkins = [], tiposIngresso = [], grupos = [], membrosOrg = [], camposPersonalizados = [];
// última movimentação de etapa de cada participante: { [id]: { de, para, em } }
let movs = {};
const nomeEtapaMov = (id) => etapas.find((e) => e.id === id)?.nome || "Sem etapa";
// atualiza na hora o que o card mostra, sem esperar recarregar (o banco já gravou por trigger)
function registrarMovLocal(id, etapaAnterior, etapaNova) {
  if ((etapaAnterior || null) === (etapaNova || null)) return;
  movs[id] = { de: nomeEtapaMov(etapaAnterior), para: nomeEtapaMov(etapaNova), em: new Date().toISOString() };
}
const textoMov = (id) => {
  const m = movs[id];
  return m ? `${m.de ? "Movido para" : "Entrou em"} ${m.para} em ${formatarData(m.em, true)}${m.est ? " (estimado)" : ""}` : "";
};
// "Outro" (sem acento/maiúscula) abre o campo de texto no formulário; o que foi
// escrito fica em campos_extra.tipo_outro e aparece junto do tipo ("Outro · Imprensa")
const ehTipoOutro = (t) => String(t || "").trim().toLowerCase() === "outro";
const rotuloTipo = (p) => (ehTipoOutro(p.tipo) && p.campos_extra?.tipo_outro ? `${p.tipo} · ${p.campos_extra.tipo_outro}` : p.tipo);

// Situação que a etapa define ao entrar nela (etapa.situacao_alvo), se for
// diferente da atual do participante. Toda forma de mudar de etapa usa isto.
const situacaoAlvoDaEtapa = (etapaId, p) => {
  const alvo = etapas.find((e) => e.id === etapaId)?.situacao_alvo;
  return alvo && alvo !== situacaoDe(p) ? alvo : null;
};
// avisa as integrações (n8n, ActiveCampaign…) que a situação mudou
const avisarSituacao = (p, situacao) =>
  dispararIntegracoes("participante.situacao", {
    participante_id: p.id, situacao,
    participante: { nome: p.nome, email: p.email, telefone: p.telefone, ingresso: p.ingresso, codigo: p.codigo },
  });

// prazo da etapa atual: conta desde que o card ENTROU na etapa (última
// movimentação/entrada registrada) — não desde o cadastro. Sem registro de
// entrada → nivel "sem-data". Desativado ("não vai") e sem etapa não contam.
function prazoDe(p) {
  if (!p.etapa_id || situacaoDe(p) === "Desativado") return null;
  const r = avaliarPrazo(etapas.find((e) => e.id === p.etapa_id), movs[p.id]?.em);
  if (r) r.estimada = !!movs[p.id]?.est;
  return r;
}
let vista = "lista";
let pagina = 1;
const selecionados = new Set();
// filtros de lista aceitam VÁRIOS valores (arrays; [] = sem filtro)
const FILTROS_MULTI = ["situacao", "tipo", "pagamento", "categoria", "etapa", "responsavel", "prazo"];
const filtrosVazio = () => ({
  busca: "", campo: "", situacao: [], tipo: [], pagamento: [], dataDe: "", dataAte: "",
  categoria: [], etapa: [], atividade: "", presAtv: "", presenca: "", responsavel: [], prazo: [],
  faturamento: [], extras: {},   // filtros dos campos personalizados (filtros-campos.js)
});
const filtros = filtrosVazio();
const IDS_MULTI = ["f-situacao", "f-tipo", "f-responsavel", "f-pagamento", "f-categoria", "f-etapa", "f-prazo"];
// responsável: "_nenhum_" = sem responsável; prazo: "atrasados" = amarelo + vermelho
const casaResp = (sel, uid) => !sel.length || sel.some((v) => (v === "_nenhum_" ? !uid : uid === v));
const casaPrazo = (sel, nivel) => !sel.length || sel.some((v) => (v === "atrasados" ? nivel === "amarelo" || nivel === "vermelho" : nivel === v));

// ordenação dos cards em cada coluna do pipeline (clique no cabeçalho da etapa)
const ORDENACOES = [
  { valor: "", rotulo: "Ordem padrão" },
  { valor: "nome-asc", rotulo: "Nome (A → Z)" },
  { valor: "nome-desc", rotulo: "Nome (Z → A)" },
  { valor: "email-asc", rotulo: "E-mail (A → Z)" },
  { valor: "cadastro-desc", rotulo: "Cadastro (mais novo)" },
  { valor: "cadastro-asc", rotulo: "Cadastro (mais antigo)" },
];
let ordemPipe = {};
try { ordemPipe = JSON.parse(localStorage.getItem("part_pipe_ordem") || "{}") || {}; } catch {}
const salvarOrdemPipe = () => { try { localStorage.setItem("part_pipe_ordem", JSON.stringify(ordemPipe)); } catch {} };

const brl = (v) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(v) || 0);
// a coluna valor_pago vem da migração 0042; sem ela o campo some do formulário
// (e não vai no salvar, senão todo salvamento quebraria)
const temValorPago = () => participantes.some((x) => "valor_pago" in x);

const badgeTipo = (t) => (t === "Anfitrião" ? "badge-laranja" : "badge-neutro");
const badgePag = (p) =>
  ({ Gratuito: "badge-neutro", Pago: "badge-ok", Convidado: "badge-info",
     Cancelado: "badge-erro", Reembolsado: "badge-alerta" }[p] || "badge-neutro");
const badgeSituacao = (s) =>
  ({ Confirmado: "badge-ok", Pendente: "badge-alerta", "Fila de espera": "badge-info",
     "Pré-inscrito": "badge-neutro", Desativado: "badge-erro" }[s] || "badge-neutro");
// status do CONVITE (convidados.status) — campo separado da Situação do
// participante. Só existe pra quem veio de um convite (tem convidado_id).
const badgeStatusConvite = (s) =>
  ({ Pendente: "badge-alerta", Aprovado: "badge-info", Recusado: "badge-erro", Confirmado: "badge-ok" }[s] || "badge-neutro");
const situacaoDe = (p) => p.situacao || "Confirmado";
const ativo = (p) => situacaoDe(p) !== "Desativado";

// participante credenciado numa atividade (saldo de entradas > 0)
function credenciadoNaAtv(pid, atvId) {
  let n = 0;
  for (const c of checkins) {
    if (c.participante_id !== pid || c.atividade_id !== atvId) continue;
    n += c.acao === "entrada" ? 1 : -1;
  }
  return n > 0;
}
const categoriasIngresso = () =>
  [...new Set([
    ...participantes.map((p) => (p.ingresso || "").trim()),
    ...tiposIngresso.map((t) => (t.nome || "").trim()),
  ].filter(Boolean))].sort();

// <option>s do select de Ingresso: tipos cadastrados + o valor atual (se
// for uma categoria antiga que não está mais na lista).
function opcoesIngresso(atual) {
  const lista = [...new Set([...categoriasIngresso(), (atual || "").trim()].filter(Boolean))].sort();
  return lista.map((c) => `<option ${c === (atual || "").trim() ? "selected" : ""}>${esc(c)}</option>`).join("");
}
const nomeEtapa = (id) => etapas.find((e) => e.id === id)?.nome || "—";
const nomeMembro = (uid) => {
  const m = membrosOrg.find((x) => x.user_id === uid);
  return m ? (m.nome || m.email) : null;
};
const horaCurta = (iso) => {
  if (!iso) return "";
  try {
    return new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" })
      .format(new Date(iso));
  } catch { return ""; }
};
const normTipo = (v) => {
  const n = String(v || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
  return TIPOS.find((t) => t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "") === n) || null;
};
const normPag = (v) => {
  const n = String(v || "").toLowerCase().trim();
  return PAGAMENTOS.find((p) => p.toLowerCase() === n) || null;
};

// Responsável automático: prioriza o da Categoria de ingresso; na falta, o do Tipo.
function responsavelAutomatico(tipoNome, ingressoNome) {
  if (ingressoNome) {
    const t = tiposIngresso.find((x) => (x.nome || "").trim().toLowerCase() === ingressoNome.trim().toLowerCase());
    if (t?.responsavel_user_id) return t.responsavel_user_id;
  }
  if (tipoNome) {
    const g = grupos.find((x) => (x.nome || "").trim().toLowerCase() === tipoNome.trim().toLowerCase());
    if (g?.responsavel_user_id) return g.responsavel_user_id;
  }
  return null;
}

_iniciando.then((ctx) => { if (ctx) { CTX = ctx; carregar(ctx); } });

async function carregar() {
  try {
    [participantes, etapas, atividades, checkins, tiposIngresso, grupos, membrosOrg, camposPersonalizados, movs] = await Promise.all([
      listParticipantes(), listEtapasParticipante(),
      listAtividades().catch(() => []), listCheckins().catch(() => []),
      listTiposIngresso().catch(() => []),
      listGrupos().catch(() => []),
      CTX?.org?.id ? listarEquipe(CTX.org.id).catch(() => []) : Promise.resolve([]),
      listCamposPersonalizados().catch(() => []),
      listUltimasMovimentacoes("participante"),
    ]);
    mesclarColunasCampos();
    TIPOS = tiposDisponiveis(grupos);
    opcoes(el("f-tipo"), TIPOS, "Todos os tipos");
    opcoes(el("f-pagamento"), PAGAMENTOS, "Todos os pagamentos");
    opcoes(el("f-situacao"), SITUACOES, "Todas (menos desativados)");
    el("f-etapa").innerHTML = `<option value="">Todas</option>` +
      etapas.map((e) => `<option value="${e.id}">${esc(e.nome)}</option>`).join("");
    el("f-atividade").innerHTML = `<option value="">Não filtrar</option>` +
      atividades.map((a) => `<option value="${a.id}">${esc(a.nome)}</option>`).join("");
    el("f-categoria").innerHTML = `<option value="">Todas</option>` +
      categoriasIngresso().map((c) => `<option>${esc(c)}</option>`).join("");
    el("f-responsavel").innerHTML = `<option value="">Todos</option>` +
      `<option value="_nenhum_">— sem responsável —</option>` +
      membrosOrg.map((m) => `<option value="${esc(m.user_id)}">${esc(m.nome || m.email)}</option>`).join("");
    el("carregando").hidden = true;
    el("conteudo-part").hidden = false;
    multiSelects(IDS_MULTI);
    montarFiltrosDeCampos();
    ligarEventos();
    render();
  } catch (e) {
    const falta = /participantes|etapas_participante/.test(e.message || "");
    const faltaCheckin = /codigo|presente|empresa|column .* does not exist/.test(e.message || "");
    el("carregando").innerHTML = falta
      ? `Rode a migração <code>supabase/migrations/0004_participantes.sql</code> no SQL Editor do Supabase para ativar esta tela.`
      : faltaCheckin
      ? `Rode a migração <code>supabase/migrations/0006_checkin.sql</code> no SQL Editor do Supabase.`
      : "Erro ao carregar: " + esc(e.message);
  }
}

function opcoes(sel, arr, placeholder) {
  sel.innerHTML = `<option value="">${esc(placeholder)}</option>` +
    arr.map((x) => `<option>${esc(x)}</option>`).join("");
}

function ligarEventos() {
  el("vistas").querySelectorAll("button").forEach((b) => {
    b.onclick = () => {
      el("vistas").querySelectorAll("button").forEach((x) => x.classList.remove("ativo"));
      b.classList.add("ativo");
      vista = b.dataset.vista;
      render();
    };
  });
  const refiltra = (fn) => (e) => { fn(e); pagina = 1; render(); };
  el("f-busca").addEventListener("input", debounce(refiltra((e) => { filtros.busca = e.target.value.toLowerCase(); }), 200));
  el("f-campo").onchange = refiltra((e) => { filtros.campo = e.target.value; });
  el("f-situacao").onchange = refiltra((e) => { filtros.situacao = valoresDe(e.target); });
  el("f-tipo").onchange = refiltra((e) => { filtros.tipo = valoresDe(e.target); });
  el("f-responsavel").onchange = refiltra((e) => { filtros.responsavel = valoresDe(e.target); });
  el("f-pagamento").onchange = refiltra((e) => { filtros.pagamento = valoresDe(e.target); });
  el("f-data-de").onchange = refiltra((e) => { filtros.dataDe = e.target.value; });
  el("f-data-ate").onchange = refiltra((e) => { filtros.dataAte = e.target.value; });
  el("f-categoria").onchange = refiltra((e) => { filtros.categoria = valoresDe(e.target); });
  el("f-etapa").onchange = refiltra((e) => { filtros.etapa = valoresDe(e.target); });
  el("f-atividade").onchange = refiltra((e) => { filtros.atividade = e.target.value; });
  el("f-pres-atv").onchange = refiltra((e) => { filtros.presAtv = e.target.value; });
  el("f-presenca").onchange = refiltra((e) => { filtros.presenca = e.target.value; });
  el("f-prazo").onchange = refiltra((e) => { filtros.prazo = valoresDe(e.target); });

  el("btn-toggle-filtros").onclick = () => {
    const painel = el("filtros-painel");
    painel.hidden = !painel.hidden;
    el("btn-toggle-filtros").setAttribute("aria-expanded", String(!painel.hidden));
    el("btn-toggle-filtros").classList.toggle("ativo", filtrosAtivos());
  };
  el("btn-limpar-filtros").onclick = () => {
    Object.assign(filtros, filtrosVazio());
    ["f-busca", "f-campo", "f-situacao", "f-tipo", "f-responsavel", "f-pagamento", "f-data-de", "f-data-ate",
     "f-categoria", "f-etapa", "f-atividade", "f-pres-atv", "f-presenca", "f-prazo"].forEach((id) => (el(id).value = ""));  // nos de seleção múltipla, "" limpa as marcações
    limparControlesCampos(el("filtros-campos"));
    pagina = 1;
    render();
  };

  el("btn-cadastrar").innerHTML = icone("mais") + "Cadastrar";
  el("btn-cadastrar").onclick = () => abrirForm(null);
  el("btn-nova-etapa").innerHTML = icone("mais") + "Etapa";
  el("btn-nova-etapa").onclick = () => modalEtapa(null);
  el("btn-importar").innerHTML = icone("subir") + "Importar Excel";
  el("btn-importar").onclick = modalImportar;
  el("btn-exportar").innerHTML = icone("baixar") + "Exportar Excel";
  el("btn-exportar").onclick = exportarLista;
  el("btn-email").innerHTML = icone("inbox") + "Enviar e-mail";
  el("btn-email").onclick = () => abrirEmailPara(filtrarLista());
  el("btn-colunas").innerHTML = icone("filtro") + "Colunas";
  el("btn-colunas").onclick = modalColunas;
  el("barra-acoes").querySelectorAll("[data-acao]").forEach((b) => {
    b.onclick = () => acaoEmMassa(b.dataset.acao);
  });
}

/* ---- ordenação da lista: clique no título da coluna (▲ crescente → ▼ decrescente → sem ordem) ---- */
let ordemLista = { col: "", dir: 1 };
try {
  const o = JSON.parse(localStorage.getItem("part_ordem") || "null");
  if (o && typeof o.col === "string" && (o.dir === 1 || o.dir === -1)) ordemLista = o;
} catch {}
const salvarOrdemLista = () => { try { localStorage.setItem("part_ordem", JSON.stringify(ordemLista)); } catch {} };

// Origem do lead: quem veio por convite de anfitrião mostra o NOME DO ANFITRIÃO; quem entrou por integração,
// a origem (source/utm) que ela mandou; senão fica em branco
const origemDoLead = (p) => (p.convidado?.anfitriao?.nome || p.origem_lead || "").trim();

// valor usado pra ordenar cada coluna; null/"" vão sempre pro fim
function chaveOrdem(p, c) {
  if (c.startsWith("campo_")) {
    const v = p.campos_extra?.[c.slice(6)];
    return Array.isArray(v) ? v.join(", ") : (v ?? "");
  }
  switch (c) {
    case "nome": return p.nome || "";
    case "codigo": return p.codigo || "";
    case "tipo": return rotuloTipo(p) || "";
    case "categoria": return (p.ingresso || "").trim();
    case "responsavel": return nomeMembro(p.responsavel_user_id) || "";
    case "situacao": return situacaoDe(p);
    case "statusConvite": return p.convidado_id ? (p.convidado?.status || "Pendente") : "";
    case "pagamento": return p.pagamento || "";
    case "valorpago": return p.valor_pago != null ? Number(p.valor_pago) : null;
    case "faturamento": return p.faturamento || "";
    case "empresa": return p.empresa || "";
    case "telefone": return p.telefone || "";
    case "etapa": {
      const i = etapas.findIndex((e) => e.id === p.etapa_id);
      return i < 0 ? null : i; // na ordem do funil
    }
    case "presenca": return p.presente ? 1 : 0;
    case "cadastro": return p.created_at ? new Date(p.created_at).getTime() : null;
    case "origem": return p.evento_origem_nome || "";
    case "origemLead": return origemDoLead(p);
    default: return "";
  }
}
function ordenarLista(dados) {
  if (!ordemLista.col) return dados;
  const { col, dir } = ordemLista;
  const vazio = (v) => v === null || v === undefined || v === "";
  return [...dados].sort((a, b) => {
    const x = chaveOrdem(a, col), y = chaveOrdem(b, col);
    if (vazio(x) && vazio(y)) return 0;
    if (vazio(x)) return 1;
    if (vazio(y)) return -1;
    const r = typeof x === "number" && typeof y === "number"
      ? x - y
      : String(x).localeCompare(String(y), "pt-BR", { numeric: true, sensitivity: "base" });
    return r * dir;
  });
}
function cabecalhoOrdenavel(chave, rotulo) {
  const ativa = ordemLista.col === chave;
  const seta = ativa ? (ordemLista.dir === 1 ? " ▲" : " ▼") : "";
  return `<th class="th-ord${ativa ? " ativa" : ""}" data-ord="${esc(chave)}" title="Ordenar por ${esc(rotulo)}">${esc(rotulo)}<span class="ind-ordem">${seta}</span></th>`;
}

function renderCabecalho() {
  el("thead-part").innerHTML =
    `<th class="col-check"><input type="checkbox" id="check-todos" aria-label="Selecionar todos" /></th>
     ${cabecalhoOrdenavel("nome", "Nome")}
     ${colunas.map((c) => cabecalhoOrdenavel(c, COLUNAS[c])).join("")}
     <th></th>`;
  el("thead-part").querySelectorAll("[data-ord]").forEach((th) => {
    th.onclick = () => {
      const c = th.dataset.ord;
      if (ordemLista.col !== c) ordemLista = { col: c, dir: 1 };
      else if (ordemLista.dir === 1) ordemLista = { col: c, dir: -1 };
      else ordemLista = { col: "", dir: 1 };
      salvarOrdemLista();
      pagina = 1;
      render();
    };
  });
  el("check-todos").onchange = (e) => {
    const dados = filtrarLista();
    if (e.target.checked) dados.forEach((p) => selecionados.add(p.id));
    else dados.forEach((p) => selecionados.delete(p.id));
    render();
  };
}

// filtros de faturamento e dos campos criados por você (montados a partir do cadastro de campos)
function montarFiltrosDeCampos() {
  montarFiltrosCampos(el("filtros-campos"), participantes, camposPersonalizados, filtros, () => { pagina = 1; render(); });
}

/* ---- render ---- */
function render() {
  const lista = vista === "lista";
  el("vista-lista").hidden = !lista;
  el("vista-pipeline").hidden = lista;
  el("btn-colunas").hidden = !lista;
  el("btn-nova-etapa").hidden = lista;
  lista ? renderLista() : renderPipeline();
}

function filtrosAtivos() {
  return ["busca", "campo", "situacao", "tipo", "responsavel", "pagamento", "dataDe", "dataAte",
    "categoria", "etapa", "atividade", "presAtv", "presenca", "prazo"].some((k) =>
    FILTROS_MULTI.includes(k) ? filtros[k].length : filtros[k]) || camposFiltrando(filtros);
}

function filtrarLista(incluirDesativados = false) {
  const diaDe = filtros.dataDe ? new Date(filtros.dataDe + "T00:00:00") : null;
  const diaAte = filtros.dataAte ? new Date(filtros.dataAte + "T23:59:59") : null;
  const res = participantes.filter((p) => {
    // desativados: escondidos na Lista (a não ser que o filtro peça); no
    // Pipeline aparecem normalmente (ex.: coluna "Não vai").
    if (!incluirDesativados && situacaoDe(p) === "Desativado" && !filtros.situacao.includes("Desativado")) return false;
    if (!casa(filtros.situacao, situacaoDe(p))) return false;
    if (!casa(filtros.tipo, p.tipo)) return false;
    if (!casaResp(filtros.responsavel, p.responsavel_user_id)) return false;
    if (!casa(filtros.pagamento, p.pagamento)) return false;
    if (!casa(filtros.categoria, (p.ingresso || "").trim())) return false;
    if (!casa(filtros.etapa, p.etapa_id)) return false;
    if (filtros.prazo.length && !casaPrazo(filtros.prazo, prazoDe(p)?.nivel)) return false;
    if (filtros.presenca === "sim" && !p.presente) return false;
    if (filtros.presenca === "nao" && p.presente) return false;
    if (filtros.atividade && filtros.presAtv) {
      const dentro = credenciadoNaAtv(p.id, filtros.atividade);
      if (filtros.presAtv === "sim" && !dentro) return false;
      if (filtros.presAtv === "nao" && dentro) return false;
    }
    if (!passaNosCampos(p, filtros, camposPersonalizados)) return false;
    if (diaDe && new Date(p.created_at) < diaDe) return false;
    if (diaAte && new Date(p.created_at) > diaAte) return false;
    if (filtros.busca) {
      const campos = filtros.campo
        ? [p[filtros.campo]]
        : [p.nome, p.email, p.telefone, p.empresa, p.codigo];
      const alvo = campos.filter(Boolean).join(" ").toLowerCase();
      if (!alvo.includes(filtros.busca)) return false;
    }
    return true;
  });
  // a ordem escolhida no cabeçalho vale pra Lista (e pra exportação/e-mail dela); o Pipeline tem a própria
  return incluirDesativados ? res : ordenarLista(res);
}

function abrirEmailPara(dados) {
  const comEmail = dados.filter((p) => (p.email || "").includes("@"));
  if (!comEmail.length) { toast("Nenhum destinatário com e-mail.", "erro"); return; }
  abrirEnvioEmail(comEmail, eventoNome());
}

function renderLista() {
  renderCabecalho();
  const dados = filtrarLista();
  const presentes = dados.filter((p) => p.presente).length;
  // total = todos os inscritos, inclusive Desativado (a lista só esconde os desativados por padrão)
  el("contador").textContent =
    `${dados.length} de ${participantes.length} participantes · ${presentes} presente${presentes === 1 ? "" : "s"}`;
  el("btn-toggle-filtros").classList.toggle("ativo", filtrosAtivos());

  el("wrap").hidden = dados.length === 0;
  el("vazio").hidden = dados.length !== 0;

  const totalPag = Math.max(1, Math.ceil(dados.length / POR_PAGINA));
  if (pagina > totalPag) pagina = totalPag;
  const fatia = dados.slice((pagina - 1) * POR_PAGINA, pagina * POR_PAGINA);

  // seleção limpa ids que sumiram do filtro
  [...selecionados].forEach((id) => { if (!dados.some((p) => p.id === id)) selecionados.delete(id); });
  sincronizarBarra(dados);

  if (dados.length) {
    el("linhas").innerHTML = fatia.map((p) => linhaHtml(p)).join("");
    ligarLinhas();
  }
  renderPaginacao(dados.length, totalPag);
}

function linhaHtml(p) {
  const marcado = selecionados.has(p.id);
  return `<tr data-id="${p.id}" class="${marcado ? "sel" : ""}">
    <td class="col-check"><input type="checkbox" data-sel ${marcado ? "checked" : ""} aria-label="Selecionar ${esc(p.nome)}" /></td>
    <td>
      <strong>${esc(p.nome)}</strong>
      ${p.email ? `<span class="cel-sub">${esc(p.email)}</span>` : ""}
    </td>
    ${colunas.map((c) => celulaHtml(p, c)).join("")}
    <td class="linha-acoes">
      <button class="icone-btn" data-editar title="Editar">${icone("editar")}</button>
      <button class="icone-btn so-admin" data-excluir title="Excluir">${icone("excluir")}</button>
    </td>
  </tr>`;
}

function celulaHtml(p, c) {
  if (c.startsWith("campo_")) {
    const chave = c.slice(6);
    const v = p.campos_extra?.[chave];
    if (v == null || v === "" || (Array.isArray(v) && !v.length)) return `<td><span class="cel-tenue">—</span></td>`;
    if (Array.isArray(v)) return `<td>${v.map((x) => `<span class="chip-cat" style="margin:1px 4px 1px 0">${esc(x)}</span>`).join("")}</td>`;
    return `<td>${esc(v)}</td>`;
  }
  switch (c) {
    case "codigo":
      return `<td><span class="chip-codigo">${esc(p.codigo || "—")}</span></td>`;
    case "tipo":
      return `<td class="celula-edit" data-campo="tipo" title="Alterar tipo"><span class="badge ${badgeTipo(p.tipo)}">${esc(rotuloTipo(p))}</span>${lapis()}</td>`;
    case "categoria": {
      const cat = (p.ingresso || "").trim();
      return `<td class="celula-edit" data-campo="categoria" title="Alterar categoria">${cat ? `<span class="chip-cat">${esc(cat)}</span>` : `<span class="cel-tenue">—</span>`}${lapis()}</td>`;
    }
    case "responsavel": {
      const nome = nomeMembro(p.responsavel_user_id);
      return `<td class="celula-edit" data-campo="responsavel" title="Alterar responsável">${nome ? esc(nome) : `<span class="cel-tenue">—</span>`}${lapis()}</td>`;
    }
    case "situacao":
      return `<td class="celula-edit" data-campo="situacao" title="Alterar situação"><span class="badge ${badgeSituacao(situacaoDe(p))}">${esc(situacaoDe(p))}</span>${lapis()}</td>`;
    case "statusConvite": {
      if (!p.convidado_id) return `<td><span class="cel-tenue">—</span></td>`;
      const st = p.convidado?.status || "Pendente";
      // aprovar/recusar convite é só de admin: pro agente a célula é só leitura
      if (souAgente()) return `<td><span class="badge ${badgeStatusConvite(st)}">${esc(st)}</span></td>`;
      return `<td class="celula-edit" data-campo="statusConvite" title="Alterar status do convite"><span class="badge ${badgeStatusConvite(st)}">${esc(st)}</span>${lapis()}</td>`;
    }
    case "pagamento":
      return `<td class="celula-edit" data-campo="pagamento" title="Alterar pagamento"><span class="badge ${badgePag(p.pagamento)}">${esc(p.pagamento)}</span>${lapis()}</td>`;
    case "valorpago":
      return `<td>${p.valor_pago != null ? esc(brl(p.valor_pago)) : `<span class="cel-tenue">—</span>`}</td>`;
    case "faturamento":
      return `<td>${p.faturamento ? esc(p.faturamento) : `<span class="cel-tenue">—</span>`}</td>`;
    case "empresa":
      return `<td>${p.empresa ? esc(p.empresa) : `<span class="cel-tenue">—</span>`}</td>`;
    case "telefone":
      return `<td>${p.telefone ? esc(p.telefone) : `<span class="cel-tenue">—</span>`}</td>`;
    case "etapa":
      return `<td class="celula-edit" data-campo="etapa" title="Alterar etapa"><span>${esc(nomeEtapa(p.etapa_id))}</span>${movs[p.id] ? `<span class="cel-sub">desde ${esc(formatarData(movs[p.id].em, true))}</span>` : ""}${(() => { const r = prazoDe(p); return r && (r.nivel === "amarelo" || r.nivel === "vermelho") ? `<span class="sla-tag ${r.nivel}" title="Amarelo após ${esc(fmtDuracao(r.prazo))}, vermelho após ${esc(fmtDuracao(r.critico))}">⏱ ${esc(fmtDuracao(r.horas))}</span>` : ""; })()}${lapis()}</td>`;
    case "presenca":
      return `<td>${p.presente
        ? `<span class="badge badge-ok" title="Check-in às ${esc(horaCurta(p.checkin_at))}">Presente</span>`
        : `<span class="cel-tenue">—</span>`}</td>`;
    case "cadastro":
      return `<td>${formatarData(p.created_at)}</td>`;
    case "origemLead": {
      const o = origemDoLead(p);
      if (!o) return `<td><span class="cel-tenue">—</span></td>`;
      const tip = p.convidado?.anfitriao?.nome ? "Convidado por" : "Origem informada pela integração";
      return `<td><span class="cel-origem" title="${esc(tip)}: ${esc(o)}">${esc(o)}</span></td>`;
    }
    case "origem":
      return p.evento_origem_id || p.evento_origem_nome
        ? `<td title="Transferido em ${esc(formatarData(p.transferido_em))}">${esc(p.evento_origem_nome || "—")}${p.codigo_origem ? ` <span class="chip-codigo">${esc(p.codigo_origem)}</span>` : ""}</td>`
        : `<td><span class="cel-tenue">—</span></td>`;
    default:
      return "<td></td>";
  }
}

/* ---- Modal de colunas ---- */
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

const lapis = () => `<span class="cel-lapis">${icone("editar")}</span>`;

function ligarLinhas() {
  el("linhas").querySelectorAll("tr").forEach((tr) => {
    const id = tr.dataset.id;
    tr.querySelector("[data-sel]").onclick = (e) => {
      e.stopPropagation();
      e.target.checked ? selecionados.add(id) : selecionados.delete(id);
      tr.classList.toggle("sel", e.target.checked);
      sincronizarBarra(filtrarLista());
    };
    tr.querySelectorAll(".celula-edit").forEach((td) => {
      td.onclick = (e) => { e.stopPropagation(); editarCelula(id, td.dataset.campo, td); };
    });
    tr.querySelector("[data-excluir]").onclick = (e) => { e.stopPropagation(); excluir(id); };
    tr.querySelector("[data-editar]").onclick = (e) => { e.stopPropagation(); abrirForm(participantes.find((x) => x.id === id)); };
    tr.onclick = () => abrirGavetaDetalhe(id);
  });
}

async function editarCelula(id, campo, td) {
  const p = participantes.find((x) => x.id === id);
  if (!p) return;
  let itens, atualValor;
  if (campo === "tipo") { itens = TIPOS.map((t) => ({ valor: t, rotulo: t })); atualValor = p.tipo; }
  else if (campo === "pagamento") { itens = PAGAMENTOS.map((t) => ({ valor: t, rotulo: t })); atualValor = p.pagamento; }
  else if (campo === "situacao") { itens = SITUACOES.map((t) => ({ valor: t, rotulo: t })); atualValor = situacaoDe(p); }
  else if (campo === "categoria") {
    itens = [{ valor: "", rotulo: "— sem tipo —" }, ...categoriasIngresso().map((c) => ({ valor: c, rotulo: c }))];
    atualValor = (p.ingresso || "").trim();
  } else if (campo === "responsavel") {
    itens = [{ valor: "", rotulo: "— sem responsável —" }, ...membrosOrg.map((m) => ({ valor: m.user_id, rotulo: m.nome || m.email }))];
    atualValor = p.responsavel_user_id || "";
  } else if (campo === "statusConvite") {
    itens = STATUS_CONVIDADO.map((s) => ({ valor: s, rotulo: s }));
    atualValor = p.convidado?.status || "Pendente";
  } else {
    itens = [{ valor: "", rotulo: "Sem etapa" }, ...etapas.map((e) => ({ valor: e.id, rotulo: e.nome }))];
    atualValor = p.etapa_id || "";
  }
  itens.forEach((it) => (it.atual = it.valor === atualValor));
  const escolha = await abrirMenu(td, itens);
  if (escolha === null || escolha === atualValor) return;

  // Linha marcada + mais linhas marcadas: a alteração vale pra todas as selecionadas,
  // depois de um popup de confirmação (dá pra desmarcar e alterar só esta).
  if (selecionados.has(id) && selecionados.size > 1) {
    const alvos = participantes.filter((x) => selecionados.has(x.id));
    const r = await confirmarEdicaoEmMassa(campo, itens.find((it) => it.valor === escolha)?.rotulo ?? String(escolha), alvos);
    if (r === null) return;
    if (r === "todos") {
      td.classList.add("salvando");
      try {
        await aplicarCampoEmMassa(campo, escolha, alvos.map((x) => x.id));
        toast(`${alvos.length} participante(s) atualizado(s).`, "ok");
        await recarregar();   // a seleção continua marcada pra você seguir ajustando outras colunas
      } catch (e) {
        toast(e.message, "erro");
        td.classList.remove("salvando");
      }
      return;
    }
  }

  td.classList.add("salvando");
  try {
    if (campo === "etapa") {
      const etapaAntes = p.etapa_id;
      const novaSit = situacaoAlvoDaEtapa(escolha || null, p);
      const salvo = await salvar("participantes", { id, etapa_id: escolha || null, ...(novaSit ? { situacao: novaSit } : {}) });
      Object.assign(p, salvo);
      registrarMovLocal(id, etapaAntes, escolha || null);
      if (novaSit) avisarSituacao(p, novaSit);
    } else if (campo === "tipo") {
      const salvo = await salvar("participantes", {
        id, tipo: escolha, responsavel_user_id: responsavelAutomatico(escolha, p.ingresso),
      });
      Object.assign(p, salvo);
      await sincParticipanteAnfitriao(p).catch((e) => console.warn(e));
      participantes = await listParticipantes();
    } else if (campo === "categoria") {
      const salvo = await salvar("participantes", {
        id, ingresso: escolha || null, responsavel_user_id: responsavelAutomatico(p.tipo, escolha || null),
      });
      Object.assign(p, salvo);
    } else if (campo === "responsavel") {
      const salvo = await salvar("participantes", { id, responsavel_user_id: escolha || null });
      Object.assign(p, salvo);
    } else if (campo === "statusConvite") {
      // separado da Situação do participante — mexe só no status do convite
      // (convidados.status). Se virar Pendente/Recusado, o participante pode
      // sumir da lista (mesma regra da tela Convidados).
      await definirStatusConvidado(p.convidado_id, escolha);
      participantes = await listParticipantes();
    } else {
      const salvo = await salvar("participantes", { id, [COL_DB[campo] || campo]: escolha || null });
      Object.assign(p, salvo);
    }
    toast("Atualizado.", "ok");
    render();
  } catch (e) {
    toast(e.message, "erro");
    td.classList.remove("salvando");
  }
}

/* ---- Barra de ações em massa ---- */
function sincronizarBarra(dados) {
  const n = selecionados.size;
  el("barra-acoes").hidden = n === 0;
  el("sel-cont").textContent = `${n} selecionado${n === 1 ? "" : "s"}`;
  const todos = el("check-todos");
  const noFiltro = dados.filter((p) => selecionados.has(p.id)).length;
  todos.checked = dados.length > 0 && noFiltro === dados.length;
  todos.indeterminate = noFiltro > 0 && noFiltro < dados.length;
}

async function acaoEmMassa(acao) {
  const ids = [...selecionados];
  if (!ids.length && acao !== "limpar") return;

  if (acao === "limpar") { selecionados.clear(); render(); return; }

  if (acao === "exportar") {
    exportar(participantes.filter((p) => selecionados.has(p.id)));
    return;
  }

  if (acao === "email") {
    abrirEmailPara(participantes.filter((p) => selecionados.has(p.id)));
    return;
  }

  if (acao === "cracha") {
    const alvos = participantes.filter((p) => selecionados.has(p.id));
    if (alvos.length > 50 && !confirmar(`Imprimir ${alvos.length} crachás de uma vez? Vai gerar ${alvos.length} etiquetas.`)) return;
    toast(`Preparando ${alvos.length} crachá(s)…`);
    await imprimirCrachas(alvos, eventoNome());
    return;
  }

  if (acao === "transferir") {
    modalTransferir(participantes.filter((p) => selecionados.has(p.id)));
    return;
  }

  if (acao === "excluir") {
    if (!confirmar(`Excluir ${ids.length} participante(s) da lista?`)) return;
    try {
      for (const id of ids) {
        await desvincularAoExcluirParticipante(participantes.find((x) => x.id === id)).catch(() => {});
      }
      await removerEmLote("participantes", ids);
      selecionados.clear();
      toast(`${ids.length} participante(s) excluído(s).`, "ok");
      await recarregar();
    } catch (e) { toast(e.message, "erro"); }
    return;
  }

  if (acao === "presente" || acao === "ausente") {
    try {
      await atualizarEmLote("participantes", ids, acao === "presente"
        ? { presente: true, checkin_at: new Date().toISOString() }
        : { presente: false, checkin_at: null });
      await inserirLote("checkins", ids.map((id) => ({
        participante_id: id, acao: acao === "presente" ? "entrada" : "saida", origem: "lista",
      }))).catch(() => {});
      selecionados.clear();
      toast(`Presença atualizada para ${ids.length} participante(s).`, "ok");
      await recarregar();
    } catch (e) { toast(e.message, "erro"); }
    return;
  }

  // sem a lista da equipe o menu só teria "sem responsável": melhor avisar do que apagar o responsável sem querer
  if (acao === "responsavel" && !membrosOrg.length) {
    toast("Não consegui carregar a equipe. Atualize a página e tente de novo.", "erro");
    return;
  }

  // situacao / tipo / categoria / responsavel / pagamento / etapa → menu ancorado no botão
  const btn = el("barra-acoes").querySelector(`[data-acao="${acao}"]`);
  let itens;
  if (acao === "tipo") itens = TIPOS.map((t) => ({ valor: t, rotulo: t }));
  else if (acao === "situacao") itens = SITUACOES.map((t) => ({ valor: t, rotulo: t }));
  else if (acao === "pagamento") itens = PAGAMENTOS.map((t) => ({ valor: t, rotulo: t }));
  else if (acao === "categoria") itens = [{ valor: "", rotulo: "— sem tipo —" }, ...categoriasIngresso().map((c) => ({ valor: c, rotulo: c }))];
  else if (acao === "responsavel") itens = [...membrosOrg.map((m) => ({ valor: m.user_id, rotulo: m.nome || m.email })), { valor: "", rotulo: "— sem responsável —" }];
  else itens = [{ valor: "", rotulo: "Sem etapa" }, ...etapas.map((e) => ({ valor: e.id, rotulo: e.nome }))];
  const escolha = await abrirMenu(btn, itens);
  if (escolha === null) return;
  try {
    await aplicarCampoEmMassa(acao, escolha, ids);
    selecionados.clear();
    toast(`${ids.length} participante(s) atualizado(s).`, "ok");
    await recarregar();
  } catch (e) { toast(e.message, "erro"); }
}

// Aplica UM valor num campo para vários participantes de uma vez. É o mesmo
// caminho da barra de ações em massa e da edição de célula com linhas marcadas.
// campo: tipo | categoria | situacao | pagamento | etapa | responsavel | statusConvite
async function aplicarCampoEmMassa(campo, escolha, ids) {
  const conjunto = new Set(ids);
  const alvos = participantes.filter((p) => conjunto.has(p.id));
  if (campo === "etapa") {
    // quem muda de etapa recebe a situação que a etapa define (se tiver), como ao arrastar o card
    const alvo = etapas.find((e) => e.id === escolha)?.situacao_alvo;
    const mudarSit = alvo ? alvos.filter((p) => situacaoDe(p) !== alvo) : [];
    await atualizarEmLote("participantes", ids, { etapa_id: escolha || null });
    if (mudarSit.length) {
      await atualizarEmLote("participantes", mudarSit.map((p) => p.id), { situacao: alvo });
      mudarSit.forEach((p) => avisarSituacao(p, alvo));
    }
  } else if (campo === "categoria") {
    // categoria = tipo de ingresso do participante
    const categoria = escolha || null;
    await atualizarEmLote("participantes", ids, { ingresso: categoria });
    // responsável automático da categoria/tipo: só preenche quando existe um e
    // difere do atual — nunca apaga um responsável já definido à mão
    const porResp = new Map();
    alvos.forEach((p) => {
      const r = responsavelAutomatico(p.tipo, categoria);
      if (r && r !== p.responsavel_user_id) porResp.set(r, [...(porResp.get(r) || []), p.id]);
    });
    for (const [r, lote] of porResp) await atualizarEmLote("participantes", lote, { responsavel_user_id: r });
    // quem também é anfitrião: a categoria dele acompanha (senão volta ao salvar o anfitrião)
    const anfs = alvos.filter((p) => p.anfitriao_id).map((p) => p.anfitriao_id);
    if (anfs.length) await atualizarEmLote("anfitrioes", anfs, { ingresso: categoria }).catch((e) => console.warn(e));
  } else if (campo === "pagamento" || campo === "situacao") {
    await atualizarEmLote("participantes", ids, { [campo]: escolha });
  } else if (campo === "responsavel") {
    await atualizarEmLote("participantes", ids, { responsavel_user_id: escolha || null });
  } else if (campo === "statusConvite") {
    // só quem veio por convite tem status de convite
    for (const p of alvos.filter((x) => x.convidado_id)) await definirStatusConvidado(p.convidado_id, escolha);
    participantes = await listParticipantes();
  } else {
    // tipo: pode virar Anfitrião → precisa criar/limpar vínculo por linha; e o
    // responsável (que depende da categoria/ingresso de cada um) é recalculado por linha
    await atualizarEmLote("participantes", ids, { tipo: escolha });
    participantes = await listParticipantes();
    for (const p of participantes.filter((x) => conjunto.has(x.id))) {
      await salvar("participantes", { id: p.id, responsavel_user_id: responsavelAutomatico(escolha, p.ingresso) }).catch((e) => console.warn(e));
      await sincParticipanteAnfitriao(p).catch((e) => console.warn(e));
    }
  }
}

const ROTULO_CAMPO = {
  tipo: "Tipo", categoria: "Categoria", situacao: "Situação", pagamento: "Pagamento",
  etapa: "Etapa", responsavel: "Responsável", statusConvite: "Status do convite",
};

// Popup de confirmação antes de mexer em vários participantes de uma vez.
// Resolve "todos" | "um" (desmarcou "aplicar a todos") | null (cancelou).
function confirmarEdicaoEmMassa(campo, valorRotulo, alvos) {
  return new Promise((resolve) => {
    let respondeu = false;
    const nomes = alvos.slice(0, 8).map((p) => `<li>${esc(p.nome)}</li>`).join("");
    const mais = alvos.length > 8 ? `<li style="list-style:none;color:var(--texto-suave)">e mais ${alvos.length - 8}…</li>` : "";
    const aviso = campo === "statusConvite" && alvos.some((p) => !p.convidado_id)
      ? `<p class="pagina-sub" style="margin:8px 0 0">Só quem veio por convite tem status de convite; os demais ficam como estão.</p>` : "";
    const m = abrirModal({
      titulo: "Confirmar alteração em massa",
      textoConfirmar: "Confirmar alteração",
      corpoHtml: `
        <p style="margin:0 0 10px">Alterar <strong>${esc(ROTULO_CAMPO[campo] || campo)}</strong> para
          <strong>${esc(valorRotulo || "— vazio —")}</strong> em <strong>${alvos.length} participantes</strong>?</p>
        <ul style="margin:0 0 12px;padding-left:18px;max-height:180px;overflow:auto">${nomes}${mais}</ul>
        ${aviso}
        <label style="display:flex;gap:8px;align-items:flex-start;margin-top:10px">
          <input type="checkbox" data-todos checked style="margin-top:3px;flex-shrink:0;width:auto" />
          <span>Aplicar a todos os ${alvos.length} selecionados<br><span class="cel-tenue">Desmarque para alterar só o participante em que você clicou.</span></span>
        </label>`,
      onConfirmar: (form) => {
        respondeu = true;
        resolve(form.querySelector("[data-todos]").checked ? "todos" : "um");
      },
    });
    // fechou sem confirmar (Cancelar, X, Esc, clique fora)
    const obs = new MutationObserver(() => {
      if (!document.body.contains(m.elemento)) {
        obs.disconnect();
        if (!respondeu) resolve(null);
      }
    });
    obs.observe(document.body, { childList: true });
  });
}

function renderPaginacao(total, totalPag) {
  const box = el("paginacao");
  if (totalPag <= 1) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = `
    <button class="btn btn-sm btn-secundario" data-pg="ant" ${pagina === 1 ? "disabled" : ""}>‹ Anterior</button>
    <span>página ${pagina} de ${totalPag}</span>
    <button class="btn btn-sm btn-secundario" data-pg="prox" ${pagina === totalPag ? "disabled" : ""}>Próxima ›</button>`;
  box.querySelector('[data-pg="ant"]').onclick = () => { pagina = Math.max(1, pagina - 1); render(); window.scrollTo({ top: 0 }); };
  box.querySelector('[data-pg="prox"]').onclick = () => { pagina = Math.min(totalPag, pagina + 1); render(); window.scrollTo({ top: 0 }); };
}

function ordenarCards(itens, chave) {
  const modo = ordemPipe[chave] || "";
  if (!modo) return itens;
  const [campo, dir] = modo.split("-");
  const mult = dir === "desc" ? -1 : 1;
  const val = (p) => campo === "cadastro"
    ? new Date(p.created_at).getTime()
    : (p[campo] || "").toString().toLowerCase();
  return [...itens].sort((a, b) => {
    const x = val(a), y = val(b);
    return (x < y ? -1 : x > y ? 1 : 0) * mult;
  });
}

function renderPipeline() {
  // quem tem vínculo com anfitrioes (anfitriao_id) tem a jornada dele
  // acompanhada só no pipeline de Anfitriões — aqui fica de fora do kanban,
  // mas continua aparecendo normalmente na Lista.
  const dados = filtrarLista(true).filter((p) => !p.anfitriao_id); // pipeline mostra os "Não vai" (Desativados) também
  el("contador").textContent = `${dados.length} de ${participantes.length} participantes`;
  el("btn-toggle-filtros").classList.toggle("ativo", filtrosAtivos());

  const semEtapa = dados.filter((p) => !p.etapa_id);
  const colunas = etapas.map((et) => ({ et, chave: et.id, itens: dados.filter((p) => p.etapa_id === et.id) }));
  if (semEtapa.length) colunas.unshift({ et: null, chave: "sem", itens: semEtapa });

  el("kanban").innerHTML = colunas
    .map(({ et, chave, itens }) => {
      const cor = et?.cor || "var(--cinza-400)";
      const ind = ordemPipe[chave] ? (ordemPipe[chave].endsWith("desc") ? " ▼" : " ▲") : "";
      const ordenados = ordenarCards(itens, chave);
      return `<div class="coluna" data-chave="${esc(chave)}">
        <div class="coluna-topo">
          ${et ? `<span class="coluna-grip so-admin" draggable="true" title="Arraste para reordenar">⠿</span>` : ""}
          <button type="button" class="coluna-titulo" data-ordenar="${esc(chave)}" title="Ordenar cards">
            <span class="ponto" style="background:${esc(cor)}"></span>
            ${esc(et ? et.nome : "Sem etapa")}<span class="ind-ordem">${ind}</span>
          </button>
          <span class="qtd">${itens.length}</span>
          ${et ? `<span class="linha-acoes coluna-acoes">
            <button type="button" class="icone-btn so-admin" data-editar-etapa="${et.id}" title="Editar etapa">${icone("editar")}</button>
            <button type="button" class="icone-btn so-admin" data-excluir-etapa="${et.id}" title="Excluir etapa">${icone("excluir")}</button>
          </span>` : ""}
        </div>
        ${et?.situacao_alvo ? `<div class="coluna-vinculo" title="Ao mover para cá, a situação vira ${esc(et.situacao_alvo)}">→ situação: <b>${esc(et.situacao_alvo)}</b></div>` : ""}
        ${et?.sla_horas ? cabecalhoPrazo(et, itens) : ""}
        <div class="coluna-corpo">
          ${ordenados.map((p) => cardPart(p)).join("") || `<p class="pagina-sub" style="margin:8px 0;font-size:.78rem">—</p>`}
        </div>
      </div>`;
    })
    .join("") +
    `<button type="button" class="coluna coluna-nova" id="coluna-nova">${icone("mais")} Nova etapa</button>`;

  el("kanban").querySelector("#coluna-nova").onclick = () => modalEtapa(null);
  el("kanban").querySelectorAll("[data-ordenar]").forEach((b) => {
    b.onclick = () => escolherOrdem(b, b.dataset.ordenar);
  });
  el("kanban").querySelectorAll("[data-editar-etapa]").forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); modalEtapa(etapas.find((x) => x.id === b.dataset.editarEtapa)); };
  });
  el("kanban").querySelectorAll("[data-excluir-etapa]").forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); excluirEtapa(etapas.find((x) => x.id === b.dataset.excluirEtapa)); };
  });

  el("kanban").querySelectorAll(".card-part").forEach((card) => {
    const id = card.dataset.id;
    card.querySelector("[data-mover]").onclick = (e) => e.stopPropagation();
    card.querySelector("[data-mover]").onchange = (e) => moverEtapa(id, e.target.value || null);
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
      arrastandoEtapaId = col.dataset.chave;
      e.dataTransfer.effectAllowed = "move";
      col.classList.add("etapa-arrastando");
    });
    g.addEventListener("dragend", () => {
      arrastandoEtapaId = null;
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
      if (arrastandoEtapaId) {
        reordenarEtapa(arrastandoEtapaId, chave);
        arrastandoEtapaId = null;
        return;
      }
      const id = e.dataTransfer.getData("text/plain");
      if (id) moverEtapa(id, chave === "sem" ? null : chave);
    });
  });
}

let arrastandoEtapaId = null;

// linha do cabeçalho da coluna: prazo configurado + quantos cards estão em atenção/atrasados
function cabecalhoPrazo(et, itens) {
  const c = resumirPrazos(itens.map(prazoDe));
  const crit = Number(et.sla_critico_horas) > Number(et.sla_horas) ? Number(et.sla_critico_horas) : Number(et.sla_horas) * 2;
  return `<div class="coluna-vinculo coluna-prazo" title="Amarelo depois de ${fmtDuracao(Number(et.sla_horas))}, vermelho depois de ${fmtDuracao(crit)} na etapa">
    <span>⏱ prazo <b>${fmtDuracao(Number(et.sla_horas))}</b> · crítico <b>${fmtDuracao(crit)}</b></span>
    ${c.amarelo ? `<span class="sla-tag amarelo">${c.amarelo} em atenção</span>` : ""}
    ${c.vermelho ? `<span class="sla-tag vermelho">${c.vermelho} atrasado${c.vermelho === 1 ? "" : "s"}</span>` : ""}
    ${c["sem-data"] ? `<span class="sla-tag sem-data" title="Sem registro de quando entraram na etapa — o prazo começa a contar na próxima movimentação">${c["sem-data"]} sem data</span>` : ""}
  </div>`;
}

async function reordenarEtapa(dragChave, alvoChave) {
  if (dragChave === alvoChave || dragChave === "sem") return;
  const lista = [...etapas].sort((a, b) => (a.ordem || 0) - (b.ordem || 0));
  const from = lista.findIndex((e) => e.id === dragChave);
  if (from < 0) return;
  const [movida] = lista.splice(from, 1);
  let to = alvoChave === "sem" ? 0 : lista.findIndex((e) => e.id === alvoChave);
  if (to < 0) to = lista.length;
  lista.splice(to, 0, movida);

  const mudou = [];
  lista.forEach((e, i) => { if ((e.ordem || 0) !== i) { e.ordem = i; mudou.push(e); } });
  etapas = lista;
  renderPipeline();
  try {
    for (const e of mudou) await salvar("etapas_participante", { id: e.id, ordem: e.ordem });
    atualizarSelectEtapas();
  } catch (err) {
    toast(err.message, "erro");
    etapas = await listEtapasParticipante();
    renderPipeline();
  }
}

async function moverEtapa(id, etapaId) {
  const p = participantes.find((x) => x.id === id);
  if (!p) return;
  const et = etapas.find((e) => e.id === etapaId);
  const novaSit = et?.situacao_alvo && et.situacao_alvo !== situacaoDe(p) ? et.situacao_alvo : null;
  const mudaEtapa = (p.etapa_id || null) !== (etapaId || null);
  if (!mudaEtapa && !novaSit) return;

  const anterior = { etapa_id: p.etapa_id, situacao: p.situacao };
  p.etapa_id = etapaId;                        // otimista: card pula na hora
  if (novaSit) p.situacao = novaSit;
  renderPipeline();
  try {
    await salvar("participantes", { id, etapa_id: etapaId, ...(novaSit ? { situacao: novaSit } : {}) });
    registrarMovLocal(id, anterior.etapa_id, etapaId);
    renderPipeline();
    if (novaSit) {
      toast(`${p.nome}: situação → ${novaSit}.`, "ok");
      avisarSituacao(p, novaSit);
    }
  } catch (err) {
    Object.assign(p, anterior);
    renderPipeline();
    toast(err.message, "erro");
  }
}

async function escolherOrdem(anchor, chave) {
  const itens = ORDENACOES.map((o) => ({ ...o, atual: (ordemPipe[chave] || "") === o.valor }));
  const escolha = await abrirMenu(anchor, itens);
  if (escolha === null) return;
  if (escolha) ordemPipe[chave] = escolha;
  else delete ordemPipe[chave];
  salvarOrdemPipe();
  renderPipeline();
}

/* ---- Criar / editar etapa do pipeline ---- */
function modalEtapa(et) {
  abrirModal({
    titulo: et ? "Editar etapa" : "Nova etapa",
    textoConfirmar: et ? "Salvar" : "Criar",
    corpoHtml: `
      <label class="campo"><span>Nome *</span><input class="input" name="nome" required value="${esc(et?.nome || "")}" placeholder="Ex.: Novo, Em contato, Confirmado" /></label>
      <label class="campo"><span>Ordem</span><input class="input" name="ordem" type="number" value="${et?.ordem ?? etapas.length}" /></label>
      <label class="campo"><span>Cor</span><input class="input" name="cor" type="color" value="${esc(et?.cor || "#9aa0a6")}" style="height:40px;padding:4px" /></label>
      <label class="campo"><span>Ao mover um card para esta etapa, mudar a situação para</span>
        <select class="select" name="situacao_alvo">
          <option value="">Não mudar</option>
          ${SITUACOES.map((s) => `<option ${s === (et?.situacao_alvo || "") ? "selected" : ""}>${s}</option>`).join("")}
        </select></label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <label class="campo"><span>Prazo nesta etapa (horas)</span>
          <input class="input" name="sla_horas" type="number" min="0" step="any" value="${esc(et?.sla_horas ?? "")}" placeholder="Ex.: 24" /></label>
        <label class="campo"><span>Vira vermelho após (horas)</span>
          <input class="input" name="sla_critico_horas" type="number" min="0" step="any" value="${esc(et?.sla_critico_horas ?? "")}" placeholder="Ex.: 48" /></label>
      </div>
      <span class="cel-tenue" style="font-size:.72rem">O card fica <b>amarelo</b> ao passar do prazo e <b>vermelho</b> ao passar do limite crítico (vazio = o dobro do prazo). Conta horas corridas desde que entrou na etapa. Deixe em branco se a etapa não tem prazo.</span>
      ${et && divergentesDaEtapa(et).length ? `<div class="aviso" style="margin:8px 0 0">
        <b>${divergentesDaEtapa(et).length}</b> participante(s) que já estão nesta etapa estão com outra situação que não <b>${esc(et.situacao_alvo)}</b>
        (a regra só vale pra quem entra na etapa depois de configurada).
        <button type="button" class="btn btn-secundario btn-sm" id="etapa-aplicar-sit" style="margin-top:8px">Aplicar “${esc(et.situacao_alvo)}” a eles agora</button>
      </div>` : ""}
      ${et ? `<button type="button" class="btn btn-perigo btn-sm" id="etapa-excluir" style="margin-top:6px">Excluir etapa</button>` : ""}`,
    aoMontar: (root) => {
      root.querySelector("#etapa-excluir")?.addEventListener("click", () => {
        root.closest(".modal-fundo")?.remove();
        excluirEtapa(et);
      });
      root.querySelector("#etapa-aplicar-sit")?.addEventListener("click", () => {
        root.closest(".modal-fundo")?.remove();
        aplicarSituacaoNaEtapa(et);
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
        await salvar("etapas_participante", reg);
      } catch (e) {
        if (/sla_horas|sla_critico/i.test(e.message || "")) {
          delete reg.sla_horas; delete reg.sla_critico_horas;
          await salvar("etapas_participante", reg);
          toast("Etapa salva (rode a migração 0038 para ativar o prazo).", "erro");
        } else if (/situacao_alvo|schema cache|could not find/i.test(e.message || "")) {
          delete reg.situacao_alvo;
          await salvar("etapas_participante", reg);
          toast("Etapa salva (rode a migração 0013 para vincular a situação).", "erro");
        } else throw e;
      }
      toast("Etapa salva.", "ok");
      etapas = await listEtapasParticipante();
      atualizarSelectEtapas();
      render();
    },
  });
}

// quem já está na etapa mas com situação diferente da que a etapa define
// (desativados — "não vai" — ficam de fora: não ressuscita cancelamento)
function divergentesDaEtapa(et) {
  if (!et?.situacao_alvo) return [];
  return participantes.filter((p) => p.etapa_id === et.id && situacaoDe(p) !== et.situacao_alvo && situacaoDe(p) !== "Desativado");
}

// Aplica de uma vez a situação da etapa a quem já estava nela. Não dispara as
// integrações (são vários de uma vez e não é uma movimentação).
async function aplicarSituacaoNaEtapa(et) {
  const lista = divergentesDaEtapa(et);
  if (!lista.length) { toast("Todos já estão com essa situação.", "ok"); return; }
  if (!confirmar(`Mudar a situação de ${lista.length} participante(s) da etapa "${et.nome}" para ${et.situacao_alvo}? As integrações não serão disparadas.`)) return;
  try {
    await atualizarEmLote("participantes", lista.map((p) => p.id), { situacao: et.situacao_alvo });
    toast(`${lista.length} participante(s) agora em ${et.situacao_alvo}.`, "ok");
    await recarregar();
  } catch (e) { toast(e.message, "erro"); }
}

async function excluirEtapa(et) {
  if (!et) return;
  const n = participantes.filter((p) => p.etapa_id === et.id).length;
  if (!confirmar(`Excluir a etapa "${et.nome}"?${n ? ` ${n} participante(s) ficam sem etapa.` : ""}`)) return;
  try {
    await remover("etapas_participante", et.id);
    delete ordemPipe[et.id];
    salvarOrdemPipe();
    toast("Etapa excluída.", "ok");
    etapas = await listEtapasParticipante();
    filtros.etapa = filtros.etapa.filter((id) => id !== et.id);
    atualizarSelectEtapas();
    render();
  } catch (e) { toast(e.message, "erro"); }
}

function atualizarSelectEtapas() {
  el("f-etapa").innerHTML = `<option value="">Todas</option>` +
    etapas.map((e) => `<option value="${e.id}">${esc(e.nome)}</option>`).join("");
}

function iniciaisDe(nome) {
  if (!nome) return "";
  const partes = nome.trim().split(/\s+/);
  return ((partes[0]?.[0] || "") + (partes.length > 1 ? partes[partes.length - 1][0] : "")).toUpperCase();
}

function cardPart(p) {
  const desativado = situacaoDe(p) === "Desativado";
  const nomeResp = nomeMembro(p.responsavel_user_id);
  const prazo = prazoDe(p);
  return `<div class="card-part ${desativado ? "card-desativado" : ""} ${prazo && (prazo.nivel === "amarelo" || prazo.nivel === "vermelho") ? "sla-" + prazo.nivel : ""}" data-id="${p.id}" draggable="true">
    <div class="card-corpo">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:start">
        <strong style="font-size:.9rem">${esc(p.nome)}</strong>
        <span style="display:flex;gap:6px;align-items:center;flex-shrink:0">
          <span class="badge ${badgeTipo(p.tipo)}" style="font-size:.65rem">${esc(rotuloTipo(p))}</span>
          ${nomeResp ? `<span title="Responsável: ${esc(nomeResp)}" style="display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:var(--cinza-100);color:var(--texto-suave);font-size:.62rem;font-weight:700;flex-shrink:0">${esc(iniciaisDe(nomeResp))}</span>` : ""}
        </span>
      </div>
      ${(p.ingresso || "").trim() ? `<div style="margin-top:5px"><span class="chip-cat" style="font-size:.66rem">${esc(p.ingresso.trim())}</span></div>` : ""}
      ${p.faturamento ? `<div class="pagina-sub" style="margin:4px 0 0;font-size:.75rem">${esc(p.faturamento)}</div>` : ""}
      <div class="pagina-sub" style="margin:2px 0 0;font-size:.72rem">${esc(p.email || p.telefone || "")}</div>
      <div style="margin-top:6px;display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        <span class="badge ${badgeSituacao(situacaoDe(p))}" style="font-size:.65rem">${esc(situacaoDe(p))}</span>
        ${p.presente ? `<span class="badge badge-ok" style="font-size:.65rem">Presente</span>` : ""}
        <span class="pagina-sub" style="margin:0;font-size:.68rem">${formatarData(p.created_at)}</span>
      </div>
      ${movs[p.id] ? `<div class="pagina-sub" style="margin:6px 0 0;font-size:.68rem" title="${esc(`${movs[p.id].de} → ${movs[p.id].para}`)}">↪ ${esc(textoMov(p.id))}</div>` : ""}
      ${prazo ? `<div style="margin-top:6px"><span class="sla-tag ${prazo.nivel}" title="${esc(`${ROTULO_NIVEL[prazo.nivel]} — amarelo após ${fmtDuracao(prazo.prazo)}, vermelho após ${fmtDuracao(prazo.critico)}`)}">${esc(textoPrazo(prazo))}</span></div>` : ""}
    </div>
    <select class="select" data-mover style="margin-top:8px;font-size:.8rem;padding:6px 8px">
      <option value="">Sem etapa</option>
      ${etapas.map((e) => `<option value="${e.id}" ${e.id === p.etapa_id ? "selected" : ""}>${esc(e.nome)}</option>`).join("")}
    </select>
  </div>`;
}

/* ---- Campos personalizados (form de participante) ---- */
function camposFormHtml(valores) {
  const ativos = camposPersonalizados.filter((c) => c.ativo);
  if (!ativos.length) return "";
  return `<div class="secao" style="border-top:1px solid var(--borda);margin-top:6px;padding-top:14px">
    <h4 style="margin:0 0 10px;font-size:.7rem;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--texto-tenue)">Campos personalizados</h4>
    ${ativos.map((c) => {
      const v = valores?.[c.chave];
      if (c.tipo === "unica_escolha") {
        return `<label class="campo"><span>${esc(c.nome)}</span>
          <select class="select" name="campo_${esc(c.chave)}"><option value="">—</option>
            ${(c.opcoes || []).map((o) => `<option ${o === v ? "selected" : ""}>${esc(o)}</option>`).join("")}
          </select></label>`;
      }
      if (c.tipo === "multipla_escolha") {
        const marcados = new Set(Array.isArray(v) ? v : []);
        return `<div class="campo"><span>${esc(c.nome)}</span>
          <div class="integ-checks">
            ${(c.opcoes || []).map((o) => `<label><input type="checkbox" name="campo_${esc(c.chave)}" value="${esc(o)}" ${marcados.has(o) ? "checked" : ""} /> ${esc(o)}</label>`).join("")}
          </div></div>`;
      }
      return `<label class="campo"><span>${esc(c.nome)}</span><input class="input" name="campo_${esc(c.chave)}" value="${esc(v || "")}" /></label>`;
    }).join("")}
  </div>`;
}

function camposExtraDoForm(fd, valoresAtuais) {
  const campos_extra = { ...(valoresAtuais || {}) };
  camposPersonalizados.filter((c) => c.ativo).forEach((c) => {
    const nome = `campo_${c.chave}`;
    if (c.tipo === "multipla_escolha") {
      const vals = fd.getAll(nome).map((v) => v.toString().trim()).filter(Boolean);
      if (vals.length) campos_extra[c.chave] = vals; else delete campos_extra[c.chave];
    } else {
      const v = (fd.get(nome) || "").toString().trim();
      if (v) campos_extra[c.chave] = v; else delete campos_extra[c.chave];
    }
  });
  return campos_extra;
}

/* ---- Cadastrar / editar ---- */
function abrirForm(p) {
  const respPadrao = p ? (p.responsavel_user_id || "") : (responsavelAutomatico("Convidado", null) || "");
  abrirModal({
    titulo: p ? "Editar participante" : "Novo participante",
    textoConfirmar: p ? "Salvar" : "Cadastrar",
    corpoHtml: `
      <label class="campo"><span>Nome *</span><input class="input" name="nome" required value="${esc(p?.nome || "")}" /></label>
      <label class="campo"><span>E-mail</span><input class="input" name="email" type="email" value="${esc(p?.email || "")}" /></label>
      <label class="campo"><span>Telefone</span><input class="input" name="telefone" value="${esc(p?.telefone || "")}" /></label>
      <label class="campo"><span>Empresa</span><input class="input" name="empresa" value="${esc(p?.empresa || "")}" /></label>
      <label class="campo"><span>Tipo *</span>
        <select class="select" name="tipo">${[...new Set([...TIPOS, ...(p?.tipo ? [p.tipo] : [])])].map((t) => `<option ${t === (p?.tipo || "Convidado") ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
      <label class="campo" id="campo-tipo-outro" hidden><span>Qual? *</span>
        <input class="input" name="tipo_outro" value="${esc(p?.campos_extra?.tipo_outro || "")}" placeholder="Escreva o tipo (ex.: Imprensa, Patrocinador…)" /></label>
      <label class="campo"><span>Ingresso</span>
        <select class="select" name="ingresso">
          <option value="">— sem tipo —</option>
          ${opcoesIngresso(p?.ingresso)}
        </select>
        ${tiposIngresso.length ? "" : `<span class="cel-tenue" style="font-size:.72rem">Cadastre os tipos em “Tipos de ingresso”.</span>`}</label>
      <label class="campo"><span>Responsável</span>
        <select class="select" name="responsavel_user_id"><option value="">—</option>
          ${membrosOrg.map((m) => `<option value="${esc(m.user_id)}" ${m.user_id === respPadrao ? "selected" : ""}>${esc(m.nome || m.email)}</option>`).join("")}
          ${respPadrao && !membrosOrg.some((m) => m.user_id === respPadrao) ? `<option value="${esc(respPadrao)}" selected>Responsável atual</option>` : ""}</select>
        <span class="cel-tenue" style="font-size:.72rem">Preenchido sozinho pela Categoria ou pelo Tipo, se tiverem responsável.</span></label>
      <label class="campo"><span>Situação *</span>
        <select class="select" name="situacao">${SITUACOES.map((s) => `<option ${s === (p?.situacao || "Confirmado") ? "selected" : ""}>${s}</option>`).join("")}</select></label>
      <label class="campo"><span>Faturamento</span>
        <select class="select" name="faturamento"><option value="">—</option>
          ${FAIXAS.map((f) => `<option ${f === p?.faturamento ? "selected" : ""}>${f}</option>`).join("")}</select></label>
      <label class="campo"><span>Pagamento</span>
        <select class="select" name="pagamento">${PAGAMENTOS.map((x) => `<option ${x === (p?.pagamento || "Gratuito") ? "selected" : ""}>${x}</option>`).join("")}</select></label>
      ${temValorPago() ? `<label class="campo"><span>Valor pago (R$)</span>
        <input class="input" name="valor_pago" type="number" min="0" step="0.01" value="${esc(p?.valor_pago ?? "")}" placeholder="Ex.: 497,00" />
        <span class="cel-tenue" style="font-size:.72rem">O valor que o cliente de fato pagou. Preenchido sozinho pelas vendas que chegam por integração (ex.: Guru).</span></label>` : ""}
      <label class="campo"><span>Quantidade</span><input class="input" name="quantidade" type="number" min="1" value="${p?.quantidade ?? 1}" /></label>
      <label class="campo"><span>Etapa do pipeline</span>
        <select class="select" name="etapa_id"><option value="">Sem etapa</option>
          ${etapas.map((e) => `<option value="${e.id}" ${(p ? e.id === p.etapa_id : e.id === etapas[0]?.id) ? "selected" : ""}>${esc(e.nome)}</option>`).join("")}</select></label>
      ${camposFormHtml(p?.campos_extra)}`,
    aoMontar: (root) => {
      const selTipo = root.querySelector('[name="tipo"]');
      const selIngresso = root.querySelector('[name="ingresso"]');
      const selResp = root.querySelector('[name="responsavel_user_id"]');
      const atualizarResp = () => {
        const r = responsavelAutomatico(selTipo.value, selIngresso.value || null);
        if (r) selResp.value = r;
      };
      // "Outro" abre um campo pra escrever qual é (obrigatório enquanto visível)
      const campoOutro = root.querySelector("#campo-tipo-outro");
      const inputOutro = campoOutro.querySelector("input");
      const mostrarOutro = () => {
        const ver = ehTipoOutro(selTipo.value);
        campoOutro.hidden = !ver;
        inputOutro.required = ver;
        if (ver && document.activeElement === selTipo) inputOutro.focus();
      };
      selTipo.onchange = () => { atualizarResp(); mostrarOutro(); };
      selIngresso.onchange = atualizarResp;
      mostrarOutro();
    },
    onConfirmar: async (form) => {
      const f = Object.fromEntries(new FormData(form));
      const reg = {
        nome: f.nome.trim(), email: f.email.trim() || null, telefone: f.telefone.trim() || null,
        empresa: f.empresa.trim() || null,
        tipo: f.tipo, ingresso: f.ingresso.trim() || null, faturamento: f.faturamento || null,
        situacao: f.situacao || "Confirmado",
        pagamento: f.pagamento, quantidade: Number(f.quantidade) || 1, etapa_id: f.etapa_id || null,
        responsavel_user_id: f.responsavel_user_id || null,
        campos_extra: camposExtraDoForm(new FormData(form), p?.campos_extra),
      };
      if (temValorPago() && "valor_pago" in f) {
        const bruto = String(f.valor_pago ?? "").trim().replace(",", ".");
        reg.valor_pago = bruto !== "" && Number(bruto) >= 0 ? Math.round(Number(bruto) * 100) / 100 : null;
      }
      // tipo "Outro": guarda o que foi escrito junto dos campos extras (sem coluna nova)
      if (ehTipoOutro(reg.tipo)) {
        const qual = (f.tipo_outro || "").trim();
        if (!qual) { toast("Escreva qual é o tipo em “Qual?”.", "erro"); return false; }
        reg.campos_extra.tipo_outro = qual;
      } else {
        delete reg.campos_extra.tipo_outro;
      }
      if (p) reg.id = p.id;
      // editou a etapa no formulário sem mexer na situação → vale a regra da etapa
      const novaSitEtapa = p && reg.etapa_id !== (p.etapa_id || null) && reg.situacao === situacaoDe(p)
        ? situacaoAlvoDaEtapa(reg.etapa_id, p) : null;
      if (novaSitEtapa) reg.situacao = novaSitEtapa;
      const salvo = await salvar("participantes", reg);
      if (novaSitEtapa) avisarSituacao(salvo, novaSitEtapa);
      await sincParticipanteAnfitriao(salvo).catch((e) => console.warn(e));
      dispararIntegracoes(p ? "participante.atualizado" : "participante.criado", {
        participante_id: salvo.id,
        participante: { nome: salvo.nome, email: salvo.email, telefone: salvo.telefone, empresa: salvo.empresa, ingresso: salvo.ingresso, situacao: salvo.situacao, codigo: salvo.codigo },
      });
      toast(p ? "Participante atualizado." : "Participante cadastrado.", "ok");
      await recarregar();
    },
  });
}

async function recarregar() {
  tiposIngresso = await listTiposIngresso().catch(() => tiposIngresso);
  grupos = await listGrupos().catch(() => grupos);
  camposPersonalizados = await listCamposPersonalizados().catch(() => camposPersonalizados);
  mesclarColunasCampos();
  TIPOS = tiposDisponiveis(grupos);
  participantes = await listParticipantes();
  movs = await listUltimasMovimentacoes("participante");
  montarFiltrosDeCampos();
  render();
}

/* ---- Transferir para outro evento ---- */
async function modalTransferir(lista) {
  if (!lista.length) return;
  const ehAnfitriao = (p) => !!p.anfitriao_id;
  const transferiveis = lista.filter((p) => !ehAnfitriao(p));
  if (!transferiveis.length) {
    toast("Anfitriões não são transferidos por aqui — eles ficam na Gestão de anfitriões.", "erro");
    return;
  }

  let destinos;
  try {
    destinos = (await listEventos()).filter((e) => e.id !== eventoId() && eventoAtivo(e));
  } catch (e) { toast(e.message, "erro"); return; }
  if (!destinos.length) {
    toast("Não há outro evento ativo para receber a transferência.", "erro");
    return;
  }

  const n = transferiveis.length;
  const ignorados = lista.length - n;
  abrirModal({
    titulo: n === 1 ? `Transferir ${transferiveis[0].nome}` : `Transferir ${n} participantes`,
    textoConfirmar: "Transferir",
    corpoHtml: `
      <label class="campo"><span>Evento de destino *</span>
        <select class="select" name="destino" required>
          ${destinos.map((e) => `<option value="${esc(e.id)}">${esc(e.nome)}${e.data_evento ? ` · ${esc(e.data_evento.split("-").reverse().join("/"))}` : ""}</option>`).join("")}
        </select>
        <span class="cel-tenue" style="font-size:.72rem">Só eventos ativos (não encerrados) aparecem aqui.</span></label>
      <div class="aviso" style="margin:0">
        O participante <b>sai</b> de “${esc(eventoNome())}” e entra no evento escolhido, levando
        todos os dados (tipo, ingresso, pagamento, campos personalizados…). O <b>código dele é mantido</b>
        e a origem (evento e código originais) fica registrada. A etapa volta pra primeira do novo evento
        e a presença é zerada.${ignorados ? `<br><br>${ignorados} anfitrião(ões) da seleção não serão transferidos.` : ""}
      </div>`,
    onConfirmar: async (form) => {
      const destino = new FormData(form).get("destino");
      try {
        const r = await transferirParticipantes(transferiveis.map((p) => p.id), destino);
        const nome = destinos.find((e) => e.id === destino)?.nome || "o outro evento";
        toast(`${r.transferidos} participante(s) transferido(s) para ${nome}.`, "ok");
        selecionados.clear();
        fecharGaveta();
        await recarregar();
      } catch (e) {
        const msg = e.message || "";
        // só diz "rode a migração" quando a função realmente não existe; qualquer
        // outro erro (coluna faltando, evento inativo…) aparece com a mensagem real
        if (/Could not find the function|function .*transferir_participantes.* does not exist|PGRST202/i.test(msg)) {
          toast("Rode a migração 0034_transferir_participante.sql no Supabase para ativar a transferência.", "erro");
        } else toast(msg || "Não foi possível transferir.", "erro");
        console.error("transferir_participantes:", e);
        return false;
      }
    },
  });
}

/* ---- Gaveta ---- */
function abrirGavetaDetalhe(id) {
  const p = participantes.find((x) => x.id === id);
  if (!p) return;
  abrirGaveta(
    esc(p.nome),
    `
    <div class="secao">
      <span class="badge ${badgeTipo(p.tipo)}">${esc(rotuloTipo(p))}</span>
      <span class="badge ${badgeSituacao(situacaoDe(p))}">${esc(situacaoDe(p))}</span>
      <span class="badge ${badgePag(p.pagamento)}">${esc(p.pagamento)}${p.valor_pago != null ? ` · ${esc(brl(p.valor_pago))}` : ""}</span>
      <span class="badge badge-neutro">${esc(nomeEtapa(p.etapa_id))}</span>
      <span class="chip-codigo">${esc(p.codigo || "—")}</span>
    </div>
    <div class="secao">
      <p style="margin:4px 0">${esc(p.email || "—")}</p>
      <p style="margin:4px 0">${esc(p.telefone || "—")}</p>
      ${p.empresa ? `<p style="margin:4px 0">${esc(p.empresa)}</p>` : ""}
      <p class="pagina-sub" style="margin:4px 0">Cadastrado em ${formatarData(p.created_at, true)}</p>
      ${(p.email || "").includes("@") ? `<button class="btn btn-secundario btn-sm" id="g-email" style="margin-top:8px">Enviar e-mail</button>` : ""}
    </div>
    <div class="secao">
      <h4>Credenciamento</h4>
      <p style="margin:0 0 10px">${p.presente
        ? `<span class="badge badge-ok">Presente</span> desde ${esc(horaCurta(p.checkin_at))}`
        : `<span class="cel-tenue">Ainda não fez check-in</span>`}</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn ${p.presente ? "btn-secundario" : "btn-primario"}" id="g-presenca">
          ${p.presente ? "Desfazer presença" : "Credenciar"}
        </button>
        <button class="btn btn-secundario" id="g-cracha">Imprimir crachá</button>
      </div>
    </div>
    ${
      p.anfitriao_id
        ? `<div class="secao"><div class="aviso" style="margin:0">
             Este participante também está na <a href="anfitrioes.html" style="font-weight:700;text-decoration:underline">Gestão de anfitriões</a>.
           </div></div>`
        : ""
    }
    ${
      p.evento_origem_id || p.evento_origem_nome
        ? `<div class="secao"><div class="aviso" style="margin:0">
             <b>Transferido</b> de “${esc(p.evento_origem_nome || "outro evento")}”${p.codigo_origem ? ` · código original <span class="chip-codigo">${esc(p.codigo_origem)}</span>` : ""}
             <span class="cel-tenue">em ${esc(formatarData(p.transferido_em, true))}</span>
           </div></div>`
        : ""
    }
    <div class="secao">
      <button class="btn btn-primario" id="g-editar">Editar dados</button>
    </div>
    <div class="secao">
      <h4>Situação</h4>
      <select class="select" id="g-situacao">
        ${SITUACOES.map((s) => `<option ${s === situacaoDe(p) ? "selected" : ""}>${s}</option>`).join("")}</select>
    </div>
    ${p.convidado_id ? `<div class="secao">
      <h4>Status do convite</h4>
      <p class="pagina-sub" style="margin:0 0 8px">Separado da Situação acima — é o andamento do convite dele (Pendente/Aprovado/Recusado/Confirmado).</p>
      ${souAgente()
        ? `<span class="badge ${badgeStatusConvite(p.convidado?.status || "Pendente")}">${esc(p.convidado?.status || "Pendente")}</span>
           <span class="cel-tenue" style="font-size:.74rem"> · só um administrador aprova ou recusa convites</span>`
        : `<select class="select" id="g-status-convite">
        ${STATUS_CONVIDADO.map((s) => `<option ${s === (p.convidado?.status || "Pendente") ? "selected" : ""}>${s}</option>`).join("")}</select>`}
    </div>` : ""}
    <div class="secao">
      <h4>Etapa do pipeline</h4>
      <select class="select" id="g-etapa"><option value="">Sem etapa</option>
        ${etapas.map((e) => `<option value="${e.id}" ${e.id === p.etapa_id ? "selected" : ""}>${esc(e.nome)}</option>`).join("")}</select>
    </div>
    <div class="secao">
      <h4>Movimentações no pipeline</h4>
      <div id="g-historico-mov"><p class="pagina-sub" style="margin:0">Carregando…</p></div>
    </div>
    <div class="secao">
      <h4>Responsável</h4>
      <select class="select" id="g-resp"><option value="">—</option>
        ${membrosOrg.map((m) => `<option value="${esc(m.user_id)}" ${m.user_id === p.responsavel_user_id ? "selected" : ""}>${esc(m.nome || m.email)}</option>`).join("")}</select>
    </div>
    <div class="secao">
      <h4>Observações</h4>
      <div id="g-obs-box"></div>
    </div>
    ${p.anfitriao_id ? "" : `<div class="secao">
      <h4>Transferir de evento</h4>
      <p class="pagina-sub" style="margin:0 0 8px">Move para outro evento ativo mantendo o código e a origem.</p>
      <button class="btn btn-secundario" id="g-transferir">Transferir para outro evento</button>
    </div>`}
    <div class="secao zona-perigo so-admin">
      <p>Remover da lista de participantes.${p.anfitriao_id ? " (O registro na gestão de anfitriões não é apagado.)" : ""}</p>
      <button class="btn btn-perigo" id="g-excluir">Excluir participante</button>
    </div>`
  );
  const g = document.getElementById("gaveta");
  listMovimentacoes("participante", p.id)
    .then((lista) => { const box = g.querySelector("#g-historico-mov"); if (box) box.innerHTML = htmlHistoricoMov(lista, nomeMembro); })
    .catch(() => { const box = g.querySelector("#g-historico-mov"); if (box) box.innerHTML = `<p class="pagina-sub" style="margin:0">Histórico indisponível (rode a migração 0037).</p>`; });
  g.querySelector("#g-editar").onclick = () => { fecharGaveta(); abrirForm(p); };
  g.querySelector("#g-presenca").onclick = async () => {
    try {
      const entrar = !p.presente;
      const salvo = await registrarCheckin(p.id, entrar ? "entrada" : "saida", "lista");
      Object.assign(p, salvo);
      toast(entrar ? "Participante credenciado." : "Presença removida.", "ok");
      if (entrar) imprimirCracha(p, eventoNome());
      await recarregar();
      abrirGavetaDetalhe(id);
    } catch (e) { toast(e.message, "erro"); }
  };
  g.querySelector("#g-cracha").onclick = () => imprimirCracha(p, eventoNome());
  g.querySelector("#g-email")?.addEventListener("click", () => abrirEnvioEmail([p], eventoNome()));
  g.querySelector("#g-situacao").onchange = async (e) => {
    try {
      await salvar("participantes", { id: p.id, situacao: e.target.value });
      p.situacao = e.target.value;
      toast("Situação atualizada.", "ok");
      await recarregar();
    } catch (err) { toast(err.message, "erro"); }
  };
  g.querySelector("#g-status-convite")?.addEventListener("change", async (e) => {
    try {
      await definirStatusConvidado(p.convidado_id, e.target.value);
      toast("Status do convite atualizado.", "ok");
      await recarregar();
      fecharGaveta();
    } catch (err) { toast(err.message, "erro"); }
  });
  g.querySelector("#g-resp").onchange = async (e) => {
    try {
      await salvar("participantes", { id: p.id, responsavel_user_id: e.target.value || null });
      p.responsavel_user_id = e.target.value || null;
      toast("Responsável atualizado.", "ok");
      await recarregar();
    } catch (err) { toast(err.message, "erro"); }
  };
  g.querySelector("#g-etapa").onchange = async (e) => {
    try {
      const etapaId = e.target.value || null;
      const novaSit = situacaoAlvoDaEtapa(etapaId, p);
      await salvar("participantes", { id: p.id, etapa_id: etapaId, ...(novaSit ? { situacao: novaSit } : {}) });
      if (novaSit) avisarSituacao(p, novaSit);
      toast(novaSit ? `Etapa atualizada · situação → ${novaSit}.` : "Etapa atualizada.", "ok");
      await recarregar();
    } catch (err) { toast(err.message, "erro"); }
  };
  montarObservacoes(g.querySelector("#g-obs-box"), { tipo: "participante", id: p.id, tabela: "participantes", legado: p.observacao });
  g.querySelector("#g-transferir")?.addEventListener("click", () => modalTransferir([p]));
  g.querySelector("#g-excluir").onclick = () => excluir(p.id);
}

async function excluir(id) {
  const p = participantes.find((x) => x.id === id);
  if (!confirmar(`Excluir "${p?.nome}" da lista de participantes?`)) return;
  try {
    await desvincularAoExcluirParticipante(p).catch(() => {});
    await remover("participantes", id);
    selecionados.delete(id);
    toast("Participante excluído.", "ok");
    fecharGaveta();
    await recarregar();
  } catch (e) { toast(e.message, "erro"); }
}

/* ---- Importar ---- */
const MODELO_LINHAS = [
  ["nome", "email", "telefone", "empresa", "tipo", "ingresso", "faturamento", "pagamento", "quantidade"],
  ["Maria Silva", "maria@ex.com", "11999990000", "Acme Ltda", "Convidado", "Convite", "150 mil – 500 mil/mês", "Gratuito", 1],
  ["João Souza", "joao@ex.com", "11988887777", "JS Co", "Anfitrião", "Convite", "", "Gratuito", 1],
];

// alias de importação + colunas do modelo, incluindo os campos personalizados ativos
function aliasImportCompleto() {
  const extra = {};
  camposPersonalizados.filter((c) => c.ativo).forEach((c) => { extra[normalizarCab(c.nome)] = chaveColCampo(c.chave); });
  return { ...ALIAS_IMPORT, ...extra };
}
function modeloLinhas() {
  const ativos = camposPersonalizados.filter((c) => c.ativo);
  return [
    [...MODELO_LINHAS[0], ...ativos.map((c) => c.nome)],
    ...MODELO_LINHAS.slice(1).map((linha) => [...linha, ...ativos.map(() => "")]),
  ];
}
// valor de um campo personalizado numa linha importada (texto/única = string; múltipla = array)
function valorCampoImport(l, c) {
  const raw = (l[chaveColCampo(c.chave)] || "").toString().trim();
  if (!raw) return null;
  if (c.tipo === "multipla_escolha") {
    const vals = raw.split(/[;,|]/).map((s) => s.trim()).filter(Boolean);
    return vals.length ? vals : null;
  }
  return raw;
}

function modalImportar() {
  const camposAtivos = camposPersonalizados.filter((c) => c.ativo);
  abrirModal({
    titulo: "Importar participantes",
    textoConfirmar: "Importar",
    corpoHtml: `
      <p class="pagina-sub" style="margin:0 0 10px">
        Cole a tabela (Excel/Sheets) ou selecione um arquivo Excel (.xlsx). Colunas: <b>nome</b>
        (obrigatória), email, telefone, empresa, tipo, ingresso, faturamento,
        pagamento, quantidade${camposAtivos.length ? `, ${camposAtivos.map((c) => esc(c.nome)).join(", ")}` : ""}.
        Quem vier com <b>tipo = Anfitrião</b> também entra
        na Gestão de anfitriões (sem duplicar, casando por e-mail).
      </p>
      <button type="button" id="imp-modelo" style="font-size:.8rem;font-weight:600;color:var(--cor-laranja-forte);background:none;border:none;padding:0;cursor:pointer;text-decoration:underline">↓ baixar modelo</button>
      <label class="campo" style="margin-top:12px"><span>Colar tabela</span>
        <textarea class="input" name="texto" rows="7"></textarea></label>
      <label class="campo"><span>…ou arquivo Excel (.xlsx)</span>
        <input class="input" type="file" name="arquivo" accept=".xlsx,.xls" /></label>`,
    aoMontar: (root) => {
      root.querySelector("#imp-modelo").onclick = () => baixarModeloXLSX("modelo-participantes.xlsx", modeloLinhas());
    },
    onConfirmar: async (form) => {
      const alias = aliasImportCompleto();
      const arquivo = form.querySelector('[name="arquivo"]').files[0];
      const linhas = arquivo
        ? await lerXlsx(arquivo, alias)
        : parsearTabela(form.querySelector('[name="texto"]').value, alias);
      const validas = linhas.filter((l) => (l.nome || "").trim());
      if (!validas.length) { toast("Nenhuma linha com nome.", "erro"); return false; }

      const registros = validas.map((l) => {
        const tipo = normTipo(l.tipo) || "Convidado";
        const ingresso = (l.ingresso || "").trim() || null;
        const campos_extra = {};
        camposAtivos.forEach((c) => {
          const v = valorCampoImport(l, c);
          if (v != null) campos_extra[c.chave] = v;
        });
        return {
          nome: l.nome.trim(),
          email: (l.email || "").trim() || null,
          telefone: (l.telefone || "").trim() || null,
          empresa: (l.empresa || "").trim() || null,
          tipo, ingresso,
          faturamento: normalizarFaturamento(l.faturamento) || null,
          situacao: normSituacao(l.situacao) || "Pré-inscrito",
          pagamento: normPag(l.pagamento) || "Gratuito",
          quantidade: Number(l.quantidade) || 1,
          etapa_id: etapas[0]?.id || null,
          responsavel_user_id: responsavelAutomatico(tipo, ingresso),
          campos_extra,
        };
      });
      const criados = await inserirLote("participantes", registros);
      // quem entrou como Anfitrião também vai para a aba Anfitriões (casa por e-mail)
      for (const novo of criados.filter((p) => p.tipo === "Anfitrião")) {
        await sincParticipanteAnfitriao(novo).catch((e) => console.warn(e));
      }
      const ign = linhas.length - validas.length;
      toast(`${registros.length} participante(s) importado(s).` + (ign ? ` ${ign} ignorada(s).` : ""), "ok");
      await recarregar();
    },
  });
}

/* ---- Exportar ---- */
// Exporta a lista com os filtros atuais. A Lista esconde os Desativados por padrão; se houver algum
// que os filtros deixariam de fora só por isso, pergunta se entra no arquivo.
async function exportarLista() {
  const visiveis = filtrarLista();
  const mostrados = new Set(visiveis.map((p) => p.id));
  const ocultos = filtrarLista(true).filter((p) => !mostrados.has(p.id));
  if (!ocultos.length) return exportar(visiveis);
  abrirModal({
    titulo: "Exportar Excel",
    textoConfirmar: "Exportar",
    corpoHtml: `<p style="margin:0 0 12px">${visiveis.length} participante${visiveis.length === 1 ? "" : "s"} na lista atual.</p>
      <label style="display:flex;gap:8px;align-items:center">
        <input type="checkbox" name="incluir" /> <span>Incluir também os <b>${ocultos.length}</b> desativado${ocultos.length === 1 ? "" : "s"}</span></label>`,
    onConfirmar: async (form) => {
      const incluir = form.querySelector('[name="incluir"]').checked;
      await exportar(incluir ? ordenarLista([...visiveis, ...ocultos]) : visiveis);
    },
  });
}

async function exportar(dados) {
  if (!dados.length) { toast("Nada para exportar.", "erro"); return; }
  const fixas = [
    { chave: "codigo", rotulo: "Código" },
    { chave: "nome", rotulo: "Nome" },
    { chave: "email", rotulo: "E-mail" },
    { chave: "telefone", rotulo: "Telefone" },
    { chave: "empresa", rotulo: "Empresa" },
    { chave: "tipo", rotulo: "Tipo" },
    { rotulo: "Tipo (qual)", valor: (p) => (ehTipoOutro(p.tipo) ? p.campos_extra?.tipo_outro || "" : "") },
    { rotulo: "Situação", valor: (p) => situacaoDe(p) },
    { rotulo: "Status do convite", valor: (p) => p.convidado?.status || "" },
    { chave: "ingresso", rotulo: "Ingresso" },
    { rotulo: "Responsável", valor: (p) => nomeMembro(p.responsavel_user_id) || "" },
    { chave: "faturamento", rotulo: "Faturamento" },
    { chave: "pagamento", rotulo: "Pagamento" },
    { rotulo: "Valor pago (R$)", valor: (p) => (p.valor_pago != null ? Number(p.valor_pago) : "") },
    { chave: "quantidade", rotulo: "Quantidade" },
    { rotulo: "Etapa", valor: (p) => nomeEtapa(p.etapa_id) },
    { rotulo: "Na etapa desde", valor: (p) => (movs[p.id]?.em ? formatarData(movs[p.id].em, true) : "") },
    { rotulo: "Tempo na etapa (h)", valor: (p) => { const r = prazoDe(p); return r && r.horas != null ? Math.round(r.horas * 10) / 10 : ""; } },
    { rotulo: "Prazo da etapa", valor: (p) => { const r = prazoDe(p); return r ? ROTULO_NIVEL[r.nivel] : ""; } },
    { rotulo: "Presente", valor: (p) => (p.presente ? "Sim" : "Não") },
    { rotulo: "Check-in", valor: (p) => formatarData(p.checkin_at, true) },
    { rotulo: "Data de cadastro", valor: (p) => formatarData(p.created_at) },
    { rotulo: "Origem do lead", valor: (p) => origemDoLead(p) },
    { chave: "evento_origem_nome", rotulo: "Evento de origem" },
    { chave: "codigo_origem", rotulo: "Código de origem" },
  ];
  // + todos os campos adicionais (ativos, desativados com resposta e chaves antigas)
  await baixarXLSX("participantes.xlsx", dados, [...fixas, ...colunasCamposExtras(dados, camposPersonalizados, fixas.map((c) => c.rotulo))]);
  toast("Arquivo gerado.", "ok");
}
