// Listes à cocher d'un chantier : fournitures et outillage.
import { sb, q, esc, toast, nameOf } from "./core.js";

export const KINDS = {
  fourniture: { title: "Fournitures", todo: "À commander" },
  outillage: { title: "Outillage et location", todo: "À prévoir" },
};

// Lit les articles. ok = false tant que la migration 009 n'est pas installée : l'application garde alors l'ancien affichage.
export async function loadItems(missionId) {
  const { data, error } = await sb.from("mission_items").select("*").eq("mission_id", missionId || 0).order("sort").order("id");
  if (error) {
    if (["42P01", "PGRST205"].includes(error.code)) return { ok: false, items: [] };
    throw new Error(error.message);
  }
  return { ok: true, items: data };
}

export const linesOf = (txt) => String(txt || "").split("\n").map((l) => l.replace(/^\s*[-•*☐☑]\s*/, "").trim()).filter(Boolean);

// Répartit un ancien texte « Matériel à emporter » entre les deux listes.
// Les titres en majuscules orientent les lignes à puce ou à case ☐ ; le reste est conservé dans les remarques.
export function splitMaterials(txt, skipTools = []) {
  const out = { fourniture: [], outillage: [], rest: [] };
  const skip = skipTools.map((s) => s.toLowerCase());
  let kind = "fourniture", isTools = false;
  for (const raw of String(txt || "").split("\n")) {
    const l = raw.trim();
    if (!l) continue;
    if (/^[-•*☐☑]\s*/.test(l)) {
      const label = l.replace(/^[-•*☐☑]\s*/, "");
      // Sous le titre OUTILLAGE, « a, b, c » donne trois articles (hors parenthèses)
      const parts = isTools ? label.split(/,\s+(?![^()]*\))/) : [label];
      for (const p of parts.map((x) => x.trim()).filter(Boolean)) {
        if (kind === "outillage" && skip.includes(p.toLowerCase())) continue;
        out[kind].push(p[0].toUpperCase() + p.slice(1));
      }
    } else if (l === l.toUpperCase() && /\p{Lu}/u.test(l)) {
      isTools = /OUTIL/.test(l);
      kind = /OUTIL|LOCATION|BLINDAGE/.test(l) ? "outillage" : "fourniture";
    } else out.rest.push(l);
  }
  return out;
}

// Enregistre les listes en gardant les coches des articles inchangés
export async function saveItems(missionId, lists) {
  const { items } = await loadItems(missionId);
  const pool = [...items], add = [], move = [];
  for (const kind of Object.keys(KINDS)) lists[kind].forEach((label, sort) => {
    const i = pool.findIndex((x) => x.kind === kind && x.label === label);
    if (i < 0) return add.push({ mission_id: +missionId, kind, label, sort });
    const [x] = pool.splice(i, 1);
    if (x.sort !== sort) move.push({ id: x.id, sort });
  });
  if (add.length) await q(sb.from("mission_items").insert(add));
  for (const x of move) await q(sb.from("mission_items").update({ sort: x.sort }).eq("id", x.id));
  if (pool.length) await q(sb.from("mission_items").delete().in("id", pool.map((x) => x.id)));
}

// Réunit articles libres et outils du magasin central
export function rowsOf(kind, items, mtools) {
  const rows = items.filter((x) => x.kind === kind).map((x) => ({ ...x, source: "item", ref: x.id }));
  if (kind === "outillage") rows.push(...mtools.map((x) => ({
    ...x, source: "tool", ref: x.tool_id, label: `${x.qty} × ${x.tools?.name || "?"}`, location: x.tools?.location,
  })));
  return rows;
}

// Affiche les listes. canTick : équipe du chantier, admin et RH.
export function renderChecklists(el, { missionId, items, mtools, canTick, reload }) {
  const draw = () => {
    el.innerHTML = Object.entries(KINDS).map(([kind, k]) => {
      const rows = rowsOf(kind, items, mtools);
      const count = (f) => rows.filter((r) => r[f]).length;
      const box = (r, step, label) => `<label class="ck-box"><input type="checkbox" data-src="${r.source}" data-ref="${r.ref}" data-step="${step}"
        aria-label="${label} : ${esc(r.label)}" ${r[`${step}_at`] ? "checked" : ""} ${canTick ? "" : "disabled"}><span>${label}</span></label>`;
      return `<div class="ck-h"><h4>${k.title}</h4>${rows.length ? `<span class="muted small">Prêt ${count("ready_at")}/${rows.length} · Chargé ${count("loaded_at")}/${rows.length}</span>` : ""}</div>
        ${rows.length ? `<ul class="ck">${rows.map((r) => `<li class="${r.loaded_at ? "loaded" : r.ready_at ? "ready" : ""}">
          <div class="ck-l">${esc(r.label)}${r.location ? ` <span class="muted small">${esc(r.location)}</span>` : ""}
            <small class="muted">${r.loaded_at ? `Chargé par ${esc(nameOf(r.loaded_by))}` : r.ready_at ? `Prêt, par ${esc(nameOf(r.ready_by))}` : k.todo}</small></div>
          ${box(r, "ready", "Prêt")}${box(r, "loaded", "Chargé")}</li>`).join("")}</ul>` : `<p class="muted">Aucun article.</p>`}`;
    }).join("") + `<button type="button" class="btn small ghost" data-refresh>Actualiser les listes</button>`;
    el.querySelector("[data-refresh]").onclick = refresh;
  };
  const refresh = async () => {
    try { ({ items, mtools } = await reload()); draw(); } catch (e) { toast(e.message, "err"); }
  };
  el.onchange = async (e) => {
    const c = e.target;
    if (!c.dataset.step) return;
    el.querySelectorAll("input").forEach((i) => (i.disabled = true));
    try {
      await q(sb.rpc("check_mission_item", { p_mission: +missionId, p_source: c.dataset.src, p_ref: +c.dataset.ref, p_step: c.dataset.step, p_on: c.checked }));
    } catch (er) { toast(`Non enregistré : ${er.message}`, "err"); c.checked = !c.checked; draw(); return; }
    await refresh();
  };
  draw();
}

export function checklistPrintHtml(items, mtools) {
  const b = (x) => (x ? "☑" : "☐");
  return Object.entries(KINDS).map(([kind, k]) => {
    const rows = rowsOf(kind, items, mtools);
    return `<h3>${k.title}</h3>${rows.length ? `<table class="table"><thead><tr><th>Article</th><th style="width:60px">Prêt</th><th style="width:60px">Chargé</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${esc(r.label)}${r.location ? ` (${esc(r.location)})` : ""}</td><td>${b(r.ready_at)}</td><td>${b(r.loaded_at)}</td></tr>`).join("")}</tbody></table>` : "<p>Aucun</p>"}`;
  }).join("");
}

export const checklistText = (items, mtools) => Object.entries(KINDS).flatMap(([kind, k]) => {
  const rows = rowsOf(kind, items, mtools);
  return [`${k.title} :`, ...(rows.length ? rows.map((r) => `- ${r.label}`) : ["-"])];
});
