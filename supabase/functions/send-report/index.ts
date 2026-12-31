// Edge Function : envoi par e-mail du rapport d'intervention d'une journée.
// Appelée automatiquement après la signature client, ou à la demande
// (bouton « Envoyer le rapport d'intervention ») par un membre de l'équipe, l'admin ou le RH.
// Corps : { report_id } ou { mission_id, work_date }, option { cc_client: true }.
import { createClient } from "npm:@supabase/supabase-js@2";

// Clé serveur : variable historique, ou nouvelle clé secrète (sb_secret_…) selon le projet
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

const fmtT = (v: string | null) =>
  v ? new Date(v).toLocaleTimeString("fr-BE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Brussels" }) : "-";
const hrs = (a: string | null, b: string | null) =>
  a && b ? ((new Date(b).getTime() - new Date(a).getTime()) / 3600000).toFixed(2) : "-";
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

function toBase64(buf: ArrayBuffer) {
  // Encodage par blocs de 32 Ko (rapide, compatible limite CPU des Edge Functions)
  const b = new Uint8Array(buf); const parts: string[] = [];
  for (let i = 0; i < b.length; i += 0x8000) parts.push(String.fromCharCode(...b.subarray(i, i + 0x8000)));
  return btoa(parts.join(""));
}

// ---------------------------------------------------------------------
// Envoi d'e-mail : Gmail (SMTP, mot de passe d'application) si configuré,
// sinon Resend. Secrets Supabase : GMAIL_USER, GMAIL_APP_PASSWORD
// (ou RESEND_API_KEY). Pièces jointes : { filename, content (base64) }.
// ---------------------------------------------------------------------
type Att = { filename: string; content: string };
const mimeOf = (f: string) => f.endsWith(".png") ? "image/png" : f.endsWith(".jpg") ? "image/jpeg"
  : f.endsWith(".zip") ? "application/zip" : f.endsWith(".pdf") ? "application/pdf" : "application/octet-stream";
