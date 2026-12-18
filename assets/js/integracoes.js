// =============================================================================
// Integrações e webhooks — CRUD por evento. Três tipos de linha em `integracoes`:
//   webhook_saida  → POST JSON numa URL quando um gatilho ocorre
//   conector       → empurra p/ uma plataforma via API (ActiveCampaign, Z-API…)
//   entrada        → o evento recebe POSTs (ticketeira/gateway) na função webhook-in
// O disparo de saída é feito pela Edge Function "integracoes"; a entrada pela
// função "webhook-in". Sem deploy, o cadastro funciona mas nada é enviado.
// =============================================================================
import { iniciarPagina, esc, formatarData, abrirModal, toast, confirmar, icone } from "./ui.js";
import {
  listIntegracoes, listWebhookEntregas, listEtapasParticipante, salvar, remover,
  webhookEntradaUrl, testarIntegracao,
} from "./supabase.js";

const _iniciando = iniciarPagina("integracoes");
const el = (id) => document.getElementById(id);

let integracoes = [];
let entregas = [];
let etapas = [];   // etapas do pipeline de Participantes (pra "Mover para a etapa")

const GATILHOS = [
  { valor: "participante.criado",     rotulo: "Participante criado" },
  { valor: "participante.atualizado", rotulo: "Participante atualizado" },
  { valor: "participante.situacao",   rotulo: "Situação mudou (confirmado / não vai…)" },
  { valor: "convidado.aprovado",      rotulo: "Convidado aprovado" },
  { valor: "convidado.reprovado",     rotulo: "Convidado reprovado" },
  { valor: "checkin.realizado",       rotulo: "Check-in no evento" },
  { valor: "checkin.atividade",       rotulo: "Check-in em atividade" },
];
const rotuloGatilho = (v) => GATILHOS.find((g) => g.valor === v)?.rotulo || v;

// Conectores disponíveis (provedor → como cadastrar)
const CONECTORES = {
  activecampaign: {
    nome: "ActiveCampaign", desc: "Sincroniza o contato e, se configurado, inscreve numa lista e/ou entra direto numa automação — sem depender de nenhum gatilho configurado lá.",
    campos: [
      { k: "base_url", rotulo: "URL da conta", ex: "https://suaconta.api-us1.com", req: true },
      { k: "api_key",  rotulo: "API Key", tipo: "password", req: true },
      { k: "automation_id", rotulo: "ID da automação (recomendado)", ex: "474 (na URL ao editar a automação: .../app/automations/474/… ) — entra direto na automação, funciona com qualquer gatilho configurado lá (ou nenhum)." },
      { k: "lista_id", rotulo: "ID da lista (opcional)", ex: "98 (Configurações → Listas → editar a lista → o número vem na URL) — só inscreve na lista; só dispara automação se ela usar o gatilho \"inscrito na lista\"." },
    ],
  },
  zapi: {
    nome: "Z-API (WhatsApp)", desc: "Dispara uma mensagem de WhatsApp a cada gatilho.",
    campos: [
      { k: "instancia", rotulo: "ID da instância", req: true },
      { k: "token", rotulo: "Token da instância", tipo: "password", req: true },
      { k: "client_token", rotulo: "Client-Token (segurança da conta)", tipo: "password" },
      { k: "telefone_destino", rotulo: "Telefone que recebe o aviso (com DDI)", ex: "5511999998888" },
      { k: "mensagem", rotulo: "Modelo da mensagem", tipo: "textarea",
        ex: "Novo em {evento}: {nome} ({gatilho})" },
    ],
  },
  cademi: {
    nome: "Cademí (área de membros)",
    desc: "Quando alguém é criado aqui, manda nome e e-mail para a Cademí liberar o acesso do produto (postback personalizado da entrega).",
    gatilhosPadrao: ["participante.criado"],
    campos: [
      { k: "_url", rotulo: "URL de Postback da entrega", ex: "https://suaescola.cademi.com.br/api/postback/custom", req: true },
      { k: "token", rotulo: "Token da entrega (só se a entrega tiver)", tipo: "password" },
      { k: "produto_id", rotulo: "ID do Produto (o da entrega)", ex: "AplicacaoAprovada — igual ao cadastrado na entrega, com as mesmas maiúsculas", req: true },
      { k: "produto_nome", rotulo: "Nome do produto (opcional)", ex: "Se vazio, vai o nome do evento" },
    ],
  },
  generico: {
    nome: "HTTP genérico", desc: "POST em JSON numa URL — igual a um webhook de saída, agrupado aqui.",
    campos: [{ k: "_url", rotulo: "URL", ex: "https://…", req: true }],
  },
};

