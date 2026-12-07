// =============================================================================
// Configurações — geral + CRUD de grupos, responsáveis e estágios.
// =============================================================================
import { iniciarPagina, esc, abrirModal, toast, confirmar, icone, formatarData } from "./ui.js";
import {
  listGrupos, listEstagios, listEtapasParticipante, listMarcos, listTiposIngresso,
  getEvento, salvar, remover, salvarEvento,
  listarEquipe, criarMembroEquipe, editarMembroEquipe, trocarSenhaMembro, removerMembroEquipe,
  acessosDoMembro, salvarAcessosDoMembro,
} from "./supabase.js";
import { eventoId, definirEvento, hashSenhaEvento } from "./evento.js";
import { montarCrachaHtml, CRACHA_PADRAO, TAMANHOS_CRACHA, snapTamanho, qrDataURL } from "./cracha.js";

const _iniciando = iniciarPagina("config");
const el = (id) => document.getElementById(id);

let config = null;
let CTX = null;

// Blocos recolhíveis — lembra quais o usuário fechou.
const BLOCOS_KEY = "cfg_blocos_recolhidos";
(function restaurarBlocos() {
  let fechados = [];
  try { fechados = JSON.parse(localStorage.getItem(BLOCOS_KEY) || "[]"); } catch {}
  document.querySelectorAll(".cfg-bloco[data-bloco]").forEach((d) => {
    if (fechados.includes(d.dataset.bloco)) d.open = false;
    d.addEventListener("toggle", () => {
      const agora = [...document.querySelectorAll(".cfg-bloco[data-bloco]")]
        .filter((x) => !x.open).map((x) => x.dataset.bloco);
      try { localStorage.setItem(BLOCOS_KEY, JSON.stringify(agora)); } catch {}
    });
  });
})();

_iniciando.then((ctx) => { if (ctx) { CTX = ctx; carregar(ctx); } });

async function carregar() {
  try {
    config = await getEvento(eventoId());
    const form = el("form-config");
    const textos = ["nome", "local", "subtitulo_convite", "texto_confirmacao",
      "texto_em_analise", "texto_aprovado", "texto_recusado"];
    textos.forEach((k) => { if (form[k]) form[k].value = config[k] || ""; });
    if (form.data_evento) form.data_evento.value = config.data_evento || "";
    // a coluna vem da migração 0057; sem ela o campo fica escondido (e não vai no salvar)
    const temDataFim = "data_fim" in config && !!form.data_fim;
    if (temDataFim) { el("campo-data-fim").hidden = false; form.data_fim.value = config.data_fim || ""; }
    form.meta_confirmados.value = config.meta_confirmados ?? 0;
    if (form.tema_convite) form.tema_convite.value = config.tema_convite || "";
    // a coluna vem da migração 0041; sem ela o campo fica escondido (e não vai no salvar)
    const temMarcosVisiveis = "marcos_visiveis" in config;
    el("campo-marcos-visiveis").hidden = !temMarcosVisiveis;
    if (temMarcosVisiveis) form.marcos_visiveis.value = config.marcos_visiveis || "";
    form.onsubmit = async (e) => {
      e.preventDefault();
      try {
        const patch = {
          nome: form.nome.value.trim(),
          data_evento: form.data_evento.value || null,
          local: form.local.value.trim() || null,
          meta_confirmados: Number(form.meta_confirmados.value) || 0,
          tema_convite: form.tema_convite?.value || null,
        };
        if (temDataFim) {
          patch.data_fim = form.data_fim.value || null;
          if (patch.data_fim && !patch.data_evento) { toast("Informe também a data de início.", "erro"); return; }
          if (patch.data_fim && patch.data_fim < patch.data_evento) { toast("A data de término não pode ser antes da data de início.", "erro"); return; }
        }
        if (temMarcosVisiveis) patch.marcos_visiveis =Number(form.marcos_visiveis.value) > 0 ? Math.floor(Number(form.marcos_visiveis.value)) : null;
        ["subtitulo_convite", "texto_confirmacao", "texto_em_analise", "texto_aprovado", "texto_recusado"]
          .forEach((k) => { if (form[k]) patch[k] = form[k].value.trim() || null; });
        const salvo = await salvarEvento(patch);
        config = salvo;
        definirEvento(salvo.id, salvo.nome);
        toast("Configurações do evento salvas.", "ok");
      } catch (err) {
        toast(err.message, "erro");
      }
    };

    el("conteudo").querySelectorAll("[data-add]").forEach((b) => {
      b.onclick = () => editarItem(b.dataset.add, null);
    });
    el("add-marco").onclick = () => editarMarco(null);
    el("add-tipo").onclick = () => editarGrupo(null);

    el("carregando").hidden = true;
    el("conteudo").hidden = false;
    montarCrachaConfig();
    montarCtaMobile();
    montarSenhaApp();
    montarEquipe();
    await Promise.allSettled([renderGrupos(), renderEstagios(), renderEtapasPart(), renderMarcos(), renderCategoriasIngresso()]);
  } catch (e) {
    el("carregando").innerHTML = /evento_id|eventos|schema cache/.test(e.message || "")
      ? "Rode a migração <code>supabase/migrations/0005_eventos.sql</code> no SQL Editor do Supabase."
      : "Erro ao carregar: " + esc(e.message);
  }
}

