// Rapports de journée dictés : enregistrement, suivi de la transcription, relecture et classement.
import { sb, state, q, esc, view, toast, confirmBox, busy, callFn, isStaff, todayStr, fmtDate, fmtDateTime, nameOf, printDoc } from "./core.js";

const BUCKET = "voice-reports";
const MAX_S = 600; // 10 minutes
const LABEL = { a_envoyer: "Non envoyé", en_cours: "Transcription en cours", a_relire: "À relire", valide: "Validé" };
const BADGE = { a_envoyer: "annulee", en_cours: "en_cours", a_relire: "planifiee", valide: "terminee" };

// Réglage absent tant que la migration 010 n'est pas installée : la fonction reste alors invisible
export const voiceOn = () => ["staff", "all"].includes(state.settings?.voice_access);
export const canDictate = () => state.settings?.voice_access === "all" || (state.settings?.voice_access === "staff" && isStaff());

const bodyOf = (r) => r.text || r.summary || r.transcript || "";
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

function pickMime() {
  const all = [["audio/webm;codecs=opus", "webm"], ["audio/webm", "webm"], ["audio/mp4", "m4a"], ["audio/ogg;codecs=opus", "ogg"]];
  return all.find(([m]) => window.MediaRecorder?.isTypeSupported?.(m));
}

// ---------- Fiche d'un rapport (liste du chantier et menu) ----------
function cardHtml(r, withMission) {
  const staff = isStaff(), mine = r.user_id === state.session.user.id;
  const edit = r.status === "a_relire" && (mine || staff);
  return `<div class="vr" data-id="${r.id}">
    <div class="ck-h"><b>${esc(nameOf(r.user_id))}</b><span class="badge st-${BADGE[r.status]}">${LABEL[r.status]}</span></div>
    <div class="muted small">${withMission ? "" : `${fmtDate(r.work_date)} · `}dicté le ${fmtDateTime(r.created_at)}${r.duration_s ? ` · ${mmss(r.duration_s)}` : ""}</div>
    ${r.error && r.status === "a_envoyer" ? `<p class="err small">${esc(r.error)}</p>` : ""}
    ${r.status === "en_cours" ? `<p class="muted small">Le texte arrive en général après quelques minutes. Il s'affichera ici tout seul. Vous pouvez aussi fermer l'application.</p>` : ""}
    ${edit ? `<label class="vr-l">Relisez, surtout les chiffres et les noms<textarea rows="8" data-text>${esc(bodyOf(r))}</textarea></label>` : ""}
    ${r.status === "valide" ? `<p class="pre" data-final>${esc(r.text)}</p>` : ""}
    ${r.transcript && r.summary && r.status !== "en_cours" ? `<details><summary class="small">Transcription complète</summary><p class="pre small">${esc(r.transcript)}</p></details>` : ""}
    <div class="actions">
      ${r.audio_path && r.status !== "valide" ? `<button type="button" class="btn small ghost" data-act="listen">▶ Écouter</button>` : ""}
      ${r.status === "a_envoyer" ? `<button type="button" class="btn small" data-act="send">Envoyer</button>` : ""}
      ${edit ? `<button type="button" class="btn small" data-act="ok">Valider le rapport</button>` : ""}
      ${r.status === "valide" && staff ? `<button type="button" class="btn small ghost" data-act="edit">Corriger</button><button type="button" class="btn small ghost" data-act="print">🖨 PDF</button>` : ""}
      ${staff || (mine && r.status !== "valide") ? `<button type="button" class="btn small ghost" data-act="del">Supprimer</button>` : ""}
    </div></div>`;
}

