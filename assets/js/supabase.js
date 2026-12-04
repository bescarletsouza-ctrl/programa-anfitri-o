// =============================================================================
// Cliente Supabase + helpers de query. Sem build step (esm.sh).
// Tudo no admin é escopado pelo evento atual (evento.js). As páginas públicas
// passam o evento_id do anfitrião explicitamente.
// =============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.117.2";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";
import { eventoId } from "./evento.js";

export const CONFIGURADO =
  /^https?:\/\/.+/.test(SUPABASE_URL) && !SUPABASE_URL.startsWith("COLE_AQUI");

if (!CONFIGURADO) {
  console.warn("[Programa Anfitrião] Configure SUPABASE_URL e SUPABASE_ANON_KEY em assets/js/config.js");
}

export const supabase = createClient(
  CONFIGURADO ? SUPABASE_URL : "https://placeholder.supabase.co",
  CONFIGURADO ? SUPABASE_ANON_KEY : "placeholder-anon-key"
);

function ok(res) {
  if (res.error) {
    console.error(res.error);
    throw new Error(res.error.message || "Erro na consulta ao banco.");
  }
  return res.data;
}

// O Supabase devolve no máximo 1000 linhas por pedido e CORTA o resto sem avisar. Listas que crescem são buscadas
// de 1000 em 1000 até acabar. `montar` cria a consulta já ORDENADA (com o id como desempate).
const BLOCO = 1000;
async function todasAsLinhas(montar) {
  const porId = new Map();   // se entrar alguém no meio da paginação, a linha repetida não duplica
  for (let de = 0; ; de += BLOCO) {
    const lote = (await montar().range(de, de + BLOCO - 1).then(ok)) || [];
    lote.forEach((l, i) => porId.set(l.id ?? `${de}:${i}`, l));
    if (lote.length < BLOCO) return [...porId.values()];
  }
}

// Tabelas escopadas por evento (usado na auto-injeção de evento_id nos inserts).
const TABELAS_EVENTO = new Set([
  "grupos", "responsaveis", "estagios", "anfitrioes", "convidados",
  "form_perguntas", "marcos", "etapas_participante", "participantes", "checkins",
  "atividades", "tipos_ingresso", "integracoes", "webhook_entregas",
  "campos_personalizados", "automacoes", "observacoes", "pontos_controle", "acessos_pontos", "atividade_inscritos",
]);

// eid: id explícito (páginas públicas). Sem argumento → evento atual do admin.
const ev = (eid) => eid || eventoId();

/* ---- Eventos ---------------------------------------------------------- */
export const listEventos = () =>
  supabase.from("eventos").select("*").order("created_at", { ascending: false }).then(ok);

export const getEvento = (id) =>
  supabase.from("eventos").select("*").eq("id", id).maybeSingle().then(ok);

export const salvarEvento = (patch) =>
  supabase.from("eventos").update(patch).eq("id", eventoId()).select().single().then(ok);

export const criarEvento = (nome, orgId, data, local) =>
  supabase.rpc("criar_evento", {
    p_nome: nome, p_org_id: orgId, p_data: data || null, p_local: local || null,
  }).then(ok);

export const salvarEventoPorId = (id, patch) =>
  supabase.from("eventos").update(patch).eq("id", id).select().single().then(ok);

// Apaga o evento — o "on delete cascade" em evento_id leva junto anfitriões,
// convidados, participantes, check-ins, atividades, ingressos e configurações.
export const excluirEvento = (id) =>
  supabase.from("eventos").delete().eq("id", id).then(ok);

/* ---- Visão geral (todos os eventos, SEM escopo) --------------------- */
export const listParticipantesTodos = () =>
  todasAsLinhas(() => supabase.from("participantes")
    .select("id, evento_id, situacao, presente, tipo, ingresso, pagamento, quantidade, created_at, checkin_at")
    .order("id"));

export const listCheckinsTodos = () =>
  todasAsLinhas(() => supabase.from("checkins").select("id, evento_id, participante_id, acao, at, atividade_id").order("id"));

export const listAnfitrioesTodos = () =>
  supabase.from("anfitrioes_com_stats")
    .select("id, evento_id, nome, tipo, vai, enviados, aprovados, confirmados").then(ok);

export const listTiposIngressoTodos = () =>
  supabase.from("tipos_ingresso").select("evento_id, nome, preco").then(ok);

/* ---- Leitura (admin: escopo automático) ------------------------------ */
export const listGrupos = (eid) =>
  supabase.from("grupos").select("*").eq("evento_id", ev(eid)).order("nome").then(ok);

export const listEstagios = (eid) =>
  supabase.from("estagios").select("*").eq("evento_id", ev(eid)).order("ordem").then(ok);

export const listEtapasParticipante = (eid) =>
  supabase.from("etapas_participante").select("*").eq("evento_id", ev(eid)).order("ordem").then(ok);

export const listMarcos = (eid) =>
  supabase.from("marcos").select("*").eq("evento_id", ev(eid)).order("quantidade").then(ok);

export const listFormPerguntas = (eid) =>
  supabase.from("form_perguntas").select("*").eq("evento_id", ev(eid)).order("ordem").then(ok);

export const listCamposPersonalizados = (eid) =>
  supabase.from("campos_personalizados").select("*").eq("evento_id", ev(eid))
    .order("ordem").order("created_at").then(ok);

export const listAnfitrioes = (eid) =>
  supabase.from("anfitrioes_com_stats").select("*").eq("evento_id", ev(eid)).order("nome").then(ok);

// A situação do anfitrião é a do participante dele em Participantes (um campo só, nas duas telas).
export const listParticipantesDeAnfitrioes = (eid) =>
  todasAsLinhas(() => supabase.from("participantes")
    .select("id, anfitriao_id, nome, email, tipo, situacao, created_at")
    .eq("evento_id", ev(eid))
    .order("created_at", { ascending: false })
    .order("id"));

const semAcento = (t) => (t || "").normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();