/* ---- listas ---- */
function itemLinha(tabela, x, extra = "") {
  return `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--cinza-100)" data-id="${x.id}">
    <span style="font-size:.9rem">${esc(x.nome)}${extra}</span>
    <span class="linha-acoes">
      <button class="icone-btn" data-editar title="Editar">${icone("editar")}</button>
      <button class="icone-btn" data-excluir title="Excluir">${icone("excluir")}</button>
    </span>
  </div>`;
}

function ligar(container, tabela, recarregar) {
  container.querySelectorAll("[data-id]").forEach((row) => {
    row.querySelector("[data-editar]").onclick = () => editarItem(tabela, row.dataset.id, recarregar);
    row.querySelector("[data-excluir]").onclick = async () => {
      if (!confirmar("Excluir este item?")) return;
      try {
        await remover(tabela, row.dataset.id);
        toast("Item excluído.", "ok");
        recarregar();
      } catch (e) { toast(e.message, "erro"); }
    };
  });
}

async function renderGrupos() {
  const arr = await listGrupos();
  const c = el("lista-grupos");
  let membros = [];
  try { membros = CTX?.org?.id ? await listarEquipe(CTX.org.id) : []; } catch { membros = []; }
  const nomeMembro = (uid) => {
    const m = membros.find((x) => x.user_id === uid);
    return m ? (m.nome || m.email) : null;
  };
  c.innerHTML = arr.length
    ? arr.map((x) => itemLinha("grupos", x,
        x.responsavel_user_id
          ? ` <span class="pagina-sub" style="font-size:.72rem">· responsável: ${esc(nomeMembro(x.responsavel_user_id) || "—")}</span>`
          : ""))
        .join("")
    : vazio();
  ligarGrupos(c, membros);
}

function ligarGrupos(container, membros) {
  container.querySelectorAll("[data-id]").forEach((row) => {
    const g = { id: row.dataset.id };
    row.querySelector("[data-editar]").onclick = async () => {
      const atual = (await listGrupos()).find((x) => x.id === row.dataset.id);
      editarGrupo(atual, membros);
    };
    row.querySelector("[data-excluir]").onclick = async () => {
      if (!confirmar("Excluir este tipo?")) return;
      try { await remover("grupos", row.dataset.id); toast("Tipo excluído.", "ok"); renderGrupos(); }
      catch (e) { toast(e.message, "erro"); }
    };
  });
}

function editarGrupo(atual, membrosCarregados) {
  const montar = async () => {
    const membros = membrosCarregados || (CTX?.org?.id ? await listarEquipe(CTX.org.id).catch(() => []) : []);
    abrirModal({
      titulo: atual ? "Editar tipo" : "Novo tipo",
      corpoHtml: `
        <label class="campo"><span>Nome *</span>
          <input class="input" name="nome" required value="${esc(atual?.nome || "")}" placeholder="Ex.: Membro, VIP, Turma A" /></label>
        <label class="campo"><span>Responsável</span>
          <select class="select" name="responsavel_user_id">
            <option value="">— sem responsável —</option>
            ${membros.map((m) => `<option value="${esc(m.user_id)}" ${m.user_id === atual?.responsavel_user_id ? "selected" : ""}>${esc(m.nome || m.email)}</option>`).join("")}
          </select>
          ${membros.length ? "" : `<span class="cel-tenue" style="font-size:.72rem">Nenhum usuário na organização ainda — cadastre em "Usuários da organização".</span>`}
        </label>`,
      onConfirmar: async (form) => {
        const f = Object.fromEntries(new FormData(form));
        const registro = { nome: f.nome.trim(), responsavel_user_id: f.responsavel_user_id || null };
        if (atual) registro.id = atual.id;
        await salvar("grupos", registro);
        toast("Tipo salvo.", "ok");
        renderGrupos();
      },
    });
  };
  montar();
}
/* ---- Categorias de ingresso: atribuição de responsável (por pessoa) ---- */
async function renderCategoriasIngresso() {
  const c = el("lista-ingressos-resp");
  if (!c) return;
  const [tipos, membros] = await Promise.all([
    listTiposIngresso().catch(() => []),
    CTX?.org?.id ? listarEquipe(CTX.org.id).catch(() => []) : [],
  ]);
  if (!membros.length) {
    c.innerHTML = `<p class="pagina-sub" style="margin:0">Cadastre pessoas em "Usuários da organização" para poder atribuir categorias.</p>`;
    return;
  }
  if (!tipos.length) {
    c.innerHTML = `<p class="pagina-sub" style="margin:0">Nenhuma categoria de ingresso cadastrada ainda. Crie em <a href="ingressos.html">Tipos de ingresso</a>.</p>`;
    return;
  }
  c.innerHTML = membros.map((m) => {
    const minhas = tipos.filter((t) => t.responsavel_user_id === m.user_id);
    return `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--cinza-100)" data-uid="${esc(m.user_id)}">
      <span style="font-size:.9rem">${esc(m.nome || m.email)}
        ${minhas.length
          ? `<span class="pagina-sub" style="font-size:.72rem;display:block">${minhas.map((t) => esc(t.nome)).join(", ")}</span>`
          : `<span class="cel-tenue" style="font-size:.72rem;display:block">nenhuma categoria</span>`}
      </span>
      <button class="icone-btn" data-editar title="Atribuir categorias">${icone("editar")}</button>
    </div>`;
  }).join("");
  c.querySelectorAll("[data-uid]").forEach((row) => {
    row.querySelector("[data-editar]").onclick = () => editarCategoriasDoResponsavel(row.dataset.uid, membros, tipos);
  });
}