function bindCards(el, rows, reload) {
  el.onclick = (e) => {
    const b = e.target.closest("[data-act]"); if (!b) return;
    const card = b.closest(".vr"), r = rows.find((x) => x.id === card.dataset.id);
    const act = {
      listen: async () => {
        const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(r.audio_path, 600);
        if (error) throw new Error("Enregistrement introuvable");
        const a = document.createElement("audio"); a.controls = true; a.src = data.signedUrl; a.className = "vr-audio";
        b.replaceWith(a); a.play().catch(() => {});
      },
      send: async () => { try { await callFn("voice-report", { action: "send", id: r.id }); toast("Rapport envoyé à la transcription"); } finally { await reload(); } },
      ok: async () => {
        await q(sb.rpc("validate_voice_report", { p_id: r.id, p_text: card.querySelector("[data-text]").value }));
        toast("Rapport validé");
        callFn("voice-report", { action: "check" }).catch(() => {}); // efface l'audio
        await reload();
      },
      edit: async () => {
        card.querySelector("[data-final]").outerHTML = `<textarea rows="8" data-text>${esc(r.text)}</textarea>`;
        b.outerHTML = `<button type="button" class="btn small" data-act="ok">Enregistrer</button>`;
      },
      print: async () => printDoc(`Rapport de journée du ${fmtDate(r.work_date)}`, reportHtml([r]), { subtitle: r.missions?.title || "" }),
      del: async () => {
        if (!(await confirmBox("Supprimer définitivement ce rapport vocal ?"))) return;
        if (r.audio_path) await sb.storage.from(BUCKET).remove([r.audio_path]);
        await q(sb.from("voice_reports").delete().eq("id", r.id));
        toast("Rapport supprimé"); await reload();
      },
    }[b.dataset.act];
    busy(b, act);
  };
}

const reportHtml = (rows) => rows.map((r) => `<h3>${fmtDate(r.work_date)} · ${esc(r.missions?.title || "")} · ${esc(nameOf(r.user_id))}</h3>
  <p class="pre">${esc(r.text)}</p><p style="font-size:8pt;color:#777">Validé par ${esc(nameOf(r.validated_by))} le ${fmtDateTime(r.validated_at)}</p>`).join("");

// Demande au serveur les textes prêts toutes les 30 s tant que la page reste ouverte
let pollTimer = null;
function pollPending(list, rows, reload) {
  clearTimeout(pollTimer);
  if (!rows.some((r) => r.status === "en_cours")) return;
  const tick = async () => {
    if (!list.isConnected) return;
    // Pas d'actualisation pendant qu'on corrige un texte ou qu'on écoute
    const busyHere = list.contains(document.activeElement) && document.activeElement.matches("textarea");
    if (!document.hidden && !busyHere) {
      try { if ((await callFn("voice-report", { action: "check" })).ready) { toast("Un rapport est prêt à relire"); return reload(); } }
      catch (e) { console.warn(e.message); }
    }
    pollTimer = setTimeout(tick, 30000);
  };
  tick();
}

// ---------- Enregistreur dans la fiche du chantier ----------
let session = null; // enregistrement en cours ou en attente d'envoi

export async function renderVoice(el, mission, workDate) {
  if (!voiceOn()) { el.innerHTML = ""; return; }
  el.innerHTML = `<h4>Rapport de journée vocal · ${fmtDate(workDate)}</h4><div data-rec></div><div data-list></div>`;
  const rec = el.querySelector("[data-rec]"), list = el.querySelector("[data-list]");
  const load = async () => {
    const rows = await q(sb.from("voice_reports").select("*, missions(title)").eq("mission_id", mission.id).eq("work_date", workDate).order("created_at"));
    if (!list.isConnected) return;
    list.innerHTML = rows.map((r) => cardHtml(r)).join("");
    bindCards(list, rows, load);
    pollPending(list, rows, load);
  };
  if (canDictate()) recorder(rec, mission, workDate, load);
  await load();
}

let host = null;    // zone d'affichage de l'enregistreur sur la page ouverte

// L'enregistrement garde son chantier et sa date : il n'est jamais perdu en changeant d'écran
function recorder(el, mission, workDate, done) {
  host = { el, mission, workDate, done };
  if (session?.rec && (session.mission.id !== mission.id || session.workDate !== workDate)) stop(session);
  drawRec();
}