// Qual é o participante de cada anfitrião: { [anfitriao_id]: participante }. Vale, nesta ordem: o ligado a ele
// (anfitrioes.participante_id), um que aponte para ele (participantes.anfitriao_id) e, se a ligação se perdeu
// (ex.: "não vai ao evento", tipo trocado, cadastro importado à parte), o de mesmo e-mail.
// Pelo e-mail só vale quem é do tipo Anfitrião ou tem o mesmo primeiro nome: e-mail de empresa pode ser de outra pessoa.
export function participanteDeCadaAnfitriao(anfitrioes, participantes) {
  const porId = new Map(), porAnfitriao = new Map(), porEmail = new Map();
  const juntar = (mapa, chave, p) => {
    if (!chave) return;
    if (!mapa.has(chave)) mapa.set(chave, []);
    mapa.get(chave).push(p);
  };
  for (const p of participantes) {
    porId.set(p.id, p);
    juntar(porAnfitriao, p.anfitriao_id, p);
    if (!p.anfitriao_id) juntar(porEmail, (p.email || "").trim().toLowerCase(), p);
  }
  const escolher = (cands, a) => cands.find((p) => p.tipo === "Anfitrião" && semAcento(p.nome) === semAcento(a.nome))
    || cands.find((p) => p.tipo === "Anfitrião") || cands.find((p) => semAcento(p.nome) === semAcento(a.nome)) || cands[0];
  const mapa = {}, usados = new Set();
  const ligar = (a, p) => { if (p && !usados.has(p.id)) { mapa[a.id] = p; usados.add(p.id); } };
  // passadas separadas: a ligação certa de um anfitrião não pode ser tomada por outro através do e-mail
  for (const a of anfitrioes) {
    const p = porId.get(a.participante_id);
    if (p && (!p.anfitriao_id || p.anfitriao_id === a.id)) ligar(a, p);
  }
  for (const a of anfitrioes) {
    if (!mapa[a.id]) ligar(a, escolher(porAnfitriao.get(a.id) || [], a));
  }
  for (const a of anfitrioes) {
    if (mapa[a.id]) continue;
    const primeiro = semAcento(a.nome).split(/\s+/)[0];
    const cands = (porEmail.get((a.email || "").trim().toLowerCase()) || []).filter((p) =>
      !usados.has(p.id) && (p.tipo === "Anfitrião" || semAcento(p.nome).split(/\s+/)[0] === primeiro));
    ligar(a, escolher(cands, a));
  }
  return mapa;
}

export const listConvidados = (eid) =>
  todasAsLinhas(() => supabase
    .from("convidados")
    .select("*, anfitriao:anfitrioes(id, nome, slug, grupo_id, categoria_convidado, responsavel_user_id), participante:participantes(situacao)")
    .eq("evento_id", ev(eid))
    .order("created_at", { ascending: false })
    .order("id"));

// Situação inicial de quem entra por um tipo de ingresso: respeita
// situacao_padrao; se lista_espera está ligada e as vagas lotaram → "Fila de espera".
async function situacaoDoTipo(eventoId, ingresso) {
  const nome = (ingresso || "").trim();
  if (!nome || !eventoId) return "Confirmado";
  let t;
  try {
    t = await supabase.from("tipos_ingresso").select("*")
      .eq("evento_id", eventoId).ilike("nome", nome).limit(1).then((r) => (r.data || [])[0]);
  } catch { return "Confirmado"; }
  if (!t) return "Confirmado";
  if (t.lista_espera && t.vagas) {
    const usados = await supabase.from("participantes")
      .select("id", { count: "exact", head: true })
      .eq("evento_id", eventoId).ilike("ingresso", nome).neq("situacao", "Desativado")
      .then((r) => r.count || 0).catch(() => 0);
    if (usados >= t.vagas) return "Fila de espera";
  }
  return t.situacao_padrao || "Confirmado";
}

// Primeira etapa do pipeline (a de menor "ordem") — todo participante novo
// entra por ela. Retorna null se o evento ainda não tem etapas.
async function primeiraEtapaId(eventoId) {
  if (!eventoId) return null;
  try {
    const r = await supabase.from("etapas_participante").select("id")
      .eq("evento_id", eventoId).order("ordem").limit(1);
    return (r.data || [])[0]?.id || null;
  } catch { return null; }
}

// Mantém a lista de Participantes em dia com a decisão do convidado:
// aprovado → cria o participante (categoria = a do anfitrião); reprovado/pendente
// → remove o participante gerado (sempre, mesmo com check-in).
export async function sincParticipanteConvidado(convidado) {
  const aprovado = ["Aprovado", "Confirmado"].includes(convidado.status);
  const existentes = await supabase
    .from("participantes").select("id").eq("convidado_id", convidado.id).then(ok);
  if (aprovado && !existentes.length) {
    const ingresso = convidado.anfitriao?.categoria_convidado || null;
    const novo = await salvar("participantes", {
      nome: convidado.nome,
      email: convidado.email || null,
      telefone: convidado.telefone || null,
      empresa: convidado.empresa || null,
      faturamento: convidado.faturamento || null,
      tipo: "Convidado",
      pagamento: "Convidado",
      ingresso,
      situacao: await situacaoDoTipo(convidado.evento_id, ingresso),
      etapa_id: await primeiraEtapaId(convidado.evento_id),
      convidado_id: convidado.id,
      // herda o responsável do anfitrião que convidou (não da categoria)
      responsavel_user_id: convidado.anfitriao?.responsavel_user_id || null,
    });
    dispararIntegracoes("convidado.aprovado", { participante_id: novo.id, participante: { nome: novo.nome, email: novo.email, telefone: novo.telefone }, convidado_id: convidado.id });
    return novo;
  }
  if (!aprovado && existentes.length) {
    await supabase.from("participantes").delete().in("id", existentes.map((p) => p.id)).then(ok);
  }
  if (convidado.status === "Recusado") {
    dispararIntegracoes("convidado.reprovado", {
      convidado_id: convidado.id,
      participante: { nome: convidado.nome, email: convidado.email, telefone: convidado.telefone },
    });
  }
}

// Categoria do anfitrião mudou → atualiza os participantes já gerados por ele.
export async function reSincCategoriaAnfitriao(anfitriaoId, categoria) {
  const convs = await supabase
    .from("convidados").select("id").eq("anfitriao_id", anfitriaoId).then(ok);
  if (!convs.length) return;
  await supabase
    .from("participantes")
    .update({ ingresso: categoria || null })
    .in("convidado_id", convs.map((c) => c.id))
    .then(ok);
}