async function sendMail(settings: any, m: { to: string[]; subject: string; html: string; attachments?: Att[] }) {
  const company = settings?.company_name || "Monsieur Maréchal";
  const gUser = Deno.env.get("GMAIL_USER"), gPass = (Deno.env.get("GMAIL_APP_PASSWORD") ?? "").replace(/\s+/g, "");
  if (gUser && gPass) {
    const { SMTPClient } = await import("https://deno.land/x/denomailer@1.6.0/mod.ts");
    const client = new SMTPClient({ connection: { hostname: "smtp.gmail.com", port: 465, tls: true, auth: { username: gUser, password: gPass } } });
    try {
      await client.send({
        from: `${company} <${gUser}>`, to: m.to, subject: m.subject,
        ...(settings?.reply_to && settings.reply_to !== gUser ? { replyTo: settings.reply_to } : {}),
        content: "Ce message contient du HTML : ouvrez-le dans une messagerie compatible.", html: m.html,
        attachments: (m.attachments ?? []).map((a) => ({ filename: a.filename, content: a.content, encoding: "base64" as const, contentType: mimeOf(a.filename) })),
      });
    } finally { await client.close(); }
    return { via: "gmail", from: gUser };
  }
  const key = Deno.env.get("RESEND_API_KEY");
  if (!key) throw new Error("Envoi d'e-mails non configuré : ajoutez GMAIL_USER et GMAIL_APP_PASSWORD dans les secrets Supabase");
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: settings?.mail_from || Deno.env.get("MAIL_FROM") || `${company} <onboarding@resend.dev>`,
      ...(settings?.reply_to ? { reply_to: settings.reply_to } : {}),
      to: m.to, subject: m.subject, html: m.html, attachments: m.attachments ?? [],
    }),
  });
  if (!r.ok) throw new Error(await r.text());
  return { via: "resend" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey(),
      { auth: { persistSession: false } });
    const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
    const { data: caller } = await admin.auth.getUser(jwt);
    if (!caller?.user) return json({ error: "Non authentifié" }, 401);

    const body = await req.json();

    // Ordre de mission (admin / RH) : envoi aux collaborateurs et destinataires choisis
    if (body.order) {
      const { data: who } = await admin.from("profiles").select("role, full_name, active").eq("id", caller.user.id).single();
      if (!who || who.active === false || !["admin", "rh"].includes(who.role)) return json({ error: "Accès refusé" }, 403);
      const o = body.order;
      const to = [...new Set((Array.isArray(o.to) ? o.to : []).map((x: string) => String(x).trim()).filter((x: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x)))].slice(0, 20);
      if (!to.length) return json({ error: "Aucun destinataire valide" }, 400);
      const { data: m } = await admin.from("missions").select("*, clients(name, phone, contact)").eq("id", Number(o.mission_id)).single();
      if (!m) return json({ error: "Chantier introuvable" }, 404);
      const { data: st } = await admin.from("settings").select("*").eq("id", 1).single();
      const [{ data: mem }, { data: mt }, { data: mf }, { data: mi }] = await Promise.all([
        admin.from("mission_members").select("user_id, profiles(full_name)").eq("mission_id", m.id),
        admin.from("mission_tools").select("qty, tools(name, location)").eq("mission_id", m.id),
        admin.from("mission_files").select("name").eq("mission_id", m.id),
        admin.from("mission_items").select("kind, label").eq("mission_id", m.id).order("sort").order("id"),
      ]);
      const list = (kind: string, title: string) => {
        const rows = (mi ?? []).filter((x: any) => x.kind === kind);
        return rows.length ? `<h3 style="margin:14px 0 4px">${title}</h3><p>${rows.map((x: any) => "☐ " + esc(x.label)).join("<br>")}</p>` : "";
      };
      const d = (x: string | null) => x ? new Date(x + "T12:00:00").toLocaleDateString("fr-BE") : "";
      const nl = (x: string | null) => esc(x ?? "").replace(/\n/g, "<br>");
      const team = (mem ?? []).map((x: any) => esc(x.profiles?.full_name ?? "") + (x.user_id === m.team_leader_id ? " <b>(chef d'équipe)</b>" : "")).join("<br>");
      const maps = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(m.address ?? "")}`;
      const html = `<div style="font-family:Arial,sans-serif;color:#222">
        <div style="background:#3D3836;color:#fff;padding:14px 18px"><b style="color:#95C11F;font-size:18px">MONSIEUR MARÉCHAL</b>
        <div>Ordre de mission n° ${m.id}</div></div>
        <h2 style="margin:14px 0 6px">${esc(m.title)}</h2>
        <table cellpadding="5" style="border-collapse:collapse;font-size:14px">
        <tr><td><b>Client</b></td><td>${esc(m.clients?.name ?? "-")}${m.clients?.phone ? " · " + esc(m.clients.phone) : ""}</td></tr>
        <tr><td><b>Adresse</b></td><td>${esc(m.address ?? "")} · <a href="${maps}">itinéraire</a></td></tr>
        <tr><td><b>Date</b></td><td>${d(m.scheduled_date)}${m.end_date && m.end_date !== m.scheduled_date ? " au " + d(m.end_date) : ""}${m.start_time ? " · présence " + String(m.start_time).slice(0, 5) : ""}</td></tr>
        <tr><td><b>Distance atelier</b></td><td>${m.distance_km != null ? `${m.distance_km} km · ~${m.duration_min ?? "?"} min` : "-"}</td></tr>
        <tr><td style="vertical-align:top"><b>Équipe</b></td><td>${team || "-"}</td></tr></table>
        <h3 style="margin:14px 0 4px">Travaux</h3><p>${nl(m.description) || "-"}</p>
        ${m.materials ? `<h3 style="margin:14px 0 4px">Matériel</h3><p>${nl(m.materials)}</p>` : ""}
        ${list("fourniture", "Fournitures")}${list("outillage", "Outillage et location")}
        ${(mt ?? []).length ? `<h3 style="margin:14px 0 4px">Outillage</h3><p>${(mt ?? []).map((t: any) => `${t.qty} × ${esc(t.tools?.name ?? "")}${t.tools?.location ? " (" + esc(t.tools.location) + ")" : ""}`).join("<br>")}</p>` : ""}
        ${(mf ?? []).length ? `<p><b>Documents joints dans l'application :</b> ${(mf ?? []).map((x: any) => esc(x.name)).join(", ")}</p>` : ""}
        <p style="color:#666;font-size:12px">Envoyé par ${esc(who.full_name ?? "")} depuis l'application Monsieur Maréchal.</p></div>`;
      const attachments = o.pdf?.content && String(o.pdf.content).length < 7_000_000
        ? [{ filename: String(o.pdf.filename || `ordre-de-mission-${m.id}.pdf`).replace(/[^\w.\-]/g, "_"), content: String(o.pdf.content) }] : [];
      try {
        const sent = await sendMail(st, { to, subject: `Ordre de mission n° ${m.id} - ${m.title}${m.scheduled_date ? " - " + d(m.scheduled_date) : ""}`, html, attachments });
        return json({ ok: true, to, ...sent });
      } catch (e) { return json({ error: String((e as Error).message ?? e) }, 502); }
    }

    // E-mail de test (Paramètres), réservé à l'administrateur
    if (body.test) {
      const { data: who } = await admin.from("profiles").select("role").eq("id", caller.user.id).single();
      if (who?.role !== "admin") return json({ error: "Accès refusé" }, 403);
      const { data: st } = await admin.from("settings").select("*").eq("id", 1).single();
      if (!st?.report_email) return json({ error: "Adresse e-mail de rapport non définie" }, 400);
      try {
        const sent = await sendMail(st, { to: [st.report_email], subject: "Test d'envoi : application Monsieur Maréchal",
          html: `<p>Ce message confirme que l'application peut envoyer des e-mails.</p><p>Envoyé le ${new Date().toLocaleString("fr-BE", { timeZone: "Europe/Brussels" })}.</p>` });
        return json({ ok: true, to: [st.report_email], ...sent });
      } catch (e) { return json({ error: String((e as Error).message ?? e) }, 502); }
    }
    let rep: any = null;
    if (body.report_id) {
      const { data } = await admin.from("day_reports").select("*").eq("id", body.report_id).single();
      rep = data;
      if (!rep) return json({ error: "Rapport introuvable" }, 404);
    }
    const missionId = rep?.mission_id ?? Number(body.mission_id);
    const workDate = rep?.work_date ?? String(body.work_date ?? "");
    if (!missionId || !/^\d{4}-\d{2}-\d{2}$/.test(workDate)) return json({ error: "Chantier ou date invalide" }, 400);
    if (!rep) {
      const { data } = await admin.from("day_reports").select("*").eq("mission_id", missionId).eq("work_date", workDate).maybeSingle();
      rep = data;
    }
    const { data: m } = await admin.from("missions").select("*, clients(name, email)").eq("id", missionId).single();
    if (!m) return json({ error: "Chantier introuvable" }, 404);

    // Droits : chef d'équipe, membre de l'équipe, admin ou RH
    const { data: me } = await admin.from("profiles").select("role, full_name, active").eq("id", caller.user.id).single();
    const staff = !!me && me.active !== false && ["admin", "rh"].includes(me.role);
    if (!staff && m.team_leader_id !== caller.user.id) {
      const { data: mem } = await admin.from("mission_members").select("user_id")
        .eq("mission_id", missionId).eq("user_id", caller.user.id).maybeSingle();
      if (!mem) return json({ error: "Accès refusé" }, 403);
    }

    const { data: entries } = await admin.from("time_entries").select("*, profiles!time_entries_user_id_fkey(full_name)")
      .eq("mission_id", missionId).eq("work_date", workDate).order("site_arrival");
    if (!rep && !(entries ?? []).length) return json({ error: "Aucun pointage pour cette journée" }, 400);
    const { data: settings } = await admin.from("settings").select("*").eq("id", 1).single();
    const { data: leader } = rep?.leader_id
      ? await admin.from("profiles").select("full_name").eq("id", rep.leader_id).single() : { data: null };
    const to = settings?.report_email;
    if (!to) return json({ error: "Adresse e-mail de rapport non définie dans Paramètres" }, 400);
    const recipients = [to];
    const clientMail = (m.clients?.email ?? "").trim();
    if (body.cc_client && clientMail && clientMail.toLowerCase() !== to.toLowerCase()) recipients.push(clientMail);

    const rows = (entries ?? []).map((e: any) => `<tr>
      <td>${esc(e.profiles?.full_name)}</td><td>${fmtT(e.workshop_arrival)}</td><td>${fmtT(e.site_arrival)}</td>
      <td>${fmtT(e.site_end)}</td><td>${hrs(e.site_arrival, e.site_end)}</td><td>${hrs(e.workshop_arrival, e.site_end)}</td></tr>
      ${e.note || e.technical_note || e.exclusion_note ? `<tr><td colspan="6" style="font-size:12px;color:#555">
        ${e.note ? `<b>Note :</b> ${esc(e.note)}<br>` : ""}${e.technical_note ? `<b>Remarque technique :</b> ${esc(e.technical_note)}<br>` : ""}
        ${e.exclusion_note ? `<b>Exclusion :</b> ${esc(e.exclusion_note)}` : ""}</td></tr>` : ""}`).join("");

    const html = `<div style="font-family:Arial,sans-serif;color:#222">
      <div style="background:#3D3836;color:#fff;padding:14px 18px"><b style="color:#95C11F;font-size:18px">MONSIEUR MARÉCHAL</b>
      <div>Rapport d'intervention du ${new Date(workDate).toLocaleDateString("fr-BE")}</div></div>
      <p><b>Chantier :</b> ${esc(m.title)} (#${m.id})<br><b>Client :</b> ${esc(m.clients?.name ?? "")}<br>
      <b>Adresse :</b> ${esc(m.address)}<br><b>Chef d'équipe :</b> ${esc(leader?.full_name ?? "")}<br>
      <b>Envoyé par :</b> ${esc(me?.full_name ?? "")}</p>
      <table cellpadding="6" style="border-collapse:collapse;font-size:13px" border="1">
      <tr style="background:#95C11F;color:#fff"><th>Collaborateur</th><th>Arrivée atelier</th><th>Arrivée chantier</th>
      <th>Fin chantier</th><th>H. chantier</th><th>H. totales</th></tr>${rows}</table>
      ${rep
        ? `<p><b>Accord client :</b> ${esc(rep.client_name)}, signé le ${new Date(rep.signed_at).toLocaleString("fr-BE", { timeZone: "Europe/Brussels" })}.<br>Signature en pièce jointe.</p>`
        : `<p style="color:#b45309"><b>Journée non signée par le client</b> à la date d'envoi.</p>`}</div>`;

    const attachments: any[] = [];
    const { data: sig } = rep ? await admin.storage.from("signatures").download(rep.signature_path) : { data: null };
    if (sig) attachments.push({ filename: "signature-client.png", content: toBase64(await sig.arrayBuffer()) });

    // Photos de réalisation de la journée (max 20, ~8 Mo au total)
    const { data: photos } = await admin.from("mission_photos").select("path, caption")
      .eq("mission_id", missionId).eq("work_date", workDate).order("created_at").limit(20);
    let total = 0, n = 0;
    for (const p of photos ?? []) {
      const { data: img } = await admin.storage.from("mission-photos").download(p.path);
      if (!img) continue;
      const buf = await img.arrayBuffer();
      if (total + buf.byteLength > 8_000_000) break;
      total += buf.byteLength; n++;
      const label = (p.caption ?? "").normalize("NFD").replace(/[^\w-]+/g, "_").slice(0, 40);
      attachments.push({ filename: `photo-${String(n).padStart(2, "0")}${label ? "-" + label : ""}.jpg`, content: toBase64(buf) });
    }
    const photoNote = (photos?.length ?? 0)
      ? `<p><b>Photos de réalisation :</b> ${n} jointe(s)${(photos?.length ?? 0) > n ? ` sur ${photos!.length} (les autres sont consultables dans l'application)` : ""}.</p>`
      : "";

    let sent;
    try {
      sent = await sendMail(settings, {
        to: recipients, subject: `Rapport d'intervention #${m.id} ${m.title} - ${workDate}${rep ? "" : " (non signé)"}`,
        html: html + photoNote, attachments,
      });
    } catch (e) { return json({ error: String((e as Error).message ?? e) }, 502); }
    if (rep) await admin.from("day_reports").update({ emailed: true }).eq("id", rep.id);
    return json({ ok: true, signed: !!rep, to: recipients, via: sent.via });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