// Origens de entrada (só um rótulo — todas usam o mesmo mapeador genérico)
const ORIGENS = ["Genérico / Zapier", "n8n", "Guru", "Sympla", "Even3", "Eventbrite", "Hotmart", "Eduzz", "Mercado Pago", "Stripe", "Outro"];

_iniciando.then((ctx) => { if (ctx) carregar(ctx); });
el("add-webhook").onclick = () => modalWebhook(null);
el("add-entrada").onclick = () => modalEntrada(null);

async function carregar() {
  try {
    [integracoes, entregas, etapas] = await Promise.all([
      listIntegracoes(),
      listWebhookEntregas().catch(() => []),
      listEtapasParticipante().catch(() => []),
    ]);
    el("carregando").hidden = true;
    el("conteudo").hidden = false;
    render();
  } catch (e) {
    el("carregando").innerHTML = /integracoes|schema cache|does not exist/.test(e.message || "")
      ? `Rode a migração <code>supabase/migrations/0014_integracoes.sql</code> no SQL Editor do Supabase para ativar esta tela.`
      : "Erro ao carregar: " + esc(e.message);
  }
}

async function recarregar() {
  integracoes = await listIntegracoes().catch(() => integracoes);
  entregas = await listWebhookEntregas().catch(() => entregas);
  etapas = await listEtapasParticipante().catch(() => etapas);
  render();
}

function render() {
  renderWebhooks();
  renderConectores();
  renderEntradas();
  renderLog();
}

/* ---- helpers de linha ---- */
const badgeAtivo = (a) =>
  a ? `<span class="badge badge-ok">Ativo</span>` : `<span class="badge badge-neutro">Pausado</span>`;

function acoesHtml(row, comTeste) {
  return `<span class="linha-acoes">
    ${comTeste ? `<button class="btn btn-secundario btn-sm" data-testar="${row.id}">Testar</button>` : ""}
    <button class="icone-btn" data-toggle="${row.id}" title="${row.ativo ? "Pausar" : "Ativar"}">${icone(row.ativo ? "pausar" : "play")}</button>
    <button class="icone-btn" data-editar="${row.id}" title="Editar">${icone("editar")}</button>
    <button class="icone-btn" data-excluir="${row.id}" title="Excluir">${icone("excluir")}</button>
  </span>`;
}