// Responsável do anfitrião mudou → convidados dele já virados participante
// acompanham o novo responsável (eles herdam do anfitrião, não da categoria).
export async function reSincResponsavelAnfitriao(anfitriaoId, responsavelUserId) {
  const convs = await supabase
    .from("convidados").select("id").eq("anfitriao_id", anfitriaoId).then(ok);
  if (!convs.length) return;
  await supabase
    .from("participantes")
    .update({ responsavel_user_id: responsavelUserId || null })
    .in("convidado_id", convs.map((c) => c.id))
    .then(ok);
}

// -----------------------------------------------------------------------------
// Sincronismo Anfitrião <-> Participante (chave: e-mail).
//  - participante tipo "Anfitrião"  -> tem que existir na aba Anfitriões
//  - anfitrião com vai=true          -> tem que existir em Participantes
//  - 1-para-1 (anfitrioes.participante_id / participantes.anfitriao_id); quando
//    não há vínculo, casa por e-mail; nunca duplica.
//  - origem_* = criado automaticamente (só esses somem ao desfazer a condição).
// -----------------------------------------------------------------------------
const mesmoEmail = (a, b) => {
  const x = (a || "").trim().toLowerCase();
  return x && x === (b || "").trim().toLowerCase();
};

// Chamado depois de salvar um PARTICIPANTE. Retorna o anfitriao_id (ou null).
export async function sincParticipanteAnfitriao(participante) {
  const p = participante || {};
  const ehAnfitriao = p.tipo === "Anfitrião";

  let vinc = null;
  if (p.anfitriao_id) {
    vinc = await supabase.from("anfitrioes").select("*").eq("id", p.anfitriao_id).maybeSingle().then((r) => r.data);
  }

  if (ehAnfitriao) {
    if (vinc) {
      const patch = {};
      if (vinc.vai === false) patch.vai = true;
      if (vinc.participante_id !== p.id) patch.participante_id = p.id;
      if (Object.keys(patch).length) await salvar("anfitrioes", { id: vinc.id, ...patch });
      return vinc.id;
    }
    // sem vínculo → casa por e-mail
    let alvo = null;
    const email = (p.email || "").trim();
    if (email) {
      const cand = await supabase
        .from("anfitrioes").select("*")
        .eq("evento_id", p.evento_id).ilike("email", email).is("participante_id", null)
        .limit(1).then((r) => r.data || []);
      alvo = cand.find((a) => mesmoEmail(a.email, email)) || null;
    }
    if (alvo) {
      await salvar("anfitrioes", { id: alvo.id, vai: true, participante_id: p.id });
      await salvar("participantes", { id: p.id, anfitriao_id: alvo.id });
      return alvo.id;
    }
    const novo = await salvar("anfitrioes", {
      evento_id: p.evento_id,
      nome: p.nome, email: p.email || null, telefone: p.telefone || null,
      tipo: "Titular", vai: true, participante_id: p.id, origem_participante: true,
    });
    await salvar("participantes", { id: p.id, anfitriao_id: novo.id });
    return novo.id;
  }

  // não é mais Anfitrião → sai da aba Anfitriões
  if (vinc) {
    const temConvidados = await supabase
      .from("convidados").select("id").eq("anfitriao_id", vinc.id).limit(1).then((r) => (r.data || []).length);
    if (vinc.origem_participante && vinc.participante_id === p.id && !temConvidados) {
      await supabase.from("anfitrioes").delete().eq("id", vinc.id);
    } else if (vinc.participante_id === p.id) {
      // mantém o anfitrião (tem convidados ou foi criado à mão), mas desliga o
      // "vai ao evento" para ele não voltar a se replicar em Participantes
      await salvar("anfitrioes", { id: vinc.id, participante_id: null, vai: false });
    }
    await salvar("participantes", { id: p.id, anfitriao_id: null });
  }
  return null;
}

// Chamado depois de salvar um ANFITRIÃO. Retorna o participante_id (ou null).
export async function sincAnfitriaoParticipante(anfitriao) {
  const a = anfitriao || {};
  const vai = a.vai !== false;

  let vinc = null;
  if (a.participante_id) {
    vinc = await supabase.from("participantes").select("*").eq("id", a.participante_id).maybeSingle().then((r) => r.data);
    if (vinc && vinc.anfitriao_id !== a.id) vinc = null; // vínculo quebrado
  }

  // participante real marcado como "Anfitrião" manda: não dá para tirá-lo do
  // evento desligando o "vai" aqui — tem que mudar o tipo dele em Participantes.
  if (!vai && vinc && vinc.tipo === "Anfitrião" && !vinc.origem_anfitriao) {
    await salvar("anfitrioes", { id: a.id, vai: true });
    return vinc.id;
  }

  if (vai) {
    if (vinc) {
      // categoria e responsável do anfitrião mandam no participante ligado
      const patch = {};
      if (vinc.tipo !== "Anfitrião") patch.tipo = "Anfitrião";
      if ((vinc.ingresso || null) !== (a.ingresso || null)) patch.ingresso = a.ingresso || null;
      if ((vinc.responsavel_user_id || null) !== (a.responsavel_user_id || null)) patch.responsavel_user_id = a.responsavel_user_id || null;
      if (Object.keys(patch).length) await salvar("participantes", { id: vinc.id, ...patch });
      return vinc.id;
    }
    let alvo = null;
    const email = (a.email || "").trim();
    if (email) {
      const cand = await supabase
        .from("participantes").select("*")
        .eq("evento_id", a.evento_id).ilike("email", email).is("anfitriao_id", null)
        .limit(1).then((r) => r.data || []);
      alvo = cand.find((p) => mesmoEmail(p.email, email)) || null;
    }
    if (alvo) {
      await salvar("participantes", {
        id: alvo.id, tipo: "Anfitrião", anfitriao_id: a.id,
        ingresso: a.ingresso || null, responsavel_user_id: a.responsavel_user_id || null,
      });
      await salvar("anfitrioes", { id: a.id, participante_id: alvo.id });
      return alvo.id;
    }
    const novo = await salvar("participantes", {
      evento_id: a.evento_id,
      nome: a.nome, email: a.email || null, telefone: a.telefone || null,
      tipo: "Anfitrião", pagamento: "Gratuito", anfitriao_id: a.id, origem_anfitriao: true,
      ingresso: a.ingresso || null, responsavel_user_id: a.responsavel_user_id || null,
      situacao: "Pré-inscrito",
      etapa_id: await primeiraEtapaId(a.evento_id),
    });
    await salvar("anfitrioes", { id: a.id, participante_id: novo.id });
    return novo.id;
  }

  // vai = false → tira o participante que foi criado automaticamente
  if (vinc && vinc.origem_anfitriao && a.participante_id === vinc.id) {
    await supabase.from("participantes").delete().eq("id", vinc.id);
    await salvar("anfitrioes", { id: a.id, participante_id: null });
  } else if (vinc && a.participante_id === vinc.id) {
    // criado à mão: mantém o participante, só desfaz o vínculo
    await salvar("anfitrioes", { id: a.id, participante_id: null });
    await salvar("participantes", { id: vinc.id, anfitriao_id: null });
  }
  return null;
}

