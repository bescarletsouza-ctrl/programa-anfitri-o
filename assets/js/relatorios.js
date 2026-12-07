// =============================================================================
// Relatórios de credenciamento — KPIs, presença por ingresso/tipo, check-ins
// por hora e lista dos últimos check-ins. Tudo client-side, sem lib de gráfico.
// =============================================================================
import { iniciarPagina, esc, debounce, formatarData, toast, normalizarFaturamento, abrirModal } from "./ui.js";
import { listParticipantes, listParticipantesAoVivo, listCheckins, listAtividades, listTiposIngresso, listPontos, listAcessosPontos, listCamposPersonalizados, getEvento } from "./supabase.js";
import { eventoId } from "./evento.js";
import { ultimoDiaDosGraficos, dataDoEventoBR } from "./periodo.js";
import { baixarXLSX, colunasCamposExtras } from "./tabela.js";

const _iniciando = iniciarPagina("relatorios");
const el = (id) => document.getElementById(id);

let participantes = [];
let checkins = [];
let atividades = [];
let tipos = [];
let pontos = [];          // pontos de controle (0047)
let acessosPontos = [];   // entradas/saídas nos pontos (check-in = controle de acesso)
let diaPonto = null;      // null = ainda não escolhido; "" = todos os dias; senão AAAA-MM-DD
let evento = null;
let buscaLog = "";
let modoFaturamentoPerfil = "inscritos";

// "R$ 1.500,00" / "1500" / "Gratuito" → número
function parsePreco(txt) {
  const s = String(txt || "").replace(/[^\d.,-]/g, "");
  if (!s) return 0;
  const n = parseFloat(s.replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}
const brl = (n) =>
  n.toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: n % 1 ? 2 : 0 });
const precoDaCategoria = (nome) => {
  const t = tipos.find((x) => (x.nome || "").trim().toLowerCase() === (nome || "").trim().toLowerCase());
  return t ? parsePreco(t.preco) : 0;
};

_iniciando.then((ctx) => { if (ctx) carregar(ctx); });
el("btn-atualizar").onclick = () => carregar();
el("btn-exportar").onclick = exportar;
el("btn-geral").onclick = modalRelatorioGeral;
el("busca-log").addEventListener("input", debounce((e) => { buscaLog = e.target.value.trim().toLowerCase(); renderLog(); }, 200));
el("toggle-faturamento-perfil").querySelectorAll("button").forEach((b) => {
  b.onclick = () => {
    el("toggle-faturamento-perfil").querySelectorAll("button").forEach((x) => x.classList.remove("ativo"));
    b.classList.add("ativo");
    modoFaturamentoPerfil = b.dataset.modo;
    renderFaturamentoPerfil();
  };
});
// atualização automática: nunca começa outra enquanto a anterior não terminou (com internet lenta elas se acumulavam)
let atualizandoSozinho = false;
setInterval(async () => {
  if (document.hidden || atualizandoSozinho) return;
  atualizandoSozinho = true;
  try { await carregar(true); } finally { atualizandoSozinho = false; }
}, 30000);

// soMudancas: só a atualização automática usa (baixa apenas os participantes alterados)
async function carregar(soMudancas) {
  try {
    [participantes, checkins, atividades, tipos, pontos, acessosPontos, evento] = await Promise.all([
      listParticipantesAoVivo(soMudancas === true), listCheckins(), listAtividades().catch(() => []), listTiposIngresso().catch(() => []),
      listPontos().catch(() => []), listAcessosPontos().catch(() => []),   // sem a migração 0047 simplesmente não aparece
      getEvento(eventoId()).catch(() => evento),
    ]);
    participantes = participantes.filter((p) => p.situacao !== "Desativado");
    el("carregando").hidden = true;
    el("painel").hidden = false;
    render();
  } catch (e) {
    const falta = /checkins|schema cache|does not exist/.test(e.message || "");
    el("carregando").innerHTML = falta
      ? `Rode a migração <code>supabase/migrations/0007_checkins.sql</code> no SQL Editor do Supabase para ativar os relatórios.`
      : "Erro ao carregar: " + esc(e.message);
  }
}