function ligarLinhas(container) {
  container.querySelectorAll("[data-editar]").forEach((b) => {
    b.onclick = () => {
      const row = integracoes.find((x) => x.id === b.dataset.editar);
      if (row.tipo === "webhook_saida") modalWebhook(row);
      else if (row.tipo === "entrada") modalEntrada(row);
      else modalConector(row.provedor, row);
    };
  });
  container.querySelectorAll("[data-excluir]").forEach((b) => {
    b.onclick = async () => {
      if (!confirmar("Excluir esta integração?")) return;
      try { await remover("integracoes", b.dataset.excluir); toast("Excluída.", "ok"); recarregar(); }
      catch (e) { toast(e.message, "erro"); }
    };
  });
  container.querySelectorAll("[data-toggle]").forEach((b) => {
    b.onclick = async () => {
      const row = integracoes.find((x) => x.id === b.dataset.toggle);
      try { await salvar("integracoes", { id: row.id, ativo: !row.ativo }); recarregar(); }
      catch (e) { toast(e.message, "erro"); }
    };
  });
  container.querySelectorAll("[data-testar]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true; b.textContent = "Enviando…";
      try {
        const r = await testarIntegracao(b.dataset.testar);
        const ok = r.entregas?.[0]?.ok;
        toast(ok ? "Teste entregue com sucesso." : `Falhou: ${r.entregas?.[0]?.erro || "sem resposta"}`, ok ? "ok" : "erro");
        recarregar();
      } catch (e) { toast(e.message, "erro"); }
      finally { b.disabled = false; b.textContent = "Testar"; }
    };
  });
  container.querySelectorAll("[data-copiar]").forEach((b) => {
    b.onclick = () => navigator.clipboard.writeText(b.dataset.copiar).then(() => toast("Copiado.", "ok"));
  });
}

const vazio = (txt) => `<p class="pagina-sub" style="margin:0">${txt}</p>`;

/* ---- Webhooks de saída ---- */
function renderWebhooks() {
  const arr = integracoes.filter((x) => x.tipo === "webhook_saida");
  const c = el("lista-webhooks");
  c.innerHTML = arr.length ? arr.map((w) => `
    <div class="integ-linha" data-id="${w.id}">
      <div class="integ-linha-info">
        <div class="integ-linha-nome">${esc(w.nome)} ${badgeAtivo(w.ativo)}</div>
        <div class="integ-linha-url">${esc(w.url || "—")}</div>
        <div class="integ-tags">${(w.eventos?.length ? w.eventos : GATILHOS.map((g) => g.valor))
          .map((g) => `<span class="integ-tag">${esc(rotuloGatilho(g))}</span>`).join("")}</div>
      </div>
      ${acoesHtml(w, true)}
    </div>`).join("") : vazio("Nenhum webhook de saída ainda.");
  ligarLinhas(c);
}

function modalWebhook(row) {
  abrirModal({
    titulo: row ? "Editar webhook" : "Novo webhook de saída",
    textoConfirmar: row ? "Salvar" : "Criar",
    corpoHtml: `
      <label class="campo"><span>Nome *</span>
        <input class="input" name="nome" required value="${esc(row?.nome || "")}" placeholder="Ex.: Zapier — novos inscritos" /></label>
      <label class="campo"><span>URL de destino *</span>
        <input class="input" name="url" type="url" required value="${esc(row?.url || "")}" placeholder="https://hooks.zapier.com/…" /></label>
      <label class="campo"><span>Segredo (opcional)</span>
        <input class="input" name="segredo" value="${esc(row?.segredo || "")}" placeholder="assina o corpo em X-WeEvents-Signature" /></label>
      <div class="campo"><span>Disparar em</span>
        <div class="integ-checks">
          ${GATILHOS.map((g) => `<label><input type="checkbox" name="gatilhos" value="${g.valor}"
            ${!row || !row.eventos?.length || row.eventos.includes(g.valor) ? "checked" : ""} /> ${esc(g.rotulo)}</label>`).join("")}
        </div>
        <span class="cel-tenue" style="font-size:.72rem">Nada marcado = todos os gatilhos.</span>
      </div>`,
    onConfirmar: async (form) => {
      const fd = new FormData(form);
      const gatilhos = fd.getAll("gatilhos");
      const reg = {
        tipo: "webhook_saida", provedor: "generico",
        nome: fd.get("nome").trim(),
        url: fd.get("url").trim(),
        segredo: fd.get("segredo").trim() || null,
        eventos: gatilhos.length === GATILHOS.length ? [] : gatilhos,
      };
      if (row) reg.id = row.id;
      await salvar("integracoes", reg);
      toast("Webhook salvo.", "ok");
      recarregar();
    },
  });
}

