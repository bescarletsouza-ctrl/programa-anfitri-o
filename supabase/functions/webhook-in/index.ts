// =============================================================================
// Edge Function: webhook-in
// Recebe inscrições de fora (ticketeira, gateway de pagamento, formulário,
// Zapier...) e cria/atualiza participantes.
//
//   POST https://<ref>.functions.supabase.co/webhook-in?evento_id=UUID&token=XXXX
//
// O token vem da integração tipo "entrada" cadastrada na aba Integrações.
// Casa o participante por e-mail; se não existe, cria. Aceita um corpo "solto"
// (procura nome/email/telefone/etc. em várias chaves comuns) ou um mapa
// explícito em config.mapa = { "email": "buyer.email", "nome": "buyer.name" }.
//
// Mover de etapa (ex.: n8n): corpo { "email": "...", "etapa": "Interesse VIP" } ou
// "Mover para a etapa" fixo na origem (config.etapa_destino). Quem já existe só
// troca de etapa; quem não existe é criado já nela.
//
// Quem é CRIADO por aqui também dispara o gatilho "Participante criado" das integrações de saída do evento
// (resultado.saida no histórico mostra o que cada uma respondeu). Exige a função "integracoes" publicada.
//
// Deploy:  supabase functions deploy webhook-in
// =============================================================================
// "npm:" é resolvido pelo próprio Supabase (não depende do esm.sh, que às vezes dá
// timeout no deploy). Versão fixa, a mesma que já usávamos.
import { createClient } from "npm:@supabase/supabase-js@2.117.2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-webhook-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

// pega o valor de um caminho "a.b.c" dentro de um objeto
const path = (o: unknown, p: string): unknown =>
  p.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), o);

// primeira chave existente (busca rasa e em objetos aninhados comuns)
function acha(body: Record<string, unknown>, chaves: string[]): string {
  const escopos = [body, body.data, body.buyer, body.customer, body.contact, body.order, body.comprador, body.participante, body._hubla, body._guru]
    .filter((x) => x && typeof x === "object") as Record<string, unknown>[];
  for (const esc of escopos) {
    for (const k of chaves) {
      const v = esc[k];
      // só texto/número: um objeto (ex.: "product": {...} da Guru) viraria "[object Object]"
      if ((typeof v === "string" || typeof v === "number") && v !== "") return String(v);
    }
  }
  return "";
}

// Origem do lead (de onde a pessoa veio): "origem"/"source"/"utm_source"… no corpo. Aceita texto ou um objeto
// tipo { utm_source, utm_medium } (vira "google / cpc"). Procura no topo e nos objetos comuns; se não achar,
// olha mais fundo (até 4 níveis) só por utm_source / lead_source / origem.
const CHAVES_ORIGEM = ["origem", "origem_do_lead", "lead_source", "source", "utm_source", "fonte", "origin"];
function acharOrigem(body: Record<string, unknown>): string {
  const texto = (v: unknown): string => {
    if (typeof v === "string" || typeof v === "number") return String(v).trim();
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      return [o.utm_source ?? o.source ?? o.name ?? o.nome, o.utm_medium ?? o.medium]
        .filter((x) => (typeof x === "string" || typeof x === "number") && String(x).trim() !== "")
        .map((x) => String(x).trim()).join(" / ");
    }
    return "";
  };
  const escopos = [body, body.data, body.buyer, body.customer, body.contact, body.order, body.comprador, body.participante, body.tracking, body.utm]
    .filter((x) => x && typeof x === "object") as Record<string, unknown>[];
  for (const esc of escopos) {
    for (const k of CHAVES_ORIGEM) {
      const t = texto(esc[k]);
      if (t) return t;
    }
  }
  const fundo = (o: unknown, nivel: number): string => {
    if (!o || typeof o !== "object" || nivel > 4) return "";
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (["utm_source", "lead_source", "origem"].includes(k.toLowerCase())) {
        const t = texto(v);
        if (t) return t;
      }
    }
    for (const v of Object.values(o as Record<string, unknown>)) {
      const t = fundo(v, nivel + 1);
      if (t) return t;
    }
    return "";
  };
  return fundo(body, 0);
}

const norm = (s: unknown) =>
  String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