// Antes de excluir um ANFITRIÃO: se o participante ligado foi criado
// automaticamente a partir dele, remove também.
export async function desvincularAoExcluirAnfitriao(anfitriao) {
  const pid = anfitriao?.participante_id;
  if (!pid) return;
  const p = await supabase.from("participantes").select("id, origem_anfitriao").eq("id", pid).maybeSingle().then((r) => r.data);
  if (p?.origem_anfitriao) await supabase.from("participantes").delete().eq("id", pid);
}

// Última movimentação de etapa/estágio de cada registro do evento:
// { [registro_id]: { de, para, em } }. tipo: "participante" | "anfitriao".
// Sem a migração 0037 devolve {} (o card só não mostra a data).
export const listUltimasMovimentacoes = (tipo, eid) =>
  supabase.rpc("ultimas_movimentacoes", { p_evento: ev(eid), p_tipo: tipo })
    .then((r) => (r.error ? {} : (r.data || {})), () => ({}));

// Histórico completo de um registro (mais recente primeiro).
export const listMovimentacoes = (tipo, registroId) =>
  supabase.from("movimentacoes_pipeline").select("*")
    .eq("registro_tipo", tipo).eq("registro_id", registroId)
    .order("em", { ascending: false }).limit(50).then(ok);

/* ---- Automações (migração 0043) ------------------------------------------ */
export const listAutomacoes = (eid) =>
  supabase.from("automacoes").select("*").eq("evento_id", ev(eid))
    .order("ordem").order("created_at").then(ok);

// { [automacao_id]: { total, ultima } } dos últimos 30 dias
export const automacaoEstatisticas = (eid) =>
  supabase.rpc("automacao_estatisticas", { p_evento: ev(eid) })
    .then((r) => (r.error ? {} : (r.data || {})), () => ({}));

// Observações de um registro (participante | anfitriao | convidado), mais recentes primeiro
export const listObservacoes = (tipo, registroId) =>
  supabase.from("observacoes").select("*").eq("registro_tipo", tipo).eq("registro_id", registroId)
    .order("created_at", { ascending: false }).then(ok);

// Todas as observações de um tipo de registro no evento (pra exportação), da mais antiga pra mais nova.
export const listObservacoesDoTipo = (tipo, eid) =>
  supabase.from("observacoes").select("registro_id, texto, autor_nome, created_at")
    .eq("evento_id", ev(eid)).eq("registro_tipo", tipo)
    .order("created_at", { ascending: true }).limit(10000).then(ok);

export const automacaoPrevia =(id) => supabase.rpc("automacao_preview", { p_id: id }).then(ok);
export const automacaoAplicarExistentes = (id) => supabase.rpc("automacao_aplicar_existentes", { p_id: id }).then(ok);

export const listAutomacaoExecucoes = (automacaoId, limite = 15) =>
  supabase.from("automacao_execucoes").select("*").eq("automacao_id", automacaoId)
    .order("em", { ascending: false }).limit(limite).then(ok);

export const nomesDeParticipantes = (ids) =>
  ids.length
    ? supabase.from("participantes").select("id, nome").in("id", ids).then(ok)
    : Promise.resolve([]);

// Evento "ativo" = não desativado e com data ainda não passada (ou sem data).
// Mesma regra da função transferir_participantes no banco.
export function eventoAtivo(e) {
  if (!e || e.ativo === false) return false;
  if (!e.data_evento) return true;
  const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
  return e.data_evento >= hoje;
}

// Move participantes pra outro evento ativo mantendo a origem (evento e
// código originais). Devolve { transferidos, ignorados_anfitriao,
// ignorados_mesmo_evento }. Migração 0034.
export const transferirParticipantes = (ids, eventoDestinoId) =>
  supabase.rpc("transferir_participantes", { p_ids: ids, p_evento_destino: eventoDestinoId }).then(ok);

// Muda a situação do participante ligado ao anfitrião (usado ao mover de
// estágio ou editar a situação na Gestão de anfitriões) e avisa as
// integrações, igual à mudança de situação em Participantes. Retorna false
// se o anfitrião não tem participante (não vai ao evento).
export async function definirSituacaoDoAnfitriao(anfitriao, situacao) {
  if (!anfitriao?.participante_id || !situacao) return false;
  const p = await salvar("participantes", { id: anfitriao.participante_id, situacao });
  dispararIntegracoes("participante.situacao", {
    participante_id: p.id, situacao,
    participante: { nome: p.nome, email: p.email, telefone: p.telefone, ingresso: p.ingresso, codigo: p.codigo },
  });
  return true;
}

// Antes de excluir um PARTICIPANTE: se o anfitrião ligado foi criado
// automaticamente a partir dele e não tem convidados, remove também.
export async function desvincularAoExcluirParticipante(participante) {
  const aid = participante?.anfitriao_id;
  if (!aid) return;
  const a = await supabase.from("anfitrioes").select("id, origem_participante").eq("id", aid).maybeSingle().then((r) => r.data);
  if (!a?.origem_participante) return;
  const temConvidados = await supabase.from("convidados").select("id").eq("anfitriao_id", aid).limit(1).then((r) => (r.data || []).length);
  if (!temConvidados) await supabase.from("anfitrioes").delete().eq("id", aid);
}