function editarCategoriasDoResponsavel(userId, membros, tipos) {
  const membro = membros.find((m) => m.user_id === userId);
  const nomeMembro = (uid) => {
    const m = membros.find((x) => x.user_id === uid);
    return m ? (m.nome || m.email) : null;
  };
  abrirModal({
    titulo: `Categorias de ${esc(membro?.nome || membro?.email || "responsável")}`,
    corpoHtml: `
      <p class="pagina-sub" style="margin:0 0 10px">Marque as categorias de ingresso pelas quais esta pessoa é responsável.</p>
      ${tipos.map((t) => {
        const outro = t.responsavel_user_id && t.responsavel_user_id !== userId ? nomeMembro(t.responsavel_user_id) : null;
        return `<label class="campo" style="display:flex;gap:8px;align-items:center">
          <input type="checkbox" name="cat" value="${t.id}" ${t.responsavel_user_id === userId ? "checked" : ""} />
          <span style="margin:0">${esc(t.nome)}${outro ? ` <span class="cel-tenue" style="font-size:.72rem">(hoje: ${esc(outro)})</span>` : ""}</span>
        </label>`;
      }).join("")}`,
    onConfirmar: async (form) => {
      const marcados = new Set([...form.querySelectorAll('[name="cat"]:checked')].map((i) => i.value));
      const alterar = tipos.filter((t) => (t.responsavel_user_id === userId) !== marcados.has(t.id));
      for (const t of alterar) {
        await salvar("tipos_ingresso", { id: t.id, responsavel_user_id: marcados.has(t.id) ? userId : null });
      }
      toast("Categorias atualizadas.", "ok");
      renderCategoriasIngresso();
    },
  });
}

async function renderEstagios() {
  const arr = await listEstagios();
  const c = el("lista-estagios");
  c.innerHTML = arr.length
    ? arr.map((x) => itemLinha("estagios", x, ` <span class="pagina-sub" style="font-size:.72rem">ordem ${x.ordem}</span>`)).join("")
    : vazio();
  ligar(c, "estagios", renderEstagios);
}
async function renderEtapasPart() {
  const c = el("lista-etapas-part");
  let arr;
  try {
    arr = await listEtapasParticipante();
  } catch {
    c.innerHTML = `<p class="pagina-sub" style="margin:0">Rode a migração <code>0004_participantes.sql</code> para ativar.</p>`;
    return;
  }
  c.innerHTML = arr.length
    ? arr.map((x) => itemLinha("etapas_participante", x, ` <span class="pagina-sub" style="font-size:.72rem">ordem ${x.ordem}</span>`)).join("")
    : vazio();
  ligar(c, "etapas_participante", renderEtapasPart);
}

const vazio = () => `<p class="pagina-sub" style="margin:0">Nada cadastrado ainda.</p>`;