/* ---- Conectores ---- */
function renderConectores() {
  el("conectores").innerHTML = Object.entries(CONECTORES).map(([prov, c]) => `
    <button type="button" class="integ-card" data-conector="${prov}">
      <span class="integ-card-nome">${esc(c.nome)}</span>
      <span class="integ-card-desc">${esc(c.desc)}</span>
      <span class="integ-card-add">${icone("mais")} Conectar</span>
    </button>`).join("");
  el("conectores").querySelectorAll("[data-conector]").forEach((b) => {
    b.onclick = () => modalConector(b.dataset.conector, null);
  });

  const arr = integracoes.filter((x) => x.tipo === "conector");
  const c = el("lista-conectores");
  c.innerHTML = arr.length ? arr.map((w) => `
    <div class="integ-linha" data-id="${w.id}">
      <div class="integ-linha-info">
        <div class="integ-linha-nome">${esc(w.nome)} ${badgeAtivo(w.ativo)}
          <span class="badge badge-info">${esc(CONECTORES[w.provedor]?.nome || w.provedor)}</span></div>
        <div class="integ-tags">${(w.eventos?.length ? w.eventos : GATILHOS.map((g) => g.valor))
          .map((g) => `<span class="integ-tag">${esc(rotuloGatilho(g))}</span>`).join("")}</div>
      </div>
      ${acoesHtml(w, true)}
    </div>`).join("") : "";
  ligarLinhas(c);
}

function modalConector(prov, row) {
  const meta = CONECTORES[prov];
  if (!meta) return;
  const cfg = row?.config || {};
  const campoHtml = (f) => {
    const v = f.k === "_url" ? (row?.url || "") : (cfg[f.k] || "");
    const base = f.tipo === "textarea"
      ? `<textarea class="input" name="${f.k}" rows="2" placeholder="${esc(f.ex || "")}">${esc(v)}</textarea>`
      : `<input class="input" name="${f.k}" type="${f.tipo === "password" ? "password" : "text"}" value="${esc(v)}" placeholder="${esc(f.ex || "")}" ${f.req ? "required" : ""} />`;
    return `<label class="campo"><span>${esc(f.rotulo)}${f.req ? " *" : ""}</span>${base}</label>`;
  };
  abrirModal({
    titulo: (row ? "Editar " : "Conectar ") + meta.nome,
    textoConfirmar: row ? "Salvar" : "Conectar",
    corpoHtml: `
      <p class="pagina-sub" style="margin:0 0 12px">${esc(meta.desc)}</p>
      <label class="campo"><span>Nome *</span>
        <input class="input" name="nome" required value="${esc(row?.nome || meta.nome)}" /></label>
      ${meta.campos.map(campoHtml).join("")}
      <div class="campo"><span>Disparar em</span>
        <div class="integ-checks">
          ${GATILHOS.map((g) => `<label><input type="checkbox" name="gatilhos" value="${g.valor}"
            ${(row ? (!row.eventos?.length || row.eventos.includes(g.valor)) : (meta.gatilhosPadrao ? meta.gatilhosPadrao.includes(g.valor) : true)) ? "checked" : ""} /> ${esc(g.rotulo)}</label>`).join("")}
        </div>
      </div>`,
    onConfirmar: async (form) => {
      const fd = new FormData(form);
      const gatilhos = fd.getAll("gatilhos");
      if (prov === "cademi" && !gatilhos.length) throw new Error("Marque ao menos um gatilho (por padrão, \"Participante criado\").");
      const config = {};
      let url = null;
      meta.campos.forEach((f) => {
        const val = (fd.get(f.k) || "").toString().trim();
        if (f.k === "_url") url = val || null;
        else if (val) config[f.k] = val;
      });
      const reg = {
        tipo: "conector", provedor: prov,
        nome: fd.get("nome").trim(),
        url, config,
        eventos: gatilhos.length === GATILHOS.length ? [] : gatilhos,
      };
      if (row) reg.id = row.id;
      await salvar("integracoes", reg);
      toast("Conector salvo.", "ok");
      recarregar();
    },
  });
}