const hora = (iso) => {
  try {
    return new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
  } catch { return ""; }
};
const nomeAtividade = (id) => (id && atividades.find((a) => a.id === id)?.nome) || "Credenciamento";
const nomePonto = (id) => pontos.find((p) => p.id === id)?.nome || "Ponto removido";
const FMT_DIA = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" });
const diaSP = (iso) => { try { return FMT_DIA.format(new Date(iso)); } catch { return ""; } };
const dataBR = (aaaammdd) => { const [a, m, d] = aaaammdd.split("-"); return `${d}/${m}/${a}`; };

function render() {
  renderKpis();
  renderDias();
  renderHoras();
  renderPontos();
  renderQuebra("rel-ingresso", (p) => p.ingresso || "Sem categoria");
  renderQuebra("rel-tipo", (p) => p.tipo || "—");
  renderFaturamentoPerfil();
  renderAtividades();
  renderLog();
}

// Controle de acesso por portão (ponto de controle): cada pessoa conta 1 vez por portão/dia, mesmo bipada várias
// vezes. dia = "" soma os dias (cada dia com suas pessoas únicas).
const entradasNosPontos = (dia) => acessosPontos.filter((a) => a.acao === "entrada" && (!dia || diaSP(a.at) === dia));
function resumoPorPortao(dia) {
  const por = new Map();   // ponto_id → { unicos: Set("dia|participante"), lidas }
  entradasNosPontos(dia).forEach((a) => {
    const s = por.get(a.ponto_id) || { unicos: new Set(), lidas: 0 };
    s.unicos.add(`${diaSP(a.at)}|${a.participante_id}`);
    s.lidas++;
    por.set(a.ponto_id, s);
  });
  return pontos.map((p) => {
    const s = por.get(p.id);
    const n = s?.unicos.size || 0;
    return { id: p.id, nome: p.nome, ativo: p.ativo, pessoas: n, lidas: s?.lidas || 0, repetidas: (s?.lidas || 0) - n };
  });
}
// dias com movimento: leitura em portão ou credenciamento (no começo do dia pode haver só um dos dois)
const diasComAcesso = () => [...new Set([...entradasNosPontos(""), ...credenciamentos()].map((a) => diaSP(a.at)))].sort().reverse();

// Totais do dia (dia = "" junta todos). A soma simples conta duas vezes quem foi credenciado E passou num portão;
// "presentes" conta cada pessoa uma vez só.
function resumoDoDia(dia) {
  const cred = new Set(credenciamentos().filter((c) => !dia || diaSP(c.at) === dia).map((c) => c.participante_id));
  const acesso = new Set(entradasNosPontos(dia).map((a) => a.participante_id));
  const nosDois = [...cred].filter((id) => acesso.has(id)).length;
  return { credenciados: cred.size, acesso: acesso.size, soma: cred.size + acesso.size, nosDois, presentes: cred.size + acesso.size - nosDois };
}
const LINHAS_DO_TOTAL = [
  ["credenciados", "Total de credenciados"],
  ["acesso", "Controle de acesso (pessoas diferentes em todos os portões)"],
  ["soma", "Soma: credenciados + controle de acesso"],
  ["nosDois", "Pessoas que estão nos dois (contadas duas vezes na soma)"],
  ["presentes", "Total de presentes"],
];
function quadroDeTotais(dia) {
  const r = resumoDoDia(dia);
  const quando = !dia ? "em todos os dias" : dia === diaSP(new Date().toISOString()) ? "hoje" : `em ${dataBR(dia)}`;
  return `<h3 style="margin:18px 0 8px;font-size:1rem">Totais ${quando}</h3>
    <div class="tabela-wrap"><table class="tabela"><tbody>${LINHAS_DO_TOTAL.map(([chave, rotulo]) => {
      const final = chave === "presentes";
      return `<tr data-total="${chave}">
        <td>${final ? `<strong>${rotulo} ${quando}</strong> <span class="cel-tenue">(sem repetir ninguém)</span>` : rotulo}</td>
        <td style="text-align:right"><strong style="font-size:${final ? "1.6rem" : "1.15rem"}">${r[chave]}</strong></td>
      </tr>`;
    }).join("")}</tbody></table></div>`;
}