// Categoria pelo NOME da oferta (a Guru não tem campo de categoria): o mapa é
// { "trecho do nome": "CATEGORIA" } — compara sem acento/maiúscula, vale se o
// nome da oferta CONTÉM o trecho (ou é igual), e o trecho mais longo ganha.
export function categoriaPorNome(mapa: Record<string, string> | undefined, nome: string): string {
  const alvo = norm(nome);
  if (!mapa || !alvo) return "";
  const entradas = Object.entries(mapa)
    .map(([k, v]) => [norm(k), String(v ?? "").trim()] as [string, string])
    .filter(([k, v]) => k && v)
    .sort((a, b) => b[0].length - a[0].length);
  const exata = entradas.find(([k]) => k === alvo);
  if (exata) return exata[1];
  return entradas.find(([k]) => alvo.includes(k))?.[1] || "";
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const txt = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

// A Guru (Digital Manager) manda o comprador em "contact" e o produto/oferta em
// "product" / "product.offer". Só vale pra integração marcada como "Guru" (ou
// payload com webhook_type), pra não confundir com outras origens.
export function extrairGuru(body: Record<string, unknown>, provedor?: string): Record<string, unknown> | null {
  if (provedor !== "Guru" && typeof body?.webhook_type !== "string") return null;
  const c = obj(body.contact), prod = obj(body.product);
  const oferta = obj(prod.offer), ofertaTopo = obj(body.offer);
  const ofertaNome = txt(oferta.name) || txt(ofertaTopo.name) || txt(body.offer_name);
  const ddd = txt(c.phone_local_code), num = txt(c.phone_number);
  // número sem DDD (até 9 dígitos) + DDD separado → junta; senão usa como veio
  const telefone = ddd && num && num.replace(/\D/g, "").length <= 9 ? ddd + num : num;
  return {
    email: txt(c.email) || txt(body.email),
    nome: txt(c.name) || txt(body.name),
    telefone,
    ingresso: ofertaNome,           // sem mapa de categorias, o nome da oferta vira o ingresso
    status: txt(body.status),
    produtoNome: txt(prod.name),
    ofertaNome,
    transacaoId: txt(body.id),
  };
}

// "R$ 1.234,56" | "1234,56" | "1234.56" | 1234.56 → 1234.56 (null se não for valor)
export function paraNumero(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : null;
  if (typeof v !== "string") return null;
  let s = v.replace(/[^\d.,-]/g, "");
  if (!/\d/.test(s) || s.includes("-")) return null;
  const ponto = s.lastIndexOf("."), virg = s.lastIndexOf(",");
  if (ponto >= 0 && virg >= 0) {
    // os dois aparecem: o que vem por último é o decimal
    s = ponto > virg ? s.replace(/,/g, "") : s.replace(/\./g, "").replace(",", ".");
  } else if (virg >= 0) {
    s = s.replace(",", ".");
  } else if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, ""); // "1.500" = mil e quinhentos
  }
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

// Valor pago na Guru: tenta os campos mais prováveis, em ordem, e devolve
// também QUAL caminho achou (vai no log do webhook pra conferência). Se o seu
// payload usa outro, informe em "Mapa de campos": { "valor_pago": "caminho.do.campo" }.
const CAMINHOS_VALOR_GURU = [
  "payment.total", "payment.gross", "payment.value", "payment.amount",
  "product.total_value", "total_value", "value", "amount", "total", "product.unit_value",
];
export function achaValorGuru(body: Record<string, unknown>): { valor: number | null; caminho: string } {
  for (const c of CAMINHOS_VALOR_GURU) {
    const n = paraNumero(path(body, c));
    if (n != null) return { valor: n, caminho: c };
  }
  return { valor: null, caminho: "" };
}

// Forma de pagamento da venda: aprovada = "Pago"; estorno = "Reembolsado";
// cancelada = "Cancelado"; boleto/aguardando e o que não for reconhecido ficam
// "Externo" (não dá pra afirmar que foi pago).
export function pagamentoGuru(statusRaw: string): string {
  if (/refund|estorn|reembols|charged?back|dispute/.test(statusRaw)) return "Reembolsado";
  if (/cancel/.test(statusRaw)) return "Cancelado";
  if (/pending|pendente|waiting|aguard|unpaid|billet|boleto|analys|analis/.test(statusRaw)) return "Externo";
  if (/approv|aprov|paid|pago|complet|confirm|success|captur/.test(statusRaw)) return "Pago";
  return "Externo";
}