/* ---- Marcos / Prêmios ---- */
async function renderMarcos() {
  const arr = await listMarcos();
  const c = el("lista-marcos");
  c.innerHTML = arr.length
    ? arr
        .map(
          (m) => `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding:11px 0;border-bottom:1px solid var(--cinza-100)" data-id="${m.id}">
        <div>
          <div style="font-weight:600;font-size:.9rem">
            <span class="badge badge-laranja" style="margin-right:6px">${m.quantidade} confirmados</span>
            ${m.meta_final ? `<span class="badge badge-neutro" style="margin-right:6px">🏁 Meta do evento</span>` : ""}${esc(m.titulo)}
          </div>
          <div class="pagina-sub" style="margin:3px 0 0;font-size:.8rem">${esc(m.descricao || "—")}</div>
        </div>
        <span class="linha-acoes">
          <button class="icone-btn" data-editar>✎</button>
          <button class="icone-btn" data-excluir>🗑</button>
        </span>
      </div>`
        )
        .join("")
    : vazio();
  c.querySelectorAll("[data-id]").forEach((row) => {
    const m = arr.find((x) => x.id === row.dataset.id);
    row.querySelector("[data-editar]").onclick = () => editarMarco(m);
    row.querySelector("[data-excluir]").onclick = async () => {
      if (!confirmar(`Excluir o marco "${m.titulo}"?`)) return;
      try {
        await remover("marcos", m.id);
        toast("Marco excluído.", "ok");
        renderMarcos();
      } catch (e) { toast(e.message, "erro"); }
    };
  });
}

function editarMarco(m) {
  const metaEvento = Number(config?.meta_confirmados) || 0;
  abrirModal({
    titulo: m ? "Editar marco" : "Novo marco",
    corpoHtml: `
      ${metaEvento ? "" : `<div class="aviso" style="margin:0 0 12px">Defina a <b>"Meta de confirmados"</b> em Dados do evento antes de marcar um prêmio como final.</div>`}
      <label class="campo" style="display:flex;gap:8px;align-items:center">
        <input type="checkbox" name="meta_final" ${m?.meta_final ? "checked" : ""} ${metaEvento ? "" : "disabled"} />
        <span style="margin:0">Este é o prêmio final (usa a Meta de confirmados do evento${metaEvento ? `: ${metaEvento}` : ""})</span>
      </label>
      <label class="campo"><span>Convidados confirmados para desbloquear *</span>
        <input class="input" name="quantidade" type="number" min="1" required value="${m?.quantidade ?? ""}" ${m?.meta_final && metaEvento ? "disabled" : ""} /></label>
      <label class="campo"><span>Título *</span>
        <input class="input" name="titulo" required value="${esc(m?.titulo || "")}" /></label>
      <label class="campo"><span>Descrição / prêmio</span>
        <textarea class="input" name="descricao" rows="2">${esc(m?.descricao || "")}</textarea></label>`,
    aoMontar: (root) => {
      const chk = root.querySelector('[name="meta_final"]');
      const qtd = root.querySelector('[name="quantidade"]');
      const sincroniza = () => {
        if (chk.checked && metaEvento) { qtd.value = metaEvento; qtd.disabled = true; }
        else qtd.disabled = false;
      };
      chk.onchange = sincroniza;
      sincroniza();
    },
    onConfirmar: async (form) => {
      const f = Object.fromEntries(new FormData(form));
      const ehMetaFinal = form.querySelector('[name="meta_final"]').checked;
      const quantidade = ehMetaFinal && metaEvento ? metaEvento : (Number(f.quantidade) || 1);
      const registro = {
        quantidade,
        titulo: f.titulo.trim(),
        descricao: f.descricao.trim() || null,
        ordem: quantidade,
        meta_final: ehMetaFinal,
      };
      if (m) registro.id = m.id;
      try {
        await salvar("marcos", registro);
      } catch (e) {
        if (/meta_final|schema cache|could not find/i.test(e.message || "")) {
          delete registro.meta_final;
          await salvar("marcos", registro);
          toast("Marco salvo (rode a migração 0022 no Supabase para vincular à Meta do evento).", "erro");
          renderMarcos();
          return;
        }
        throw e;
      }
      toast("Marco salvo.", "ok");
      renderMarcos();
    },
  });
}

/* ---- Crachá / Etiqueta ---- */
const CR_ROTULOS = {
  evento: "Nome do evento", nome: "Nome completo", categoria: "Categoria",
  texto: "Texto livre", empresa: "Empresa", email: "E-mail",
  telefone: "Telefone", codigo: "Código",
};
const CR_FIXOS = ["evento", "nome", "categoria"];
const CR_FAKE = {
  nome: "Maria Aparecida da Silva", empresa: "Acme Consultoria Ltda",
  email: "maria@acme.com.br", telefone: "(11) 99999-0000", ingresso: "VIP", codigo: "IMER-0042",
};

function crachaConfigAtual() {
  const base = JSON.parse(JSON.stringify(CRACHA_PADRAO));
  const salvo = config?.cracha_config;
  if (!salvo) return base;
  base.largura_mm = salvo.largura_mm ?? base.largura_mm;
  base.altura_mm = salvo.altura_mm ?? base.altura_mm;
  base.qr = salvo.qr !== false;
  base.linhas = base.linhas.map((l) => {
    const s = (salvo.linhas || []).find((x) => x.campo === l.campo);
    return s ? { ...l, ...s } : l;
  });
  return base;
}