export const listConvidadosDoAnfitriao = (anfitriaoId) =>
  supabase
    .from("convidados")
    .select("*, participante:participantes(situacao)")
    .eq("anfitriao_id", anfitriaoId)
    .order("created_at", { ascending: false })
    .then(ok);

const COLUNAS_PARTICIPANTE = "*, convidado:convidados(status, anfitriao:anfitrioes(nome))";
export const listParticipantes = (eid) =>
  todasAsLinhas(() => supabase
    .from("participantes")
    .select(COLUNAS_PARTICIPANTE)
    .eq("evento_id", ev(eid))
    .order("created_at", { ascending: false })
    .order("id"));

/* ---- Telas que se atualizam sozinhas: em vez de baixar TODOS os participantes a cada 30 s, só quem mudou ----
   soMudancas = false (abrir a tela, botão Atualizar, depois de salvar) → lista completa.
   soMudancas = true (atualização automática) → só os alterados desde a última vez; a lista completa volta a cada
   5 min, que é quando somem os excluídos e entram mudanças que não mexem no participante (ex.: nome do anfitrião). */
const COMPLETA_A_CADA = 5 * 60 * 1000;
let _vivo = null;   // { evento, linhas: Map, marca, marcaMudouEm, completaEm }
const maiorAtualizacao = (linhas, atual = "") =>
  linhas.reduce((m, p) => (p.updated_at && (!m || Date.parse(p.updated_at) > Date.parse(m)) ? p.updated_at : m), atual);