async function exportarPortoes() {
  const dias = diaPonto ? [diaPonto] : diasComAcesso().reverse();
  const linhas = dias.flatMap((d) => {
    const r = resumoDoDia(d);
    return [
      ...resumoPorPortao(d).filter((l) => l.lidas).map((l) => ({ ...l, dia: d })),
      ...LINHAS_DO_TOTAL.map(([chave, rotulo]) => ({ dia: d, nome: rotulo, pessoas: r[chave], lidas: "", repetidas: "" })),
    ];
  });
  if (!linhas.length) { toast("Nada para exportar.", "erro"); return; }
  await baixarXLSX("controle-de-acesso-por-portao.xlsx", linhas, [
    { rotulo: "Dia", valor: (l) => dataBR(l.dia) },
    { rotulo: "Portão", valor: (l) => l.nome },
    { rotulo: "Pessoas (sem duplicação)", valor: (l) => l.pessoas },
    { rotulo: "Entradas registradas", valor: (l) => l.lidas },
    { rotulo: "Repetidas (não contam)", valor: (l) => l.repetidas },
  ]);
  toast("Arquivo gerado.", "ok");
}

// Credenciamento do evento: só as entradas fora de atividade (entrada em atividade é outra coisa).
const credenciamentos = () => checkins.filter((c) => c.acao === "entrada" && !c.atividade_id);
// pessoas diferentes: quem foi lido duas vezes conta uma
const pessoas = (linhas) => new Set(linhas.map((c) => c.participante_id)).size;

function renderPontos() {
  const sec = el("sec-pontos");
  if (!pontos.length) { sec.hidden = true; return; }
  sec.hidden = false;
  const dias = diasComAcesso();
  // abre no dia mais recente com leitura que seja do evento (leitura feita depois do término não vira o padrão)
  if (diaPonto === null && dias.length) diaPonto = dias.find((d) => d <= ultimoDiaDosGraficos(evento).iso) || dias[0];
  if (diaPonto && !dias.includes(diaPonto)) diaPonto = "";
  el("rel-pontos-dia").innerHTML = `<option value="">Todos os dias</option>` +
    dias.map((d) => `<option value="${d}" ${d === diaPonto ? "selected" : ""}>${dataBR(d)}</option>`).join("");
  el("rel-pontos-dia").onchange = (e) => { diaPonto = e.target.value; renderPontos(); };
  el("btn-exportar-pontos").onclick = exportarPortoes;

  const linhas = resumoPorPortao(diaPonto);
  el("rel-pontos").innerHTML = `<div class="tabela-wrap"><table class="tabela">
      <thead><tr><th>Portão</th><th>Pessoas (sem duplicação)</th><th>Entradas registradas</th><th>Repetidas</th></tr></thead>
      <tbody>${linhas.map((l) => `<tr data-portao="${l.id}">
        <td>${esc(l.nome)}${l.ativo ? "" : ` <span class="cel-tenue">(inativo)</span>`}</td>
        <td><strong style="font-size:1.25rem">${l.pessoas}</strong></td>
        <td>${l.lidas}</td>
        <td>${l.repetidas}</td>
      </tr>`).join("")}</tbody>
    </table></div>` + quadroDeTotais(diaPonto);
}

function renderAtividades() {
  const sec = el("sec-atividades");
  if (!atividades.length) { sec.hidden = true; return; }
  sec.hidden = false;
  el("rel-atividades").innerHTML = atividades
    .map((a) => {
      const saldo = new Map();
      checkins.forEach((c) => {
        if (c.atividade_id !== a.id) return;
        saldo.set(c.participante_id, (saldo.get(c.participante_id) || 0) + (c.acao === "entrada" ? 1 : -1));
      });
      const n = [...saldo.values()].filter((v) => v > 0).length;
      const base = a.vagas || Math.max(n, 1);
      const pct = Math.min(100, Math.round((n / base) * 100));
      return `<div class="rel-barra">
        <span class="rel-barra-nome" title="${esc(a.nome)}">${esc(a.nome)}</span>
        <span class="rel-barra-trilha"><i style="width:${pct}%"></i></span>
        <span class="rel-barra-valor">${a.vagas ? `${n}/${a.vagas}` : n}</span>
      </div>`;
    })
    .join("");
}

