// =============================================================================
// Edge Function: integracoes
// Recebe um gatilho do admin ({evento_id, gatilho, dados}) e dispara para todas
// as integrações ativas do evento que assinam esse gatilho:
//   - webhook_saida: POST JSON na url (assinado com HMAC se houver segredo)
//   - conector: formata e envia para a plataforma (ActiveCampaign, Z-API, Cademí...)
// Cada tentativa é registrada em webhook_entregas.
//
// Também atende {evento_id, integracao_id, teste:true} para enviar um payload
// de exemplo de uma integração específica.
//
// Deploy:  supabase functions deploy integracoes
// (usa SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY / SUPABASE_ANON_KEY, já
//  presentes no ambiente da função — nenhum secret extra é obrigatório.)
// =============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.117.2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function hmac(segredo: string, corpo: string) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(segredo),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(corpo));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const GET = (o: Record<string, unknown>, ...ks: string[]) => {
  for (const k of ks) if (o?.[k] != null && o[k] !== "") return String(o[k]);
  return "";
};

// Monta a requisição HTTP para uma integração. Retorna null se não dá p/ enviar.
function montar(intg: Record<string, unknown>, gatilho: string, dados: Record<string, unknown>) {
  const cfg = (intg.config || {}) as Record<string, string>;
  const prov = String(intg.provedor || "generico");
  const corpoPadrao = { gatilho, evento_id: intg.evento_id, dados, enviado_em: new Date().toISOString() };

  if (intg.tipo === "conector" && prov === "zapi") {
    const inst = cfg.instancia, tok = cfg.token;
    if (!inst || !tok) return null;
    const p = dados.participante as Record<string, string> | undefined;
    const fone = (cfg.telefone_destino || p?.telefone || "").replace(/\D/g, "");
    if (!fone) return null;
    const msg = (cfg.mensagem || "Novo evento em {evento}: {nome} ({gatilho}).")
      .replaceAll("{evento}", GET(dados, "evento_nome"))
      .replaceAll("{nome}", p?.nome || "")
      .replaceAll("{gatilho}", gatilho);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (cfg.client_token) headers["Client-Token"] = cfg.client_token;
    return {
      url: `https://api.z-api.io/instances/${inst}/token/${tok}/send-text`,
      init: { method: "POST", headers, body: JSON.stringify({ phone: fone, message: msg }) },
    };
  }

  // webhook_saida / conector genérico → POST JSON na url
  if (!intg.url) return null;
  return { url: String(intg.url), init: { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corpoPadrao) } };
}

// Cademí (área de membros) pela API v3: cria o aluno (ou acha quem já existe pelo e-mail) e o matricula na entrega,
// que é o que libera o acesso. Precisa de uma credencial de API com as permissões users.create, users.read e
// enrollments.create. As chaves de idempotência são fixas por pessoa: reenviar a mesma pessoa não duplica nada.
const CADEMI_API = "https://api.cademi.com.br/api/v3";
const chaveSegura = (s: string) => s.replace(/[^A-Za-z0-9.:-]/g, "-").slice(0, 120);