/* ---- Webhook de entrada ---- */
function renderEntradas() {
  const arr = integracoes.filter((x) => x.tipo === "entrada");
  const c = el("lista-entradas");
  c.innerHTML = arr.length ? arr.map((w) => {
    const url = webhookEntradaUrl(w.token);
    return `<div class="integ-linha coluna" data-id="${w.id}">
      <div class="integ-linha-nome">${esc(w.nome)} ${badgeAtivo(w.ativo)}
        ${w.provedor ? `<span class="badge badge-info">${esc(w.provedor)}</span>` : ""}</div>
      <div class="integ-url-box">
        <code>${esc(url)}</code>
        <button class="btn btn-secundario btn-sm" data-copiar="${esc(url)}">Copiar</button>
      </div>
      ${acoesHtml(w, false)}
    </div>`;
  }).join("") : vazio("Nenhuma origem de entrada. Crie uma para receber inscrições de fora.");
  ligarLinhas(c);
}

function modalEntrada(row) {
  const cfg = row?.config || {};
  abrirModal({
    titulo: row ? "Editar origem" : "Nova origem de entrada",
    textoConfirmar: row ? "Salvar" : "Criar",
    corpoHtml: `
      <label class="campo"><span>Nome *</span>
        <input class="input" name="nome" required value="${esc(row?.nome || "")}" placeholder="Ex.: Sympla — lote 1" /></label>
      <label class="campo"><span>Plataforma</span>
        <select class="select" name="provedor">
          ${ORIGENS.map((o) => `<option ${o === (row?.provedor || "") ? "selected" : ""}>${o}</option>`).join("")}
        </select></label>
      <label class="campo"><span>Mover para a etapa (opcional)</span>
        <select class="select" name="etapa_destino">
          <option value="">— não mover (entra na primeira etapa) —</option>
          ${etapas.map((e) => `<option value="${esc(e.id)}" ${e.id === cfg.etapa_destino ? "selected" : ""}>${esc(e.nome)}</option>`).join("")}
          ${cfg.etapa_destino && !etapas.some((e) => e.id === cfg.etapa_destino) ? `<option value="${esc(cfg.etapa_destino)}" selected>${esc(cfg.etapa_destino)}</option>` : ""}
        </select>
        <span class="cel-tenue" style="font-size:.72rem">Tudo que chegar por esta URL vai para essa etapa do pipeline de Participantes. Quem já está na lista (achado pelo e-mail) só troca de etapa — situação e categoria ficam como estão, salvo a situação-alvo da etapa. Quem não está é criado já nela. Dá para escolher a etapa também pelo corpo da chamada: <code>{ "etapa": "Interesse VIP" }</code>.</span></label>
      <label class="campo"><span>Situação dos participantes criados</span>
        <select class="select" name="situacao_padrao">
          ${["", "Confirmado", "Pendente", "Pré-inscrito", "Fila de espera"].map((s) =>
            `<option value="${s}" ${s === (cfg.situacao_padrao || "") ? "selected" : ""}>${s || "Automática (pelo status recebido)"}</option>`).join("")}
        </select></label>
      <label class="campo"><span>Categoria padrão (ingresso)</span>
        <input class="input" name="ingresso_padrao" value="${esc(cfg.ingresso_padrao || "")}" placeholder="Ex.: GOLD" />
        <span class="cel-tenue" style="font-size:.72rem">Se preenchido, todo participante criado por essa origem recebe essa categoria, em vez do nome do produto/plano que vier no payload. Deixe em branco se for usar categorias por produto abaixo.</span></label>
      <label class="campo"><span>Categorias por produto (opcional, JSON)</span>
        <textarea class="input" name="categorias_por_produto" rows="3" placeholder='{ "Ps3YneQBTDGU7xKrpPRS": "GOLD", "outroIdDeOferta": "MASTER" }'>${esc(cfg.categorias_por_produto ? JSON.stringify(cfg.categorias_por_produto, null, 0) : "")}</textarea>
        <span class="cel-tenue" style="font-size:.72rem">Vende mais de uma categoria por essa mesma origem (ex.: Hubla)? Mapeie o ID do produto/oferta pra categoria certa — tem prioridade sobre a "Categoria padrão" acima. Na Hubla, o ID de cada oferta aparece no link de checkout: pay.hub.la/<b>ESSE-ID</b>.</span></label>
      <label class="campo"><span>Categorias por nome da oferta (opcional, JSON) — Guru</span>
        <textarea class="input" name="categorias_por_oferta" rows="3" placeholder='{ "gold": "GOLD", "master": "MASTER" }'>${esc(cfg.categorias_por_oferta ? JSON.stringify(cfg.categorias_por_oferta, null, 0) : "")}</textarea>
        <span class="cel-tenue" style="font-size:.72rem">Pra quando a plataforma só tem o <b>nome da oferta</b> (ex.: Guru). Cada item é <code>"trecho do nome": "CATEGORIA"</code>: se o nome da oferta contiver o trecho (sem diferenciar maiúscula/acento), recebe a categoria. O trecho mais longo ganha. Sem correspondência, vale a "Categoria padrão" e, sem ela, o próprio nome da oferta.</span></label>
      <label class="campo"><span>Só aceitar vendas cujo produto/oferta contenha (opcional)</span>
        <input class="input" name="filtro_produto" value="${esc(cfg.filtro_produto || "")}" placeholder="Ex.: nitro" />
        <span class="cel-tenue" style="font-size:.72rem">A Guru manda todas as vendas da conta pra mesma URL. Com isso preenchido, vendas de outros produtos são ignoradas (ficam só no log).</span></label>
      <label class="campo"><span>Tipo dos participantes criados (opcional)</span>
        <input class="input" name="tipo_padrao" value="${esc(cfg.tipo_padrao || "")}" placeholder="Ex.: Aplicação aprovada" />
        <span class="cel-tenue" style="font-size:.72rem">Quem chegar por esta origem entra com esse Tipo, separado de quem veio por convite de anfitrião (que continua "Convidado"). Se o Tipo ainda não existir no evento, é criado sozinho. Vazio = "Convidado". Só vale pra participantes novos.</span></label>
      <label class="campo"><span>Mapa de campos (opcional, JSON)</span>
        <textarea class="input" name="mapa" rows="3" placeholder='{ "email": "buyer.email", "nome": "buyer.name" }'>${esc(cfg.mapa ? JSON.stringify(cfg.mapa, null, 0) : "")}</textarea>
        <span class="cel-tenue" style="font-size:.72rem">Sem mapa, o We.events procura nome/e-mail/telefone nas chaves comuns do corpo. Para o <b>valor pago</b>, a Guru já é lida sozinha (<code>payment.total</code> e alternativas); se o seu payload usa outro campo, informe aqui: <code>{ "valor_pago": "caminho.do.campo" }</code>.</span></label>
      ${row ? "" : `<p class="pagina-sub" style="margin:6px 0 0;font-size:.8rem">A URL com token aparece na lista depois de criar.</p>`}`,
    onConfirmar: async (form) => {
      const fd = new FormData(form);
      let mapa = null;
      const mapaTxt = (fd.get("mapa") || "").toString().trim();
      if (mapaTxt) {
        try { mapa = JSON.parse(mapaTxt); }
        catch { toast("O mapa de campos não é um JSON válido.", "erro"); return false; }
      }
      let categoriasPorProduto = null;
      const categoriasTxt = (fd.get("categorias_por_produto") || "").toString().trim();
      if (categoriasTxt) {
        try { categoriasPorProduto = JSON.parse(categoriasTxt); }
        catch { toast("O mapa de categorias por produto não é um JSON válido.", "erro"); return false; }
      }
      let categoriasPorOferta = null;
      const ofertasTxt = (fd.get("categorias_por_oferta") || "").toString().trim();
      if (ofertasTxt) {
        try { categoriasPorOferta = JSON.parse(ofertasTxt); }
        catch { toast("O mapa de categorias por oferta não é um JSON válido.", "erro"); return false; }
      }
      const config = {};
      if (categoriasPorOferta) config.categorias_por_oferta = categoriasPorOferta;
      const filtroProduto = (fd.get("filtro_produto") || "").toString().trim();
      if (filtroProduto) config.filtro_produto = filtroProduto;
      const tipoPadrao = (fd.get("tipo_padrao") || "").toString().trim();
      if (tipoPadrao) config.tipo_padrao = tipoPadrao;
      if (fd.get("etapa_destino")) config.etapa_destino = fd.get("etapa_destino");
      if (fd.get("situacao_padrao")) config.situacao_padrao = fd.get("situacao_padrao");
      const ingressoPadrao = (fd.get("ingresso_padrao") || "").toString().trim();
      if (ingressoPadrao) config.ingresso_padrao = ingressoPadrao;
      if (categoriasPorProduto) config.categorias_por_produto = categoriasPorProduto;
      if (mapa) config.mapa = mapa;
      const reg = {
        tipo: "entrada",
        nome: fd.get("nome").trim(),
        provedor: fd.get("provedor") || null,
        config,
      };
      if (row) reg.id = row.id;
      await salvar("integracoes", reg);
      toast("Origem salva.", "ok");
      recarregar();
    },
  });
}