function renderKpis() {
  const total = participantes.length;
  const presentes = participantes.filter((p) => p.presente).length;
  const agora = Date.now();
  const entradas = credenciamentos();
  // evento encerrado: os números "do dia" ficam parados no último dia dele
  const { iso: diaRef, encerrado } = ultimoDiaDosGraficos(evento);
  const quando = encerrado ? `em ${dataDoEventoBR(diaRef).slice(0, 5)}` : "hoje";
  const hoje = pessoas(entradas.filter((c) => diaSP(c.at) === diaRef));
  const ultimaHora = pessoas(entradas.filter((c) => agora - new Date(c.at).getTime() <= 3600000));
  const taxa = total ? Math.round((presentes / total) * 100) : 0;

  // só mostra faturamento se algum Tipo de ingresso tiver preço configurado
  const temPreco = tipos.some((t) => parsePreco(t.preco) > 0);
  const valorDe = (p) => precoDaCategoria(p.ingresso) * (Number(p.quantidade) || 1);
  const faturamentoInscrito = temPreco ? participantes.reduce((s, p) => s + valorDe(p), 0) : 0;
  const faturamentoPresente = temPreco ? participantes.filter((p) => p.presente).reduce((s, p) => s + valorDe(p), 0) : 0;

  const kpi = (valor, rotulo) => `<div class="card"><div class="kpi"><span class="valor">${valor}</span><span class="rotulo">${esc(rotulo)}</span></div></div>`;
  el("kpis").innerHTML =
    kpi(total, "Participantes") +
    kpi(presentes, "Presentes agora") +
    kpi(hoje, `Credenciados ${quando}`) +
    (pontos.length ? kpi(pessoas(entradasNosPontos(diaRef)), `Controle de acesso ${quando}`) : "") +
    (temPreco ? kpi(brl(faturamentoInscrito), "Faturamento inscrito") + kpi(brl(faturamentoPresente), "Faturamento presente") : "") +
    kpi(ultimaHora, "Na última hora") +
    kpi(taxa + "%", "Taxa de presença");
}

function renderDias() {
  const entradas = credenciamentos();
  if (!entradas.length) {
    el("rel-dias").innerHTML = `<p class="pagina-sub" style="margin:auto">Nenhum credenciamento registrado ainda.</p>`;
    return;
  }
  const ultimo = ultimoDiaDosGraficos(evento).dia;
  const MAX_DIAS = 30;
  let primeiro = new Date(Math.min(...entradas.map((c) => new Date(c.at).getTime())));
  primeiro.setHours(0, 0, 0, 0);
  if ((ultimo - primeiro) / 86400000 > MAX_DIAS) primeiro = new Date(ultimo.getTime() - MAX_DIAS * 86400000);

  const dias = [];
  for (let d = new Date(primeiro); d <= ultimo; d.setDate(d.getDate() + 1)) dias.push({ d: new Date(d), n: 0, quem: new Set() });
  if (!dias.length) {   // só há registros depois do término: confira as datas do evento
    el("rel-dias").innerHTML = `<p class="pagina-sub" style="margin:auto">Nenhum credenciamento até o fim do evento. Confira as datas em Configurações.</p>`;
    return;
  }
  entradas.forEach((c) => {
    const t = new Date(c.at); t.setHours(0, 0, 0, 0);
    const slot = dias.find((x) => x.d.getTime() === t.getTime());
    if (slot) slot.n = slot.quem.add(c.participante_id).size;
  });
  const max = Math.max(1, ...dias.map((x) => x.n));
  el("rel-dias").innerHTML = dias
    .map(({ d, n }) => `<div class="rel-hora" title="${n} credenciamento(s) em ${formatarData(d.toISOString())}">
      <span class="rel-hora-n">${n || ""}</span>
      <div class="rel-hora-barra" style="height:${Math.round((n / max) * 92)}%"></div>
      <span class="rel-hora-h">${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}</span>
    </div>`)
    .join("");
}