export const GURU_CANCELADO = /refund|cancel|estorn|reembols|charged?back|dispute/;
export const GURU_PENDENTE = /pending|pendente|waiting|aguard|unpaid|billet|boleto|analys|analis/;
export const GURU_IGNORAR = /abandon|expir|checkout|started/;

// Mesmo nome? Compara sem acento/maiúscula/pontuação/espaço extra e ignora "de, da, do, das,
// dos, e" ("João da Silva" = "joao silva"). Nome diferente de verdade ("Vanessa Pires
// Ribeiro" x "Vanessa Gabriele Garcia Silva") dá falso.
export function mesmoNome(a: string, b: string): boolean {
  const n = (s: string) =>
    norm(s).replace(/[^a-z0-9 ]/g, " ").replace(/\b(de|da|do|das|dos|e)\b/g, " ").replace(/\s+/g, " ").trim();
  const x = n(a), y = n(b);
  return !!x && x === y;
}

// "atualizar_origem" (planilha → plataforma): decide quem muda. Casa por e-mail; se o mesmo e-mail é de mais de
// uma pessoa, só atualiza quem tem o mesmo NOME (sem isso fica de fora, pra não carimbar a pessoa errada).
// Linha sem e-mail ou sem origem é ignorada (nunca apaga uma origem que já existe).
export type PartOrigem = { id: string; email: string | null; nome: string | null; origem_lead: string | null };
export function planejarOrigem(parts: PartOrigem[], itens: { email?: unknown; nome?: unknown; origem?: unknown }[]) {
  const porEmail = new Map<string, PartOrigem[]>();
  for (const p of parts) {
    const e = String(p.email || "").trim().toLowerCase();
    if (!e) continue;
    const lista = porEmail.get(e) || [];
    lista.push(p);
    porEmail.set(e, lista);
  }
  const mudancas = new Map<string, string>();   // id do participante → origem nova
  let ignoradas = 0, naoEncontradas = 0, ambiguas = 0, jaCertas = 0;
  for (const it of itens) {
    const email = String(it?.email ?? "").trim().toLowerCase();
    const origem = String(it?.origem ?? "").trim().slice(0, 200);
    if (!email || !origem) { ignoradas++; continue; }
    let alvos = porEmail.get(email) || [];
    if (!alvos.length) { naoEncontradas++; continue; }
    if (alvos.length > 1) {
      alvos = alvos.filter((p) => mesmoNome(p.nome || "", String(it?.nome ?? "")));
      if (!alvos.length) { ambiguas++; continue; }
    }
    for (const p of alvos) {
      if ((p.origem_lead || "") === origem) { jaCertas++; mudancas.delete(p.id); }
      else mudancas.set(p.id, origem);
    }
  }
  return { mudancas, ignoradas, naoEncontradas, ambiguas, jaCertas };
}

// Etapa do pipeline de Participantes por id, nome exato ou (se ninguém bater) nome
// que contém o texto — sem diferenciar maiúscula/acento. Devolve null se não achar.
export type EtapaPart = { id: string; nome: string; situacao_alvo?: string | null };
export function acharEtapa(etapas: EtapaPart[], ref: string): EtapaPart | null {
  const alvo = norm(ref);
  if (!alvo) return null;
  return etapas.find((e) => e.id === ref.trim())
    || etapas.find((e) => norm(e.nome) === alvo)
    || etapas.find((e) => norm(e.nome).includes(alvo))
    || null;
}