/* ---- Log ---- */
// Quem foi afetado: o participante (ou convidado) que seguiu no corpo enviado.
function pessoaDoLog(e) {
  const d = e.payload || {};
  // ENTRADA (webhook-in): o corpo que chegou fica em "recebido" (nos mesmos lugares que a função procura)
  if (d.recebido && typeof d.recebido === "object") {
    const b = d.recebido;
    const escopos = [b, b._guru, b._hubla, b.data, b.buyer, b.customer, b.contact, b.order, b.comprador, b.participante]
      .filter((x) => x && typeof x === "object");
    const acha = (...chaves) => {
      for (const esc of escopos) for (const k of chaves) if (typeof esc[k] === "string" && esc[k].trim()) return esc[k].trim();
      return "";
    };
    return {
      nome: acha("nome", "name", "full_name", "buyer_name", "first_name"),
      email: acha("email", "e-mail", "buyer_email", "email_address", "mail"),
      telefone: acha("telefone", "phone", "celular", "whatsapp", "mobile", "phone_number"),
    };
  }
  const p = d.participante || d.convidado || d;
  const nome = typeof p?.nome === "string" ? p.nome : "";
  const email = typeof p?.email === "string" ? p.email : "";
  return { nome, email, telefone: typeof p?.telefone === "string" ? p.telefone : "" };
}