function renderHoras() {
  const { iso: diaRef, encerrado } = ultimoDiaDosGraficos(evento);
  const sub = el("rel-horas").closest("details")?.querySelector(".rel-secao-sub");
  if (sub) sub.textContent = encerrado ? `(${dataDoEventoBR(diaRef)}, último dia do evento)` : "(hoje)";
  const porHora = Array(24).fill(0);
  // cada pessoa entra uma vez, na hora da primeira leitura do dia (a lista vem da mais nova pra mais antiga)
  const primeira = new Map();
  credenciamentos().forEach((c) => {
    const d = new Date(c.at);
    if (diaSP(c.at) === diaRef && !(primeira.get(c.participante_id) <= d)) primeira.set(c.participante_id, d);
  });
  primeira.forEach((d) => porHora[d.getHours()]++);
  const max = Math.max(1, ...porHora);
  // mostra da 1ª hora com movimento (ou 7h) até a última (ou 22h)
  let ini = porHora.findIndex((n) => n > 0);
  let fim = porHora.length - 1 - [...porHora].reverse().findIndex((n) => n > 0);
  if (ini < 0) { ini = 7; fim = 22; }
  ini = Math.min(ini, 7); fim = Math.max(fim, Math.min(ini + 6, 22));

  let barras = "";
  for (let h = ini; h <= fim; h++) {
    const n = porHora[h];
    barras += `<div class="rel-hora" title="${n} credenciamento(s) às ${h}h">
      <span class="rel-hora-n">${n || ""}</span>
      <div class="rel-hora-barra" style="height:${Math.round((n / max) * 92)}%"></div>
      <span class="rel-hora-h">${h}h</span>
    </div>`;
  }
  el("rel-horas").innerHTML = barras;
}

function renderQuebra(alvo, chave) {
  const mapa = new Map();
  participantes.forEach((p) => {
    const k = chave(p);
    const m = mapa.get(k) || { total: 0, presentes: 0 };
    m.total++;
    if (p.presente) m.presentes++;
    mapa.set(k, m);
  });
  const linhas = [...mapa.entries()].sort((a, b) => b[1].total - a[1].total);
  if (!linhas.length) { el(alvo).innerHTML = `<p class="pagina-sub" style="margin:0">Sem dados.</p>`; return; }
  el(alvo).innerHTML = linhas
    .map(([k, m]) => {
      const pct = m.total ? Math.round((m.presentes / m.total) * 100) : 0;
      return `<div class="rel-barra">
        <span class="rel-barra-nome" title="${esc(k)}">${esc(k)}</span>
        <span class="rel-barra-trilha"><i style="width:${pct}%"></i></span>
        <span class="rel-barra-valor">${m.presentes}/${m.total}</span>
      </div>`;
    })
    .join("");
}

// Igual renderQuebra, mas com toggle pra escolher entre ver o número (e a
// barra) de inscritos ou só de presentes, em vez de sempre misturar os dois.
function renderFaturamentoPerfil() {
  const mapa = new Map();
  participantes.forEach((p) => {
    const k = normalizarFaturamento(p.faturamento) || "Não informado";
    const m = mapa.get(k) || { total: 0, presentes: 0 };
    m.total++;
    if (p.presente) m.presentes++;
    mapa.set(k, m);
  });
  const usarPresentes = modoFaturamentoPerfil === "presentes";
  const valor = (m) => (usarPresentes ? m.presentes : m.total);
  const linhas = [...mapa.entries()].sort((a, b) => valor(b[1]) - valor(a[1]));
  if (!linhas.length) { el("rel-faturamento-perfil").innerHTML = `<p class="pagina-sub" style="margin:0">Sem dados.</p>`; return; }
  const max = Math.max(1, ...linhas.map(([, m]) => valor(m)));
  el("rel-faturamento-perfil").innerHTML = linhas
    .map(([k, m]) => {
      const n = valor(m);
      const pct = Math.round((n / max) * 100);
      return `<div class="rel-barra">
        <span class="rel-barra-nome" title="${esc(k)}">${esc(k)}</span>
        <span class="rel-barra-trilha"><i style="width:${pct}%"></i></span>
        <span class="rel-barra-valor">${n}</span>
      </div>`;
    })
    .join("");
}

// uma lista só, do mais novo pro mais antigo: credenciamento do evento, atividades e pontos de controle
function registrosUnificados() {
  const doEvento = checkins.map((c) => ({
    acao: c.acao, p: c.participante || {}, at: c.at,
    onde: nomeAtividade(c.atividade_id), operador: "",
  }));
  const dosPontos = acessosPontos.map((a) => ({
    acao: a.acao, p: a.participante || {}, at: a.at,
    onde: `Ponto: ${nomePonto(a.ponto_id)}`, operador: a.operador || "",
  }));
  return [...doEvento, ...dosPontos].sort((x, y) => new Date(y.at) - new Date(x.at));
}

function logFiltrado() {
  const todos = registrosUnificados();
  if (!buscaLog) return todos;
  return todos.filter((r) => {
    const p = r.p;
    return `${p.nome || ""} ${p.email || ""} ${p.codigo || ""} ${p.empresa || ""} ${r.onde}`.toLowerCase().includes(buscaLog);
  });
}