async function entregarCademi(cfg: Record<string, string>, dados: Record<string, unknown>) {
  const p = dados.participante as Record<string, string> | undefined;
  const email = String(p?.email || "").trim();
  const bruto = String(cfg.delivery_id || "").trim().replace(/^#/, "");
  const entrega = /^\d+$/.test(bruto) ? "dlv_" + bruto : bruto;
  if (!cfg.api_key || !entrega || !email) {
    return { ok: false, erro: "Faltou algo para enviar à Cademí: chave de API, ID da entrega ou o e-mail da pessoa." };
  }
  const quem = chaveSegura(String(dados.participante_id || email));
  const enviarAcesso = !/^(n|não|nao|no|false|0)/i.test(String(cfg.enviar_acesso || "").trim());

  // deno-lint-ignore no-explicit-any
  const chamar = async (metodo: string, caminho: string, corpo?: unknown, chave?: string): Promise<{ ok: boolean; status: number; j: any }> => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const headers: Record<string, string> = { Authorization: `Bearer ${cfg.api_key}`, Accept: "application/json" };
      if (corpo !== undefined) headers["Content-Type"] = "application/json";
      if (chave) headers["Idempotency-Key"] = chave;
      const r = await fetch(CADEMI_API + caminho, {
        method: metodo, headers, signal: ctrl.signal,
        body: corpo !== undefined ? JSON.stringify(corpo) : undefined,
      });
      const j = await r.json().catch(() => ({}));
      return { ok: r.ok, status: r.status, j };
    } finally { clearTimeout(t); }
  };
  // deno-lint-ignore no-explicit-any
  const motivo = (r: { status: number; j: any }) =>
    `${r.status} ${r.j?.error?.code || ""} ${r.j?.error?.message || ""}`.trim().slice(0, 400);

  const fone = String(p?.telefone || "").trim();
  const corpoUsuario = { name: p?.nome || email, email, send_credentials: enviarAcesso };

  let u = await chamar("POST", "/users", fone ? { ...corpoUsuario, phone: fone } : corpoUsuario, chaveSegura("we-u-" + quem));
  // telefone num formato que a Cademí não aceita não pode impedir o acesso: tenta de novo sem ele
  if (u.status === 422 && fone) u = await chamar("POST", "/users", corpoUsuario, chaveSegura("we-u-sf-" + quem));

  let usuarioId = u.ok ? String(u.j?.data?.id || "") : "";
  const criado = u.ok;
  if (!u.ok) {
    if (u.status !== 409 || u.j?.error?.code !== "already_exists") {
      return { ok: false, status: u.status, erro: "A Cademí recusou criar o aluno: " + motivo(u) };
    }
    // já existe: acha pelo e-mail (a busca por texto também casa nomes, então confere o e-mail exato)
    const b = await chamar("GET", `/users?q=${encodeURIComponent(email)}&limit=20`);
    if (!b.ok) return { ok: false, status: b.status, erro: "O aluno já existe, mas não consegui localizá-lo: " + motivo(b) };
    // deno-lint-ignore no-explicit-any
    const achado = ((b.j?.data || []) as any[]).find((x) => String(x?.email || "").toLowerCase() === email.toLowerCase());
    if (!achado) return { ok: false, status: 404, erro: "A Cademí diz que o aluno já existe, mas ele não apareceu na busca pelo e-mail (pode estar na lixeira)." };
    usuarioId = String(achado.id);
  }
  if (!usuarioId) return { ok: false, status: u.status, erro: "A Cademí não devolveu o ID do aluno criado." };

  const m = await chamar("POST", `/users/${usuarioId}/enrollments`, { delivery_id: entrega }, chaveSegura(`we-m-${quem}-${entrega}`));
  if (!m.ok) {
    return { ok: false, status: m.status, erro: `Aluno ${criado ? "criado" : "encontrado"} (${usuarioId}), mas a matrícula na entrega falhou: ` + motivo(m) };
  }
  return {
    ok: true, status: m.status,
    erro: `Aluno ${criado ? "criado" : "já existia"} (${usuarioId}) e matriculado na entrega ${entrega}` +
      (m.status === 200 ? " (já tinha matrícula; foi reativada)." : "."),
  };
}