// A Hubla manda um envelope próprio (webhooks v2): dados do comprador em
// event.invoice.payer / event.user, nome dividido em firstName+lastName, e
// o produto/oferta em event.product. Normaliza num objeto plano e injeta
// como mais um "escopo" pra acha() achar sem precisar de mapa manual.
function extrairHubla(body: Record<string, unknown>): Record<string, unknown> | null {
  const ev = body?.event as Record<string, unknown> | undefined;
  if (!ev || typeof ev !== "object") return null;
  const invoice = (ev.invoice || {}) as Record<string, unknown>;
  const payer = (invoice.payer || {}) as Record<string, unknown>;
  const user = (ev.user || {}) as Record<string, unknown>;
  const produto = (ev.product || {}) as Record<string, unknown>;
  const nome = [payer.firstName, payer.lastName].filter(Boolean).join(" ").trim()
    || [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
  return {
    email: payer.email || user.email || "",
    nome,
    telefone: payer.phone || user.phone || "",
    ingresso: produto.name || "",
    status: invoice.status || "",
    produtoId: produto.id || "",
  };
}

// Avisa as integrações de SAÍDA do evento (ex.: liberar o acesso na área de membros) quando entra gente nova por aqui,
// como a plataforma já faz ao cadastrar um participante na tela. Reaproveita a função "integracoes" (mesmos webhooks,
// conectores e histórico). Nunca derruba a entrada: qualquer falha só volta como resumo pra aparecer no histórico.
export async function avisarSaida(eventoId: string, gatilho: string, dados: Record<string, unknown>) {
  try {
    const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 12000);
    const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/integracoes`, {
      method: "POST", signal: ctrl.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${chave}`, apikey: chave },
      body: JSON.stringify({ evento_id: eventoId, gatilho, dados }),
    });
    clearTimeout(t);
    const j = await r.json().catch(() => ({})) as Record<string, unknown>;
    if (!r.ok) return { ok: false, status: r.status, erro: String(j.erro || j.message || "").slice(0, 200) };
    const entregas = (Array.isArray(j.entregas) ? j.entregas : []) as { ok?: boolean; status?: number; erro?: string }[];
    return {
      ok: true, disparadas: Number(j.disparadas) || 0,
      entregas: entregas.map((x) => ({ ok: !!x.ok, status: x.status ?? null, erro: x.erro ? String(x.erro).slice(0, 200) : undefined })),
    };
  } catch (e) {
    return { ok: false, erro: String((e as Error)?.message || e).slice(0, 200) };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ erro: "Envie POST." }, 405);

  try {
    const u = new URL(req.url);
    const eventoId = u.searchParams.get("evento_id") || "";
    const token = u.searchParams.get("token") || req.headers.get("x-webhook-token") || "";
    if (!eventoId || !token) return json({ erro: "Faltou evento_id ou token." }, 400);

    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const { data: intg } = await sb.from("integracoes").select("*")
      .eq("evento_id", eventoId).eq("token", token).eq("tipo", "entrada").eq("ativo", true).maybeSingle();
    if (!intg) return json({ erro: "Integração de entrada não encontrada ou inativa." }, 401);

    const body = await req.json().catch(() => ({})) as Record<string, unknown>;

    // ---- Modo "atualizar_origem": SÓ grava a Origem do lead de quem JÁ é participante do evento.
    // Não cria ninguém e não mexe em situação, categoria, etapa nem em nenhum outro campo.
    //   { "acao": "atualizar_origem", "itens": [ { "email": "...", "nome": "...", "origem": "..." } ] }
    if (body.acao === "atualizar_origem") {
      const itens = Array.isArray(body.itens) ? body.itens as Record<string, unknown>[] : [];
      if (!itens.length || itens.length > 1000) return json({ erro: "Envie de 1 a 1000 itens." }, 400);

      const parts: PartOrigem[] = [];
      for (let de = 0; ; de += 1000) {
        const { data, error } = await sb.from("participantes").select("id, email, nome, origem_lead")
          .eq("evento_id", eventoId).order("id").range(de, de + 999);
        if (error) {
          const falta = /origem_lead/.test(error.message);
          return json({ erro: falta ? "Rode a migração 0052_origem_do_lead.sql no SQL Editor." : error.message }, falta ? 400 : 500);
        }
        parts.push(...(data || []) as PartOrigem[]);
        if (!data || data.length < 1000) break;
      }

      const plano = planejarOrigem(parts, itens);
      const porOrigem = new Map<string, string[]>();
      for (const [id, origem] of plano.mudancas) porOrigem.set(origem, [...(porOrigem.get(origem) || []), id]);
      let atualizados = 0;
      for (const [origem, ids] of porOrigem) {
        for (let i = 0; i < ids.length; i += 100) {
          const lote = ids.slice(i, i + 100);
          const { error } = await sb.from("participantes").update({ origem_lead: origem }).eq("evento_id", eventoId).in("id", lote);
          if (error) return json({ erro: error.message, atualizados }, 500);
          atualizados += lote.length;
        }
      }
      const resumo = {
        acao: "origem_atualizada", recebidas: itens.length, atualizados, ja_estavam_certos: plano.jaCertas,
        nao_sao_participantes: plano.naoEncontradas, email_de_mais_de_uma_pessoa: plano.ambiguas, sem_email_ou_origem: plano.ignoradas,
      };
      // no histórico vai só o resumo (sem e-mails), e só quando algo mudou — a planilha chama de tempos em tempos
      if (atualizados > 0) {
        await sb.from("webhook_entregas").insert({
          integracao_id: intg.id, evento_id: eventoId, gatilho: "entrada", status: 200, ok: true, erro: null,
          payload: { recebido: { acao: "atualizar_origem", itens: itens.length }, resultado: resumo },
        }).then(() => {}, () => {});
      }
      return json({ ok: true, ...resumo });
    }

    const hubla = extrairHubla(body);
    if (hubla) body._hubla = hubla;
    const guru = extrairGuru(body, (intg.provedor as string) || "");
    if (guru) body._guru = guru;

    // registra a tentativa no log (sucesso ou falha) mesmo se der erro adiante
    const logar = (status: number, ok: boolean, erro?: string, resultado?: unknown) =>
      sb.from("webhook_entregas").insert({
        integracao_id: intg.id, evento_id: eventoId, gatilho: "entrada",
        status, ok, erro: erro || null, payload: { recebido: body, resultado },
      }).then(() => {}, () => {});

    const cfg = (intg.config || {}) as Record<string, unknown>;
    const mapa = (cfg.mapa || {}) as Record<string, string>;
    const val = (campo: string, chaves: string[]) =>
      (mapa[campo] ? String(path(body, mapa[campo]) ?? "") : "") || acha(body, chaves);

    const email = val("email", ["email", "e-mail", "buyer_email", "email_address", "mail"]).trim().toLowerCase();
    const nome = val("nome", ["nome", "name", "full_name", "buyer_name", "first_name"]).trim();
    if (!email && !nome) {
      await logar(422, false, "Payload sem nome nem e-mail.");
      return json({ erro: "Payload sem nome nem e-mail." }, 422);
    }

    const telefone = val("telefone", ["telefone", "phone", "celular", "whatsapp", "mobile", "phone_number"]).trim();
    const empresa = val("empresa", ["empresa", "company", "organization"]).trim();
    // Categoria: 1) mapa por ID de produto/oferta (Hubla), 2) mapa por NOME da
    // oferta (Guru, que não tem campo de categoria), 3) "Categoria padrão" da
    // Origem, 4) detecção genérica pelo payload (na Guru: o próprio nome da oferta).
    const categoriasPorProduto = (cfg.categorias_por_produto || {}) as Record<string, string>;
    const produtoId = String((hubla?.produtoId as string) || "").trim();
    const categoriasPorOferta = (cfg.categorias_por_oferta || {}) as Record<string, string>;
    const porOferta = guru
      ? categoriaPorNome(categoriasPorOferta, guru.ofertaNome as string) || categoriaPorNome(categoriasPorOferta, guru.produtoNome as string)
      : "";
    const ingresso = (produtoId && categoriasPorProduto[produtoId] ? categoriasPorProduto[produtoId] : "").trim()
      || porOferta
      || ((cfg.ingresso_padrao as string) || "").trim()
      || val("ingresso", ["ingresso", "ticket", "ticket_name", "ticket_type", "product", "produto", "plano", "categoria"]).trim();

    // Filtro opcional (Origem → "Só aceitar vendas do produto…"): a Guru manda TODAS as
    // vendas da conta pra mesma URL; só entra quem tem esse texto no produto/oferta.
    const filtroProduto = norm(cfg.filtro_produto);
    if (filtroProduto) {
      const textoProduto = norm([guru?.produtoNome, guru?.ofertaNome, hubla?.ingresso, ingresso].filter(Boolean).join(" "));
      if (!textoProduto.includes(filtroProduto)) {
        const r = { acao: "ignorado", motivo: `produto/oferta fora do filtro "${cfg.filtro_produto}"`, produto: guru?.produtoNome, oferta: guru?.ofertaNome };
        await logar(200, true, undefined, r);
        return json({ ok: true, ...r });
      }
    }
    const faturamento = val("faturamento", ["faturamento", "revenue", "revenue_band", "billing", "faturamento_mensal"]).trim();
    const tipoRaw = val("tipo", ["tipo", "participant_type", "tipo_participante"]).trim();
    // payment_status antes de status: "status" sozinho às vezes é um status
    // genérico do registro (ex.: "ativo"), não o do pagamento.
    const statusRaw = val("status", ["payment_status", "status", "situacao", "state"]).trim().toLowerCase();
    const qtd = Number(val("quantidade", ["quantidade", "quantity", "ticket_quantity", "qty"])) || 1;

    // Guru: carrinho abandonado/expirado não é venda — não cria participante
    if (guru && GURU_IGNORAR.test(statusRaw)) {
      const r = { acao: "ignorado", motivo: `status "${statusRaw}" não é venda` };
      await logar(200, true, undefined, r);
      return json({ ok: true, ...r });
    }

    const statusMap = (cfg.status_map || {}) as Record<string, string>;
    let situacao = statusMap[statusRaw] || "";
    // Guru: estorno/cancelamento vence a "Situação padrão" (senão um reembolso
    // viraria Confirmado) e boleto/aguardando fica Pendente
    if (!situacao && guru) {
      if (GURU_CANCELADO.test(statusRaw)) situacao = "Desativado";
      else if (GURU_PENDENTE.test(statusRaw)) situacao = "Pendente";
    }
    if (!situacao) situacao = (cfg.situacao_padrao as string) || "";
    if (!situacao) {
      // Sem "Situação padrão" configurada na Origem, entra sempre como
      // Pré-inscrito (mesmo pago/aprovado) — a equipe confirma manualmente
      // depois. Só cancelamento/estorno já cai como Desativado direto.
      if (/refund|cancel|estorn|reembols|charged?back/.test(statusRaw)) situacao = "Desativado";
      else if (/pending|pendente|waiting|aguard|unpaid/.test(statusRaw)) situacao = "Pendente";
      else situacao = "Pré-inscrito";
    }

    // Pagamento e valor pago. Guru: "Pago" quando aprovada + valor da venda (ver
    // achaValorGuru). Qualquer origem pode informar o caminho do valor no "Mapa de
    // campos" ({ "valor_pago": "..." }). O valor só é gravado quando a venda está Paga.
    const pagamento = guru ? pagamentoGuru(statusRaw) : "Externo";
    const valorInfo = mapa.valor_pago
      ? { valor: paraNumero(path(body, mapa.valor_pago)), caminho: mapa.valor_pago }
      : guru ? achaValorGuru(body) : { valor: null, caminho: "" };
    const valorPago = pagamento === "Pago" || (!guru && mapa.valor_pago) ? valorInfo.valor : null;

    // Etapas do pipeline do evento (a 1ª é onde entra quem chega sem etapa definida)
    let etapasEv: EtapaPart[] = [];
    {
      let q = await sb.from("etapas_participante").select("id, nome, situacao_alvo")
        .eq("evento_id", eventoId).order("ordem");
      if (q.error) q = await sb.from("etapas_participante").select("id, nome").eq("evento_id", eventoId).order("ordem");
      etapasEv = (q.data || []) as EtapaPart[];
    }

    // Mover para uma etapa: o corpo manda "etapa" (nome ou id; ou o caminho em
    // mapa.etapa) ou a origem fixa uma "etapa_destino" na configuração.
    // Com etapa definida o webhook vira um "mover": quem já existe só troca de
    // etapa (não reescreve situação/categoria); quem não existe é criado já nela.
    const etapaDoCorpo = val("etapa", ["etapa", "etapa_destino", "stage", "pipeline_stage"]).trim();
    const etapaDaOrigem = String(cfg.etapa_destino || "").trim();
    let etapaDestino = etapaDoCorpo ? acharEtapa(etapasEv, etapaDoCorpo) : null;
    let etapaIgnorada = "";
    if (etapaDoCorpo && !etapaDestino) {
      // um campo "etapa" solto no corpo que não bate com nenhuma etapa do evento não
      // pode derrubar integrações antigas: segue como antes e registra no log
      etapaIgnorada = etapaDoCorpo;
    }
    if (!etapaDestino && etapaDaOrigem) {
      etapaDestino = acharEtapa(etapasEv, etapaDaOrigem);
      if (!etapaDestino) {
        // etapa configurada de propósito na origem e não encontrada (apagada/renomeada): avisa
        const msg = `Etapa "${etapaDaOrigem}" (configurada na origem) não existe neste evento. Etapas: ${etapasEv.map((e) => e.nome).join(", ") || "(nenhuma)"}.`;
        await logar(422, false, msg);
        return json({ erro: msg }, 422);
      }
    }
    // a etapa pode definir a situação do participante que entra nela (situação-alvo)
    const sitDaEtapa = etapaDestino?.situacao_alvo || "";
    const situacaoNova = sitDaEtapa || situacao;

    const reg: Record<string, unknown> = {
      evento_id: eventoId, nome: nome || email, tipo: tipoRaw || "Convidado", pagamento,
      situacao: situacaoNova, quantidade: qtd,
    };
    if (valorPago != null) reg.valor_pago = valorPago;
    // origem do lead: o que a integração mandou (ou o caminho em mapa.origem); sem nada, o nome da integração
    const origemLead = ((mapa.origem ? String(path(body, mapa.origem) ?? "") : "").trim() || acharOrigem(body) || String(intg.nome || "")).slice(0, 200);
    if (origemLead) reg.origem_lead = origemLead;
    if (email) reg.email = email;
    if (telefone) reg.telefone = telefone;
    if (empresa) reg.empresa = empresa;
    if (ingresso) reg.ingresso = ingresso;
    if (faturamento) reg.faturamento = faturamento;

    const etapaInicial = etapaDestino?.id || etapasEv[0]?.id;
    if (etapaInicial) reg.etapa_id = etapaInicial;

    // Quem já existe: mesmo e-mail E mesmo nome. E-mail igual com NOME DIFERENTE é outra
    // pessoa (ex.: alguém comprou com o e-mail de outra) → entra como participante novo.
    // Sem nome no payload, ou no modo "mover de etapa" (o n8n costuma mandar só o e-mail),
    // vale só o e-mail, como sempre.
    let existente: { id: string; etapa_id: string | null } | null = null;
    let emailJaExistiaComOutroNome = false;
    if (email) {
      const { data } = await sb.from("participantes").select("id, etapa_id, nome").eq("evento_id", eventoId).ilike("email", email).limit(20);
      const mesmos = (data || []) as { id: string; etapa_id: string | null; nome: string }[];
      const comparaNome = !etapaDestino && !!nome;
      existente = comparaNome ? (mesmos.find((p) => mesmoNome(p.nome, nome)) || null) : (mesmos[0] || null);
      emailJaExistiaComOutroNome = comparaNome && mesmos.length > 0 && !existente;
    }

    // Guru: estorno/cancelamento de quem nunca entrou na plataforma não cria ninguém
    if (guru && situacao === "Desativado" && !existente) {
      const r = { acao: "ignorado", motivo: `status "${statusRaw}" de alguém que não está na lista` };
      await logar(200, true, undefined, r);
      return json({ ok: true, ...r });
    }

    let resultado;
    if (existente) {
      // atualização: situação + contatos que vieram no payload
      const patch: Record<string, unknown> = {};
      if (!etapaDestino) {
        patch.situacao = situacao;
      } else {
        // modo "mover": não mexe na situação/categoria atuais, só aplica o que a etapa
        // define (situação-alvo) ou um status enviado de propósito no corpo
        if (sitDaEtapa) patch.situacao = sitDaEtapa;
        else if (statusRaw && statusMap[statusRaw]) patch.situacao = statusMap[statusRaw];
        if (existente.etapa_id !== etapaDestino.id) patch.etapa_id = etapaDestino.id;
      }
      if (telefone) patch.telefone = telefone;
      if (empresa) patch.empresa = empresa;
      if (ingresso && !etapaDestino) patch.ingresso = ingresso;
      if (faturamento) patch.faturamento = faturamento;
      // Guru: a venda manda no pagamento (aprovada → Pago; estorno → Reembolsado…)
      if (guru) patch.pagamento = pagamento;
      if (valorPago != null) patch.valor_pago = valorPago;
      const salvarPatch = () => Object.keys(patch).length
        ? sb.from("participantes").update(patch).eq("id", existente!.id).select("id, codigo").single()
        : sb.from("participantes").select("id, codigo").eq("id", existente!.id).single();
      let r = await salvarPatch();
      if (r.error && /valor_pago/.test(r.error.message)) {
        // migração 0042 ainda não rodou: salva o resto sem o valor
        delete patch.valor_pago;
        r = await salvarPatch();
      }
      if (r.error) { await logar(500, false, r.error.message); return json({ erro: r.error.message }, 500); }
      resultado = {
        acao: "atualizado", ...r.data, ingresso: etapaDestino ? undefined : (ingresso || null),
        situacao: (patch.situacao as string) ?? (etapaDestino ? undefined : situacao),
        etapa: etapaDestino?.nome, movido: etapaDestino ? "etapa_id" in patch : undefined, etapa_ignorada: etapaIgnorada || undefined,
        pagamento: guru ? pagamento : undefined, valor_pago: patch.valor_pago ?? null, valor_origem: valorInfo.caminho || null,
      };
    } else {
      // "Tipo padrão" da origem (ex.: "Aplicação") separa quem chega por aqui de
      // quem veio por convite de anfitrião (esses continuam "Convidado"). Se o
      // tipo ainda não existe no evento, é criado — assim aparece nos filtros,
      // no cadastro e na Visão por tipo. Só vale pra quem NÃO mandou tipo no payload.
      const tipoPadrao = ((cfg.tipo_padrao as string) || "").trim();
      if (!tipoRaw && tipoPadrao) {
        const { data: gs } = await sb.from("grupos").select("nome").eq("evento_id", eventoId);
        const achado = (gs || []).find((g) => norm(g.nome) === norm(tipoPadrao));
        if (!achado) await sb.from("grupos").insert({ evento_id: eventoId, nome: tipoPadrao });
        reg.tipo = achado?.nome || tipoPadrao;
      }
      let r = await sb.from("participantes").insert(reg).select("id, codigo").single();
      if (r.error && /valor_pago/.test(r.error.message)) {
        // migração 0042 ainda não rodou: cria sem o valor (não perde a venda)
        delete reg.valor_pago;
        r = await sb.from("participantes").insert(reg).select("id, codigo").single();
      }
      if (r.error && /origem_lead/.test(r.error.message)) {
        // migração 0052 ainda não rodou: cria sem a origem (não perde a inscrição)
        delete reg.origem_lead;
        r = await sb.from("participantes").insert(reg).select("id, codigo").single();
      }
      if (r.error) { await logar(500, false, r.error.message); return json({ erro: r.error.message }, 500); }
      // quem acabou de entrar vai pras integrações de saída (gatilho "Participante criado")
      const saida = await avisarSaida(eventoId, "participante.criado", {
        participante_id: r.data.id,
        participante: {
          nome: reg.nome, email: reg.email ?? null, telefone: reg.telefone ?? null, empresa: reg.empresa ?? null,
          ingresso: reg.ingresso ?? null, situacao: situacaoNova, codigo: r.data.codigo,
        },
      });
      resultado = { acao: "criado", saida, ...r.data, tipo: reg.tipo, ingresso: ingresso || null, situacao: situacaoNova, etapa: etapaDestino?.nome, etapa_ignorada: etapaIgnorada || undefined, email_ja_existia_com_outro_nome: emailJaExistiaComOutroNome || undefined, pagamento, valor_pago: reg.valor_pago ?? null, valor_origem: valorInfo.caminho || null };
    }

    await logar(200, true, undefined, resultado);
    return json({ ok: true, ...resultado });
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    try {
      const u = new URL(req.url);
      const eventoId = u.searchParams.get("evento_id") || null;
      const token = u.searchParams.get("token") || req.headers.get("x-webhook-token") || "";
      if (eventoId && token) {
        const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
        const { data: intg } = await sb.from("integracoes").select("id")
          .eq("evento_id", eventoId).eq("token", token).eq("tipo", "entrada").maybeSingle();
        if (intg) {
          await sb.from("webhook_entregas").insert({
            integracao_id: intg.id, evento_id: eventoId, gatilho: "entrada",
            status: 500, ok: false, erro: msg,
          });
        }
      }
    } catch { /* log é best-effort */ }
    return json({ erro: msg }, 500);
  }
});