function montarCrachaConfig() {
  const cfg = crachaConfigAtual();
  el("cr-largura").value = cfg.largura_mm;
  el("cr-altura").value = cfg.altura_mm;
  el("cr-qr").checked = cfg.qr !== false;

  const opts = (tam) => {
    const sel = snapTamanho(Number(tam) || 18);
    return TAMANHOS_CRACHA
      .map((t) => `<option value="${t.valor}" ${sel === t.valor ? "selected" : ""}>${t.rotulo}</option>`).join("");
  };

  el("cr-linhas").innerHTML = cfg.linhas.map((l) => {
    const fixo = CR_FIXOS.includes(l.campo);
    return `<div class="cracha-linha-cfg" data-campo="${l.campo}">
      <input type="checkbox" data-on ${l.on !== false ? "checked" : ""} ${fixo ? "disabled" : ""} />
      <span class="rot">${esc(CR_ROTULOS[l.campo] || l.campo)}${fixo ? ' <span class="pagina-sub" style="font-size:.7rem">(obrigatório)</span>' : ""}
        ${l.campo === "texto" ? `<input class="input" data-texto value="${esc(l.texto || "")}" placeholder="texto fixo do crachá" style="margin-top:5px" />` : ""}
      </span>
      <select class="select" data-tam>${opts(l.tam)}</select>
    </div>`;
  }).join("");

  let crUri = null;
  qrDataURL(CR_FAKE.codigo).then((u) => { crUri = u; preview(); });
  const preview = () => {
    const cfg = lerCrachaConfig();
    el("cr-preview").innerHTML = montarCrachaHtml(CR_FAKE, config?.nome || "Nome do Evento", cfg, cfg.qr ? crUri : null);
  };
  el("conteudo").querySelectorAll("#cr-largura,#cr-altura,#cr-qr,#cr-linhas input,#cr-linhas select")
    .forEach((c) => { c.oninput = preview; c.onchange = preview; });
  el("cr-salvar").onclick = salvarCracha;
  preview();
}

function lerCrachaConfig() {
  return {
    largura_mm: Number(el("cr-largura").value) || 90,
    altura_mm: Number(el("cr-altura").value) || 55,
    qr: el("cr-qr").checked,
    linhas: [...el("cr-linhas").querySelectorAll(".cracha-linha-cfg")].map((row) => {
      const campo = row.dataset.campo;
      const o = {
        campo,
        on: CR_FIXOS.includes(campo) ? true : row.querySelector("[data-on]").checked,
        tam: Number(row.querySelector("[data-tam]").value) || 14,
      };
      if (campo === "texto") o.texto = row.querySelector("[data-texto]").value.trim();
      return o;
    }),
  };
}

async function salvarCracha() {
  try {
    const salvo = await salvarEvento({ cracha_config: lerCrachaConfig() });
    config = salvo;
    toast("Crachá salvo.", "ok");
  } catch (e) { toast(e.message, "erro"); }
}