function renderLog() {
  const dados = logFiltrado().slice(0, 200);
  el("wrap-log").hidden = dados.length === 0;
  el("vazio-log").hidden = dados.length !== 0;
  if (!dados.length) return;
  el("linhas-log").innerHTML = dados
    .map((r) => {
      const p = r.p;
      const ent = r.acao === "entrada";
      return `<tr>
        <td><span class="badge ${ent ? "badge-ok" : "badge-erro"}">${ent ? "Entrada" : "Saída"}</span></td>
        <td><strong>${esc(p.nome || "—")}</strong>${p.tipo ? ` <span class="cel-tenue">· ${esc(p.tipo)}</span>` : ""}</td>
        <td>${esc(p.ingresso || "—")}</td>
        <td>${esc(r.onde)}</td>
        <td>${formatarData(r.at)} ${esc(hora(r.at))}</td>
      </tr>`;
    })
    .join("");
}
/* ---- Relatório geral: uma linha por pessoa, com a presença em cada dia ---------------------------------------- */
// Conta como presente no dia quem teve ENTRADA no credenciamento, em algum portão ou em alguma atividade.
function presencasPorPessoa() {
  const mapa = new Map();   // participante_id → { dias: Map(dia → [{at, onde}]), credenciadoEm, p }
  const marcar = (r, onde, ehCredenciamento) => {
    if (r.acao !== "entrada") return;
    const m = mapa.get(r.participante_id) || { dias: new Map(), credenciadoEm: "", p: r.participante || {} };
    const d = diaSP(r.at);
    const passagens = m.dias.get(d) || [];
    passagens.push({ at: r.at, onde });
    m.dias.set(d, passagens);
    if (ehCredenciamento && (!m.credenciadoEm || new Date(r.at) < new Date(m.credenciadoEm))) m.credenciadoEm = r.at;
    mapa.set(r.participante_id, m);
  };
  checkins.forEach((c) => marcar(c, c.atividade_id ? `Atividade: ${nomeAtividade(c.atividade_id)}` : "Credenciamento", !c.atividade_id));
  acessosPontos.forEach((a) => marcar(a, nomePonto(a.ponto_id), false));
  return mapa;
}
// "Credenciamento 08:12; Inicio 09:01" — a primeira passagem do dia em cada lugar
function ondePassou(passagens = []) {
  const primeira = new Map();
  [...passagens].sort((a, b) => new Date(a.at) - new Date(b.at)).forEach((x) => { if (!primeira.has(x.onde)) primeira.set(x.onde, x.at); });
  return [...primeira].map(([onde, at]) => `${onde} ${hora(at)}`).join("; ");
}
function linhasDoRelatorioGeral(dias, incluirAusentes) {
  const presencas = presencasPorPessoa();
  const porId = new Map(participantes.map((p) => [p.id, p]));
  // quem passou mas está desativado (fora da lista) também sai, com o que veio no próprio registro
  presencas.forEach((m, id) => { if (!porId.has(id)) porId.set(id, { ...m.p, id, situacao: "Desativado" }); });
  return [...porId.values()]
    .map((p) => {
      const m = presencas.get(p.id);
      const presentes = dias.filter((d) => m?.dias.has(d)).length;
      return { ...p, _m: m, _presentes: presentes };
    })
    .filter((l) => incluirAusentes || l._presentes > 0)
    .sort((a, b) => (a.nome || "").localeCompare(b.nome || "", "pt-BR"));
}
function colunasDoRelatorioGeral(dias) {
  const todos = dias.length === 1 ? "no dia" : `nos ${dias.length} dias`;
  return [
    { rotulo: "Nome", valor: (l) => l.nome || "" },
    { rotulo: "E-mail", valor: (l) => l.email || "" },
    { rotulo: "Telefone", valor: (l) => l.telefone || "" },
    { rotulo: "Empresa", valor: (l) => l.empresa || "" },
    { rotulo: "Categoria", valor: (l) => l.ingresso || "" },
    { rotulo: "Tipo", valor: (l) => l.tipo || "" },
    { rotulo: "Faturamento", valor: (l) => normalizarFaturamento(l.faturamento) || "" },
    { rotulo: "Situação", valor: (l) => l.situacao || "Confirmado" },
    { rotulo: "Código", valor: (l) => l.codigo || "" },
    { rotulo: "Credenciado", valor: (l) => (l._m?.credenciadoEm ? "Sim" : "Não") },
    { rotulo: "Credenciado em", valor: (l) => (l._m?.credenciadoEm ? `${dataBR(diaSP(l._m.credenciadoEm))} ${hora(l._m.credenciadoEm)}` : "") },
    ...dias.flatMap((d) => [
      { rotulo: dataBR(d), valor: (l) => (l._m?.dias.has(d) ? "Presente" : "Ausente") },
      { rotulo: `${dataBR(d)} - onde passou`, valor: (l) => ondePassou(l._m?.dias.get(d)) },
    ]),
    { rotulo: "Dias presentes", valor: (l) => l._presentes },
    { rotulo: `Presente ${todos}`, valor: (l) => (l._presentes === dias.length ? "Sim" : "Não") },
  ];
}
// dias com movimento, do mais antigo pro mais novo, com quantas pessoas passaram em cada um
function diasDoEvento() {
  const n = new Map();
  presencasPorPessoa().forEach((m) => m.dias.forEach((_, d) => n.set(d, (n.get(d) || 0) + 1)));
  return [...n].sort((a, b) => a[0].localeCompare(b[0]));
}