export async function listParticipantesAoVivo(soMudancas = false) {
  const evento = ev();
  if (!soMudancas || !_vivo || _vivo.evento !== evento || !_vivo.marca || Date.now() - _vivo.completaEm > COMPLETA_A_CADA) {
    const linhas = await listParticipantes(evento);
    _vivo = { evento, linhas: new Map(linhas.map((p) => [p.id, p])), marca: maiorAtualizacao(linhas), marcaMudouEm: Date.now(), completaEm: Date.now() };
    return linhas;
  }
  // logo depois de uma mudança, relê 1 min pra trás (gravação que demorou a terminar não se perde); passado isso,
  // só o que for realmente novo — senão uma alteração em massa seria baixada de novo a cada volta
  const comFolga = Date.now() - _vivo.marcaMudouEm < 90000;
  const mudaram = await todasAsLinhas(() => {
    const q = supabase.from("participantes").select(COLUNAS_PARTICIPANTE).eq("evento_id", evento);
    return (comFolga ? q.gte("updated_at", new Date(Date.parse(_vivo.marca) - 60000).toISOString()) : q.gt("updated_at", _vivo.marca))
      .order("updated_at").order("id");
  });
  mudaram.forEach((p) => _vivo.linhas.set(p.id, p));
  const marca = maiorAtualizacao(mudaram, _vivo.marca);
  if (marca !== _vivo.marca) { _vivo.marca = marca; _vivo.marcaMudouEm = Date.now(); }
  return [..._vivo.linhas.values()].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

// Atualiza só o status do convidado ligado a este participante (campo
// separado da Situação do participante — um é o status do convite/inscrição,
// o outro é o estado do cadastro em si). Reprovar/voltar pra Pendente aqui
// também remove o participante da lista, igual fazendo pela tela Convidados.
export async function definirStatusConvidado(convidadoId, status) {
  const salvo = await salvar("convidados", { id: convidadoId, status });
  await sincParticipanteConvidado({ id: convidadoId, status }).catch(() => {});
  return salvo;
}

// Busca 1 participante pelo conteúdo do QR do crachá (código ou id) — usado no
// check-in mobile. Aceita "IMER-0042" ou um uuid; tolera lixo antes/depois.
export async function buscarParticipantePorQR(valor, eid) {
  const bruto = String(valor || "").trim();
  if (!bruto) return null;
  const eventoU = ev(eid);
  const uuid = bruto.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
  const codigo = bruto.split(/\s+/).pop();
  let q = supabase.from("participantes").select("*").eq("evento_id", eventoU).limit(1);
  q = uuid ? q.or(`id.eq.${uuid},codigo.eq.${codigo}`) : q.eq("codigo", codigo);
  const rows = await q.then(ok);
  return rows[0] || null;
}

/* ---- Tipos de ingresso ------------------------------------------- */
export const listTiposIngresso = (eid) =>
  supabase
    .from("tipos_ingresso")
    .select("*")
    .eq("evento_id", ev(eid))
    .order("ordem", { ascending: true })
    .order("nome", { ascending: true })
    .then(ok);

/* ---- Atividades (controle de acesso por sessão) ------------------- */
export const listAtividades = (eid) =>
  supabase
    .from("atividades")
    .select("*")
    .eq("evento_id", ev(eid))
    .order("dia", { ascending: true })
    .order("inicio", { ascending: true })
    .then(ok);

// Remove os registros de check-in de uma atividade para os participantes dados
// (usado ao "excluir participante da atividade").
export async function removerCheckinsAtividade(atividadeId, participanteIds) {
  if (!atividadeId || !participanteIds?.length) return [];
  return ok(
    await supabase
      .from("checkins")
      .delete()
      .eq("atividade_id", atividadeId)
      .in("participante_id", participanteIds)
      .select()
  );
}

/* ---- Check-in (histórico entrada/saída) ---------------------------- */
export const listCheckins = (eid) =>
  todasAsLinhas(() => supabase
    .from("checkins")
    .select("*, participante:participantes(nome, tipo, ingresso, empresa, email, codigo)")
    .eq("evento_id", ev(eid))
    .order("at", { ascending: false })
    .order("id"));

// Grava a linha no log. Modo evento (sem atividadeId): atualiza também o estado
// atual do participante (presente / checkin_at). Modo atividade: só o log — a
// presença na atividade é derivada das entradas/saídas.
/* ---- Pontos de controle de acesso (0047) --------------------------------- */
export const listPontos = (eid) =>
  supabase.from("pontos_controle").select("*").eq("evento_id", ev(eid))
    .order("ordem").order("created_at").then(ok);

// mais recentes primeiro; 5000 cobre um evento grande inteiro
export const listAcessosPontos = (eid) =>
  todasAsLinhas(() => supabase.from("acessos_pontos")
    .select("*, participante:participantes(nome, ingresso, tipo, codigo, email, empresa)")
    .eq("evento_id", ev(eid)).order("at", { ascending: false }).order("id"));

// só as ENTRADAS nos pontos a partir de um horário (o necessário pra saber quem está no evento hoje, sem baixar o histórico)
export const listEntradasPontosDesde = (desde, eid) =>
  todasAsLinhas(() => supabase.from("acessos_pontos")
    .select("id, participante_id, acao, at")
    .eq("evento_id", ev(eid)).eq("acao", "entrada").gte("at", desde).order("id"));

// ---- Inserção IDEMPOTENTE (modo offline)------------------------------------------------------------------
// O app gera o id (uuid) e a hora (at) no celular, na hora em que a pessoa foi lida — mesmo sem internet. Reenviar a
// mesma operação depois (queda no meio, timeout, sincronização repetida) não duplica: id repetido = já foi, segue.
export async function inserirIdempotente(tabela, registro) {
  const { data, error } = await supabase.from(tabela).insert(registro).select().single();
  if (error) {
    if (error.code === "23505") return registro;   // chave duplicada: essa operação já tinha chegado
    console.error(error);
    throw new Error(error.message || "Erro ao gravar no banco.");
  }
  return data;
}
// campos extras que o app offline manda: id e at (gerados no celular) e evento_id (o evento em que a operação foi feita)
const comExtra = (linha, extra = {}) => {
  if (extra.id) linha.id = extra.id;
  if (extra.at) linha.at = extra.at;
  if (extra.evento_id) linha.evento_id = extra.evento_id;
  return linha;
};

export const registrarAcessoPonto = (pontoId, participanteId, acao, operador, extra = {}) =>
  extra.id
    ? inserirIdempotente("acessos_pontos", comExtra({ ponto_id: pontoId, participante_id: participanteId, acao, operador: operador || null }, extra))
    : salvar("acessos_pontos", { ponto_id: pontoId, participante_id: participanteId, acao, operador: operador || null });

/* ---- Inscritos por atividade (0048) -------------------------------------- */
export const listInscritosAtividades = (eid) =>
  todasAsLinhas(() => supabase.from("atividade_inscritos").select("*").eq("evento_id", ev(eid)).order("id"));

// a inscrição de UMA pessoa numa atividade (consulta rápida na hora do check-in); null se não estiver inscrita
export const inscricaoDaAtividade = (atividadeId, participanteId) =>
  supabase.from("atividade_inscritos").select("*")
    .eq("atividade_id", atividadeId).eq("participante_id", participanteId).limit(1)
    .then(ok).then((rows) => rows[0] || null);

// tira pessoas da lista de inscritos da atividade (usado por "Remover dos inscritos" na plataforma)
export const removerInscritosAtividade = async (atividadeId, participanteIds) => {
  if (!participanteIds?.length) return;
  const { error } = await supabase.from("atividade_inscritos").delete()
    .eq("atividade_id", atividadeId).in("participante_id", participanteIds);
  if (error) throw error;
};

export const inscreverNaAtividade =(atividadeId, participanteId, operador, extra = {}) =>
  extra.id
    ? inserirIdempotente("atividade_inscritos", comExtra({ atividade_id: atividadeId, participante_id: participanteId, operador: operador || null }, { id: extra.id, evento_id: extra.evento_id }))
    : salvar("atividade_inscritos", { atividade_id: atividadeId, participante_id: participanteId, operador: operador || null });

export async function registrarCheckin(participanteId, acao = "entrada", origem = "checkin", atividadeId = null, extra = {}) {
  const linha = { participante_id: participanteId, acao, origem };
  if (atividadeId) linha.atividade_id = atividadeId;
  if (extra.id) await inserirIdempotente("checkins", comExtra(linha, extra));   // vindo do modo offline: id/hora do momento da leitura
  else await salvar("checkins", linha);
  if (acao === "entrada") {
    dispararIntegracoes(atividadeId ? "checkin.atividade" : "checkin.realizado", {
      participante_id: participanteId, atividade_id: atividadeId || null,
    });
  }
  if (atividadeId) return { id: participanteId };
  return salvar("participantes", {
    id: participanteId,
    presente: acao === "entrada",
    checkin_at: acao === "entrada" ? (extra.at || new Date().toISOString()) : null,
  });
}

/* ---- Páginas públicas ----------------------------------------------- */
export const getAnfitriaoPorSlug = (slug) =>
  supabase
    .from("anfitrioes")
    .select("id, nome, slug, evento_id, grupo_id, vai, grupo:grupos(nome)")
    .eq("slug", slug)
    .maybeSingle()
    .then(ok);

export const listRankingPublico = (eid) =>
  supabase
    .from("ranking_publico")
    .select("*")
    .eq("evento_id", ev(eid))
    .order("aprovados", { ascending: false })
    .then(ok);

export const criarConvidado = (registro) =>
  supabase.from("convidados").insert(registro).select().single().then(ok);

// Já existe uma inscrição com esse e-mail neste evento? Usado pelo
// formulário público (convite.js) pra barrar duplicidade antes de enviar.
export async function existeConvidadoComEmail(eventoId, email) {
  const alvo = (email || "").trim();
  if (!alvo) return false;
  const r = await supabase
    .from("convidados")
    .select("id", { count: "exact", head: true })
    .eq("evento_id", eventoId)
    .ilike("email", alvo);
  if (r.error) throw new Error(r.error.message || "Erro na consulta.");
  return (r.count || 0) > 0;
}

export const getConvidadoStatus = (id) =>
  supabase
    .from("convidados")
    .select("id, nome, status, created_at, evento_id, anfitriao:anfitrioes(nome)")
    .eq("id", id)
    .maybeSingle()
    .then(ok);

export const listConvidadosPorEmail = (email) =>
  supabase
    .from("convidados")
    .select("id, nome, status, created_at, evento_id, anfitriao:anfitrioes(nome)")
    .ilike("email", email.trim())
    .order("created_at", { ascending: false })
    .then(ok);

/* ---- Escrita ------------------------------------------------------------- */
function comEvento(tabela, registro) {
  if (!registro.id && TABELAS_EVENTO.has(tabela) && !registro.evento_id) {
    return { ...registro, evento_id: eventoId() };
  }
  return registro;
}

export async function salvar(tabela, registro) {
  const r = comEvento(tabela, registro);
  const q = r.id
    ? supabase.from(tabela).update(r).eq("id", r.id).select().single()
    : supabase.from(tabela).insert(r).select().single();
  return ok(await q);
}

export async function remover(tabela, id) {
  return ok(await supabase.from(tabela).delete().eq("id", id).select());
}

// A lista de ids vai no endereço do pedido: com centenas marcados de uma vez ele fica grande demais e o servidor
// recusa. Por isso vai em partes.
const IDS_POR_PEDIDO = 150;
async function porPartes(ids, pedido) {
  let tudo = [];
  for (let i = 0; i < ids.length; i += IDS_POR_PEDIDO) {
    tudo = tudo.concat(ok(await pedido(ids.slice(i, i + IDS_POR_PEDIDO))) || []);
  }
  return tudo;
}

export async function atualizarEmLote(tabela, ids, patch) {
  if (!ids?.length) return [];
  return porPartes(ids, (parte) => supabase.from(tabela).update(patch).in("id", parte).select());
}

export async function removerEmLote(tabela, ids) {
  if (!ids?.length) return [];
  return porPartes(ids, (parte) => supabase.from(tabela).delete().in("id", parte).select());
}

export async function inserirLote(tabela, registros) {
  const rs = registros.map((r) => comEvento(tabela, r));
  return ok(await supabase.from(tabela).insert(rs).select());
}

// supabase.functions.invoke() só devolve uma mensagem genérica em `error.message`
// ("Edge Function returned a non-2xx status code") — o { erro: "..." } de
// verdade que cada function manda vai no corpo da resposta, acessível via
// error.context (a Response bruta). Sem isso, qualquer erro 4xx/5xx da
// function aparece como esse texto sem sentido pro usuário.
async function mensagemErroFuncao(error, naoEncontrada) {
  let msg = error?.message || "Falha na operação.";
  if (error?.context && typeof error.context.json === "function") {
    try {
      const corpo = await error.context.json();
      if (corpo?.erro) msg = corpo.erro;
    } catch {}
  }
  return /Failed to (send|fetch)|not found|Function not found/i.test(msg) ? naoEncontrada : msg;
}

/* ---- E-mail (Edge Function "enviar-email" + Resend) ------------------ */
// participanteIds: ids do evento atual. A function busca os e-mails no banco,
// personaliza ({nome}/{codigo}/{email}/{evento}) e dispara pelo Resend.
export async function enviarEmail({ participanteIds, assunto, corpo, de }) {
  const { data, error } = await supabase.functions.invoke("enviar-email", {
    body: { evento_id: eventoId(), participante_ids: participanteIds, assunto, corpo, de: de || null },
  });
  if (error) {
    throw new Error(await mensagemErroFuncao(
      error, "Função de e-mail não encontrada. Faça o deploy de supabase/functions/enviar-email e configure os secrets."
    ));
  }
  if (data?.erro) throw new Error(data.erro);
  return data; // { enviados, falhas, total }
}

// Identidade visual + textos do comprovante, um por evento (0056). indisponivel = a migração ainda não rodou.
export async function lerComprovanteConfig() {
  const { data, error } = await supabase.from("evento_comprovante").select("config").eq("evento_id", eventoId()).maybeSingle();
  if (error) return { indisponivel: true, config: null };
  return { indisponivel: false, config: data?.config || null };
}
export const salvarComprovanteConfig = (config) =>
  supabase.from("evento_comprovante")
    .upsert({ evento_id: eventoId(), config, atualizado_em: new Date().toISOString() }, { onConflict: "evento_id" })
    .select("evento_id").single().then(ok);

// Modelo "comprovante de inscrição" (com QR Code). previa:true só monta o e-mail, sem enviar.
// Vai em "mensagem" (e não "corpo") de propósito: a versão antiga da função recusa, em vez de mandar texto sem QR.
export async function pedirComprovante({ participanteIds, previa = false, incluirNaoConfirmados = false, ...campos }) {
  const antiga = "A função de e-mail publicada ainda não tem o comprovante. Publique de novo supabase/functions/enviar-email.";
  const { data, error } = await supabase.functions.invoke("enviar-email", {
    body: { evento_id: eventoId(), modelo: "comprovante", participante_ids: participanteIds, previa, incluir_nao_confirmados: incluirNaoConfirmados, ...campos },
  });
  if (error) {
    const msg = await mensagemErroFuncao(
      error, "Função de e-mail não encontrada. Faça o deploy de supabase/functions/enviar-email e configure os secrets."
    );
    throw new Error(/dados incompletos/i.test(msg) ? antiga : msg);
  }
  if (data?.erro) throw new Error(/dados incompletos/i.test(data.erro) ? antiga : data.erro);
  return data;   // prévia: { assunto, para, html } · envio: { enviados, falhas, total, ignorados, limite_atingido }
}

/* ---- Integrações e Webhooks (Edge Functions "integracoes" / "webhook-in") -- */
export const listIntegracoes = (eid) =>
  supabase.from("integracoes").select("*").eq("evento_id", ev(eid))
    .order("tipo").order("created_at", { ascending: false }).then(ok);

export const listWebhookEntregas = (eid) =>
  supabase.from("webhook_entregas").select("*").eq("evento_id", ev(eid))
    .order("at", { ascending: false }).limit(200).then(ok);

// URL que ticketeiras / gateways chamam para criar participantes.
export const webhookEntradaUrl = (token) =>
  `${SUPABASE_URL}/functions/v1/webhook-in?evento_id=${encodeURIComponent(eventoId() || "")}&token=${encodeURIComponent(token || "")}`;

// Dispara um gatilho para todas as integrações do evento. Silencioso por
// natureza (não trava o fluxo do admin se a função não estiver no ar).
export async function dispararIntegracoes(gatilho, dados = {}) {
  try {
    await supabase.functions.invoke("integracoes", {
      body: { evento_id: eventoId(), gatilho, dados },
    });
  } catch (e) {
    console.warn("[integracoes] não disparou:", e?.message || e);
  }
}

/* ---- Equipe de check-in (Edge Function "equipe" + Supabase Auth) ---------- */
async function chamarEquipe(body) {
  const { data, error } = await supabase.functions.invoke("equipe", { body });
  if (error) {
    throw new Error(await mensagemErroFuncao(error, "Função não encontrada. Faça o deploy de supabase/functions/equipe."));
  }
  if (data?.erro) throw new Error(data.erro);
  return data;
}
export const listarEquipe = (orgId) => chamarEquipe({ acao: "listar", org_id: orgId }).then((d) => d.membros || []);
export const criarMembroEquipe = (orgId, dados) => chamarEquipe({ acao: "criar", org_id: orgId, ...dados });
// dados: { nome?, telefone?, papel?: "admin" | "agente", email? } — só o que vier é alterado
export const editarMembroEquipe = (orgId, membroId, dados) => chamarEquipe({ acao: "editar", org_id: orgId, membro_id: membroId, ...dados });
// Acesso por evento (0046). acessosDoMembro → { papel, restringir, eventos:[{id,nome,credenciamento,gestao}] }
export const acessosDoMembro = (orgId, membroId) => chamarEquipe({ acao: "acessos", org_id: orgId, membro_id: membroId });
export const salvarAcessosDoMembro = (orgId, membroId, restringir, acessos) =>
  chamarEquipe({ acao: "acessos_salvar", org_id: orgId, membro_id: membroId, restringir, acessos });

// O que o usuário LOGADO pode por evento: { restringir, porEvento: { [id]: {credenciamento, gestao} } }.
// Sem a migração 0046 (ou sem restrição) devolve restringir=false → vê tudo, como sempre foi.
export async function meusAcessosEventos() {
  try {
    const { data: s } = await supabase.auth.getSession();   // local (não faz ida ao servidor, ao contrário de getUser)
    const uid = s?.session?.user?.id;
    if (!uid) return { restringir: false, porEvento: {} };
    const [{ data: m }, { data: acs }] = await Promise.all([
      supabase.from("org_membros").select("papel, restringir_eventos").eq("user_id", uid).limit(1),
      supabase.from("evento_acessos").select("evento_id, credenciamento, gestao").eq("user_id", uid),
    ]);
    const meu = (m || [])[0];
    const restringir = !!meu?.restringir_eventos && meu?.papel !== "admin";
    const porEvento = {};
    (acs || []).forEach((a) => { porEvento[a.evento_id] = { credenciamento: !!a.credenciamento, gestao: !!a.gestao }; });
    return { restringir, porEvento };
  } catch {
    return { restringir: false, porEvento: {} };
  }
}
// aplica o filtro por nível ('credenciamento' | 'gestao') numa lista de eventos
export const eventosDoNivel = (eventos, acessos, nivel) =>
  !acessos?.restringir ? eventos : eventos.filter((e) => acessos.porEvento[e.id]?.[nivel]);

export const trocarSenhaMembro =(orgId, membroId, senha) => chamarEquipe({ acao: "senha", org_id: orgId, membro_id: membroId, senha });
export const removerMembroEquipe = (orgId, membroId) => chamarEquipe({ acao: "remover", org_id: orgId, membro_id: membroId });

/* ---- Plataforma (Edge Function "plataforma") — só a super-admin --------- */
async function chamarPlataforma(body) {
  const { data, error } = await supabase.functions.invoke("plataforma", { body });
  if (error) {
    throw new Error(await mensagemErroFuncao(error, "Função não encontrada. Faça o deploy de supabase/functions/plataforma."));
  }
  if (data?.erro) throw new Error(data.erro);
  return data;
}
export const plataformaStatus = () => chamarPlataforma({ acao: "status" });
export const bootstrapPlataforma = (email, senha) => chamarPlataforma({ acao: "bootstrap", email, senha });
export const listarOrgs = () => chamarPlataforma({ acao: "listar_orgs" }).then((d) => d.orgs || []);
export const usoEventos = () => chamarPlataforma({ acao: "uso_eventos" }).then((d) => d.eventos || []);
export const criarOrg = (dados) => chamarPlataforma({ acao: "criar_org", ...dados });
export const editarOrg = (id, patch) => chamarPlataforma({ acao: "editar_org", id, ...patch });
export const removerOrg = (id) => chamarPlataforma({ acao: "remover_org", id });
export const reenviarConvite = (orgId) => chamarPlataforma({ acao: "reenviar_convite", org_id: orgId });
export const addMembroOrg = (orgId, dados) => chamarPlataforma({ acao: "add_membro", org_id: orgId, ...dados });
export const removerMembroOrg = (membroId) => chamarPlataforma({ acao: "remover_membro", id: membroId });

// Envia um payload de teste de uma integração específica. Aqui os erros sobem.
export async function testarIntegracao(integracaoId) {
  const dados = {
    participante_id: "teste", convidado_id: "teste",
    participante: { nome: "Teste We.events", email: "teste@we.events", telefone: "5511999999999" },
  };
  const { data, error } = await supabase.functions.invoke("integracoes", {
    body: { evento_id: eventoId(), integracao_id: integracaoId, teste: true, dados },
  });
  if (error) {
    throw new Error(await mensagemErroFuncao(error, "Função não encontrada. Faça o deploy de supabase/functions/integracoes."));
  }
  if (data?.erro) throw new Error(data.erro);
  return data; // { disparadas, entregas: [{ ok, status, erro }] }
}

/* ---- Cadastro de participante pelo app de check-in (liberado com a senha do evento, 0050) ----
   Entra na 1ª etapa do pipeline, Confirmado e Gratuito (cadastro no local); o código vem do banco. */
export async function cadastrarParticipanteNoApp(dados, extra = {}) {
  const etapa_id = await primeiraEtapaId(extra.evento_id || eventoId());
  const reg = { ...dados, situacao: "Confirmado", pagamento: "Gratuito", quantidade: 1, etapa_id };
  // com id vindo do celular (cadastro offline) a inserção é idempotente; o código (codigo) o banco gera ao inserir
  const salvo = extra.id
    ? await inserirIdempotente("participantes", { ...reg, id: extra.id, evento_id: extra.evento_id || eventoId() })
    : await salvar("participantes", reg);
  dispararIntegracoes("participante.criado", {
    participante_id: salvo.id,
    participante: { nome: salvo.nome, email: salvo.email, telefone: salvo.telefone, empresa: salvo.empresa, ingresso: salvo.ingresso, situacao: salvo.situacao, codigo: salvo.codigo },
  });
  return salvo;
}