/* ---- Usuários da organização (Edge Function "equipe") ---- */
async function montarEquipe() {
  const c = el("equipe-lista");
  const bloco = el("equipe-lista")?.closest(".cfg-bloco");
  if (!c) return;
  const orgId = CTX?.org?.id;
  const podeGerir = CTX?.superAdmin || CTX?.papel === "admin";
  if (bloco) bloco.hidden = !podeGerir;
  if (!podeGerir || !orgId) return;
  el("equipe-add").onclick = () => modalMembro();
  c.innerHTML = `<p class="pagina-sub" style="margin:0">Carregando…</p>`;
  try {
    const membros = await listarEquipe(orgId);
    if (!membros.length) {
      c.innerHTML = `<p class="pagina-sub" style="margin:0">Ninguém com acesso ainda. Clique em “+ Adicionar pessoa”.</p>`;
      return;
    }
    c.innerHTML = membros.map((m) => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid var(--cinza-100)" data-id="${esc(m.id)}">
        <div style="min-width:0">
          <div style="font-size:.9rem;font-weight:600;overflow:hidden;text-overflow:ellipsis">${esc(m.nome || m.email || "—")}
            <span class="badge ${m.papel === "admin" ? "badge-info" : "badge-neutro"}" style="margin-left:6px;font-weight:600">${m.papel === "admin" ? "Admin" : "Agente"}</span></div>
          <div class="pagina-sub" style="margin:2px 0 0;font-size:.74rem">
            ${m.nome ? esc(m.email || "") + " · " : ""}${m.ultimo_login ? "último acesso " + formatarData(m.ultimo_login) : "nunca acessou"}
          </div>
        </div>
        <span class="linha-acoes">
          <button class="btn btn-secundario btn-sm" data-eventos title="Escolher a quais eventos esta pessoa tem acesso (credenciamento e gestão de participantes)">Eventos${m.restringir_eventos && m.papel !== "admin" ? " ●" : ""}</button>
          <button class="btn btn-secundario btn-sm" data-editar title="Editar nome, e-mail, telefone e perfil">Editar</button>
          <button class="btn btn-secundario btn-sm" data-senha title="Trocar senha">Senha</button>
          <button class="icone-btn" data-excluir title="Remover acesso">${icone("excluir")}</button>
        </span>
      </div>`).join("");
    c.querySelectorAll("[data-id]").forEach((row) => {
      const m = membros.find((x) => x.id === row.dataset.id);
      row.querySelector("[data-eventos]").onclick = () => modalAcessosEventos(m);
      row.querySelector("[data-editar]").onclick = () => modalEditarMembro(m);
      row.querySelector("[data-senha]").onclick = () => modalMembro(m);
      row.querySelector("[data-excluir]").onclick = async () => {
        if (!confirmar(`Remover o acesso de ${m.email}?`)) return;
        try { await removerMembroEquipe(CTX.org.id, m.id); toast("Acesso removido.", "ok"); montarEquipe(); }
        catch (e) { toast(e.message, "erro"); }
      };
    });
  } catch (e) {
    c.innerHTML = `<p class="pagina-sub" style="margin:0">${/deploy/.test(e.message)
      ? "Faça o deploy de <code>supabase/functions/equipe</code> para gerenciar os logins por aqui."
      : esc(e.message)}</p>`;
  }
}

// Acesso por evento: "todos" (padrão, como sempre foi) ou "só os marcados", com dois tipos por evento —
// Credenciamento (app de check-in: lista, QR, acessos, atividades, impressão) e Gestão de participantes (plataforma).
function modalAcessosEventos(m) {
  let estado = null;
  abrirModal({
    titulo: `Acesso a eventos — ${m.nome || m.email}`,
    textoConfirmar: "Salvar",
    corpoHtml: `<div id="ae-corpo"><p class="pagina-sub" style="margin:0">Carregando…</p></div>`,
    aoMontar: async (root) => {
      const corpo = root.querySelector("#ae-corpo");
      try {
        estado = await acessosDoMembro(CTX.org.id, m.id);
      } catch (e) {
        corpo.innerHTML = `<p class="pagina-sub" style="margin:0">${/deploy/.test(e.message)
          ? "Faça o deploy de <code>supabase/functions/equipe</code> (versão nova)." : esc(e.message)}</p>`;
        return;
      }
      if (estado.papel === "admin") {
        corpo.innerHTML = `<p style="margin:0">Pessoas com perfil <b>Admin</b> sempre veem todos os eventos. Para limitar, mude o perfil para Agente em <i>Editar</i>.</p>`;
        estado = null;
        return;
      }
      const desenhar = () => {
        corpo.innerHTML = `
          <label class="campo"><span>Eventos que esta pessoa vê</span>
            <select class="select" id="ae-modo">
              <option value="todos" ${!estado.restringir ? "selected" : ""}>Todos os eventos da organização</option>
              <option value="so" ${estado.restringir ? "selected" : ""}>Somente os eventos marcados abaixo</option></select></label>
          <div id="ae-lista" ${estado.restringir ? "" : "hidden"}>
            <div style="display:grid;grid-template-columns:1fr 92px 92px;gap:8px;align-items:center;font-size:.72rem;color:var(--texto-tenue);padding:6px 0;border-bottom:1px solid var(--cinza-100)">
              <span>Evento</span><span title="Usa o app de check-in: lista de participantes, QR, controle de acesso, atividades, impressão">Credenciamento</span><span title="Gerencia os participantes do evento na plataforma">Gestão</span></div>
            ${estado.eventos.map((e) => `
              <div style="display:grid;grid-template-columns:1fr 92px 92px;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid var(--cinza-100)" data-ev="${esc(e.id)}">
                <span style="font-size:.88rem">${esc(e.nome)}</span>
                <input type="checkbox" data-cred ${e.credenciamento ? "checked" : ""} aria-label="Credenciamento em ${esc(e.nome)}" />
                <input type="checkbox" data-gest ${e.gestao ? "checked" : ""} aria-label="Gestão em ${esc(e.nome)}" /></div>`).join("")}
            <p class="cel-tenue" style="font-size:.72rem;margin:10px 0 0"><b>Credenciamento</b>: usa o app de check-in do evento (lista de participantes, QR, acessos, atividades e impressão).
              <b>Gestão</b>: gerencia os participantes do evento na plataforma. Evento sem nenhuma das duas fica oculto pra essa pessoa.</p>
          </div>`;
        corpo.querySelector("#ae-modo").onchange = (ev) => {
          estado.restringir = ev.target.value === "so";
          corpo.querySelector("#ae-lista").hidden = !estado.restringir;
        };
        corpo.querySelectorAll("[data-ev]").forEach((row) => {
          const e = estado.eventos.find((x) => x.id === row.dataset.ev);
          row.querySelector("[data-cred]").onchange = (ev) => { e.credenciamento = ev.target.checked; };
          row.querySelector("[data-gest]").onchange = (ev) => { e.gestao = ev.target.checked; };
        });
      };
      desenhar();
    },
    onConfirmar: async () => {
      if (!estado) return;   // admin ou falha ao carregar: nada a salvar
      await salvarAcessosDoMembro(CTX.org.id, m.id, estado.restringir, estado.eventos);
      toast("Acesso aos eventos atualizado.", "ok");
      montarEquipe();
    },
  });
}

const TEXTO_PERFIS ="<b>Admin</b>: tudo, inclusive usuários e configurações. <b>Agente</b>: opera participantes, credenciamento e check-in; não aprova, não exclui e não altera tipos de ingresso, metas, formulário, automações, integrações nem configurações.";

function modalEditarMembro(m) {
  abrirModal({
    titulo: `Editar usuário — ${m.nome || m.email}`,
    textoConfirmar: "Salvar",
    corpoHtml: `
      <label class="campo"><span>Nome</span>
        <input class="input" name="nome" value="${esc(m.nome || "")}" placeholder="Nome da pessoa" /></label>
      <label class="campo"><span>E-mail (login) *</span>
        <input class="input" name="email" type="email" required value="${esc(m.email || "")}" />
        <span class="cel-tenue" style="font-size:.72rem">Trocar o e-mail muda o login dessa pessoa.</span></label>
      <label class="campo"><span>Telefone</span>
        <input class="input" name="telefone" value="${esc(m.telefone || "")}" placeholder="(00) 00000-0000" /></label>
      <label class="campo"><span>Perfil</span>
        <select class="select" name="papel">
          <option value="agente" ${m.papel !== "admin" ? "selected" : ""}>Agente</option>
          <option value="admin" ${m.papel === "admin" ? "selected" : ""}>Admin</option></select>
        <span class="cel-tenue" style="font-size:.72rem">${TEXTO_PERFIS}</span></label>`,
    onConfirmar: async (form) => {
      const f = Object.fromEntries(new FormData(form));
      const dados = { nome: f.nome.trim(), telefone: f.telefone.trim(), papel: f.papel };
      if ((f.email || "").trim().toLowerCase() !== (m.email || "").toLowerCase()) dados.email = f.email.trim();
      await editarMembroEquipe(CTX.org.id, m.id, dados);
      toast("Usuário atualizado.", "ok");
      montarEquipe();
    },
  });
}

function modalMembro(m) {
  abrirModal({
    titulo: m ? `Trocar senha — ${m.email}` : "Adicionar pessoa à organização",
    textoConfirmar: m ? "Salvar senha" : "Criar acesso",
    corpoHtml: `
      ${m ? "" : `<label class="campo"><span>Nome</span>
          <input class="input" name="nome" placeholder="Nome da pessoa" /></label>
        <label class="campo"><span>E-mail *</span>
          <input class="input" name="email" type="email" required placeholder="pessoa@email.com" /></label>
        <label class="campo"><span>Perfil</span>
          <select class="select" name="papel"><option value="agente">Agente</option><option value="admin">Admin</option></select>
          <span class="cel-tenue" style="font-size:.72rem">${TEXTO_PERFIS}</span></label>`}
      <label class="campo"><span>${m ? "Nova senha *" : "Senha (opcional)"}</span>
        <input class="input" name="senha" type="text" ${m ? "required" : ""} minlength="6" placeholder="${m ? "mín. 6 caracteres" : "em branco = manda convite por e-mail"}" /></label>`,
    onConfirmar: async (form) => {
      const f = Object.fromEntries(new FormData(form));
      if (m) {
        await trocarSenhaMembro(CTX.org.id, m.id, f.senha);
        toast("Senha atualizada.", "ok");
      } else {
        const r = await criarMembroEquipe(CTX.org.id, {
          email: f.email.trim(), senha: f.senha || undefined, nome: f.nome || null, papel: f.papel,
        });
        toast(r.link ? "Convite enviado por e-mail." : "Acesso criado.", "ok");
      }
      montarEquipe();
    },
  });
}

/* ---- CTA: check-in pelo celular (baixar o app + abrir no evento) ---- */
// Senha de "Adicionar participantes" do app de check-in (guarda só o hash — 0050)
async function montarSenhaApp() {
  if (!el("ck-senha-salvar")) return;
  const estado = el("ck-senha-estado");
  const atualizar = async () => {
    try {
      const ev = await getEvento(eventoId());
      const tem = !!ev?.senha_adicionar_hash;
      estado.innerHTML = tem
        ? `<b style="color:var(--ok-solid)">Senha definida.</b> Por segurança ela não é exibida; defina uma nova para trocar.`
        : `<b>Nenhuma senha definida</b> — o app não deixa liberar a adição de participantes.`;
      el("ck-senha-remover").hidden = !tem;
    } catch {
      estado.textContent = "Rode a migração 0050_senha_adicionar_participantes.sql no SQL Editor para usar este recurso.";
    }
  };
  el("ck-senha-salvar").onclick = async () => {
    const senha = el("ck-senha-nova").value.trim();
    if (senha.length < 4) { toast("A senha precisa ter pelo menos 4 caracteres.", "erro"); return; }
    try {
      await salvarEvento({ senha_adicionar_hash: await hashSenhaEvento(eventoId(), senha) });
      el("ck-senha-nova").value = "";
      toast("Senha definida. Celulares já liberados precisam liberar de novo.", "ok");
      atualizar();
    } catch (e) {
      toast(/senha_adicionar_hash|schema cache|column/i.test(e.message || "") ? "Rode a migração 0050 no SQL Editor." : e.message, "erro");
    }
  };
  el("ck-senha-remover").onclick = async () => {
    if (!confirmar("Remover a senha? O app deixa de permitir adicionar participantes.")) return;
    try { await salvarEvento({ senha_adicionar_hash: null }); toast("Senha removida.", "ok"); atualizar(); }
    catch (e) { toast(e.message, "erro"); }
  };
  atualizar();
}

function montarCtaMobile() {
  const inp = el("ck-mobile-link");
  if (!inp) return;

  const apk = new URL("../downloads/we-events-checkin.apk", location.href).href;
  el("ck-apk-link").value = apk;
  el("ck-apk-abrir").href = apk;
  el("ck-apk-copiar").onclick = () =>
    navigator.clipboard.writeText(apk).then(() => toast("Link copiado.", "ok"));
  qrDataURL(apk).then((uri) => {
    if (uri) el("ck-apk-qr").innerHTML = `<img src="${uri}" alt="QR pra baixar o app de check-in" />`;
  });

  const link = new URL(`../checkin-app.html?evento=${eventoId()}`, location.href).href;
  inp.value = link;
  el("ck-mobile-abrir").href = link;
  el("ck-mobile-copiar").onclick = () =>
    navigator.clipboard.writeText(link).then(() => toast("Link copiado.", "ok"));
  qrDataURL(link).then((uri) => {
    if (uri) el("ck-mobile-qr").innerHTML = `<img src="${uri}" alt="QR do check-in no celular" />`;
  });
}

/* ---- editar / criar (estagios, etapas_participante — "grupos" tem editor próprio, editarGrupo) ---- */
const RECARGA = {
  estagios: renderEstagios, etapas_participante: renderEtapasPart,
};
const TITULO = {
  estagios: "estágio", etapas_participante: "etapa",
};
const COM_ORDEM = ["estagios", "etapas_participante"];

async function editarItem(tabela, id, recarregar) {
  recarregar = recarregar || RECARGA[tabela];
  let atual = null;
  if (id) {
    const fn = {
      estagios: listEstagios, etapas_participante: listEtapasParticipante,
    }[tabela];
    atual = (await fn()).find((x) => x.id === id);
  }
  abrirModal({
    titulo: (id ? "Editar " : "Nova ") + TITULO[tabela],
    corpoHtml: `
      <label class="campo"><span>Nome *</span>
        <input class="input" name="nome" required value="${esc(atual?.nome || "")}" /></label>
      ${
        COM_ORDEM.includes(tabela)
          ? `<label class="campo"><span>Ordem</span>
               <input class="input" type="number" name="ordem" value="${atual?.ordem ?? ""}" /></label>
             <label class="campo"><span>Cor (hex, opcional)</span>
               <input class="input" name="cor" value="${esc(atual?.cor || "")}" placeholder="#7c3aed" /></label>`
          : ""
      }`,
    onConfirmar: async (form) => {
      const f = Object.fromEntries(new FormData(form));
      const registro = { nome: f.nome.trim() };
      if (COM_ORDEM.includes(tabela)) {
        registro.ordem = Number(f.ordem) || 0;
        registro.cor = f.cor || null;
      }
      if (id) registro.id = id;
      await salvar(tabela, registro);
      toast("Salvo.", "ok");
      recarregar();
    },
  });
}