function drawRec() {
  if (!host?.el.isConnected) return;
  const { el, mission, workDate } = host;
  if (session?.rec) {
    el.innerHTML = `<div class="vr-rec"><span class="vr-dot"></span><b data-t>${mmss((Date.now() - session.t0) / 1000)}</b><button type="button" class="btn danger" data-stop>■ Arrêter</button></div>
      <p class="muted small">Gardez l'application ouverte pendant la dictée.</p>`;
    el.querySelector("[data-stop]").onclick = () => stop(session);
    return;
  }
  if (session?.blob) return drawReview(session);
  el.innerHTML = `<button type="button" class="btn wide" data-start>🎤 Dicter mon rapport</button>
    <p class="muted small">Dites ce qui a été fait, les problèmes rencontrés et ce qui reste à faire. 10 minutes au maximum.
    L'enregistrement est transcrit par Leexi, puis effacé de cette application après validation. Ne citez pas d'informations privées.</p>`;
  el.querySelector("[data-start]").onclick = (e) => busy(e.target, () => startRec(mission, workDate));
}

async function startRec(mission, workDate) {
  const fmt = pickMime();
  if (!fmt || !navigator.mediaDevices?.getUserMedia) throw new Error("Ce téléphone ne permet pas d'enregistrer. Utilisez les cases de texte.");
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } }); }
  catch (e) { throw new Error(e.name === "NotAllowedError" ? "Micro refusé : autorisez-le dans les réglages du navigateur" : "Micro indisponible"); }
  const s = session = { mission: { id: mission.id, title: mission.title }, workDate, stream, chunks: [], ext: fmt[1], t0: Date.now(), dur: 0 };
  s.rec = new MediaRecorder(stream, { mimeType: fmt[0], audioBitsPerSecond: 48000 });
  s.rec.ondataavailable = (e) => { if (e.data.size) s.chunks.push(e.data); };
  s.rec.onstop = () => {
    s.dur = Math.max(1, Math.round((Date.now() - s.t0) / 1000));
    s.blob = new Blob(s.chunks, { type: fmt[0].split(";")[0] });
    s.rec = null; release(s); drawRec();
  };
  navigator.wakeLock?.request("screen").then((w) => { if (s.rec) s.wake = w; else w.release(); }).catch(() => {});
  s.rec.start(1000);
  s.timer = setInterval(() => {
    const t = (Date.now() - s.t0) / 1000;
    if (!host?.el.isConnected || t >= MAX_S) return stop(s);
    const c = host.el.querySelector("[data-t]"); if (c) c.textContent = mmss(t);
  }, 500);
  drawRec();
}

function drawReview(s) {
  const { el, mission, workDate, done } = host;
  s.url ||= URL.createObjectURL(s.blob);
  const other = s.mission.id !== mission.id || s.workDate !== workDate;
  el.innerHTML = `${other ? `<div class="info warn">Enregistrement non envoyé pour <b>${esc(s.mission.title)}</b> du ${fmtDate(s.workDate)}</div>` : ""}
    <audio controls class="vr-audio" src="${s.url}"></audio>
    <div class="actions"><button type="button" class="btn ghost" data-redo>Effacer</button><button type="button" class="btn" data-send>Envoyer (${mmss(s.dur)})</button></div>`;
  const clear = () => { URL.revokeObjectURL(s.url); session = null; drawRec(); };
  el.querySelector("[data-redo]").onclick = async () => { if (await confirmBox("Effacer cet enregistrement ?")) clear(); };
  el.querySelector("[data-send]").onclick = (e) => busy(e.target, async () => {
    if (!navigator.onLine) throw new Error("Pas de réseau. Gardez l'application ouverte et réessayez.");
    // Une nouvelle tentative reprend le même rapport : pas de doublon
    s.id ||= crypto.randomUUID();
    const path = `${s.mission.id}/${state.session.user.id}/${s.id}.${s.ext}`;
    if (!s.uploaded) {
      const { error } = await sb.storage.from(BUCKET).upload(path, s.blob, { contentType: s.blob.type });
      if (error && !/exists/i.test(error.message)) throw new Error(`Envoi impossible : ${error.message}`);
      s.uploaded = true;
    }
    const { error } = await sb.from("voice_reports").insert({ id: s.id, mission_id: s.mission.id, work_date: s.workDate, audio_path: path, duration_s: s.dur });
    if (error && error.code !== "23505") throw new Error(error.message);
    clear();
    try { await callFn("voice-report", { action: "send", id: s.id }); toast("Rapport envoyé à la transcription"); }
    finally { await done(); }
  });
}