// ActiveCampaign precisa de 2 chamadas (sincronizar o contato, depois
// inscrever numa lista) pra disparar automações que começam em "inscrito
// na lista X" — é o gatilho mais comum lá. Por isso tem lógica própria,
// fora do padrão de 1 request do montar()/fetch genérico.
async function entregarActiveCampaign(cfg: Record<string, string>, dados: Record<string, unknown>) {
  const base = (cfg.base_url || "").replace(/\/+$/, "");
  const p = dados.participante as Record<string, string> | undefined;
  if (!base || !cfg.api_key || !p?.email) return { ok: false, erro: "Configuração incompleta." };
  const headers = { "Api-Token": cfg.api_key, "Content-Type": "application/json" };

  const syncRes = await fetch(`${base}/api/3/contact/sync`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      contact: {
        email: p.email,
        firstName: (p.nome || "").split(" ")[0],
        lastName: (p.nome || "").split(" ").slice(1).join(" "),
        phone: p.telefone || "",
      },
    }),
  });
  const syncBody = await syncRes.json().catch(() => ({}));
  if (!syncRes.ok) return { ok: false, status: syncRes.status, erro: JSON.stringify(syncBody).slice(0, 500) };

  const contactId = syncBody?.contact?.id;
  if (cfg.lista_id && contactId) {
    const listRes = await fetch(`${base}/api/3/contactLists`, {
      method: "POST",
      headers,
      body: JSON.stringify({ contactList: { list: Number(cfg.lista_id), contact: Number(contactId), status: 1 } }),
    });
    if (!listRes.ok) {
      const listErr = await listRes.text().catch(() => "");
      return { ok: false, status: listRes.status, erro: listErr.slice(0, 500) };
    }
  }

  // Entra direto na automação por ID — não depende do gatilho configurado lá
  // (lista, tag, etc.). Mais confiável que só inscrever na lista, porque não
  // quebra se a automação usar outro tipo de disparo.
  if (cfg.automation_id && contactId) {
    const autoRes = await fetch(`${base}/api/3/contactAutomations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ contactAutomation: { contact: Number(contactId), automation: Number(cfg.automation_id) } }),
    });
    if (!autoRes.ok) {
      const autoErr = await autoRes.text().catch(() => "");
      return { ok: false, status: autoRes.status, erro: autoErr.slice(0, 500) };
    }
  }

  return { ok: true, status: syncRes.status };
}

async function entregar(sb: ReturnType<typeof createClient>, intg: Record<string, unknown>, gatilho: string, dados: Record<string, unknown>) {
  const reg: Record<string, unknown> = {
    integracao_id: intg.id, evento_id: intg.evento_id, gatilho, payload: dados,
  };
  try {
    if (intg.tipo === "conector" && String(intg.provedor) === "activecampaign") {
      const r = await entregarActiveCampaign((intg.config || {}) as Record<string, string>, dados);
      reg.ok = r.ok; reg.status = r.status; if (!r.ok) reg.erro = r.erro;
    } else if (intg.tipo === "conector" && String(intg.provedor) === "cademi") {
      // aqui "erro" também guarda o resumo quando dá certo (o histórico mostra como "Resposta do destino")
      const r = await entregarCademi((intg.config || {}) as Record<string, string>, dados);
      reg.ok = r.ok; reg.status = r.status; reg.erro = r.erro;
    } else {
      const m = montar(intg, gatilho, dados);
      if (!m) { reg.ok = false; reg.erro = "Configuração incompleta."; }
      else {
        const init = m.init as RequestInit & { headers: Record<string, string> };
        if (intg.segredo && init.body) init.headers["X-WeEvents-Signature"] = "sha256=" + await hmac(String(intg.segredo), String(init.body));
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10000);
        const r = await fetch(m.url, { ...init, signal: ctrl.signal });
        clearTimeout(t);
        reg.status = r.status;
        reg.ok = r.ok;
        if (!r.ok) reg.erro = (await r.text().catch(() => "")).slice(0, 500);
      }
    }
  } catch (e) {
    reg.ok = false;
    reg.erro = String((e as Error)?.message || e).slice(0, 500);
  }
  await sb.from("webhook_entregas").insert(reg);
  return reg;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ erro: "Método não suportado." }, 405);

  try {
    const { evento_id, gatilho, dados, integracao_id, teste } = await req.json();
    if (!evento_id) return json({ erro: "evento_id obrigatório." }, 400);

    // Autorização real: exige um usuário logado com acesso a este evento.
    // Reaproveita a RLS da tabela "eventos" (em vez de só checar a chave anon,
    // que é pública por design e não prova que quem chamou é da organização).
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!jwt) return json({ erro: "Não autorizado." }, 401);
    const supaUrl = Deno.env.get("SUPABASE_URL")!;
    const chaveServico = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    // Chamada de dentro do próprio servidor (ex.: a função webhook-in avisando que entrou gente nova): vem com a chave de
    // serviço do projeto, que só as funções dele têm — vale sem passar pelo acesso do usuário.
    let autorizado = !!chaveServico && jwt === chaveServico;
    if (!autorizado) {
      const asUser = createClient(supaUrl, Deno.env.get("SUPABASE_ANON_KEY")!, {
        global: { headers: { Authorization: `Bearer ${jwt}` } },
      });
      const { data: evVisivel } = await asUser.from("eventos").select("id").eq("id", evento_id).maybeSingle();
      autorizado = !!evVisivel;
    }
    if (!autorizado) return json({ erro: "Não autorizado." }, 401);

    const sb = createClient(supaUrl, chaveServico);

    const { data: ev } = await sb.from("eventos").select("nome").eq("id", evento_id).maybeSingle();
    const ctx = { ...(dados || {}), evento_nome: ev?.nome || "" };

    let q = sb.from("integracoes").select("*").eq("evento_id", evento_id).eq("ativo", true).neq("tipo", "entrada");
    if (integracao_id) q = q.eq("id", integracao_id);
    const { data: intgs, error } = await q;
    if (error) return json({ erro: error.message }, 500);

    const alvo = (intgs || []).filter((i) =>
      teste || integracao_id || !gatilho || !i.eventos?.length || i.eventos.includes(gatilho),
    );
    const g = teste ? "teste" : (gatilho || "manual");
    const res = await Promise.all(alvo.map((i) => entregar(sb, i, g, ctx)));
    sb.rpc("limpar_webhook_entregas").then(() => {}, () => {});

    return json({ disparadas: res.length, entregas: res.map((r) => ({ ok: r.ok, status: r.status, erro: r.erro })) });
  } catch (e) {
    return json({ erro: String((e as Error)?.message || e) }, 500);
  }
});
