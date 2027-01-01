import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

export const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true },
});

export const state = { session: null, profile: null, settings: null, profiles: [], leaveTypes: [] };

export const ROLES = { admin: "Administrateur", rh: "Ressources humaines", collaborateur: "Collaborateur de chantier" };
export const STATUS = { planifiee: "Planifiée", en_cours: "En cours", terminee: "Terminée", annulee: "Annulée" };
export const LEAVE_STATUS = { en_attente: "En attente", approuvee: "Approuvée", refusee: "Refusée" };

export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const view = () => $("#view");

export function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export const isStaff = () => ["admin", "rh"].includes(state.profile?.role);
export const isAdmin = () => state.profile?.role === "admin";

// Exécute une requête Supabase et lève une erreur lisible
export async function q(p) {
  const { data, error } = await p;
  if (error) throw new Error(error.message);
  return data;
}

export async function callFn(name, body) {
  const { data, error } = await sb.functions.invoke(name, { body });
  if (error) {
    let msg = error.message;
    try { const j = await error.context.json(); msg = j.error || msg; } catch {}
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// ---------- Dates ----------
export function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
export const fmtDate = (s) => (s ? new Date(s + (s.length === 10 ? "T12:00:00" : "")).toLocaleDateString("fr-BE") : "-");
export const fmtTime = (s) => (s ? new Date(s).toLocaleTimeString("fr-BE", { hour: "2-digit", minute: "2-digit" }) : "-");
export const fmtDateTime = (s) => (s ? new Date(s).toLocaleString("fr-BE", { dateStyle: "short", timeStyle: "short" }) : "-");
export function hoursBetween(a, b) {
  if (!a || !b) return 0;
  return Math.max(0, (new Date(b) - new Date(a)) / 3600000);
}
export const fmtH = (h) => {
  const t = Math.round((h || 0) * 60), s = t < 0 ? "-" : "";
  const a = Math.abs(t);
  return `${s}${Math.floor(a / 60)}h${String(a % 60).padStart(2, "0")}`;
};
// "HH:MM" + date -> ISO
export function toIso(dateStr, hhmm) {
  if (!hhmm) return null;
  return new Date(`${dateStr}T${hhmm}:00`).toISOString();
}
export function toHHMM(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
export function nowHHMM() { return toHHMM(new Date().toISOString()); }

// ---------- UI ----------
export function toast(msg, type = "ok") {
  const t = document.createElement("div");
  t.className = `toast ${type}`;
  t.textContent = msg;
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), type === "err" ? 6000 : 3000);
}

export function modal(title, html, { wide = false } = {}) {
  const wrap = document.createElement("div");
  wrap.className = "modal-bg";
  wrap.innerHTML = `<div class="modal ${wide ? "wide" : ""}"><div class="modal-h"><h3>${esc(title)}</h3>
    <button class="icon-btn" data-close aria-label="Fermer">✕</button></div><div class="modal-b">${html}</div></div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.addEventListener("click", (e) => { if (e.target === wrap || e.target.closest("[data-close]")) close(); });
  return { el: wrap, close };
}

export function confirmBox(text) {
  return new Promise((res) => {
    const m = modal("Confirmation", `<p>${esc(text)}</p><div class="actions">
      <button class="btn ghost" data-no>Annuler</button><button class="btn danger" data-yes>Confirmer</button></div>`);
    m.el.querySelector("[data-yes]").onclick = () => { m.close(); res(true); };
    m.el.querySelector("[data-no]").onclick = () => { m.close(); res(false); };
  });
}

// Désactive le bouton pendant une action asynchrone et affiche l'erreur
export async function busy(btn, fn) {
  const old = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = "…"; }
  try { return await fn(); }
  catch (e) { toast(e.message, "err"); console.error(e); }
  finally { if (btn) { btn.disabled = false; btn.textContent = old; } }
}

export const formData = (form) => Object.fromEntries(new FormData(form).entries());

export const nameOf = (id) => state.profiles.find((p) => p.id === id)?.full_name || "?";

export async function loadProfiles() {
  state.profiles = await q(sb.from("profiles").select("id,full_name,email,role,active,phone").order("full_name"));
  return state.profiles;
}
export async function loadSettings() {
  state.settings = await q(sb.from("settings").select("*").eq("id", 1).single());
  return state.settings;
}

// ---------- Types de congés ----------
export async function loadLeaveTypes() {
  state.leaveTypes = await q(sb.from("leave_types").select("*").order("sort").order("label"));
  return state.leaveTypes;
}
export const leaveType = (code) => state.leaveTypes.find((t) => t.code === code) || { code, label: code, unit: "jours", color: "#999" };
export const fmtQty = (n, unit) => unit === "heures" ? fmtH(+n || 0) : `${(+n || 0).toLocaleString("fr-BE", { maximumFractionDigits: 2 })} j`;

// Jours ouvrables (lundi à vendredi) entre deux dates incluses
export function businessDays(d1, d2) {
  if (!d1 || !d2 || d2 < d1) return 0;
  let n = 0;
  for (let d = new Date(d1 + "T12:00:00"); d <= new Date(d2 + "T12:00:00"); d.setDate(d.getDate() + 1)) {
    const w = d.getDay();
    if (w !== 0 && w !== 6) n++;
  }
  return n;
}

// ---------- Jours travaillés d'un chantier ----------
// « Sans week-end » : les samedis et dimanches situés entre le début et la fin ne sont pas travaillés.
// Les dates de début et de fin, choisies explicitement, le sont toujours.
// Tant que la migration 011 n'est pas appliquée, skip_weekends est absent : rien ne change.
export const isWeekend = (ds) => [0, 6].includes(new Date(ds + "T12:00:00").getDay());
export const worksOn = (m, ds) => {
  const last = m.end_date || m.scheduled_date;
  return ds >= m.scheduled_date && ds <= last
    && !(m.skip_weekends && isWeekend(ds) && ds !== m.scheduled_date && ds !== last);
};
// Jours travaillés du chantier, limités à la période [from, to] si elle est donnée
export function workDays(m, from = m.scheduled_date, to = m.end_date || m.scheduled_date) {
  const last = m.end_date || m.scheduled_date, out = [];
  const a = from > m.scheduled_date ? from : m.scheduled_date, b = to < last ? to : last;
  for (let d = new Date(a + "T12:00:00"); todayStr(d) <= b; d.setDate(d.getDate() + 1)) if (worksOn(m, todayStr(d))) out.push(todayStr(d));
  return out;
}
// Mention affichée après les dates, seulement si un week-end est réellement exclu
export const weNote = (m) => {
  if (!m.skip_weekends || !m.end_date) return "";
  return workDays(m).length < workDays({ ...m, skip_weekends: false }).length ? " (sans week-end)" : "";
};

// ---------- Impression ----------
// Affiche un document mis en page (en-tête Monsieur Maréchal) et lance l'impression / PDF.
// ---------------------------------------------------------------------
// Documents imprimables : impression, PDF, envoi par la messagerie
// ---------------------------------------------------------------------
function buildDocEl(title, html, { landscape = false, subtitle = "" } = {}) {
  document.getElementById("print-area")?.remove();
  const s = state.settings || {};
  const el = document.createElement("div");
  el.id = "print-area";
  el.className = landscape ? "landscape" : "";
  el.innerHTML = `
    <header class="pr-head">
      <div class="pr-brand"><span class="b1">Monsieur</span><span class="b2">MARECHAL</span></div>
      <div class="pr-meta">${esc(s.company_name || "Monsieur Maréchal")}<br>${esc(s.workshop_address || "")}</div>
    </header>
    <h1 class="pr-title">${esc(title)}</h1>
    ${subtitle ? `<p class="pr-sub">${esc(subtitle)}</p>` : ""}
    <div class="pr-body">${html}</div>
    <footer class="pr-foot">Édité le ${new Date().toLocaleString("fr-BE", { dateStyle: "short", timeStyle: "short" })} par ${esc(state.profile?.full_name || "")}</footer>`;
  document.body.appendChild(el);
  return el;
}

// Attend le chargement des images (photos, signatures), 15 s maximum
function imagesReady(el) {
  const imgs = [...el.querySelectorAll("img")].filter((i) => !i.complete);
  const loaded = Promise.all(imgs.map((i) => new Promise((r) => { i.onload = i.onerror = r; })));
  return Promise.race([loaded, new Promise((r) => setTimeout(r, 15000))]);
}

function printNow(title, html, opts = {}) {
  const el = buildDocEl(title, html, opts);
  document.body.classList.add("printing");
  let style = document.getElementById("print-page-style");
  if (!style) { style = document.createElement("style"); style.id = "print-page-style"; document.head.appendChild(style); }
  style.textContent = `@page { size: A4 ${opts.landscape ? "landscape" : "portrait"}; margin: 12mm; }`;
  const done = () => { document.body.classList.remove("printing"); el.remove(); window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  imagesReady(el).then(() => setTimeout(() => window.print(), 200));
}

const slug = (t) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase();

// Bibliothèque html2pdf (html2canvas + jsPDF), chargée à la première utilisation
export const HTML2PDF_URL = "https://cdn.jsdelivr.net/npm/html2pdf.js@0.10.2/dist/html2pdf.bundle.min.js";
let h2pPromise;
function loadHtml2pdf() {
  if (window.html2pdf) return Promise.resolve(window.html2pdf);
  h2pPromise ||= new Promise((res, rej) => {
    const sc = document.createElement("script");
    sc.src = HTML2PDF_URL; sc.async = true;
    sc.onload = () => (window.html2pdf ? res(window.html2pdf) : rej(new Error("Module PDF indisponible")));
    sc.onerror = () => { h2pPromise = null; rej(new Error("Module PDF indisponible : vérifiez la connexion")); };
    document.head.appendChild(sc);
  });
  return h2pPromise;
}

// Génère le PDF A4 du document
export async function makePdf(title, html, opts = {}) {
  const html2pdf = await loadHtml2pdf();
  const el = buildDocEl(title, html, opts);
  try {
    await imagesReady(el);        // images chargées tant que le document est dans la page (masqué)
    el.remove();                  // html2pdf rend une copie dans son propre conteneur
    el.classList.add("pdf");
    const blob = await html2pdf().set({
      margin: 12,
      image: { type: "jpeg", quality: 0.9 },
      html2canvas: { scale: 2, useCORS: true, backgroundColor: "#ffffff" },
      jsPDF: { unit: "mm", format: "a4", orientation: opts.landscape ? "landscape" : "portrait" },
      pagebreak: { mode: ["css", "legacy"], avoid: ["tr", "figure", ".pr-sign", ".kpi"] },
    }).from(el).outputPdf("blob");
    const name = `${slug(title)}-${new Date().toISOString().slice(0, 10)}.pdf`;
    return new File([blob], name, { type: "application/pdf" });
  } finally { el.remove(); }
}

export function saveFile(file) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file); a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// Ouvre la messagerie de l'appareil avec le fichier joint (Proton Mail, Gmail, Outlook…).
// Téléphone : partage natif avec pièce jointe. Ordinateur : téléchargement + message prérempli.
export function mailFileModal(file, { subject = "", body = "", to = "" } = {}) {
  const canShare = !!navigator.canShare?.({ files: [file] });
  const s = state.settings || {};
  const sig = `\n\n${s.company_name || "Monsieur Maréchal"}${s.reply_to ? `\n${s.reply_to}` : ""}`;
  const mailto = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body + sig)}`;
  const md = modal("Envoyer par e-mail", `
    <p>📎 <b>${esc(file.name)}</b> <span class="muted small">(${Math.max(1, Math.round(file.size / 1024))} Ko)</span></p>
    ${canShare
      ? `<p class="small">Choisissez <b>Gmail</b> (ou votre messagerie) dans la liste : le fichier est joint automatiquement.</p>
         <div class="actions"><button class="btn" id="mf-share">📧 Ouvrir dans ma messagerie</button></div>`
      : `<p class="small">Le PDF est téléchargé, puis votre messagerie s'ouvre avec le message prérempli : <b>joignez-y le fichier téléchargé</b>.
         Dans Gmail sur ordinateur, glissez le fichier dans le message.</p>
         <div class="actions"><button class="btn" id="mf-mail">⬇ Télécharger et ouvrir l'e-mail</button></div>`}
    <div class="actions"><button class="btn ghost" id="mf-dl">⬇ Télécharger seulement</button><button class="btn ghost" data-close>Fermer</button></div>`);
  md.el.querySelector("#mf-dl").onclick = () => saveFile(file);
  const sh = md.el.querySelector("#mf-share");
  if (sh) sh.onclick = () => navigator.share({ files: [file], title: subject, text: body + sig })
    .then(() => md.close()).catch((e) => { if (e.name !== "AbortError") toast("Partage impossible : " + e.message, "err"); });
  const ml = md.el.querySelector("#mf-mail");
  if (ml) ml.onclick = () => { saveFile(file); setTimeout(() => { location.href = mailto; }, 400); };
  return md;
}

// Tous les boutons « Imprimer » de l'application passent par ici :
// choix entre impression, envoi par e-mail en PDF et téléchargement du PDF.
// opts.mail = { to, subject, body } préremplit le message.
export function printDoc(title, html, opts = {}) {
  const md = modal("Imprimer ou envoyer", `
    <p><b>${esc(title)}</b>${opts.subtitle ? `<br><span class="muted small">${esc(opts.subtitle)}</span>` : ""}</p>
    <div class="actions" style="flex-wrap:wrap">
      <button class="btn" id="pd-print">🖨 Imprimer</button>
      <button class="btn" id="pd-mail">📧 Envoyer par e-mail (PDF)</button>
      <button class="btn ghost" id="pd-pdf">⬇ Télécharger le PDF</button>
    </div>`);
  md.el.querySelector("#pd-print").onclick = () => { md.close(); printNow(title, html, opts); };
  md.el.querySelector("#pd-pdf").onclick = (e) => busy(e.target, async () => { saveFile(await makePdf(title, html, opts)); md.close(); });
  md.el.querySelector("#pd-mail").onclick = (e) => busy(e.target, async () => {
    const file = await makePdf(title, html, opts);
    md.close();
    const m = opts.mail || {};
    mailFileModal(file, {
      to: m.to || "",
      subject: m.subject || `${title}${opts.subtitle ? " - " + opts.subtitle : ""}`,
      body: m.body || `Bonjour,\n\nVeuillez trouver ci-joint : ${title}${opts.subtitle ? " (" + opts.subtitle + ")" : ""}.\n\nCordialement,`,
    });
  });
}

export function downloadCsv(filename, rows) {
  const csv = rows.map((r) => r.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(";")).join("\r\n");
  const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}