// ENTRADA → SAÍDA: o que as integrações de saída responderam quando alguém novo entrou (ex.: área de membros)
function avisoSaida(s) {
  if (!s) return "";
  if (!s.ok) return ` · aviso às integrações de saída FALHOU${s.status ? " (" + s.status + ")" : ""}${s.erro ? ": " + s.erro : ""}`;
  if (!s.disparadas) return " · nenhuma integração de saída assina “Participante criado”";
  const falhas = (s.entregas || []).filter((x) => !x.ok);
  return falhas.length
    ? ` · saída: ${falhas.length} de ${s.disparadas} falhou (${falhas.map((x) => [x.status, x.erro].filter(Boolean).join(" ")).join("; ")})`
    : ` · saída: ${s.disparadas} enviada(s) com sucesso`;
}

// ENTRADA: o que a plataforma fez com o envio (responder OK não quer dizer que entrou alguém novo)
function oQueAconteceu(e) {
  const r = e.payload?.resultado;
  if (!r?.acao) return "";
  const cod = r.codigo ? ` (${r.codigo})` : "";
  if (r.acao === "criado") return `Participante novo criado${cod}${avisoSaida(r.saida)}`;
  if (r.acao === "atualizado") return `Já existia: cadastro atualizado${cod}`;
  if (r.acao === "ignorado") return `Ignorado: ${r.motivo || "sem motivo informado"}`;
  if (r.acao === "origem_atualizada") return `Só origem do lead (${r.atualizados} atualizado(s)): não cria participante`;
  return r.acao;
}

