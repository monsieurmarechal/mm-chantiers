// Edge Function : rapports de journée dictés, transcrits et résumés par Leexi.
// Corps : { action: "send", id }  envoie l'audio d'un rapport à Leexi
//         { action: "check" }     récupère les textes prêts et efface l'audio des rapports validés
// Secrets : LEEXI_KEY_ID, LEEXI_KEY_SECRET, LEEXI_USER_EMAIL (utilisateur Leexi sous licence).
import { createClient } from "npm:@supabase/supabase-js@2";

function serviceKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  try { const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}"); return k.default ?? Object.values(k)[0]; } catch { return ""; }
}
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

// Leexi refuse les fractions de seconde : 2026-12-31T15:26:50+00:00
const isoSec = (d: string) => new Date(d).toISOString().replace(/\.\d+Z$/, "+00:00");

const BUCKET = "voice-reports";
const LEEXI = "https://public-api.leexi.ai/v1";

async function leexi(path: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
  const id = (Deno.env.get("LEEXI_KEY_ID") ?? "").trim(), secret = (Deno.env.get("LEEXI_KEY_SECRET") ?? "").trim();
  if (!id || !secret) throw new Error("Clé Leexi absente : ajoutez LEEXI_KEY_ID et LEEXI_KEY_SECRET dans les secrets Supabase");
  const r = await fetch(LEEXI + path, {
    method: init.method ?? "GET",
    headers: { Authorization: `Basic ${btoa(`${id}:${secret}`)}`, Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const txt = await r.text();
  if (!r.ok) {
    console.error("Leexi", path.split("?")[0], r.status, txt.slice(0, 500));
    const why: Record<number, string> = {
      401: "clé refusée", 402: "abonnement sans accès API", 403: "permission manquante sur la clé (read_users, read_calls, write_calls)", 429: "trop de demandes, réessayez dans une minute",
    };
    let detail = ""; try { detail = String(JSON.parse(txt).message ?? "").slice(0, 200); } catch { /* pas de détail */ }
    throw new Error(`Leexi : ${why[r.status] ?? `erreur ${r.status}${detail ? ` (${detail})` : ""}`}`);
  }
  try { return JSON.parse(txt); } catch { return {}; }
}

async function leexiUser(): Promise<string> {
  const mail = (Deno.env.get("LEEXI_USER_EMAIL") ?? "").trim().toLowerCase();
  if (!mail) throw new Error("Ajoutez LEEXI_USER_EMAIL dans les secrets Supabase");
  for (let page = 1; page <= 5; page++) {
    const users = (await leexi(`/users?page=${page}&items=100`)).data ?? [];
    const u = users.find((x: any) => String(x.email ?? "").toLowerCase() === mail);
    if (u) return u.uuid;
    if (users.length < 100) break;
  }
  throw new Error("Aucun utilisateur Leexi ne correspond à LEEXI_USER_EMAIL");
}

async function sendOne(admin: any, r: any) {
  const { data: file, error } = await admin.storage.from(BUCKET).download(r.audio_path);
  if (error || !file) throw new Error("Enregistrement audio introuvable");
  const user_uuid = await leexiUser();
  const extension = "." + r.audio_path.split(".").pop();
  const p = (await leexi("/calls/presign_recording_url", { method: "POST", body: { extension } })).data ?? {};
  if (!p.url) throw new Error("Leexi : adresse d'envoi absente");
  const put = await fetch(p.url, { method: "PUT", headers: p.headers ?? {}, body: await file.arrayBuffer() });
  if (!put.ok) { console.error("Envoi audio", put.status, (await put.text()).slice(0, 300)); throw new Error(`Leexi : envoi de l'audio refusé (${put.status})`); }
  const recording_s3_key = p.recording_s3_key ?? p.s3_key ?? p.key ?? decodeURIComponent(new URL(p.url).pathname.slice(1));
  await leexi("/calls", { method: "POST", body: {
    recording_s3_key, user_uuid, external_id: r.id, direction: "outbound", performed_at: isoSec(r.created_at), locale: "fr-FR",
    title: `Rapport de journée ${r.work_date} - ${r.missions?.title ?? `chantier ${r.mission_id}`}`.slice(0, 200),
    description: `Rapport vocal MM Chantiers ${r.id}`, tags: ["rapport-journee"],
  } });
}

// Retrouve nos appels uniquement par leur identifiant ; les autres réunions sont ignorées et jamais renvoyées.
const isOurs = (c: any, id: string) => [c.source_id, c.external_id].some((x) => String(x ?? "") === id) || String(c.description ?? "").includes(id);

function summaryOf(c: any): string {
  const ps = (c.prompts ?? []) as any[];
  const p = ps.find((x) => x.category === "summary") ?? ps.find((x) => /summary|résumé|compte/i.test(x.title ?? ""));
  return (p?.completions ?? []).map((x: any) => typeof x === "string" ? x : x?.text ?? x?.content ?? "").filter(Boolean).join("\n\n").trim();
}
function transcriptOf(c: any): string {
  // Leexi attribue la voix au titulaire de la licence : on retire « Nom (00:02 - 00:30) », l'auteur réel est dans l'application
  if (typeof c.simple_transcript === "string") return c.simple_transcript.replace(/^[^\n()]{0,80}\(\d{1,2}(?::\d{2}){1,2} - \d{1,2}(?::\d{2}){1,2}\)[ \t]*:?\s*/gm, "").trim();
  if (!Array.isArray(c.transcript)) return "";
  return c.transcript.map((s: any) => (s.items ?? []).map((i: any) => i.content ?? i.text ?? i.word ?? "").join(" ").replace(/\s+([.,])/g, "$1")).join("\n").trim();
}

async function fetchReady(admin: any, rows: any[]) {
  const from = new Date(Math.min(...rows.map((r) => +new Date(r.sent_at))) - 3600_000).toISOString().replace(/\.\d+Z$/, ".000Z");
  const found = new Map<string, string>();
  for (let page = 1; page <= 5 && found.size < rows.length; page++) {
    const calls = (await leexi(`/calls?items=100&page=${page}&order=${encodeURIComponent("created_at desc")}&from=${encodeURIComponent(from)}`)).data ?? [];
    for (const r of rows) { const c = calls.find((x: any) => isOurs(x, r.id)); if (c) found.set(r.id, c.uuid); }
    if (calls.length < 100) break;
  }
  let ready = 0;
  for (const r of rows) {
    const uuid = r.leexi_uuid ?? found.get(r.id);
    const age = Date.now() - +new Date(r.sent_at);
    if (uuid) {
      const c = (await leexi(`/calls/${uuid}`)).data ?? {};
      const summary = summaryOf(c), transcript = transcriptOf(c);
      // Dictée courte : le texte suffit. Dictée longue : on attend le résumé 8 minutes au plus
      if (summary || (transcript && ((r.duration_s ?? 0) < 180 || age > 8 * 60_000))) {
        if (!summary) console.info("Sans résumé", JSON.stringify((c.prompts ?? []).map((x: any) => [x.category, x.completions?.length ?? 0])));
        await admin.from("voice_reports").update({ leexi_uuid: uuid, summary, transcript, status: "a_relire", error: null }).eq("id", r.id).eq("status", "en_cours");
        ready++;
        continue;
      }
      if (!r.leexi_uuid) await admin.from("voice_reports").update({ leexi_uuid: uuid }).eq("id", r.id);
    }
    if (age > 2 * 3600_000) {
      await admin.from("voice_reports").update({ status: "a_envoyer", error: "Leexi n'a pas rendu de texte après 2 heures" }).eq("id", r.id).eq("status", "en_cours");
    }
  }
  return ready;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey(), { auth: { persistSession: false } });
    const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
    const { data: caller } = await admin.auth.getUser(jwt);
    if (!caller?.user) return json({ error: "Non authentifié" }, 401);
    const uid = caller.user.id;
    const { data: who } = await admin.from("profiles").select("role, active").eq("id", uid).single();
    if (!who || who.active === false) return json({ error: "Accès refusé" }, 403);
    const staff = ["admin", "rh"].includes(who.role);
    const body = await req.json();

    if (body.action === "send") {
      const { data: r } = await admin.from("voice_reports").select("*, missions(title)").eq("id", String(body.id)).maybeSingle();
      if (!r || (!staff && r.user_id !== uid)) return json({ error: "Rapport introuvable" }, 404);
      // Réservation : un double clic n'envoie pas l'audio deux fois
      const { data: got } = await admin.from("voice_reports").update({ status: "en_cours", sent_at: new Date().toISOString(), error: null })
        .eq("id", r.id).eq("status", "a_envoyer").select("id");
      if (!got?.length) return json({ ok: true, already: true });
      try { await sendOne(admin, r); return json({ ok: true }); }
      catch (e) {
        const msg = String((e as Error).message ?? e);
        await admin.from("voice_reports").update({ status: "a_envoyer", error: msg }).eq("id", r.id);
        return json({ error: msg }, 502);
      }
    }

    if (body.action === "check") {
      const mine = (x: any) => staff ? x : x.eq("user_id", uid);
      const { data: done } = await mine(admin.from("voice_reports").select("id, audio_path").eq("status", "valide").not("audio_path", "is", null)).limit(20);
      for (const d of done ?? []) {
        const { error } = await admin.storage.from(BUCKET).remove([d.audio_path]);
        if (!error) await admin.from("voice_reports").update({ audio_path: null }).eq("id", d.id);
      }
      const { data: rows } = await mine(admin.from("voice_reports").select("id, sent_at, leexi_uuid, duration_s").eq("status", "en_cours")).order("sent_at").limit(10);
      return json({ ok: true, ready: rows?.length ? await fetchReady(admin, rows) : 0 });
    }
    return json({ error: "Action inconnue" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