function modalRelatorioGeral() {
  const dias = diasDoEvento();
  if (!dias.length) { toast("Ainda não há presença registrada neste evento.", "erro"); return; }
  abrirModal({
    titulo: "Exportar relatório geral",
    textoConfirmar: "Exportar Excel",
    corpoHtml: `
      <p class="pagina-sub" style="margin:0 0 10px">Uma linha por pessoa, com a presença em cada dia marcado abaixo. Conta como presente quem teve entrada no credenciamento, em um portão ou em uma atividade. Desmarque dias de teste.</p>
      ${dias.map(([d, q]) => `<label style="display:flex;gap:8px;align-items:center;margin-bottom:6px">
        <input type="checkbox" name="dia" value="${d}" checked style="width:auto" /> <span>${dataBR(d)} <span class="cel-tenue">(${q} pessoa(s))</span></span></label>`).join("")}
      <label style="display:flex;gap:8px;align-items:center;margin-top:12px">
        <input type="checkbox" name="ausentes" checked style="width:auto" /> <span>Incluir quem não veio em nenhum desses dias</span></label>`,
    onConfirmar: async (form) => {
      const escolhidos = [...form.querySelectorAll('[name="dia"]:checked')].map((x) => x.value);
      if (!escolhidos.length) { toast("Marque pelo menos um dia.", "erro"); return false; }
      const linhas = linhasDoRelatorioGeral(escolhidos, form.querySelector('[name="ausentes"]').checked);
      const fixas = colunasDoRelatorioGeral(escolhidos);
      const defs = await listCamposPersonalizados().catch(() => []);
      const extras = colunasCamposExtras(linhas, defs, fixas.map((c) => c.rotulo));
      await baixarXLSX("relatorio-geral-presenca.xlsx", linhas, [...fixas, ...extras]);
      const emTodos = linhas.filter((l) => l._presentes === escolhidos.length).length;
      toast(`Arquivo gerado: ${linhas.length} pessoa(s), ${emTodos} presente(s) em todos os dias marcados.`, "ok");
    },
  });
}

async function exportar() {
  const dados = logFiltrado();
  if (!dados.length) { toast("Nada para exportar.", "erro"); return; }
  await baixarXLSX("registros-de-acesso.xlsx", dados, [
    { rotulo: "Ação", valor: (r) => (r.acao === "entrada" ? "Entrada" : "Saída") },
    { rotulo: "Participante", valor: (r) => r.p.nome || "" },
    { rotulo: "Categoria", valor: (r) => r.p.ingresso || "" },
    { rotulo: "Tipo", valor: (r) => r.p.tipo || "" },
    { rotulo: "Onde", valor: (r) => r.onde },
    { rotulo: "Operador", valor: (r) => r.operador },
    { rotulo: "E-mail", valor: (r) => r.p.email || "" },
    { rotulo: "Código", valor: (r) => r.p.codigo || "" },
    { rotulo: "Data", valor: (r) => formatarData(r.at) },
    { rotulo: "Hora", valor: (r) => hora(r.at) },
  ]);  toast("Arquivo gerado.", "ok");
}