function renderLog() {
  const nome = (id) => integracoes.find((x) => x.id === id)?.nome || "—";
  el("wrap-log").hidden = entregas.length === 0;
  el("vazio-log").hidden = entregas.length !== 0;
  el("linhas-log").innerHTML = entregas.map((e, i) => {
    const p = pessoaDoLog(e);
    return `
    <tr data-log="${i}" style="cursor:pointer" title="Ver detalhes">
      <td>${formatarData(e.at, true)}</td>
      <td>${esc(nome(e.integracao_id))}</td>
      <td><span class="integ-tag">${esc(rotuloGatilho(e.gatilho || "—"))}</span></td>
      <td>${p.nome || p.email ? `${esc(p.nome || "—")}<div class="cel-tenue" style="font-size:.74rem">${esc(p.email)}</div>` : `<span class="cel-tenue">—</span>`}</td>
      <td>${e.ok
        ? `<span class="badge badge-ok">OK${e.status ? " " + e.status : ""}</span>`
        : `<span class="badge badge-erro">Falhou${e.status ? " " + e.status : ""}</span>`}${oQueAconteceu(e) ? `<div class="cel-tenue" style="font-size:.74rem">${esc(oQueAconteceu(e))}</div>` : ""}</td>
    </tr>`;
  }).join("");
  el("linhas-log").querySelectorAll("tr[data-log]").forEach((tr) => {
    tr.onclick = () => detalheDoLog(entregas[Number(tr.dataset.log)], nome);
  });
}

function detalheDoLog(e, nomeDe) {
  const p = pessoaDoLog(e);
  const linha = (rot, val) => `<div class="campo"><span>${esc(rot)}</span><div>${val}</div></div>`;
  abrirModal({
    titulo: e.ok ? "Entrega feita" : "Entrega que falhou",
    textoConfirmar: "Fechar",
    corpoHtml: `
      ${linha("Quando", esc(formatarData(e.at, true)))}
      ${linha("Integração", esc(nomeDe(e.integracao_id)))}
      ${linha("Gatilho", esc(rotuloGatilho(e.gatilho || "—")))}
      ${linha("Pessoa", p.nome || p.email || p.telefone
        ? esc([p.nome, p.email, p.telefone].filter(Boolean).join(" · ")) : `<span class="cel-tenue">Não consta no registro.</span>`)}
      ${linha("Resultado", `${e.ok ? "OK" : "Falhou"}${e.status ? " (código " + e.status + ")" : ""}`)}
      ${oQueAconteceu(e) ? linha("O que aconteceu", esc(oQueAconteceu(e))) : ""}
      ${e.payload?.recebido ? linha("Dados recebidos", `<pre style="white-space:pre-wrap;word-break:break-word;margin:0;font-size:.75rem;max-height:220px;overflow:auto">${esc(JSON.stringify(e.payload.recebido, null, 2).slice(0, 4000))}</pre>`) : ""}
      ${e.erro ? linha("Resposta do destino",`<pre style="white-space:pre-wrap;word-break:break-word;margin:0;font-size:.8rem">${esc(e.erro)}</pre>`) : ""}`,
    aoMontar: (fundo) => fundo.querySelector(".rodape [data-fechar]")?.remove(),
  });
}