function release(s) {
  clearInterval(s.timer);
  s.stream?.getTracks().forEach((t) => t.stop());
  s.wake?.release?.().catch(() => {});
}
function stop(s) { if (s.rec && s.rec.state !== "inactive") s.rec.stop(); else release(s); }

window.addEventListener("beforeunload", (e) => { if (session?.rec || session?.blob) e.preventDefault(); });

// ---------- Menu « Rapports de journée » ----------
export async function renderReports() {
  const v = view(), staff = isStaff();
  const f = { from: todayStr(new Date(Date.now() - 30 * 864e5)), to: todayStr(new Date(Date.now() + 14 * 864e5)), s: "" };
  v.innerHTML = `<div class="page-h"><h2>${staff ? "Rapports de journée" : "Mes rapports de journée"}</h2>
      ${staff ? `<button class="btn ghost" id="rp">🖨 Imprimer / PDF</button>` : ""}</div>
    <form class="filters" id="rf"><label>Du <input type="date" name="from" value="${f.from}"></label><label>Au <input type="date" name="to" value="${f.to}"></label>
      <label>Rechercher <input type="search" name="s" placeholder="Chantier, personne, mot…"></label></form>
    <div id="rl"><p class="muted">Chargement…</p></div>`;
  const list = v.querySelector("#rl"); let rows = [], shown = [];
  const draw = () => {
    const s = f.s.toLowerCase();
    shown = rows.filter((r) => !s || [r.missions?.title, nameOf(r.user_id), bodyOf(r)].join(" ").toLowerCase().includes(s));
    const groups = new Map();
    shown.forEach((r) => groups.set(r.mission_id, [...(groups.get(r.mission_id) || []), r]));
    list.innerHTML = [...groups.values()].map((g) => `<section class="panel"><h3>📁 <a href="#/mission/${g[0].mission_id}">${esc(g[0].missions?.title || "")}</a> <small class="muted">#${g[0].mission_id}</small></h3>
      ${g.map((r, i) => `${i && g[i - 1].work_date === r.work_date ? "" : `<h4>${fmtDate(r.work_date)}</h4>`}${cardHtml(r, true)}`).join("")}</section>`).join("")
      || `<p class="muted">Aucun rapport sur la période.</p>`;
  };
  const load = async () => {
    rows = await q(sb.from("voice_reports").select("*, missions(title)").gte("work_date", f.from).lte("work_date", f.to).order("work_date", { ascending: false }).order("created_at"));
    if (!list.isConnected) return;
    draw(); bindCards(list, rows, load); pollPending(list, rows, load);
  };
  const form = v.querySelector("#rf");
  form.onsubmit = (e) => e.preventDefault();
  form.oninput = (e) => {
    f[e.target.name] = e.target.value;
    if (e.target.name === "s") draw(); else if (f.from && f.to) load().catch((er) => toast(er.message, "err"));
  };
  if (staff) v.querySelector("#rp").onclick = () => {
    const ok = shown.filter((r) => r.status === "valide");
    if (!ok.length) return toast("Aucun rapport validé à imprimer", "warn");
    printDoc("Rapports de journée", reportHtml(ok), { subtitle: `Du ${fmtDate(f.from)} au ${fmtDate(f.to)}` });
  };
  await load();
}
