import {
  addDays, diffDays, fmt, fmtS, money, esc, plural, RULES, REASONS, REL, relName, sickUseCap, sickBalanceCap, sickUsable, shiftOf, weeklyOf, pdlHours, LOCAL_SICK, localSick,
  weeklyBenefit, eligibility, buildPlan, makeTasks, DAYS_REASONS, isDays, leaveDays, outOn as outOnD,
  planFor as planForD, caseDates as caseDatesD, caseStatus as caseStatusD,
} from "./engine.mjs";
import { LETTERS, hasLetter, draftLetter, managerNotice, sensitiveNote, nextWorkday, legalSummary } from "./notices.mjs";
import { COLUMNS, FIELDS, templateCSV, parseGrid, gridFromRows, autoMap, missingFields, applyMap, columnProfile, headerSig, checkRows, HR_SYSTEMS } from "./roster.mjs";
import { LEAVES, RIGHTS, EDD, eddSteps } from "./guide.mjs";

/* ---------- State ---------- */
let S = null;          // {me, today, data}
let TODAY = "";
let MODE = "test";     // "feedback" on the prospect site: invite links, Google sign-in, workspaces, feedback and survey
const FB = () => MODE === "feedback";
let ME = null;         // preview site: who is signed in with Google and which spaces they can open
const ORG = () => !!(S && S.space && S.space.kind === "org");
const UI = {
  tab: null, caseId: null,
  planner: { empId: "e1", reason: "pregnancy_bonding", relation: "parent", start: "", weeks: 6, disWeeks: 10, bondWeeks: 12, days: 5, hours: 8 },
  req: { reason: "own_health", relation: "parent", start: "", weeks: 4, disWeeks: 10, bondWeeks: 12, days: 3, hours: 8 },
  flag: { empId: "", heard: "", note: "" },
  login: { error: "" },
  reqAI: { text: "", sent: "", draft: null, busy: false, error: "" },
  conv: { caseId: null, draft: null, busy: false, error: "" },
  fb: { open: false, rating: 0, kind: "", note: "", busy: false, error: "" },
  survey: { open: false, q: null, a: {}, busy: false, error: "", done: null, later: false },
  dayDraft: {}, ce: null,
  emailLink: { open: false, sent: false, busy: false, error: "", email: "", devLink: "" },
  access: { open: false, sent: false, busy: false, error: "", form: { name: "", email: "", company: "", headcount: "", city: "", note: "" } },
  home: { busy: false, error: "", form: { name: "", city: "", headcount: 20, jobTitle: "", start: "sample", lockDomain: false, agree: false } },
  users: { list: null, domain: null, canLock: false, myDomain: null, email: "", role: "emp", empId: "", busy: false, error: "" },
  letter: null,          // {caseId, key, subject, body, sentOn, method, view: index of a sent letter}
  backups: { loaded: false, busy: false, days: null, keep: 14 },
  del: { open: false, text: "", error: "" },
  imp: { open: false, rows: null, raw: null, grid: null, map: {}, error: "", file: "", busy: false },
  appr: { caseId: null, notify: true, note: "" },
  addEmp: { open: false, name: "", email: "", role: "", hire: "", hours12: 1000, sick: 24, hiQuarter: 12000, shiftHours: 8, weeklyHours: 40, mgr: "", error: "" },
};
const store = {
  get(k, s = localStorage) { try { return s.getItem(k); } catch (e) { return null; } },
  set(k, v, s = localStorage) { try { s.setItem(k, v); } catch (e) {} },
};
try { const r = JSON.parse(store.get("ll-ui") || "{}"); if (r.tab) UI.tab = r.tab; } catch (e) {}
const saveUI = () => store.set("ll-ui", JSON.stringify({ tab: UI.tab }));
// The address keeps the tab and the open leave (#cases/c3), so Back, Forward and reload work as on any site.
const NAV = { pop: false, init: location.hash.slice(1) };
const navHash = () => "#" + (UI.tab || "") + (UI.tab === "cases" && UI.caseId ? "/" + UI.caseId : "");
function navFrom(h) {
  const [t, c] = String(h || "").split("/");
  if (!S || !t || !tabsFor(S.me.role).some(([k]) => k === t)) return false;
  UI.tab = t; UI.caseId = t === "cases" && c && D().cases.some((x) => x.id === c) ? c : null; return true;
}
function syncNav() {
  if (!S || UI.access.open) return;
  const h = navHash(); if (location.hash === h) return;
  const url = location.pathname + location.search + h;
  if (NAV.pop || !location.hash) history.replaceState(null, "", url); else history.pushState(null, "", url);
}
window.addEventListener("popstate", () => {
  if (!S) return;
  if (navFrom(location.hash.slice(1))) { NAV.pop = true; UI.moreOpen = false; try { render(); } finally { NAV.pop = false; } window.scrollTo(0, 0); }
});

const D = () => S.data;
const emp = (id) => D().employees.find((e) => e.id === id) || (D().team || []).find((e) => e.id === id);
const planFor = (c) => planForD(c, D());
const caseDates = (c) => caseDatesD(c, D());
const caseStatus = (c) => caseStatusD(c, D(), TODAY);

/* Tabs per role. The view follows from the tab. */
const TABS = {
  hr: [["overview", "To do"], ["cases", "Leaves"], ["plan", "Plan a leave"], ["employees", "Employees"], ["access", "Users"], ["settings", "Settings"], ["guide", "Guide"], ["myleave", "My leave"]],
  mgr: [["team", "My team"], ["myleave", "My leave"], ["guide", "Guide"]],
  emp: [["myleave", "My leave"], ["guide", "Guide"]],
};
// The server says what this user can do (S.caps); tabs and buttons follow it.
const CAP = (k) => !!(S && S.caps && S.caps[k]);
const REAL = () => !!(S && S.space && S.space.realData);
const SAMPLE = () => !!(S && S.space && S.space.kind === "preview");
const tabsFor = (role) => TABS[role].filter(([k]) => (k !== "access" || CAP("users")) && (k !== "settings" || CAP("settings")));
const viewOf = () => (UI.tab === "myleave" ? "emp" : S.me.role === "mgr" ? "mgr" : S.me.role === "hr" ? "hr" : "emp");

/* ---------- API ---------- */
async function api(path, body) {
  const r = await fetch("/api/" + path, body === undefined ? { credentials: "same-origin" } : {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({ error: "The server did not answer. Try again in a moment." }));
  if (r.status === 401 && path !== "login") { S = null; if (FB()) ACCOUNTS = null; renderLogin(); throw new Error("signed out"); }
  if (!r.ok) throw new Error(j.error || "Something went wrong on our side. Please try again in a moment.");
  return j;
}
function accept(j) {
  S = { me: j.me, today: j.today, data: j.data, ai: j.ai || { on: false }, space: j.space || { kind: "test" }, caps: j.caps || {}, mail: j.mail || { on: false } }; TODAY = j.today;
  if (j.mode) MODE = j.mode;
  const who = `${S.space.kind}:${S.space.id || ""}:${S.me.email}`;
  if (UI.who !== who) { UI.who = who; UI.walk = null; UI.wiz = null; UI.caseId = null; UI.letter = null; UI.appr = { caseId: null, notify: true, note: "" }; }
  if (UI.backups.space !== S.space.id) UI.backups = { loaded: false, busy: false, days: null, keep: 14, space: S.space.id };
  if (!UI.tab || !tabsFor(S.me.role).some(([k]) => k === UI.tab)) UI.tab = tabsFor(S.me.role)[0][0];
  if (NAV.init) { navFrom(NAV.init); NAV.init = null; }
  if (!UI.planner.start) UI.planner.start = addDays(TODAY, 14);
  if (!UI.req.start) UI.req.start = addDays(TODAY, 14);
  if (!UI.flag.heard) UI.flag.heard = TODAY;
  if (S.me.role === "hr" && !D().employees.some((e) => e.id === UI.planner.empId)) UI.planner.empId = D().employees[0].id;
}
async function act(a, okMsg) {
  try { const j = await api("action", a); accept(j); render(); if (okMsg) toast(okMsg); return j; }
  catch (e) { if (e.message !== "signed out") toast(e.message); return null; }
}

/* ---------- Small helpers ---------- */
const pill = (t, cls = "") => `<span class="pill ${cls}">${esc(t)}</span>`;
const initials = (n) => n.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
const hue = (id) => { let h = 0; for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h % 5; };
const avatar = (e, size = "") => `<span class="av c${hue(e.id || e.name)} ${size}" aria-hidden="true">${esc(initials(e.name))}</span>`;
const first = (n) => n.split(" ")[0];
// A one-day span reads as that day, not "Jan 12 to Jan 12".
const range = (a, bExcl) => { const z = addDays(bExcl, -1); return z <= a ? fmtS(a) : `${fmtS(a)} to ${fmtS(z)}`; };
function greeting() {
  const h = +new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "America/Los_Angeles" }).format(new Date());
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}
/* Task wording comes from the current engine, so older saved cases pick up clearer labels. */
function taskText(c, t) {
  try {
    const plan = c.reason === "unknown" ? { start: c.requested, end: c.requested } : planFor(c);
    const f = makeTasks(c.reason, c.requested, plan, D().company).find((x) => x.key === t.key);
    return f ? { label: f.label, hint: f.hint } : t;
  } catch (e) { return t; }
}
function dueState(t) {
  if (t.done) return { t: `Done ${fmtS(t.doneOn)}`, cls: "ok", g: "done" };
  if (!t.due) return { t: "Waiting on paperwork", cls: "", g: "later" };
  const d = diffDays(TODAY, t.due);
  if (d < 0) return { t: `${-d} day${d === -1 ? "" : "s"} late`, cls: "bad", g: "now" };
  if (d === 0) return { t: "Due today", cls: "bad", g: "now" };
  if (d === 1) return { t: "Due tomorrow", cls: "warn", g: "week" };
  if (d <= 7) return { t: `Due ${new Date(Date.parse(t.due + "T12:00:00Z")).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })} ${fmtS(t.due)}`, cls: d <= 3 ? "warn" : "", g: "week" };
  return { t: `Due ${fmtS(t.due)}`, cls: "", g: "later" };
}
function openTasks() {
  const out = [];
  D().cases.forEach((c) => c.tasks.forEach((t) => { if (!t.done && !t.optional) out.push({ c, t }); }));
  return out.sort((a, b) => ((a.t.due || "9999") < (b.t.due || "9999") ? -1 : 1));
}
const lateCount = () => openTasks().filter((x) => x.t.due && x.t.due <= TODAY).length;
function checksHTML(list) { return `<div class="checks">${list.map((c) => `<div class="chk ${c.ok ? "y" : "n"}"><i aria-hidden="true">${c.ok ? "✓" : "✕"}</i><span>${esc(c.t)}</span></div>`).join("")}</div>`; }
const COLORS = { pdl: "var(--pdl)", cfra: "var(--cfra)", fmla: "var(--fmla)", short: "var(--short)", sdi: "var(--sdi)", pfl: "var(--pfl)", sick: "var(--sdi)", unpaid: "var(--unpaid)", wait: "var(--unpaid)", none: "var(--bad)" };
const fmlaCovered = () => D().company.headcount >= 50;

/* ---------- Leave types: one color and icon each, so a leave is easy to spot. Never shown to managers, since the type
   would give away the reason. ---------- */
const KIND = { bonding: "baby", pregnancy_bonding: "preg", family_care: "care", own_health: "health", sick: "sick", bereavement: "loss", repro: "loss", jury: "civic", vote: "civic", unknown: "none" };
const SVG = (d, w = 14) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
  baby: '<circle cx="12" cy="8" r="4"/><path d="M6 21c0-3.3 2.7-6 6-6s6 2.7 6 6"/>',
  preg: '<path d="M12 21V11"/><path d="M12 11C12 7 9 4 5 4c0 4 3 7 7 7z"/><path d="M12 13c0-3 2.5-5.5 6-5.5 0 3-2.5 5.5-6 5.5z"/>',
  care: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21l7.8-7.5 1-1.1a5.5 5.5 0 0 0 0-7.8z"/>',
  health: '<path d="M12 5v14M5 12h14"/>',
  sick: '<path d="M14 14.8V4a2 2 0 0 0-4 0v10.8a4 4 0 1 0 4 0z"/>',
  loss: '<path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.5 19 2c1 2 2 4.2 1 8-1.4 5.3-5.6 10-9 10z"/><path d="M2 21c0-3 1.9-5.4 5.1-6"/>',
  none: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.5"/>',
  pay: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/>',
  civic: '<path d="M3 21h18M5 21V10M19 21V10M9 21V10M15 21V10"/><path d="M2 10l10-6 10 6z"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
};
const kindOf = (reason) => KIND[reason] || "none";
const leaveTag = (reason, text) => `<span class="ltag k-${kindOf(reason)}">${SVG(ICONS[kindOf(reason)], 13)}<span>${esc(text ?? REASONS[reason].hr)}</span></span>`;
const leaveIcon = (kind) => `<span class="lic k-${kind}">${SVG(ICONS[kind], 15)}</span>`;
// A progress ring: done of total, drawn with a conic gradient.
const ring = (done, total, cls = "") => `<span class="ring ${cls}" style="--p:${total ? Math.round((done / total) * 100) : 0}%" role="img" aria-label="${done} of ${total} done"><span>${done}/${total}</span></span>`;
// Legal deadlines kept: met means done on or before the due date; missed means done late, or open past due.
function deadlineRecord() {
  let met = 0, late = 0, overdue = 0;
  D().cases.forEach((c) => c.tasks.forEach((t) => {
    if (!t.legal || !t.due || t.optional) return;
    if (t.done) (t.doneOn && t.doneOn > t.due ? late++ : met++);
    else if (t.due < TODAY) overdue++;
  }));
  return { met, late, overdue, missed: late + overdue, total: met + late + overdue };
}

/* ---------- Shared building blocks ---------- */
function timelineHTML(p) {
  if (!p.segs.length) return "";
  const s0 = p.segs.reduce((m, x) => (x.start < m ? x.start : m), p.segs[0].start);
  const e0 = p.segs.reduce((m, x) => (x.end > m ? x.end : m), p.segs[0].end);
  const span = Math.max(7, diffDays(s0, e0));
  const pos = (d) => Math.max(0, Math.min(100, (diffDays(s0, d) / span) * 100));
  const lanes = [["protect", "Job protection"], ["concurrent", "Also counts as"], ["pay", "Pay"]].filter(([k]) => p.segs.some((s) => s.lane === k));
  const ticks = []; const n = span > 60 ? 4 : 2;
  for (let i = 0; i <= n; i++) ticks.push(addDays(s0, Math.round((span * i) / n)));
  const todayIn = TODAY >= s0 && TODAY <= e0;
  return `<div class="tl" role="img" aria-label="Leave timeline">
    <div class="tl-axis">${ticks.map((d, i) => `<span class="${i > 0 && i < n ? "mid" : ""}" style="${i === n ? "left:auto;right:0;transform:none" : "left:" + pos(d) + "%"}">${fmtS(d)}</span>`).join("")}</div>
    ${lanes.map(([k, name]) => `<div class="lane"><div class="ln">${name}</div><div class="track">
      ${p.segs.filter((s) => s.lane === k).map((s) => { const w = pos(s.end) - pos(s.start); return `<div class="sg ${s.cls} ${w < 12 ? "narrow" : ""}" style="left:${pos(s.start)}%;width:${w}%" title="${esc(s.label)} · ${range(s.start, s.end)}">${esc(s.label)}</div>`; }).join("")}
      ${todayIn ? `<div class="today-line" style="left:${pos(TODAY)}%" title="Today"></div>` : ""}
    </div></div>`).join("")}
  </div>
  ${p.days ? daysList(p) : `<div class="seglist">${p.segs.map((s) => `<div><span class="sw" style="background:${COLORS[s.cls]}"></span><span><b>${esc(s.label)}</b> <span class="muted small">${esc(s.sub || "")}</span></span><span class="mono small">${range(s.start, s.end)}</span></div>`).join("")}</div>`}`;
}
// Separate days: one line per kind of day, not one line per day.
function daysList(p) {
  const full = (x) => x.h >= 7.99, one = (x) => `${fmtS(x.d)}${full(x) ? "" : ` (${x.h}h)`}`;
  const pr = p.days.filter((x) => x.protected), np = p.days.filter((x) => !x.protected);
  const rows = [];
  if (pr.length) rows.push(["cfra", "Days off, job protected", `CFRA${p.laws.includes("FMLA") ? " and FMLA" : ""}`, pr.map(one).join(", ")]);
  if (np.length) rows.push(["none", "Days off, not job protected", "", np.map(one).join(", ")]);
  if (p.pays.pfl) rows.push(["pfl", "Family leave pay", "PFL from the state for each day", ""]);
  return `<div class="seglist">${rows.map(([c, l, sub, d]) => `<div><span class="sw" style="background:${COLORS[c]}"></span><span><b>${esc(l)}</b> <span class="muted small">${esc(sub)}</span></span><span class="mono small">${esc(d)}</span></div>`).join("")}</div>`;
}
function factsHTML(p) {
  const facts = [...p.facts];
  if (!fmlaCovered()) facts.push({ t: `Federal FMLA does not apply here: it starts at 50 employees.`, c: RULES.fmla.cite });
  return `${p.warnings.map((w) => `<div class="warnbox ${w.bad ? "bad" : ""}">${esc(w.t)}</div>`).join("")}
  ${facts.length ? `<div class="notes">${facts.map((f) => `<div class="note"><span>${esc(f.t)}</span><span class="cite">${esc(f.c)}</span></div>`).join("")}</div>` : ""}`;
}
function payHTML(p) {
  if (!(p.pays.sdi || p.pays.pfl)) return "";
  const w = p.wba;
  return `<div class="infobox">${w ? `State pay estimate: about <b>${money(w.amount)} a week</b>, ${w.flat ? `the flat amount for ${money(w.weekly)} average weekly wages` : `which is ${Math.round(w.rate * 100)}% of ${money(w.weekly)} average weekly wages`}${w.capped ? " (capped at the 2026 maximum)" : ""}. The state (EDD) pays this, not the employer, and makes the final calculation.` : "The state (EDD) works out the amount from past wages."} ${p.pays.sdi ? `Disability pay claims are due within ${RULES.sdi.fileWithin} days of the first day out. ` : ""}${p.pays.pfl ? `Family leave pay claims are due within ${RULES.pfl.fileWithin} days of the first day of leave.` : ""}</div>`;
}
function eligHTML(p, reason) {
  const el = p.el, blocks = [];
  if (reason === "pregnancy_bonding") blocks.push(["Pregnancy leave", "PDL", el.pdl]);
  if (["pregnancy_bonding", "own_health", "family_care", "bonding"].includes(reason)) {
    blocks.push(["Family and medical leave", "CFRA", el.cfra]);
    if (fmlaCovered()) blocks.push(["Federal FMLA", "FMLA", el.fmla]);
  }
  if (["bereavement", "repro"].includes(reason)) blocks.push([reason === "repro" ? "Reproductive loss leave" : "Bereavement leave", "", el.short]);
  if (reason === "sick") blocks.push(["Paid sick leave", "", el.sick]);
  return `<div class="elig">${blocks.map(([n, ab, b]) => `<div><div class="panel-h"><h3>${n}${ab ? ` <span class="muted small">${ab}</span>` : ""}</h3>${b.ok ? pill("Qualifies", "ok") : pill("Does not qualify", "bad")}</div>${checksHTML(b.checks)}${b.remaining !== undefined && b.ok ? `<div class="small muted">${plural(b.remaining, "week")} left in the 12-month period</div>` : ""}</div>`).join("")}</div>`;
}
function relSelect(id, kind, val) {
  return `<div class="field"><label for="${id}">Family member</label><select id="${id}" data-bind="relation">${REL[kind].map(([k, n]) => `<option value="${k}" ${k === val ? "selected" : ""}>${n}</option>`).join("")}</select></div>`;
}
// Separate days off (own or family health): a list of days, each a full or part day, instead of a number of weeks.
const daysForm = (f) => f.pattern === "days" && DAYS_REASONS.includes(f.reason);
const HOURS_OPTS = [["", "Full day"], ["6", "6 hours"], ["4", "Half day (4 hours)"], ["2", "2 hours"], ["1", "1 hour"]];
const wdLong = (d) => new Date(d + "T00:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
function patternField(prefix, f) {
  const days = daysForm(f);
  return `<fieldset class="choice-row"><legend>How will the time off be taken?</legend>
    <label><input type="radio" name="${prefix}pat" value="block" data-bind="pattern" ${days ? "" : "checked"}> One stretch of time</label>
    <label><input type="radio" name="${prefix}pat" value="days" data-bind="pattern" ${days ? "checked" : ""}> Separate days or part days</label></fieldset>`;
}
function daysEditor(prefix, f) {
  const list = leaveDays({ dates: f.dates || [] });
  return `<div class="field daysed"><span class="lbl">Days off</span>
    ${list.length ? `<ul class="daylist">${list.map((x) => `<li><span>${wdLong(x.d)}</span><span class="muted">${x.h ? `${x.h} ${x.h === 1 ? "hour" : "hours"}` : "Full day"}</span><button class="linkish" data-day-del="${prefix}|${x.d}" aria-label="Remove ${fmt(x.d)}">Remove</button></li>`).join("")}</ul>` : `<p class="small muted" style="margin:0">No days yet. Add the first one below.</p>`}
    <div class="row-inline"><input type="date" id="${prefix}nd" aria-label="Day off" value="${esc(UI.dayDraft[prefix] || "")}"><select id="${prefix}nh" aria-label="How long">${HOURS_OPTS.map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select><button class="btn" data-day-add="${prefix}">Add day</button></div>
    <span class="hint">Add days as they are known, like treatment or appointment dates. More can be added later.</span></div>`;
}
function lengthFields(prefix, f) {
  const u = REASONS[f.reason].unit;
  if (u === "weeks" && DAYS_REASONS.includes(f.reason)) return patternField(prefix, f) + (daysForm(f) ? daysEditor(prefix, f) : `<div class="field"><label for="${prefix}wk">How many weeks?</label><input id="${prefix}wk" type="number" min="1" max="52" step="1" value="${f.weeks}" data-bind="weeks" data-num></div>`);
  if (u === "two") return `<div class="row"><div class="field"><label for="${prefix}dis">Weeks unable to work</label><input id="${prefix}dis" type="number" min="1" max="30" step="1" value="${f.disWeeks}" data-bind="disWeeks" data-num><span class="hint">Before and after the birth, as the doctor advises</span></div><div class="field"><label for="${prefix}bond">Bonding weeks after</label><input id="${prefix}bond" type="number" min="0" max="12" step="1" value="${f.bondWeeks}" data-bind="bondWeeks" data-num><span class="hint">Up to 12</span></div></div>`;
  if (u === "weeks") return `<div class="field"><label for="${prefix}wk">How many weeks?</label><input id="${prefix}wk" type="number" min="1" max="52" step="1" value="${f.weeks}" data-bind="weeks" data-num></div>`;
  if (u === "days") return `<div class="field"><label for="${prefix}dy">How many workdays?</label><input id="${prefix}dy" type="number" min="1" max="${f.reason === "jury" ? 60 : 20}" step="1" value="${f.days}" data-bind="days" data-num><span class="hint">${f.reason === "jury" ? "Court dates can change. HR can update the days later." : "They do not have to be in a row"}</span></div>`;
  if (u === "hours") return `<div class="field"><label for="${prefix}hr">How many hours?</label><input id="${prefix}hr" type="number" min="1" max="${f.reason === "vote" ? 8 : 80}" step="1" value="${f.hours}" data-bind="hours" data-num>${f.reason === "vote" ? `<span class="hint">Up to 2 hours are paid, at the start or end of the shift.</span>` : ""}</div>`;
  return "";
}
const optsFrom = (f) => {
  const o = { start: f.start, weeks: +f.weeks, disWeeks: +f.disWeeks, bondWeeks: +f.bondWeeks, days: +f.days, hours: +f.hours, relation: f.relation };
  if (!daysForm(f)) return { ...o, pattern: "block" };
  const dates = leaveDays({ dates: f.dates || [] }).map((x) => (x.h ? x : { d: x.d }));
  return { ...o, pattern: "days", dates, start: dates.length ? dates[0].d : f.start };
};
// With separate days chosen but none added yet, there is nothing to plan.
const daysEmpty = (f) => daysForm(f) && !(f.dates || []).length;
const reasonOptions = (sel, key) => Object.entries(REASONS).filter(([k]) => k !== "unknown").map(([k, r]) => `<option value="${k}" ${k === sel ? "selected" : ""}>${r[key]}</option>`).join("");

function lawRows() {
  const co = D().company, c5 = co.headcount >= 5, c50 = fmlaCovered();
  return [
    ["Family and medical leave", "CFRA", c5, "Up to 12 weeks, job protected, for an own or family health condition or a new child.", "Applies at 5 or more employees"],
    ["Pregnancy leave", "PDL", c5, "Up to 4 months while unable to work due to pregnancy. No minimum time on the job.", "Applies at 5 or more employees"],
    ["Federal FMLA", "FMLA", c50, `Runs at the same time as the state leaves.${c50 && !co.within75 ? " Employees qualify only if 50 or more employees work within 75 miles of their worksite." : ""}`, "Starts at 50 employees"],
    ["State pay while out", "SDI and PFL", true, "The state pays about 70 to 90% of wages, up to $1,765 a week in 2026. The employer does not pay this.", ""],
    ["Paid sick leave", "", true, "40 hours or 5 days a year, whichever is more, for the employee or a sick family member.", ""],
    ...(localSick(co) ? [[`${localSick(co).name} sick leave`, "City", true, `Balance can reach ${localSick(co).bal(co.headcount)} hours. ${localSick(co).use && localSick(co).use(co.headcount) !== null ? `Up to ${localSick(co).use(co.headcount)} hours can be used a year.` : "No yearly use limit: employees can use all they have earned."} Employees get whichever is more generous, the city or the state rule.`, ""]] : []),
    ["Bereavement leave", "", c5, "5 days for each family death, within 3 months.", "Applies at 5 or more employees"],
    ["Reproductive loss leave", "", c5, "5 days per loss, up to 20 a year. No documentation.", "Applies at 5 or more employees"],
  ];
}

/* ---------- Clerk helpers ---------- */
const LEN_KEYS = ["weeks", "days", "hours", "disWeeks", "bondWeeks"];
function describeDraft(d) {
  if (!d || d.reason === "unclear") return "Not sure what kind of leave this is";
  const len = d.disWeeks != null ? `${d.disWeeks} weeks unable to work, then ${d.bondWeeks} bonding` : d.weeks != null ? plural(d.weeks, "week") : d.days != null ? plural(d.days, "workday") : d.hours != null ? plural(d.hours, "hour") : "length not given";
  return [REASONS[d.reason].hr, d.relation ? relName(d.relation) : "", d.start ? `starts ${fmtS(d.start)}` : "start date not given", len].filter(Boolean).join(" · ");
}
const FIELD_NAMES = { reason: "type of leave", relation: "family member", start: "start date", length: "how long" };
function applyDraft(f, d) {
  if (!d || d.reason === "unclear") return;
  f.reason = d.reason;
  if (d.relation) f.relation = d.relation;
  if (d.start) f.start = d.start;
  LEN_KEYS.forEach((k) => { if (d[k] != null) f[k] = d[k]; });
  // Words like "a day here and there" mean separate days. The days themselves are added by the user.
  const txt = (UI.reqAI && UI.reqAI.sent) || "";
  if (DAYS_REASONS.includes(f.reason) && /here and there|separate days|some days|a day (?:a|each|every) (?:week|month)|days? (?:a|each|every|per) (?:week|month)|on and off|off and on|intermittent|appointments|treatments|chemo|dialysis|part days|half days|a few days over/i.test(txt)) {
    f.pattern = "days"; if (!(f.dates || []).length && d.start) f.dates = [{ d: d.start }];
  }
}
function unsure(d) { if (!d) return []; return Object.entries(d.confidence || {}).filter(([k, v]) => v !== "high" && !(k === "relation" && !REASONS[d.reason]?.rel)).map(([k]) => k); }
async function askClerk(text) {
  const r = await fetch("/api/intake", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  const j = await r.json().catch(() => ({ error: "Clerk did not answer. Fill in the form yourself." }));
  if (r.status === 401) { S = null; renderLogin(); throw new Error("signed out"); }
  if (!r.ok) throw new Error(j.error || "Clerk did not answer.");
  return j.draft;
}
function copilotBox() {
  const A = UI.reqAI, d = A.draft;
  let note = "";
  if (d && d.reason === "unclear") note = `<div class="cp-note warn">I could not tell what kind of time off this is. Pick it below, or add a little more detail and try again.</div>`;
  else if (d) { const u = unsure(d); note = `<div class="cp-note"><b>Here is what I understood:</b> ${esc(d.summary || describeDraft(d))}<div class="small" style="margin-top:4px">I filled in the form below.${u.length ? ` Please check what is marked in orange (${u.map((k) => FIELD_NAMES[k]).join(", ")}).` : " Check it, then send."}</div></div>`; }
  return `<div class="copilot">
    <div class="cp-h"><span class="spark" aria-hidden="true">✦</span><b>Tell us in your own words</b><span class="pill acc">Clerk</span></div>
    <textarea id="rq-text" data-ai-text rows="3" placeholder="For example: My dad is having knee surgery on Nov 12 and I need to help him for about 3 weeks.">${esc(A.text)}</textarea>
    <span class="hint">English or Spanish is fine. You do not need to name a diagnosis. Clerk sends your words to our AI provider to fill in the form; they are not used to train AI. HR sees them too.</span>
    <div class="btns"><button class="btn" data-intake ${A.busy ? "disabled" : ""}>${A.busy ? "Reading it now" : d ? "Read it again" : "Fill in the form for me"}</button></div>
    ${A.error ? `<p class="err" role="alert">${esc(A.error)}</p>` : ""}${note}
  </div>
  <div class="or"><span>${d ? "Check the details" : "Or fill in the details yourself"}</span></div>`;
}
function intakePanel(c, e) {
  const I = c.intake; if (!I) return "";
  const ai = I.ai;
  return `<section class="panel"><div class="panel-h"><h3>${I.source === "manager" ? "From the manager's note" : `In ${esc(first(e.name))}'s words`}</h3><span class="pill acc">✦ Clerk intake</span></div>
    <blockquote class="quote">${esc(I.text)}</blockquote>
    <div class="small"><span class="muted">Clerk read it as</span> <b>${esc(describeDraft(ai))}</b></div>
    <div class="small">${I.changed && I.changed.length ? `<span class="pill warn">Changed before sending: ${esc(I.changed.map((k) => FIELD_NAMES[k]).join(", "))}</span>` : `<span class="pill ok">Sent as Clerk read it</span>`}</div>
    ${ai && ai.flag ? `<div class="warnbox">${esc(ai.flag)} Clerk ignored it.</div>` : ""}
    ${ai && ai.ask && ai.ask.length ? `<div class="small"><span class="muted">Worth asking:</span> ${ai.ask.map(esc).join(" · ")}</div>` : ""}
    <p class="small muted">Clerk only drafts. Eligibility, pay and deadlines come from the rules engine.</p></section>`;
}

/* ---------- HR: Today ---------- */
function letterBtn(c, t) {
  if (S.me.role !== "hr" || !hasLetter(c, t.key)) return "";
  const sent = (c.notices || []).map((n, i) => [n, i]).filter(([n]) => n.key === t.key).pop();
  if (sent) return `<button class="btn sm linkbtn" data-letter-view="${c.id}|${sent[1]}">View letter</button>`;
  if (t.done) return "";
  return `<button class="btn sm linkbtn" data-letter="${c.id}|${t.key}">${c.drafts && c.drafts[t.key] ? "Finish letter" : "Write letter"}</button>`;
}
function taskRow(c, t, showWho, compact) {
  const s = dueState(t), tx = taskText(c, t), e = emp(c.empId);
  return `<div class="qrow ${t.done ? "done" : ""} ${UI.justDone === c.id + "|" + t.key ? "just" : ""}">
    <input type="checkbox" id="t-${c.id}-${t.key}" data-task="${c.id}|${t.key}" ${t.done ? "checked" : ""} ${!t.due && !t.done ? "disabled" : ""} aria-label="Mark done: ${esc(tx.label)}">
    <div><div class="t">${esc(tx.label)}${t.legal ? '<span class="bylaw" title="A deadline set by law">BY LAW</span>' : ""}</div>
    ${compact ? "" : `<div class="s">${showWho ? `<button class="linkish" data-open="${c.id}">${esc(e.name)}</button> ${leaveTag(c.reason)}` : esc(tx.hint || "")}</div>`}${letterBtn(c, t)}</div>
    ${compact ? (s.cls === "bad" && compact !== "first" ? pill(s.t, s.cls) : "<span></span>") : pill(s.t, s.cls)}</div>`;
}
// Plain words for a leave: the type, and who it is for when that matters.
const reasonText = (c) => ((REASONS[c.reason] || REASONS.unknown).hr) + (c.opts && c.opts.relation && REASONS[c.reason] && REASONS[c.reason].rel ? ` (${relName(c.opts.relation)})` : "");
const lengthText = (d) => { if (!d.start || !d.end) return ""; const n = diffDays(d.start, d.end); return n >= 14 ? plural(Math.round(n / 7), "week") : ""; };

// To do: one list, soonest first. One row per leave, one button per row.
function hrOverview() {
  const open = openTasks(), byCase = new Map();
  open.forEach((x) => { if (!byCase.has(x.c.id)) byCase.set(x.c.id, { c: x.c, t: x.t, n: 0 }); byCase.get(x.c.id).n++; });
  const live = (c) => !["Returned", "Done"].includes(caseStatus(c).t);
  const who = (c) => `<button class="linkish" data-open="${c.id}">${esc(emp(c.empId).name)}</button>`;
  const taskRowT = ({ c, t, n }) => {
    const s = dueState(t), tx = taskText(c, t), sent = (c.notices || []).some((x) => x.key === t.key);
    const act = hasLetter(c, t.key) && !sent ? `<button class="btn" data-letter="${c.id}|${t.key}">${c.drafts && c.drafts[t.key] ? "Finish letter" : "Write letter"}</button>`
      : t.due ? `<button class="btn" data-task-done="${c.id}|${t.key}">Mark done</button>` : `<button class="btn" data-open="${c.id}">Open</button>`;
    return { g: s.g, when: s.t, cls: s.cls, title: tx.label, sub: `${who(c)} · ${esc(reasonText(c))}${n > 1 ? ` · ${plural(n - 1, "more step")}` : ""}`, act };
  };
  const rows = { now: [], appr: [], week: [], later: [] };
  [...byCase.values()].forEach((x) => { const r = taskRowT(x); (rows[r.g] || rows.later).push(r); });
  D().cases.filter(live).forEach((c) => {
    if (c.reason === "unknown") rows.appr.push({ when: "Needs you", cls: "warn", title: `Find out what kind of leave ${first(emp(c.empId).name)} needs`, sub: `${who(c)} · flagged by a manager`, act: `<button class="btn" data-open="${c.id}">Review</button>` });
    else if (!c.approvedOn) { const d = caseDates(c); rows.appr.push({ when: "Needs approval", cls: "warn", title: `Approve ${emp(c.empId).name}'s leave`, sub: `${esc(reasonText(c))}${d.end ? `, ${range(d.start, d.end)}` : ""}`, act: `<button class="btn" data-open="${c.id}">Review</button>` }); }
  });
  const main = [...rows.now, ...rows.appr, ...rows.week], late = rows.now.filter((r) => r.cls === "bad").length;
  if (main.length) main[0].act = main[0].act.replace('class="btn"', 'class="btn primary"');
  const row = (r) => `<div class="todo-row"><span class="todo-when ${r.cls}">${esc(r.when)}</span><div class="todo-t"><b>${esc(r.title)}</b><span>${r.sub}</span></div><div class="todo-act">${r.act}</div></div>`;
  const rec = deadlineRecord();
  const sum = main.length ? `${main.length} ${main.length === 1 ? "thing needs" : "things need"} you this week.${late ? ` <b class="bad-t">${late} ${late === 1 ? "is" : "are"} late.</b>` : ""}` : "Nothing needs you this week.";
  const out = D().cases.filter((c) => ["On leave", "Out today"].includes(caseStatus(c).t));
  const soon = D().cases.filter((c) => { const d = caseDates(c); return d.start && d.start > TODAY && diffDays(TODAY, d.start) <= 30 && live(c); }).sort((a, b) => (caseDates(a).start < caseDates(b).start ? -1 : 1));
  const names = (list, withDate) => list.map((c) => `${esc(emp(c.empId).name)}${withDate ? " " + fmtS(caseDates(c).start) : ""}`).join(", ");
  const fd = firstDay();
  return `${fd || `<div class="todo-head"><h2 class="greet">${greeting()}, ${esc(first(S.me.name))}</h2><p class="sumline">${sum}</p>${rec.total ? `<p class="small muted rec-line">${rec.met} of ${rec.total} legal deadlines met on time.</p>` : ""}</div>`}
  ${fd && !D().cases.length ? "" : `<section class="todo" aria-label="Your to-do list">
    ${main.length ? main.map(row).join("") : `<div class="allclear"><span class="ac-ic">${SVG(ICONS.check, 30)}</span><b>All caught up</b><span class="muted">${rows.later.length ? "Nothing is due this week." : "Nothing to do. New leave requests will add their steps here."}</span></div>`}
    ${rows.later.length ? `<details class="todo-later"><summary><span>${plural(rows.later.length, "more leave")} with steps later, none due this week</span><span class="linkish">Show them</span></summary>${rows.later.map(row).join("")}</details>` : ""}
  </section>
  <p class="outline">${out.length ? `<span><b>Out today:</b> ${names(out)}</span>` : `<span><b>Out today:</b> nobody</span>`}${soon.length ? `<span><b>Starting soon:</b> ${names(soon, true)}</span>` : ""}<button class="linkish" data-tab="cases">All leaves</button></p>`}`;
}

// A new real workspace opens on a welcome and three setup steps, until they are done.
function setupSteps() {
  if (!ORG() || !CAP("settings")) return null;
  const co = D().company, hc = co.headcount;
  if (CAP("users") && UI.users.list === null && UI._usersFor !== S.space.id) { UI._usersFor = S.space.id; loadUsers(); }
  const mgrs = (UI.users.list || []).filter((m) => m.role === "mgr").length;
  return [
    { t: "Tell us about your company", ok: (D().log || []).some((l) => /company setting/i.test(l.text)), s: "Your headcount and city decide which California leave laws apply. About 2 minutes.",
      done: `Done. ${hc} employees, so ${hc >= 5 ? "CFRA applies" : "CFRA does not apply yet"}${hc >= 50 ? " and so does federal FMLA" : " and federal FMLA does not"}.`, btn: `<button class="btn primary" data-tab="settings">Open settings</button>` },
    { t: "Bring in your employees", ok: D().employees.length >= 2, s: "Upload the list your payroll system exports, Excel or CSV. You check every row before anything is saved. About 5 minutes.",
      done: `Done. ${plural(D().employees.length, "employee")} on file.`, btn: `<button class="btn primary" data-setup-import>Upload a file</button>` },
    { t: "Invite your managers", ok: mgrs > 0, s: "They sign in with Google or an emailed link, and see dates only, never reasons. About 2 minutes.",
      done: `Done. ${plural(mgrs, "manager")} invited.`, btn: CAP("users") ? `<button class="btn primary" data-tab="access">Invite managers</button>` : "" },
  ];
}
function firstDay() {
  const steps = setupSteps(); if (!steps) return "";
  const n = steps.filter((x) => x.ok).length; if (n === steps.length) return "";
  const next = steps.findIndex((x) => !x.ok);
  return `<section class="firstday" aria-label="Getting set up">
    <div class="fd-hero"><div><h2>${n ? `Nice progress, ${esc(first(S.me.name))}.` : `Welcome, ${esc(first(S.me.name))}.`} Let's get ${esc(D().company.name)} ready.</h2>
      <p>Three short steps, about 10 minutes in all. After that, Leave Ledger tells you what is due and drafts what you send. You can stop and come back any time.</p></div>
      <span class="ring" style="--p:${Math.round((n / steps.length) * 100)}%" role="img" aria-label="${n} of ${steps.length} steps done"><span>${n} of ${steps.length}</span></span></div>
    ${steps.map((x, i) => `<div class="fd-step ${x.ok ? "done" : i === next ? "next" : ""}"><span class="n" aria-hidden="true">${x.ok ? SVG(ICONS.check, 20) : i + 1}</span><div><b>${esc(x.t)}</b><span class="s">${esc(x.ok ? x.done : x.s)}</span></div>${!x.ok && i === next ? x.btn : ""}</div>`).join("")}
    <div class="fd-more"><div><b>Want to see how it works first?</b><span class="small muted">Short walkthroughs for HR, managers and employees, made with a made-up company.</span><button class="linkish" data-tab="guide">Open the Guide</button></div>
      <div><b>Someone already needs leave?</b><span class="small muted">Skip ahead and plan it now. Leave Ledger works out the dates, the pay and every notice you owe.</span><button class="linkish" data-tab="plan">Plan a leave</button></div></div>
  </section>`;
}

// The cards at the top of Today: the deadline record, today's steps, and first-week setup in a new workspace.
function hrCards(now) {
  const r = deadlineRecord(), cards = [];
  if (r.total) cards.push(`<div class="kcard rec"><span class="label">Legal deadlines met on time</span><span class="big">${r.met} of ${r.total}</span><span class="small">${r.overdue ? `${r.overdue} overdue now. Clear the red items below.` : r.late ? `${r.late} done late. Everything else on time.` : "None missed. Every one was on time."}</span></div>`);
  let doneToday = 0; D().cases.forEach((c) => c.tasks.forEach((t) => { if (t.done && !t.optional && t.doneOn === TODAY) doneToday++; }));
  const total = doneToday + now.length;
  cards.push(`<div class="kcard row">${total ? ring(doneToday, total, now.length ? "" : "ok") : `<span class="ring ok" style="--p:100%" aria-hidden="true"><span>${SVG(ICONS.check, 20)}</span></span>`}<div><b>Today's steps</b><span class="small muted">${!total ? "Nothing due today." : now.length ? `${now.length} left to do now.` : "All done for today. Nice work."}</span></div></div>`);
  return `<div class="kcards">${cards.join("")}</div>`;
}

/* ---------- HR: Leaves ---------- */
function hrCases() {
  if (UI.caseId) return hrCase(D().cases.find((c) => c.id === UI.caseId));
  const F = UI.leavesFilter || "open", q = (UI.leavesQ || "").toLowerCase();
  const groups = { open: (s) => s.t !== "Returned", past: (s) => s.t === "Returned", all: () => true };
  const shown = D().cases.filter((c) => groups[F](caseStatus(c)) && (!q || emp(c.empId).name.toLowerCase().includes(q)));
  const count = (k) => D().cases.filter((c) => groups[k](caseStatus(c))).length;
  return `<div class="head"><div><h2>Leaves</h2><p>Everyone on leave or asking for it.</p></div></div>
  <div class="filters"><div class="seg" role="group" aria-label="Show">${[["open", "Current and upcoming"], ["past", "Returned"], ["all", "All"]].map(([k, n]) => `<button data-lfilter="${k}" aria-pressed="${F === k}">${n} <span class="muted">${count(k)}</span></button>`).join("")}</div>
    ${D().cases.length > 8 ? `<input type="search" id="lv-q" placeholder="Find an employee" value="${esc(UI.leavesQ || "")}" aria-label="Find an employee">` : ""}</div>
  <section class="panel"><div class="tw"><table class="cards"><thead><tr><th>Employee</th><th>Leave</th><th>Dates</th><th>Status</th></tr></thead><tbody>
  ${shown.map((c) => { const d = caseDates(c), s = caseStatus(c), e = emp(c.empId); const late = c.tasks.filter((t) => !t.done && !t.optional && t.due && t.due < TODAY).length;
    const st = late ? pill(`${plural(late, "step")} late`, "bad") : c.reason === "unknown" ? pill("Needs you", "warn") : !c.approvedOn && s.t !== "Returned" ? pill("Needs approval", "warn") : pill(s.t, s.cls);
    return `<tr class="click" data-open="${c.id}" tabindex="0"><td class="full"><div class="person">${avatar(e, "sm")}<div><b>${esc(e.name)}</b><div class="small muted">${esc(e.role)}</div></div></div></td><td data-l="Leave">${esc(reasonText(c))}</td><td data-l="Dates">${d.end ? range(d.start, d.end) : '<span class="muted">Not set yet</span>'}</td><td data-l="Status">${st}</td></tr>`; }).join("") || `<tr><td colspan="4" class="muted">${D().cases.length ? "Nothing here." : "No leaves yet."}</td></tr>`}
  </tbody></table></div></section>`;
}
/* ---------- EDD filing help ---------- */
const ext = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(text)} <span aria-hidden="true">↗</span></a>`;
function eddPanel(c, p, mine) {
  const E2 = eddSteps(c, p); if (!E2) return "";
  const done = c.edd || {};
  return `<div class="edd" ${mine ? `id="edd-${c.id}"` : ""}><div class="label" style="margin-bottom:8px">${mine ? "Getting paid by the state" : `State pay claims · ${esc(first(emp(c.empId).name))}'s checklist`}</div>
    ${!mine ? `<p class="small muted" style="margin:0 0 8px">The employee files these with EDD and ticks them off on their leave page. You can see where they are.</p>` : ""}
    ${E2.claims.map((cl) => { const n = cl.steps.filter((x) => done[x.id]).length;
      return `<div class="claim"><div class="claim-h"><b>${esc(cl.title)}</b><span class="small muted">${n} of ${cl.steps.length} done · file ${fmtS(cl.window.from)} to ${fmtS(cl.window.to)}</span></div>
      <ol class="eddsteps">${cl.steps.map((x) => `<li class="${done[x.id] ? "done" : ""}"><label class="check"><input type="checkbox" data-edd="${c.id}|${x.id}" ${done[x.id] ? "checked" : ""}><span><b>${esc(x.t)}</b><span class="small muted d">${esc(x.d)}${x.link ? ` ${ext(x.link, "EDD page")}` : ""}</span></span></label></li>`).join("")}</ol>
      ${cl.note ? `<p class="small muted">${esc(cl.note)} ${cl.notes ? ext(cl.notes, "EDD pregnancy FAQ") : ""}</p>` : ""}
      <p class="small">${ext(cl.link, "How to file online")} · ${ext(cl.mail, "File by mail instead")}</p></div>`; }).join("")}
  </div>`;
}

/* ---------- Guide: walkthroughs, California leave explainer, which-leave wizard ---------- */
const NEEDS = [
  ["own_health", "My own health", "An illness, injury, surgery or mental health care"],
  ["pregnancy_bonding", "I'm pregnant", "Prenatal care, birth and recovery, then time with the baby"],
  ["bonding", "A new child", "Birth, adoption or foster placement"],
  ["family_care", "Caring for family", "Someone close to me is seriously ill or injured"],
  ["bereavement", "A death in the family", ""],
  ["repro", "A pregnancy loss", "Miscarriage, stillbirth, or a failed adoption, surrogacy or IVF"],
  ["sick", "A sick day or appointment", "For me or a family member"],
  ["jury", "Jury duty or a court date", "A jury summons, or a subpoena to be a witness"],
  ["vote", "Time to vote", "Up to 2 paid hours on election day"],
  ["other", "Something else", "Vacation, moving, a personal day"],
];
function guideView() {
  const hr = S.me.role === "hr", W = UI.wiz;
  if (W && W.step) return wizardView();
  return `<div class="head"><div><h2>Guide</h2><p>How Leave Ledger works, and California leave in a few minutes.</p></div></div>
  <section class="panel wiz-start"><h3>Which leave fits me?</h3><p class="muted">Answer two or three questions. You will see what you qualify for, what the state pays, and what to do next, before anything is sent.</p><button class="btn primary" data-wiz-start>Start</button></section>
  ${walkthroughView()}
  <section class="panel"><h3>California leave in a few minutes</h3>
    <p class="muted">Most California employers with 5 or more employees owe these leaves. The state, not your employer, pays for the longer ones through EDD.</p>
    <div class="leavecards">${LEAVES.map((l) => `<article class="lcard"><h4>${esc(l.title)}</h4><div class="small muted">${esc(l.law)}</div>
      <dl><dt>How long</dt><dd>${esc(l.time)}</dd><dt>Pay</dt><dd>${esc(l.pay)}</dd><dt>Who qualifies</dt><dd>${esc(l.who)}</dd></dl><p class="small">${esc(l.more)}</p></article>`).join("")}</div>
  </section>
  <div class="grid2 even"><section class="panel"><h3>Your rights</h3><ul class="plain">${RIGHTS.map((r) => `<li>${esc(r)}</li>`).join("")}</ul></section>
  <section class="panel"><h3>Getting paid by the state</h3><p class="small">State Disability Insurance (SDI) pays while you cannot work because of your own health or pregnancy. Paid Family Leave (PFL) pays while you bond with a new child or care for family. Both come from EDD, usually about 70 to 90% of your wages, up to $1,765 a week in 2026.</p>
    <ul class="plain small guide-links"><li>${ext(EDD.diOnline, "How to file for disability pay")}</li><li>${ext(EDD.pflOnline, "How to file for Paid Family Leave")}</li><li>${ext(EDD.pregnancy, "Pregnancy and EDD")}</li><li>${ext(EDD.pay, "What EDD pays")}</li></ul></section></div>`;
}
// Step-by-step walkthrough for this kind of user. One screen at a time; the user moves on when ready.
let WALK = null;
function walkthroughView() {
  if (WALK === null) { WALK = false; fetch("/guides/walkthroughs.json").then((r) => r.json()).then((j) => { WALK = j; if (UI.tab === "guide") render(); }).catch(() => {}); }
  if (!WALK) return "";
  // Only HR may look at other roles' walkthroughs. Managers and employees always get their own.
  const own = S.me.role, allowed = own === "hr" ? ["hr", "mgr", "emp"] : [own];
  const key = UI.walk && allowed.includes(UI.walk.flow) && WALK[UI.walk.flow] ? UI.walk.flow : own, F = WALK[key]; if (!F) return "";
  const i = Math.min(UI.walk && UI.walk.flow === key ? UI.walk.i : 0, F.steps.length - 1), st = F.steps[i];
  const others = own === "hr" ? [["hr", "HR"], ["mgr", "Managers"], ["emp", "Employees"]] : [];
  return `<section class="panel walk" aria-roledescription="walkthrough">
    <div class="panel-h"><div><h3>${esc(F.title)}</h3><p class="small muted" style="margin:2px 0 0">${esc(F.intro)}</p></div>
      ${others.length ? `<div class="seg" role="group" aria-label="Walkthrough for">${others.map(([k, n]) => `<button data-walk-flow="${k}" aria-pressed="${k === key}">${n}</button>`).join("")}</div>` : ""}</div>
    <div class="walk-body"><div class="walk-img"><img src="${esc(st.img)}" alt="${esc(st.t)}" width="1100" height="760"></div>
      <div class="walk-text"><div class="small muted">Step ${i + 1} of ${F.steps.length}</div><h4>${esc(st.t)}</h4><p>${esc(st.d)}</p>
        <div class="btns"><button class="btn" data-walk="-1" ${i === 0 ? "disabled" : ""}>Back</button><button class="btn primary" data-walk="1" ${i === F.steps.length - 1 ? "disabled" : ""}>Next</button></div>
        <div class="walk-dots" role="group" aria-label="Go to step">${F.steps.map((x, k) => `<button data-walk-to="${k}" aria-label="Step ${k + 1}: ${esc(x.t)}" aria-current="${k === i}"></button>`).join("")}</div></div></div>
  </section>`;
}
function wizardView() {
  const W = UI.wiz, me = emp(S.me.empId), co = D().company;
  if (!me) return `<div class="head"><div><button class="linkish" data-wiz-close>← Guide</button><h2 style="margin-top:8px">Which leave fits me?</h2></div></div><section class="panel"><p>Your sign-in is not linked to an employee record yet, so there is nothing to check against. Ask HR to link it on the Users tab.</p></section>`;
  const back = `<button class="btn sm" data-wiz-back>Back</button>`;
  const head = (n, t) => `<div class="head"><div><button class="linkish" data-wiz-close>← Guide</button><h2 style="margin-top:8px">${esc(t)}</h2><p>Step ${n} of 3</p></div></div>`;
  if (W.step === 1) return `${head(1, "What is going on?")}<section class="panel"><div class="choices">${NEEDS.map(([k, t, d]) => `<button class="choice" data-wiz-need="${k}"><b>${esc(t)}</b>${d ? `<span class="small muted">${esc(d)}</span>` : ""}</button>`).join("")}</div></section>`;
  if (W.need === "other") return `${head(2, "That is usually not a protected leave")}<section class="panel"><p>Vacation, moving and personal days are not covered by California leave laws. They follow your company's policy.</p><p class="muted">Ask HR about it directly, or use sick leave if you or a family member are ill.</p><div class="btns">${back}<button class="btn" data-wiz-close>Back to the guide</button></div></section>`;
  const R = REASONS[W.need];
  if (W.step === 2) return `${head(2, "A few details")}<section class="panel" data-form="wiz">
    ${R.rel ? relSelect("wz-rel", R.rel, W.relation) : ""}
    ${W.need === "pregnancy_bonding" ? `<div class="field"><label for="wz-due">Due date</label><input type="date" id="wz-due" data-bind="due" value="${esc(W.due)}"><span class="hint">Doctors usually take you off work up to 4 weeks before the due date, and for 6 weeks after (8 after a cesarean).</span></div>
      <label class="check"><input type="checkbox" data-bind="bond" ${W.bond ? "checked" : ""}>I also want time to bond with the baby after</label>`
      : `${daysForm({ ...W, reason: W.need }) ? "" : `<div class="field"><label for="wz-start">First day off</label><input type="date" id="wz-start" data-bind="start" value="${esc(W.start)}"></div>`}${lengthFields("wz-", { ...W, reason: W.need })}`}
    <div class="btns">${back}<button class="btn primary" data-wiz-next>See what I get</button></div></section>`;
  // Step 3: the plan from the rules engine, for this employee.
  const o = wizOpts(W), p = buildPlan(me, co, W.need, o), prot = p.segs.filter((s) => s.lane === "protect" && s.cls !== "none");
  const fake = { reason: W.need, opts: o, edd: {} }, wba = weeklyBenefit(me, co);
  const E3 = eddSteps(fake, p);
  return `${head(3, "Here is what you would get")}<section class="panel"><div class="panel-h"><h3>${esc(R.emp)}</h3></div>${timelineHTML(p)}
    <ul class="plain">${p.days ? `<li>${plural(p.days.length, "day")} off, ${+p.daysHours.toFixed(1)} hours in all. ${prot.length === p.days.length ? "Your job is protected on every one of these days." : prot.length ? `Your job is protected on ${plural(prot.length, "day")} of them.` : "These days are not job protected by state law. HR will go over your options."}</li>${p.pays.pfl ? "<li>Paid Family Leave can pay for each of these days. You file once, then report the days.</li>" : "<li>Sick leave can cover these days.</li>"}` : prot.length ? `<li>${(() => { const a = prot[0].start, z = addDays(prot[prot.length - 1].end, -1); return z <= a ? `Your job is protected on <b>${fmtS(a)}</b>.` : `Your job is protected from <b>${fmtS(a)}</b> to <b>${fmtS(z)}</b>.`; })()}</li>` : `<li>This time is not job protected by state law. Ask HR about company policy.</li>`}
      ${wba && (p.pays.sdi || p.pays.pfl) ? `<li>The state may pay you about <b>${money(wba.amount)} a week</b>${p.pays.sdi ? ", after a 7-day wait" : ""}. EDD decides the final amount.</li>` : ""}
      ${["own_health", "family_care", "bonding"].includes(W.need) && !p.el.cfra.ok ? `<li>You may not qualify for job-protected family leave yet. It needs 12 months here and 1,250 hours worked in the last year. HR will confirm, and state pay can still apply.</li>` : ""}
      ${W.need === "pregnancy_bonding" && W.bond && !p.el.cfra.ok ? `<li>Your pregnancy leave is protected from day one. Bonding time after it may not be job protected yet, because that needs 12 months and 1,250 hours. State pay can still apply.</li>` : ""}
      ${W.need === "sick" ? `<li>You have about <b>${plural(Math.floor(sickUsable(me, co)), "hour")}</b> of sick leave you can use now.</li>` : ""}
      ${W.need === "jury" ? `<li>Your job is protected while you serve on a jury or appear as a witness, at any company size, as long as you tell HR ahead of time.</li><li>The time is unpaid unless your company pays it, but you can use vacation, personal leave or comp time. HR may ask for a copy of the summons.</li>` : ""}
      ${W.need === "vote" ? `<li>If you do not have enough time outside work to vote, up to <b>2 hours</b> are paid, at the start or end of your shift.</li><li>Tell HR at least 2 working days before the election if you can.</li>` : ""}</ul>
    ${E3 ? `<p class="small muted">After you send it, your leave page will walk you through filing with EDD: ${E3.claims.map((x) => `${esc(x.title)}, between ${fmtS(x.window.from)} and ${fmtS(x.window.to)}`).join("; ")}.</p>` : ""}
    <p class="small muted">Nothing is sent yet. On the next screen you can check the request, then send it to HR. Your manager only ever sees the dates.</p>
    <div class="btns">${back}<button class="btn primary" data-wiz-use>Use this for my request</button></div></section>`;
}
function wizOpts(W) {
  if (daysForm({ ...W, reason: W.need })) { const o = optsFrom({ ...W, reason: W.need }); return { ...o, relation: W.relation || "parent" }; }
  if (W.need === "pregnancy_bonding") { const due = W.due || addDays(TODAY, 60); return { start: addDays(due, -28), disWeeks: 10, bondWeeks: W.bond ? 12 : 0, weeks: 4, days: 5, hours: 8, relation: "parent" }; }
  return { start: W.start, weeks: +W.weeks || 4, disWeeks: 10, bondWeeks: 12, days: +W.days || 3, hours: +W.hours || 8, relation: W.relation || "parent" };
}

/* ---------- HR: change dates, mark returned ---------- */
function changePanel(c) {
  const d = caseDates(c), started = c.opts.start <= TODAY;
  return `<section class="panel"><h3>Change this leave</h3>
    <p class="small muted">New dates or length? Steps already done stay done, and open deadlines move with the new plan.</p>
    ${(() => { const f = ceForm(c); return `${daysForm(f) ? "" : `<div class="field"><label for="ce-start">First day off</label><input type="date" id="ce-start" value="${c.opts.start}"></div>`}${lengthFields("ce-", f)}`; })()}
    <div class="btns"><button class="btn" data-change="${c.id}">Save new dates</button></div>
    <div class="sendrow">${c.returnedOn
      ? `<p class="small" style="margin:0">Came back on <b>${fmt(c.returnedOn)}</b>.</p><button class="btn sm" data-unreturn="${c.id}">Undo</button>`
      : started ? `<div class="field"><label for="ce-back">Came back to work on</label><input type="date" id="ce-back" value="${TODAY < d.end ? TODAY : d.end}" min="${c.opts.start}" max="${TODAY}"></div><button class="btn" data-returned="${c.id}">Mark returned</button>`
      : `<p class="small muted" style="margin:0">You can mark the return once the leave has started.</p>`}</div>
    <div class="btns" style="justify-content:flex-end"><button class="btn sm danger" data-delete="${c.id}">Delete this leave</button></div>
  </section>`;
}
// The change form keeps its own copy of the pattern and days until saved.
function ceForm(c) {
  if (!UI.ce || UI.ce.caseId !== c.id) UI.ce = { caseId: c.id, pattern: isDays(c.reason, c.opts) ? "days" : "block", dates: (c.opts.dates || []).map((x) => ({ ...x })) };
  return { ...c.opts, reason: c.reason, pattern: UI.ce.pattern, dates: UI.ce.dates };
}
function readChange() {
  const g = (id) => document.getElementById(id), n = (id) => (g(id) ? +g(id).value : undefined), o = { start: g("ce-start")?.value };
  for (const [id, k] of [["ce-dis", "disWeeks"], ["ce-bond", "bondWeeks"], ["ce-wk", "weeks"], ["ce-dy", "days"], ["ce-hr", "hours"]]) if (g(id)) o[k] = n(id);
  if (UI.ce && document.querySelector('input[name="ce-pat"]')) {
    if (UI.ce.pattern === "days") { const dates = leaveDays({ dates: UI.ce.dates }); return { pattern: "days", dates: dates.map((x) => (x.h ? x : { d: x.d })), start: dates.length ? dates[0].d : o.start }; }
    o.pattern = "block";
  }
  return o;
}

/* ---------- HR: letters ---------- */
function openLetter(caseId, key) {
  const c = D().cases.find((x) => x.id === caseId); if (!c) return;
  const e = emp(c.empId), draft = (c.drafts || {})[key] || draftLetter(key, c, e, D().company, c.reason === "unknown" ? { el: null } : planFor(c), TODAY, S.me.name);
  if (!draft) return;
  UI.letter = { caseId, key, subject: draft.subject, body: draft.body, sentOn: TODAY, method: "app", view: null, saved: !!(c.drafts || {})[key] };
  UI.tab = "cases"; UI.caseId = caseId;
}
const METHODS = { app: "Through Leave Ledger", email: "Email I sent myself", hand: "In person", mail: "Mail", other: "Other" };
const tstamp = (iso) => iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Los_Angeles" }) + " PT" : "";
// Proof of delivery: every step from sending to the employee confirming receipt, with times.
function deliveryTrail(n, e) {
  const nm = first(e.name), rows = [];
  rows.push([true, `Sent ${n.method === "app" ? "through Leave Ledger" : (METHODS[n.method] || n.method).toLowerCase()} by ${n.by}`, n.at ? tstamp(n.at) : fmt(n.sentOn)]);
  if (n.method === "app") rows.push(n.emailStatus === "sent" ? [true, `Emailed to ${n.emailTo}`, tstamp(n.emailAt)] : n.emailStatus === "failed" ? [false, `Email to ${n.emailTo} did not go through`, tstamp(n.emailAt)] : [null, S.space.kind === "org" ? (S.mail && S.mail.on ? `No email on file for ${nm}, so only in Leave Ledger` : "Shown in Leave Ledger (email not set up)") : "Shown in Leave Ledger (sample data, no real email)", ""]);
  rows.push(n.seenAt ? [true, `${nm} opened it in Leave Ledger`, tstamp(n.seenAt)] : [false, `${nm} has not opened it yet`, ""]);
  rows.push(n.ackAt ? [true, `${nm} confirmed receiving it`, tstamp(n.ackAt)] : [false, "Receipt not confirmed yet", ""]);
  return rows;
}
const trailHTML = (n, e) => `<ol class="trail">${deliveryTrail(n, e).map(([ok, t, w]) => `<li class="${ok === true ? "ok" : ok === false ? "no" : ""}"><span class="dot" aria-hidden="true">${ok === true ? "✓" : ok === false ? "" : "·"}</span><span>${esc(t)}</span>${w ? `<span class="small muted">${esc(w)}</span>` : ""}</li>`).join("")}</ol>`;
const proofPill = (n) => n.ackAt ? pill("✓ Receipt confirmed", "ok") : n.seenAt ? pill("Opened, not confirmed", "warn") : pill("Not opened yet", "");
function letterPanel(c) {
  const L = UI.letter; if (!L || L.caseId !== c.id) return "";
  const e = emp(c.empId);
  if (L.view != null) {
    const n = (c.notices || [])[L.view]; if (!n) return "";
    return `<section class="panel letter" aria-label="Sent letter"><div class="panel-h"><h3>${esc(n.subject)}</h3><button class="btn sm" data-letter-close>Close</button></div>
      <div class="proof"><div class="panel-h"><b>Proof of delivery</b>${proofPill(n)}</div>${trailHTML(n, e)}</div>
      <div class="letter-text">${esc(n.body)}</div>
      <div class="btns"><button class="btn sm" data-letter-copy>Copy</button><button class="btn sm" data-letter-print>Print</button></div></section>`;
  }
  return `<section class="panel letter" aria-label="Letter to ${esc(e.name)}"><div class="panel-h"><h3>${esc(LETTERS[L.key])} · to ${esc(e.name)}</h3><button class="btn sm" data-letter-close>Close</button></div>
    <p class="small muted">A first draft from the details of this leave. Read it and change anything that is not right. Send it through Leave Ledger to get proof of delivery: ${esc(first(e.name))} reads it on their leave page${S.space.kind === "org" && S.mail && S.mail.on ? " and gets it by email" : ""}, and confirms receipt.</p>
    <div class="field"><label for="lt-subject">Subject</label><input type="text" id="lt-subject" value="${esc(L.subject)}" maxlength="200"></div>
    <div class="field"><label for="lt-body">Letter</label><textarea id="lt-body" class="letter-edit" rows="18">${esc(L.body)}</textarea></div>
    <div class="btns"><button class="btn sm" data-letter-save>${L.saved ? "Save changes" : "Save draft"}</button><button class="btn sm" data-letter-copy>Copy</button><button class="btn sm" data-letter-print>Print</button><button class="btn sm" data-letter-reset>Start over</button></div>
    <div class="sendrow">${L.method === "app" ? "" : `<div class="field"><label for="lt-on">Sent on</label><input type="date" id="lt-on" value="${esc(L.sentOn)}" max="${TODAY}"></div>`}
      <div class="field"><label for="lt-how">How</label><select id="lt-how">${Object.entries(METHODS).map(([k, v]) => `<option value="${k}" ${L.method === k ? "selected" : ""}>${v}</option>`).join("")}</select></div>
      <button class="btn primary" data-letter-send>${L.method === "app" ? "Send" : "Mark as sent"}</button></div>
    <p class="small muted">${L.method === "app" ? "Sending completes this step and keeps a copy with a delivery record." : `Marking it sent completes this step and keeps a copy. ${esc(first(e.name))} can still confirm receipt on their leave page.`}</p></section>`;
}
function lettersSent(c) {
  const list = c.notices || []; if (!list.length) return "";
  return `<section class="panel"><h3>Letters sent</h3><div class="queue">${list.map((n, i) => `<div class="qrow" style="grid-template-columns:minmax(0,1fr) auto"><div><div class="t" style="font-weight:500">${esc(n.subject)}</div><div class="s">${fmt(n.sentOn)} · ${esc(METHODS[n.method] || n.method)}</div><div style="margin-top:4px">${proofPill(n)}</div></div><button class="btn sm" data-letter-view="${c.id}|${i}">View</button></div>`).reverse().join("")}</div></section>`;
}
function readLetterFields() {
  const L = UI.letter; if (!L) return;
  const g = (id) => document.getElementById(id);
  if (g("lt-subject")) L.subject = g("lt-subject").value;
  if (g("lt-body")) L.body = g("lt-body").value;
  if (g("lt-on")) L.sentOn = g("lt-on").value || TODAY;
  if (g("lt-how")) L.method = g("lt-how").value;
}
function letterText() {
  const L = UI.letter, c = D().cases.find((x) => x.id === L.caseId);
  if (L.view != null) { const n = c.notices[L.view], e = emp(c.empId); return { subject: n.subject, body: n.body + "\n\n\nProof of delivery\n" + deliveryTrail(n, e).map(([ok, t, w]) => `${ok === true ? "[x]" : "[ ]"} ${t}${w ? " · " + w : ""}`).join("\n") }; }
  return { subject: L.subject, body: L.body };
}
function printLetter() {
  const { subject, body } = letterText();
  const f = document.createElement("iframe");
  f.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
  document.body.appendChild(f);
  const d = f.contentDocument;
  d.open(); d.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(subject)}</title><style>body{font:12pt/1.5 Georgia,serif;margin:1in;color:#000}pre{white-space:pre-wrap;font:inherit}</style></head><body><pre>${esc(body)}</pre></body></html>`); d.close();
  setTimeout(() => { f.contentWindow.focus(); f.contentWindow.print(); setTimeout(() => f.remove(), 1000); }, 50);
}

// One leave: what it is, the three answers HR needs, the next step, and everything else folded under More.
function hrCase(c) {
  if (!c) { UI.caseId = null; return hrCases(); }
  if (UI.caseOpenFor !== c.id) { UI.caseOpenFor = c.id; UI.caseOpen = {}; }
  const e = emp(c.empId), s = caseStatus(c), d = caseDates(c), O = UI.caseOpen;
  const openTs = c.tasks.filter((t) => !t.done && !t.optional).sort((a, b) => ((a.due || "9999") < (b.due || "9999") ? -1 : 1));
  const sec = (key, title, note, body) => body ? `<details class="more-sec" id="more-${key}" data-mkey="${key}" ${O[key] ? "open" : ""}><summary><span class="ms-t">${title}</span><span class="ms-n">${note}</span></summary><div class="ms-b">${body}</div></details>` : "";
  const steps = `<div class="queue">${c.tasks.map((t) => taskRow(c, t, false)).join("")}</div>`;
  const stepsNote = openTs.length ? `${plural(openTs.length, "step")} open${openTs[0].due ? `, next due ${fmtS(openTs[0].due)}` : ""}` : "All done";
  const notes = `<div class="field"><label for="hrnote" class="sr-only">Private HR notes</label><textarea id="hrnote" data-casenote="${c.id}" placeholder="Only HR sees this. Saves when you click away.">${esc(c.hrNote || "")}</textarea></div>`;
  const summary = [reasonText(c), d.end ? range(d.start, d.end) : "", lengthText(d)].filter(Boolean).join(" · ");
  const head = `<div class="case-head"><button class="linkish" data-back>← All leaves</button><div class="person" style="margin-top:12px">${avatar(e, "lg")}<div><h2>${esc(e.name)}</h2><p class="case-sum">${esc(summary)}</p></div><span class="case-pill">${pill(s.t, s.cls)}</span></div></div>`;
  if (c.reason === "unknown") {
    const CV = UI.conv.caseId === c.id ? UI.conv : { draft: null }, cd = CV.draft && CV.draft.reason !== "unclear" ? CV.draft : null;
    const next = `<section class="panel nextstep"><span class="eyebrow">Next step</span><h3>What kind of leave is this?</h3><p class="muted small">${esc(emp(e.mgr)?.name || "A manager")} flagged this on ${fmt(c.requested)}${c.notes ? `: “${esc(c.notes)}”` : ""}. Talk with ${esc(first(e.name))}, then pick the leave type to see the plan and the notices you owe.</p>
      ${S.ai.on && c.notes ? `<div class="btns"><button class="btn" data-suggest="${c.id}" ${CV.busy ? "disabled" : ""}>✦ ${CV.busy ? "Reading the note" : "Suggest from the manager's note"}</button></div>` : ""}
      ${CV.error ? `<p class="err">${esc(CV.error)}</p>` : ""}${CV.draft ? `<div class="cp-note">${CV.draft.reason === "unclear" ? "The note does not say enough to tell. Ask the employee." : `<b>Clerk suggests:</b> ${esc(describeDraft(CV.draft))}. Check it before saving.`}</div>` : ""}
      <div class="row"><div class="field"><label for="cv-reason">Leave type</label><select id="cv-reason">${reasonOptions(cd ? cd.reason : "own_health", "hr")}</select></div><div class="field"><label for="cv-start">Start date</label><input type="date" id="cv-start" value="${cd && cd.start ? cd.start : addDays(TODAY, 7)}"></div></div>
      <div class="btns"><button class="btn primary" data-convert="${c.id}">Set leave type</button></div></section>`;
    return `<div class="case1">${head}${letterPanel(c)}${next}<h3 class="more-h">More</h3><div class="more-list">
      ${sec("steps", "All HR steps", stepsNote, steps)}${sec("notes", "Private HR notes", c.hrNote ? "1 note" : "None", notes)}
      ${sec("delete", "Delete this leave", "", `<div class="btns"><button class="btn sm danger" data-delete="${c.id}">Delete this leave</button></div>`)}</div></div>`;
  }
  const p = planFor(c);
  const prot = p.segs.filter((x) => x.lane === "protect" && x.cls !== "none");
  const job = p.days ? (() => { const n = p.days.filter((x) => x.protected).length; return n === p.days.length ? "Protected on every day" : n ? `Protected on ${n} of ${p.days.length} days` : "Not job protected"; })()
    : !prot.length ? "Not job protected" : prot.reduce((m, x) => (x.end > m ? x.end : m), prot[0].end) >= d.end ? "Protected the whole time" : `Protected to ${fmtS(addDays(prot.reduce((m, x) => (x.end > m ? x.end : m), prot[0].end), -1))}`;
  const paySeg = p.segs.find((x) => x.lane === "pay");
  // Only quote the state's weekly amount when state disability or Paid Family Leave actually covers this leave.
  const statePays = p.pays.sdi || p.pays.pfl;
  const partial = paySeg && /^(\d+(?:\.\d+)?) of (\d+(?:\.\d+)?) hours paid$/.exec(paySeg.sub || "");
  const pay = statePays ? (p.wba ? `The state pays about ${money(p.wba.amount)} a week` : "The state pays part of their wages")
    : partial && partial[1] !== partial[2] ? `Only ${paySeg.sub}` : paySeg ? paySeg.label : "Unpaid";
  const tile = (k, v, why) => `<div class="tile"><span class="tk">${k}</span><b>${esc(v)}</b>${why ? `<button class="linkish small" data-why="${why}">Why?</button>` : ""}</div>`;
  let next;
  if (!c.approvedOn) next = `<div class="nextwrap"><span class="eyebrow">Next step</span>${approvalPanel(c)}</div>`;
  else if (openTs.length) { const t = openTs[0], tx = taskText(c, t), ds = dueState(t), sent = (c.notices || []).some((x) => x.key === t.key);
    const act = hasLetter(c, t.key) && !sent ? `<button class="btn primary" data-letter="${c.id}|${t.key}">${c.drafts && c.drafts[t.key] ? "Finish letter" : "Write letter"}</button>` : t.due ? `<button class="btn primary" data-task-done="${c.id}|${t.key}">Mark done</button>` : "";
    next = `<section class="panel nextstep"><span class="eyebrow">Next step</span><div class="panel-h"><h3>${esc(tx.label)}</h3>${pill(ds.t, ds.cls)}</div>${tx.hint ? `<p class="small muted">${esc(tx.hint)}</p>` : ""}<div class="btns">${act}</div></section>`; }
  else next = `<section class="panel nextstep"><span class="eyebrow">Next step</span><h3>Nothing left to do</h3><p class="small muted">Every step for this leave is done.</p></section>`;
  const fresh = c.approvedOn === TODAY || UI.appr.caseId === c.id;
  const appr = c.approvedOn && !fresh ? approvalPanel(c).replace(/^<section class="panel[^"]*">/, "").replace(/<\/section>$/, "") : "";
  const edd = eddSteps(c, p) ? eddPanel(c, p, false) : "";
  const elig = `${eligHTML(p, c.reason)}${factsHTML({ ...p, warnings: [] })}`;
  const sent = lettersSent(c).replace(/^<section class="panel"><h3>Letters sent<\/h3>/, "").replace(/<\/section>$/, "");
  return `<div class="case1">${head}
    ${p.warnings.map((w) => `<div class="warnbox ${w.bad ? "bad" : ""}">${esc(w.t)}</div>`).join("")}
    <div class="tiles">${tile("Job", job, "elig")}${tile("Pay", pay, "plan")}${tile(`${e.mgr ? "Their manager" : "A manager"} sees`, "The dates, never the reason")}</div>
    ${letterPanel(c)}${c.approvedOn && fresh ? approvalPanel(c) : ""}${next}
    <h3 class="more-h">More</h3><div class="more-list">
      ${sec("plan", "The plan, week by week", "Dates and pay", timelineHTML(p) + payHTML(p))}
      ${sec("steps", "All HR steps", stepsNote, steps)}
      ${sec("elig", `Why ${esc(first(e.name))} qualifies`, (/Does not qualify/.test(elig) ? "Does not qualify for every leave" : /Qualifies/.test(elig) ? "All checks pass" : ""), elig)}
      ${sec("edd", `${esc(first(e.name))}'s state pay checklist`, "", edd)}
      ${sec("appr", "Approval and messages to the manager", c.approvedOn ? `Approved ${fmtS(c.approvedOn)}` : "", appr)}
      ${sec("letters", "Letters sent", plural((c.notices || []).length, "letter"), sent)}
      ${sec("request", c.intake && c.intake.source === "manager" ? "The manager's note" : `In ${esc(first(e.name))}'s words`, "Clerk intake", intakePanel(c, e).replace(/^<section class="panel">/, "").replace(/<\/section>$/, ""))}
      ${sec("coverage", "Coverage plan", c.coverage ? "Added" : "Not added yet", `<p class="small ${c.coverage ? "" : "muted"}">${esc(c.coverage || "Nothing yet. The manager adds this from their own view.")}</p>`)}
      ${sec("notes", "Private HR notes", c.hrNote ? "1 note" : "None", notes)}
      ${sec("change", "Change dates or delete", "", changePanel(c).replace(/^<section class="panel">/, "").replace(/<\/section>$/, ""))}
    </div></div>`;
}

/* ---------- HR: Plan a leave ---------- */
function hrPlan() {
  const f = UI.planner, e = emp(f.empId), R = REASONS[f.reason];
  const p = daysEmpty(f) ? null : buildPlan(e, D().company, f.reason, optsFrom(f));
  return `<div class="head"><div><h2>Plan a leave</h2><p>Pick an employee and a reason. You will see every leave they qualify for, what the state pays, and the notices you owe, before anything is saved.</p></div></div>
  <div class="grid2 form">
    <section class="panel" data-form="planner">
      <div class="field"><label for="pl-emp">Employee</label><select id="pl-emp" data-bind="empId">${D().employees.map((x) => `<option value="${x.id}" ${x.id === f.empId ? "selected" : ""}>${esc(x.name)} · ${esc(x.role)}</option>`).join("")}</select></div>
      <div class="field"><label for="pl-reason">Reason</label><select id="pl-reason" data-bind="reason">${reasonOptions(f.reason, "hr")}</select></div>
      ${R.rel ? relSelect("pl-rel", R.rel, f.relation) : ""}
      ${daysForm(f) ? "" : `<div class="field"><label for="pl-start">${f.reason === "bereavement" ? "First day off" : "Start date"}</label><input type="date" id="pl-start" value="${f.start}" data-bind="start"></div>`}
      ${lengthFields("pl-", f)}
      <div class="btns"><button class="btn primary" data-createcase>Save and start the clock</button></div>
      <p class="small muted">Saving records today as the request date. The 5 business day deadline for the first notice starts now.</p>
    </section>
    ${p ? `<div class="stack">
      <section class="panel"><div class="panel-h"><div class="person">${avatar(e)}<h3>${esc(e.name)}</h3></div><span class="small muted">${p.days ? `${plural(p.days.length, "day")} off · ${+p.daysHours.toFixed(1)} hours` : `Back to work ${fmt(p.back || p.end)}`}</span></div>${timelineHTML(p)}${payHTML(p)}</section>
      <section class="panel"><h3>Does ${esc(first(e.name))} qualify?</h3>${eligHTML(p, f.reason)}${factsHTML(p)}</section>
    </div>` : `<div class="stack"><section class="panel"><h3>Add the days off</h3><p class="muted">Add each day ${esc(first(e.name))} will be out. The plan, the pay and the notices appear here as soon as there is one.</p></section></div>`}
  </div>`;
}

/* ---------- HR: Employees ---------- */
/* ---------- HR: import employees from a file ---------- */
function importPanel() {
  const I = UI.imp, co = D().company, emps = D().employees;
  const mgrName = (r) => { const m = r.data.mgr; if (m === undefined) return r.data.mgrName || r.data.mgrEmail ? "Unchanged" : ""; if (m === null) return "None"; if (String(m).startsWith("row:")) { const x = I.rows.find((y) => "row:" + y.line === m); return x ? x.data.name : ""; } return emp(m)?.name || ""; };
  const n = (k) => (I.rows || []).filter((r) => r.action === k).length;
  const pillFor = { add: pill("New", "ok"), update: pill("Update", "acc"), skip: pill("Not imported", "bad") };
  return `<section class="panel" data-form="imp"><div class="panel-h"><h3>Import employees</h3><button class="btn sm" data-imp-close>Close</button></div>
    <div class="imp-hris"><div><b>Connect your HR or payroll system</b><p class="small muted" style="margin:2px 0 0">Automatic sync is on the way, so new hires, managers and hours stay current without uploads. Which one do you use?</p></div>
      <select aria-label="Your HR or payroll system" data-co="hris"><option value="">Choose one</option>${HR_SYSTEMS.map((h) => `<option ${co.hris === h ? "selected" : ""}>${esc(h)}</option>`).join("")}</select></div>
    ${co.hris ? `<p class="small muted">Thanks. We will let you know when ${esc(co.hris)} sync is ready. Until then, upload a file.</p>` : ""}
${REAL() ? "" : `<div class="note-box">Made-up details only for now, as agreed when this workspace was set up. Real employee information comes after our security review.</div>`}
    <ol class="imp-steps">
      <li><b>Export your employee list</b> from your HR or payroll system, as Excel or CSV. Any layout works: we match the columns, and you check them. Keeping employees in a spreadsheet instead? <button class="linkish" data-imp-template>Download our template</button>.
        <details class="more"><summary class="small">What Leave Ledger needs</summary><p class="small" style="margin:6px 0">Needed: name, work email and hire date. Helpful: job title, manager, weekly hours, hours worked in the last 12 months, sick hours and highest quarter wages. Without hours worked, we estimate them from weekly hours.</p><table class="cols small"><tbody>${COLUMNS.map((c) => `<tr><td><code>${c.label}</code>${c.req ? " <b>needed</b>" : ""}</td><td>${esc(c.help)}</td></tr>`).join("")}</tbody></table></details></li>
      <li><b>Upload it.</b> Employees already here are matched by email and updated; nobody is removed.
        <div class="field" style="margin-top:8px"><input type="file" id="imp-file" accept=".xlsx,.csv,.tsv,.txt,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" data-imp-file aria-label="Employee file"></div>
        <details class="more"><summary class="small">Or paste rows copied from a spreadsheet</summary><textarea id="imp-paste" rows="5" placeholder="Copy the header row and the employee rows, then paste here"></textarea><div class="btns"><button class="btn sm" data-imp-paste>Check these rows</button></div></details></li>
    </ol>
    ${I.error ? `<p class="err" role="alert">${esc(I.error)}</p>` : ""}
    ${I.grid && I.showMap ? mapPanel() : I.grid && I.rows ? `<p class="small muted">${{ auto: "Columns matched from their headings.", saved: "Columns matched the same way as your last upload of this file.", clerk: "Columns matched by Clerk and checked by you.", you: "Columns matched by you." }[I.source]} <button class="linkish" data-map-open>Check or change the matches</button></p>` : ""}
    ${I.rows && !I.showMap ? `<div class="imp-sum"><b>${esc(I.file || "Pasted rows")}</b>: ${plural(n("add"), "new employee")}, ${plural(n("update"), "update")}${n("skip") ? `, <span class="bad-t">${plural(n("skip"), "row")} with problems</span>` : ""}.</div>
      <div class="tw"><table class="cards"><thead><tr><th>Row</th><th>Employee</th><th>Hired</th><th>Manager</th><th>Result</th></tr></thead><tbody>
      ${I.rows.map((r) => `<tr><td data-l="Row" class="small mono">${r.line}</td><td class="full"><b>${esc(r.data.name || "(no name)")}</b><div class="small muted">${esc(r.data.email || "")}${r.data.role ? " · " + esc(r.data.role) : ""}</div></td><td data-l="Hired" class="small">${r.data.hire ? fmt(r.data.hire) : ""}</td><td data-l="Manager" class="small">${esc(mgrName(r))}</td>
        <td class="full">${pillFor[r.action]}${[...r.errors.map((x) => `<div class="small bad-t">${esc(x)}</div>`), ...r.warnings.map((x) => `<div class="small muted">${esc(x)}</div>`)].join("")}</td></tr>`).join("")}
      </tbody></table></div>
      <div class="btns"><button class="btn primary" data-imp-go ${n("add") + n("update") && !I.busy ? "" : "disabled"}>Import ${plural(n("add") + n("update"), "employee")}</button><span class="small muted">Rows with problems are left out. Fix them and upload again.</span></div>` : ""}
  </section>`;
}
// Takes a file's rows, matches columns (saved matches first, then headings), and checks rows when nothing needed is missing.
function readRoster(grid, name) {
  const reset = { grid: null, rows: null, raw: null, showMap: false, unsure: [], clerkError: "" };
  if (!grid.header.length) { UI.imp = { ...UI.imp, ...reset, error: "That file is empty." }; return; }
  if (!grid.body.length) { UI.imp = { ...UI.imp, ...reset, error: "The file has headings but no employees." }; return; }
  if (grid.body.length > 1000) { UI.imp = { ...UI.imp, ...reset, error: "That is more than 1,000 rows. Split it into smaller files." }; return; }
  const sig = headerSig(grid.header), saved = (D().importMaps || {})[sig];
  const map = saved ? { ...saved.map } : autoMap(grid.header);
  UI.imp = { ...UI.imp, ...reset, grid, sig, map, file: name, error: "", source: saved ? "saved" : "auto" };
  if (missingFields(map).length) UI.imp.showMap = true; else checkImport();
}
function checkImport() {
  const I = UI.imp; I.raw = applyMap(I.grid.body, I.map); I.rows = checkRows(I.raw, D().employees, TODAY); I.showMap = false;
}
function mapPanel() {
  const I = UI.imp, miss = missingFields(I.map), H = I.grid.header;
  const example = (i) => { if (i === undefined || i === null) return ""; const v = I.grid.body.map((r) => r[i]).find((x) => x && String(x).trim()); return v ? String(v).slice(0, 40) : ""; };
  const needed = (k) => (k === "email" || k === "hire_date" ? "needed" : ["name", "first_name", "last_name"].includes(k) ? "name" : "");
  return `<div class="mapbox"><h4 style="margin:0 0 4px">Match your columns</h4>
    <p class="small muted" style="margin:0 0 10px">${miss.length ? `We could not find ${miss.map((k) => ({ name: "a name", email: "a work email", hire_date: "a hire date" })[k]).join(", ")} in <b>${esc(I.file)}</b>. Pick the column for each.` : "Check what each column is used for, then continue."} Leave Ledger needs a work email, a hire date, and a name (one full name column, or first and last).</p>
    ${S.ai.on ? `<div class="btns" style="margin-bottom:8px"><button class="btn sm" data-map-clerk ${I.clerkBusy ? "disabled" : ""}>✦ ${I.clerkBusy ? "Clerk is matching" : "Let Clerk match the columns"}</button><span class="small muted">Clerk sees only the column headings and the kind of data in each, never employee details.</span></div>` : ""}
    ${I.clerkError ? `<p class="err">${esc(I.clerkError)}</p>` : ""}
    <div class="tw"><table class="cols"><thead><tr><th>Leave Ledger needs</th><th>Column in your file</th><th>First value</th></tr></thead><tbody>
    ${FIELDS.map((f) => `<tr class="${(I.unsure || []).includes(f.key) ? "unsure" : ""}"><td><b>${esc(f.label)}</b>${needed(f.key) === "needed" ? ` ${pill("needed", miss.includes(f.key) ? "bad" : "ok")}` : ""}${(I.unsure || []).includes(f.key) ? `<div class="small muted">Clerk was not sure. Please check.</div>` : ""}</td>
      <td><select aria-label="Column for ${esc(f.label)}" data-map="${f.key}"><option value="">Not in my file</option>${H.map((h, i) => `<option value="${i}" ${I.map[f.key] === i ? "selected" : ""}>${esc(h || `Column ${i + 1}`)}</option>`).join("")}</select></td>
      <td class="small muted mono">${esc(example(I.map[f.key]))}</td></tr>`).join("")}
    </tbody></table></div>
    <div class="btns"><button class="btn primary" data-map-done ${miss.length ? "disabled" : ""}>Check the rows</button>${miss.length ? `<span class="small muted">Pick ${miss.map((k) => ({ name: "a name", email: "the work email", hire_date: "the hire date" })[k]).join(" and ")} first.</span>` : ""}</div></div>`;
}

/* ---------- HR: approve a leave and tell the manager ---------- */
function approvalPanel(c) {
  if (c.reason === "unknown") return "";
  const e = emp(c.empId), m = e.mgr ? emp(e.mgr) : null, d = caseDates(c), sent = c.mgrNotices || [], last = sent[sent.length - 1];
  const how = (n) => n.delivery === "email" ? `by email${n.toEmail ? " to " + esc(n.toEmail) : ""}` : n.delivery === "failed" ? "in Leave Ledger (the email did not go through)" : "on their My team page";
  const viewList = sent.length ? `<details class="more"><summary class="small">Messages to ${esc(m ? first(m.name) : "the manager")} (${sent.length})</summary>${sent.slice().reverse().map((n) => `<div class="small muted" style="margin-top:8px">${fmt(n.sentOn)} · ${how(n)}</div><div class="letter-text">${esc(n.subject)}\n\n${esc(n.body)}</div>`).join("")}</details>` : "";
  if (c.approvedOn) {
    const moved = last && (last.start !== d.start || last.end !== d.end);
    return `<section class="panel"><div class="status-banner ok" role="status" style="margin-bottom:8px"><span class="sb-ic" aria-hidden="true">✓</span><div><div class="sb-t">Approved on ${fmtS(c.approvedOn)}</div><div class="small">${esc(first(e.name))} sees "Confirmed by HR" on their leave page.</div></div></div>
      <p class="small" style="margin:0">${esc(c.approvedBy || "HR")} approved this on ${fmt(c.approvedOn)}.${last ? ` ${esc(first(m ? m.name : "The manager"))} was told the dates ${fmt(last.sentOn)}, ${how(last)}.` : m ? ` ${esc(m.name)} has not been told the dates.` : ""}</p>
      ${m && (moved || !last) ? `<div class="infobox" style="margin-top:8px">${moved ? `The dates changed after ${esc(first(m.name))} was told.` : ""} <button class="btn sm" data-appr-open="${c.id}" data-appr-kind="update">${last ? "Send the new dates" : "Tell the manager the dates"}</button></div>` : ""}
      ${UI.appr.caseId === c.id ? approveForm(c, e, m, "update") : ""}${viewList}
      ${legalBox(c)}</section>`;
  }
  return `<section class="panel appr"><h3>Approve this leave</h3>
    ${UI.appr.caseId === c.id ? approveForm(c, e, m, "approved") : `<p class="small muted" style="margin:0 0 8px">When you approve, ${m ? `${esc(m.name)} gets the dates and nothing else: not the reason, the type of leave, pay or anything medical.` : "you can tell the manager the dates. No manager is on file yet; pick one on the Employees tab."}</p><button class="btn primary" data-appr-open="${c.id}" data-appr-kind="approved">Approve</button>`}</section>`;
}
// HR signs off first; then a copy of the decision can go to legal.
function legalBox(c) {
  const co = D().company, sent = c.legalCopies || [], last = sent[sent.length - 1];
  const how = (x) => x.delivery === "email" ? `emailed to ${esc(x.to)}` : x.delivery === "failed" ? "the email did not go through; copy it below" : "copied for you to send";
  return `<div class="legalbox"><div class="panel-h"><b>Copy for legal</b>${last ? pill("Sent " + fmtS(last.at.slice(0, 10)), "ok") : ""}</div>
    ${co.legalEmail ? `<p class="small muted" style="margin:0 0 8px">${last ? `Last sent ${tstamp(last.at)} by ${esc(last.by)}, ${how(last)}.` : `Send ${esc(co.legalEmail)} a summary: the dates, each eligibility test and its result, the letters and their delivery record.`}</p>
      <div class="btns"><button class="btn sm" data-legal="${c.id}">${last ? "Send an updated copy" : "Send a copy to legal"}</button><button class="btn sm" data-legal-preview="${c.id}">${UI.legalView === c.id ? "Hide" : "See what is sent"}</button></div>
      ${UI.legalView === c.id ? `<div class="letter-text" style="margin-top:8px">${esc((() => { const m = legalSummary(c, emp(c.empId), co, planFor(c), { ...caseDates(c), today: TODAY }, S.me.name); return m.subject + "\n\n" + m.body; })())}</div><div class="btns"><button class="btn sm" data-legal-copy="${c.id}">Copy</button></div>` : ""}`
      : `<p class="small muted" style="margin:0">Add your legal contact's email in Settings to send them a copy of decisions.</p>`}</div>`;
}
function approveForm(c, e, m, kind) {
  const A = UI.appr, d = caseDates(c), P = planFor(c);
  const msg = m ? managerNotice(kind, { emp: e, mgr: m, co: D().company, start: d.start, end: d.end, days: P.days ? P.days.map((x) => x.d) : null, protectedLeave: P.segs.some((x) => x.lane === "protect" && x.cls !== "none"), hr: S.me.name, note: A.note.trim() }) : null;
  const bad = sensitiveNote(A.note);
  const delivery = !m ? "" : S.space.kind !== "org" ? `Sample data: ${esc(first(m.name))} reads this on their My team page. No real email is sent.`
    : S.mail && S.mail.on ? (m.email ? `Emailed to ${esc(m.email)} and shown on ${esc(first(m.name))}'s My team page.` : `${esc(m.name)} has no email on file, so this shows on their My team page only.`)
    : `Email sending is not set up yet, so ${esc(first(m.name))} reads this on their My team page.`;
  return `<div class="appr-form">
    ${m ? `${kind === "approved" ? `<label class="check"><input type="checkbox" id="ap-notify" ${A.notify ? "checked" : ""}> Tell ${esc(m.name)} the dates</label>` : ""}
      ${kind === "update" || A.notify ? `<div class="mailprev"><div class="small muted">To: ${esc(m.name)}${m.email ? ` &lt;${esc(m.email)}&gt;` : ""}</div><div class="small"><b>${esc(msg.subject)}</b></div><div class="letter-text">${esc(msg.body)}</div></div>
      <div class="field"><label for="ap-note">Add a note (optional)</label><textarea id="ap-note" rows="2" maxlength="400" placeholder="For example: A temp starts Monday. I will send you the agency contact.">${esc(A.note)}</textarea><span class="hint ${bad ? "bad-t" : ""}">${bad ? `Take out "${esc(bad)}". The manager may know the dates, not the reason.` : "Keep it to logistics. No reason, health or family details."}</span></div>
      <p class="small muted">${delivery}</p>` : ""}` : `<p class="small muted">No manager on file, so nobody is told. You can pick a manager on the Employees tab and send the dates later.</p>`}
    <div class="btns"><button class="btn" data-appr-cancel>Cancel</button><button class="btn primary" data-appr-go="${c.id}" data-appr-kind="${kind}" ${bad ? "disabled" : ""}>${kind === "approved" ? (m && A.notify ? "Approve and tell the manager" : "Approve") : "Send the new dates"}</button></div></div>`;
}

// Updates the preview while HR types the note, without re-rendering (which would drop focus and the next click).
function refreshApproval() {
  const box = document.querySelector(".appr-form"), go = box && box.querySelector("[data-appr-go]"); if (!go) return;
  const c = D().cases.find((x) => x.id === go.dataset.apprGo), e = emp(c.empId), m = e.mgr ? emp(e.mgr) : null; if (!m) return;
  const d = caseDates(c), P = planFor(c), bad = sensitiveNote(UI.appr.note);
  const msg = managerNotice(go.dataset.apprKind, { emp: e, mgr: m, co: D().company, start: d.start, end: d.end, days: P.days ? P.days.map((x) => x.d) : null, protectedLeave: P.segs.some((x) => x.lane === "protect" && x.cls !== "none"), hr: S.me.name, note: UI.appr.note.trim() });
  const lt = box.querySelector(".mailprev .letter-text"); if (lt) lt.textContent = msg.body;
  const h = box.querySelector("#ap-note + .hint"); if (h) { h.textContent = bad ? `Take out "${bad}". The manager may know the dates, not the reason.` : "Keep it to logistics. No reason, health or family details."; h.classList.toggle("bad-t", !!bad); }
  go.disabled = !!bad;
}

function addEmployeePanel() {
  const A = UI.addEmp, emps = D().employees;
  if (UI.imp.open) return importPanel();
  if (!A.open) return `<div class="btns"><button class="btn primary" data-addemp-open>Add an employee</button><button class="btn" data-imp-open>Import from a file</button></div>`;
  return `<section class="panel" data-form="addEmp"><h3>Add an employee</h3>
${REAL() ? "" : `<div class="note-box">Made-up details only for now. Do not enter real employee names or health information.</div>`}
    <div class="row"><div class="field"><label for="ae-name">Name</label><input type="text" id="ae-name" data-bind="name" value="${esc(A.name)}" maxlength="80"></div>
      <div class="field"><label for="ae-email">Work email</label><input type="email" id="ae-email" data-bind="email" value="${esc(A.email)}" maxlength="120"></div>
      <div class="field"><label for="ae-role">Job title</label><input type="text" id="ae-role" data-bind="role" value="${esc(A.role)}" maxlength="80"></div>
      <div class="field"><label for="ae-hire">Hire date</label><input type="date" id="ae-hire" data-bind="hire" value="${esc(A.hire || addDays(TODAY, -365))}" max="${TODAY}"></div></div>
    <div class="row"><div class="field"><label for="ae-h">Hours worked, last 12 months</label><input type="number" id="ae-h" data-bind="hours12" data-num value="${A.hours12}"><span class="hint">1,250 or more is needed for family leave.</span></div>
      <div class="field"><label for="ae-s">Sick hours available</label><input type="number" id="ae-s" data-bind="sick" data-num value="${A.sick}"></div>
      <div class="field"><label for="ae-q">Wages in highest quarter ($)</label><input type="number" id="ae-q" data-bind="hiQuarter" data-num value="${A.hiQuarter}"><span class="hint">Used for the state pay estimate.</span></div></div>
    <div class="row"><div class="field"><label for="ae-sh">Usual shift (hours)</label><input type="number" id="ae-sh" data-bind="shiftHours" data-num min="1" max="24" value="${A.shiftHours}"><span class="hint">Sets the yearly sick leave limit: 40 hours or 5 shifts, whichever is more.</span></div>
      <div class="field"><label for="ae-wh">Hours a week</label><input type="number" id="ae-wh" data-bind="weeklyHours" data-num min="1" max="80" value="${A.weeklyHours}"><span class="hint">Part-time employees get pregnancy leave in proportion to their hours.</span></div></div>
    <div class="field"><label for="ae-mgr">Manager</label><select id="ae-mgr" data-bind="mgr"><option value="">None</option>${emps.map((e) => `<option value="${e.id}" ${A.mgr === e.id ? "selected" : ""}>${esc(e.name)}</option>`).join("")}</select></div>
    ${A.error ? `<p class="err" role="alert">${esc(A.error)}</p>` : ""}
    <div class="btns"><button class="btn" data-addemp-cancel>Cancel</button><button class="btn primary" data-addemp>Add employee</button></div>
  </section>`;
}
function hrEmployees() {
  const co = D().company, org = CAP("editEmployees"), emps = D().employees;
  const mgrSel = (e) => `<select aria-label="Manager for ${esc(e.name)}" data-emp="${e.id}|mgr"><option value="">None</option>${emps.filter((x) => x.id !== e.id).map((x) => `<option value="${x.id}" ${e.mgr === x.id ? "selected" : ""}>${esc(x.name)}</option>`).join("")}</select>`;
  return `<div class="head"><div><h2>Employees</h2><p>Who qualifies for what, as of today. Hours and sick balances come from payroll; change them right here.</p></div></div>
  ${org ? addEmployeePanel() : ""}
  <section class="panel"><div class="tw"><table class="cards"><thead><tr><th>Employee</th><th>Hired</th><th class="num">Hours, last 12 months</th><th class="num">Family leave left</th><th class="num">Sick hours</th><th class="num">Schedule</th><th>Qualifies today for</th>${org ? `<th>Manager</th><th><span class="sr-only">Actions</span></th>` : ""}</tr></thead><tbody>
  ${D().employees.map((e) => { const el = eligibility(e, co, TODAY); const q = [["Family leave", el.cfra.ok], ...(el.fmla.covered ? [["FMLA", el.fmla.ok]] : []), ...(D().cases.some((c) => c.empId === e.id && c.reason === "pregnancy_bonding") ? [["Pregnancy leave", el.pdl.ok]] : []), ["Bereavement", el.short.ok], ["Sick leave", el.sick.ok]];
    return `<tr><td class="full"><div class="person">${avatar(e, "sm")}<div><b>${esc(e.name)}</b><div class="small muted">${esc(e.role)}${e.email ? ` · ${esc(e.email)}` : ""}</div></div></div></td><td data-l="Hired" class="small mono">${org ? `<input type="date" aria-label="Hire date for ${esc(e.name)}" data-emp="${e.id}|hire" value="${e.hire}" max="${TODAY}">` : fmt(e.hire)}</td>
  <td data-l="Hours, 12 mo" class="num"><input type="number" aria-label="Hours worked in the last 12 months for ${esc(e.name)}" id="h-${e.id}" data-emp="${e.id}|hours12" value="${e.hours12}" style="width:90px;text-align:right">${e.hoursEst ? `<div class="small muted">Estimated. Check payroll</div>` : ""}</td>
  <td data-l="Family leave left" class="num">${el.cfra.ok ? plural(el.cfra.remaining, "week") : '<span class="muted">Not yet</span>'}</td>
  <td data-l="Sick hours" class="num"><input type="number" aria-label="Sick hours for ${esc(e.name)}" id="s-${e.id}" data-emp="${e.id}|sick" value="${e.sick}" style="width:72px;text-align:right"></td>
  <td data-l="Schedule" class="num small"><div style="display:flex;gap:4px;align-items:center;justify-content:flex-end;white-space:nowrap"><input type="number" aria-label="Usual shift hours for ${esc(e.name)}" data-emp="${e.id}|shiftHours" value="${shiftOf(e)}" min="1" max="24" style="width:52px;text-align:right"> h/day <input type="number" aria-label="Hours a week for ${esc(e.name)}" data-emp="${e.id}|weeklyHours" value="${weeklyOf(e)}" min="1" max="80" style="width:56px;text-align:right"> h/wk</div></td>
  <td class="full"><div class="btns" style="gap:4px">${q.map(([n, ok]) => pill((ok ? "✓ " : "✕ ") + n, ok ? "ok" : "")).join("")}</div></td>${org ? `<td data-l="Manager">${mgrSel(e)}</td><td>${e.id === S.me.empId ? "" : `<button class="btn sm" data-emp-remove="${e.id}">Remove</button>`}</td>` : ""}</tr>`; }).join("")}
  </tbody></table></div><p class="small muted">Sick leave builds up at 1 hour for every 30 worked. You can cap the balance at 80 hours or 10 days, and yearly use at 40 hours or 5 days, whichever is more for each employee's usual shift. Pregnancy leave is available to any employee from their first day; it shows here once someone takes it.</p></section>`;
}

/* ---------- HR: Settings ---------- */
function copilotStats() {
  const L = (D().intakeLog || []).filter((x) => x.ai), u = D().aiUsage || {}, mk = TODAY.slice(0, 7), m = (u.month || {})[mk];
  const clean = L.filter((x) => !x.changed.length).length;
  const byField = ["reason", "relation", "start", "length"].map((k) => [k, L.filter((x) => x.changed.includes(k)).length]);
  const pr = S.ai.price, cost = m && pr ? (m.input * pr.input + m.output * pr.output) / 1e6 : null;
  return `<h3>✦ Clerk intake</h3>
    ${S.ai.on ? `<p class="small">On. Employees can describe their need in their own words and Clerk fills in the request form. It never decides eligibility.</p>` : `<div class="infobox">Off. The site admin can turn it on.</div>`}
    <div class="balance">
      <div><span class="label">Requests this month</span><span class="v">${m ? m.requests : 0}</span><span class="small muted">${m && m.requests ? `${Math.round(m.ms / m.requests / 100) / 10}s average` : "None yet"}</span></div>
      <div><span class="label">Sent without changes</span><span class="v">${L.length ? Math.round((clean / L.length) * 100) + "%" : "n/a"}</span><span class="small muted">${clean} of ${L.length} sent requests</span></div>
      <div><span class="label">AI cost this month</span><span class="v">${cost !== null ? "$" + cost.toFixed(cost < 1 ? 4 : 2) : "n/a"}</span><span class="small muted">${pr ? "Estimated at list price" : "Not tracked"}</span></div>
    </div>
    ${L.length ? `<p class="small muted">Fixes users made before sending: ${byField.map(([k, n]) => `${FIELD_NAMES[k]} ${n}`).join(" · ")}. Each fix is a test case for the golden dataset.</p>
    <details class="more"><summary>Show the last ${Math.min(10, L.length)} intakes</summary><div class="tw"><table><thead><tr><th>When</th><th>Their words</th><th>Clerk read</th><th>Sent as</th></tr></thead><tbody>${L.slice(0, 10).map((x) => `<tr><td class="small mono">${new Date(x.at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Los_Angeles" })}</td><td class="small">${esc(x.text.length > 90 ? x.text.slice(0, 90) + "…" : x.text)}</td><td class="small">${esc(REASONS[x.ai.reason]?.hr || "Not sure")}${x.ai.flag ? " ⚑" : ""}</td><td class="small">${esc(REASONS[x.final.reason]?.hr || x.final.reason)}${x.changed.length ? `<div class="muted">fixed: ${esc(x.changed.map((k) => FIELD_NAMES[k]).join(", "))}</div>` : ""}</td></tr>`).join("")}</tbody></table></div></details>` : ""}`;
}
function hrSettings() {
  const co = D().company;
  return `<div class="head"><div><h2>Settings</h2><p>The number of employees decides which laws apply. ${ORG() ? "Changes here apply to everyone in this workspace." : SAMPLE() ? "Changes here apply only to your copy of the sample company. Try 50 employees to see federal FMLA switch on." : "Changes here apply to every test account."}</p></div></div>
  <section class="panel"><h3>Laws that apply to ${esc(co.name)}</h3><div class="lawlist">${lawRows().map(([n, ab, on, what, when]) => `<div><div><b>${n}</b>${ab ? ` <span class="muted small">${ab}</span>` : ""}<div class="why">${what}${!on && when ? ` ${when}.` : ""}</div></div>${on ? pill("Applies", "ok") : pill("Not yet", "")}</div>`).join("")}</div></section>
  <div class="grid2 even"><section class="panel"><h3>Company</h3>
    <div class="field"><label for="co-name">Company name</label><input type="text" id="co-name" value="${esc(co.name)}" data-co="name"></div>
    <div class="field"><label for="co-hc">Number of employees</label><input type="number" id="co-hc" min="1" value="${co.headcount}" data-co="headcount" data-num><span class="hint">Count everyone, full and part time. Try 50 to see federal FMLA switch on.</span></div>
    <label class="check"><input type="checkbox" id="co-75" ${co.within75 ? "checked" : ""} data-co="within75">At least 50 employees work within 75 miles of each other</label>
    <div class="field"><label for="co-legal">Legal contact email</label><input type="email" id="co-legal" value="${esc(co.legalEmail || "")}" data-co="legalEmail" placeholder="counsel@lawfirm.com"><span class="hint">After you approve a leave, you can send this contact a summary of the decision.</span></div>
    <div class="field"><label for="co-city">City where most employees work</label><select id="co-city" data-co="sickCity"><option value="">Elsewhere in California (state rules)</option>${Object.entries(LOCAL_SICK).map(([k, L]) => `<option value="${k}" ${co.sickCity === k ? "selected" : ""}>${esc(L.name)}</option>`).join("")}</select><span class="hint">These cities give more paid sick leave than the state. Pick the city if employees work there at least 2 hours a week.</span></div>
    <div class="field"><label for="co-hol">Company holidays</label><input type="text" id="co-hol" value="${esc(co.holidays.join(", "))}" data-co="holidays"><span class="hint">Dates as yyyy-mm-dd, separated by commas. Deadlines skip these days.</span></div>
  </section><section class="panel">
    <h3>State pay estimates</h3>
    <div class="row"><div class="field"><label for="co-max">Weekly maximum</label><input type="number" id="co-max" value="${co.wbaMax}" data-co="wbaMax" data-num><span class="hint">$1,765 for 2026 claims</span></div>
    <div class="field"><label for="co-band">90% rate applies up to</label><input type="number" id="co-band" value="${co.band90}" data-co="band90" data-num><span class="hint">Highest quarter wages. $16,279.90 for 2026 claims. Above it the state pays a flat amount, then 70%.</span></div></div>
    <div class="infobox">Lower earners get about 90% of weekly wages, a middle band gets a flat amount, and higher earners get about 70%, up to the weekly maximum. The state makes the final calculation.</div>
    ${CAP("clerkStats") ? copilotStats() : ""}
    ${CAP("clearLeaves") ? `<h3>Start over</h3>
    <p class="small muted">Deletes every leave in this workspace. Employees and users stay.</p>
    <div class="btns"><button class="btn" data-clear>Clear all leaves</button></div>` : ""}
    ${CAP("reset") ? `<h3>${SAMPLE() ? "Start over" : "Test data"}</h3>
    <p class="small muted">${SAMPLE() ? "Puts the sample company back in your copy. Anything you added or changed is removed." : "Puts the sample company, employees and leaves back for every test account. Anything added since is removed."}</p>
    <div class="btns"><button class="btn" data-reset>Reset to sample data</button></div>` : ""}
  </section></div>
  ${dataPanel()}`;
}
// Your data: downloads for everyone with Settings; backups and delete for company workspaces.
function dataPanel() {
  const org = S.space.kind === "org", B = UI.backups;
  if (org && !B.loaded && !B.busy) { B.busy = true; api("org/backups").then((j) => { Object.assign(UI.backups, { days: j.days, keep: j.keep, loaded: true, busy: false }); if (UI.tab === "settings") render(); }).catch(() => { B.busy = false; B.loaded = true; }); }
  const name = D().company.name, del = UI.del;
  return `<section class="panel" style="margin-top:20px"><h3>Your data</h3>
    <p class="small muted" style="margin-top:0">Download what is in Leave Ledger at any time. Spreadsheets open in Excel or Google Sheets.</p>
    <div class="btns"><button class="btn" data-dl="employees">Employees (CSV)</button><button class="btn" data-dl="leaves">Leaves (CSV)</button>${org ? `<button class="btn" data-dl="all">Everything (JSON)</button>` : ""}</div>
    ${org ? `<h4 style="margin:18px 0 4px">Backups</h4>
      <p class="small muted" style="margin:0">Leave Ledger copies this workspace every day and keeps the last ${B.keep || 14} days. To go back to an earlier day, contact the site admin.</p>
      <p class="small">${B.loaded ? (B.days && B.days.length ? `Last backup: <b>${fmt(B.days[0])}</b> · ${plural(B.days.length, "day")} kept` : "No backup yet. The first one runs tonight.") : "Checking backups"}</p>
      <h4 style="margin:18px 0 4px;color:var(--bad)">Delete this workspace</h4>
      <p class="small muted" style="margin:0 0 8px">Deletes every employee, leave, letter, user and backup in ${esc(name)}, for good. Download everything first: California asks employers to keep leave request records for four years, and the download includes them.</p>
      ${del.open ? `<div class="field"><label for="del-name">Type <b>${esc(name)}</b> to confirm</label><input type="text" id="del-name" autocomplete="off" value="${esc(del.text)}"></div>
        ${del.error ? `<p class="err">${esc(del.error)}</p>` : ""}<div class="btns"><button class="btn" data-del-cancel>Cancel</button><button class="btn danger" data-del-go>Delete for good</button></div>`
        : `<div class="btns"><button class="btn danger" data-del-open>Delete this workspace</button></div>`}` : ""}
  </section>`;
}
const csvCellOut = (v) => { const t = String(v ?? ""); return /[",\n]/.test(t) || /^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) ? "'" : "") + t.replace(/"/g, '""')}"` : t; };
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type })); const a = document.createElement("a");
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const slug = (s) => String(s || "workspace").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
function downloadCSV(kind) {
  const co = D().company, E2 = D().employees;
  const rows = kind === "employees"
    ? [["name", "email", "job_title", "hire_date", "manager_name", "weekly_hours", "hours_per_day", "hours_worked_last_12_months", "sick_hours_balance", "sick_hours_used_this_year", "highest_quarter_wages"],
      ...E2.map((e) => [e.name, e.email || "", e.role, e.hire, e.mgr ? (emp(e.mgr) || {}).name || "" : "", weeklyOf(e), shiftOf(e), e.hours12, e.sick, e.sickUsedYr, e.hiQuarter])]
    : [["employee", "leave_type", "requested", "first_day", "last_day", "status", "approved_on", "approved_by", "letters_sent", "letters_confirmed", "steps_open"],
      ...D().cases.map((c) => { const e = emp(c.empId) || { name: "" }, d = caseDates(c), st = caseStatus(c), n = c.notices || [];
        return [e.name, REASONS[c.reason].hr, c.requested, c.reason === "unknown" ? "" : d.start, c.reason === "unknown" || !d.end ? "" : addDays(d.end, -1), st.t, c.approvedOn || "", c.approvedBy || "", n.length, n.filter((x) => x.ackAt).length, c.tasks.filter((t) => !t.done).length]; })];
  download(`${slug(co.name)}-${kind}-${TODAY}.csv`, rows.map((r) => r.map(csvCellOut).join(",")).join("\r\n") + "\r\n", "text/csv");
}

/* ---------- Employee ---------- */
function previewHTML(p, reason) {
  const prot = p.segs.filter((s) => s.lane === "protect" && s.cls !== "none");
  const unprot = p.segs.filter((s) => s.lane === "protect" && s.cls === "none");
  const paid = p.segs.filter((s) => ["sdi", "pfl", "sick"].includes(s.cls));
  const unpaid = p.segs.filter((s) => s.cls === "unpaid");
  const rows = [];
  if (p.days) {
    const pr = p.days.filter((x) => x.protected).length;
    rows.push(["Days off", `${plural(p.days.length, "day")}, ${+p.daysHours.toFixed(1)} hours`]);
    rows.push([pr === p.days.length ? "Your job is protected" : pr ? "Job protected" : "Not job protected", pr === p.days.length ? "On all of these days" : pr ? `On ${plural(pr, "day")} of ${p.days.length}` : "On these days"]);
    rows.push(["Pay", p.pays.pfl ? "Paid Family Leave can pay for each day" : "Sick leave can cover these days"]);
    return `<div class="preview" aria-live="polite"><b>What you would get</b>${rows.map(([k, v]) => `<div class="row2"><span class="k">${esc(k)}</span><span class="mono">${esc(v)}</span></div>`).join("")}${p.warnings.length ? `<span class="small muted">HR will go over a few details with you.</span>` : ""}</div>`;
  }
  if (prot.length) rows.push(["Your job is protected", range(prot[0].start, prot[prot.length - 1].end)]);
  if (unprot.length) rows.push(["Not job protected", range(unprot[0].start, unprot[unprot.length - 1].end)]);
  paid.forEach((s) => rows.push([s.cls === "sick" ? "Paid from sick leave" : s.label, s.cls === "sick" ? s.sub : (p.wba ? `about ${money(p.wba.amount)}/week` : "from the state")]));
  if (unpaid.length && !paid.length) rows.push(["Pay", "Unpaid unless you use sick leave or vacation"]);
  else if (unpaid.length) rows.push(["Unpaid", range(unpaid[0].start, unpaid[unpaid.length - 1].end)]);
  return `<div class="preview" aria-live="polite"><b>What you would get</b>${rows.map(([k, v]) => `<div class="row2"><span class="k">${esc(k)}</span><span class="mono">${esc(v)}</span></div>`).join("")}${p.warnings.length ? `<span class="small muted">HR will go over a few details with you.</span>` : ""}</div>`;
}
function empView() {
  const e = emp(S.me.empId), co = D().company, el = eligibility(e, co, TODAY), f = UI.req, R = REASONS[f.reason];
  const mine = D().cases.filter((c) => c.empId === e.id && c.reason !== "unknown");
  const avail = sickUsable(e, co);
  const wba = weeklyBenefit(e, co);
  const p = daysEmpty(f) ? null : buildPlan(e, co, f.reason, optsFrom(f));
  return `<div class="head"><div class="person">${avatar(e, "lg")}<div><h2 class="greet">Hi ${esc(first(e.name))}</h2><p class="muted">Your time off, your requests, and what to do next.</p></div></div></div>
  ${welcomeBack(e, mine, el)}
  <section class="panel"><h3>What you have</h3><div class="balance">
    <div><span class="label lab-ic">${leaveIcon("sick")}Sick leave</span><span class="v">${e.sick} hours</span><div class="meter k-sick"><span style="width:${Math.min(100, (e.sick / sickBalanceCap(e, co)) * 100)}%"></span></div><span class="small muted">${avail} you can use this year</span></div>
    <div><span class="label lab-ic">${leaveIcon("care")}Family and medical leave</span><span class="v">${el.cfra.ok ? plural(el.cfra.remaining, "week") : "Not yet"}</span><div class="meter k-care"><span style="width:${el.cfra.ok ? (el.cfra.remaining / 12) * 100 : 0}%"></span></div><span class="small muted">${el.cfra.ok ? "Your job is held for you" : "After 12 months and 1,250 hours"}</span></div>
    ${mine.some((c) => c.reason === "pregnancy_bonding") ? `<div><span class="label lab-ic">${leaveIcon("preg")}Pregnancy leave</span><span class="v">Up to 4 months</span><span class="small muted">From your first day</span></div>` : ""}
    <div><span class="label lab-ic">${leaveIcon("loss")}Bereavement</span><span class="v">${el.short.ok ? "5 days" : "After 30 days"}</span><span class="small muted">For each family loss</span></div>
    <div><span class="label lab-ic">${leaveIcon("pay")}State pay while out</span><span class="v">${wba ? "~" + money(wba.amount) + "/wk" : "Ask HR"}</span><span class="small muted">Paid by the state, not your employer</span></div>
  </div></section>
  ${(() => {
    // Someone with a current leave sees it first; the request form waits behind a button.
    const current = mine.filter((c) => caseStatus(c).t !== "Returned"), past = mine.filter((c) => caseStatus(c).t === "Returned");
    const form = reqForm(f, R, p);
    if (!current.length) return `<div class="grid2"><div class="stack">${past.length ? past.map((c) => empCase(c)).join("") : `<section class="panel"><h3>Nothing requested yet</h3><p class="muted">Whenever you need time off, for you or your family, start with the form. You will see what you qualify for before anything is sent, and HR replies within 5 business days.</p></section>`}</div>${form}</div>`;
    return `<div class="stack">${current.map((c) => empCase(c)).join("")}
      ${UI.reqOpen ? form : `<section class="panel"><div class="panel-h"><h3>Need more time off?</h3><button class="btn" data-req-open>Ask for time off</button></div></section>`}
      ${past.length ? `<details class="more"><summary>Past leaves (${past.length})</summary><div class="stack" style="margin-top:10px">${past.map((c) => empCase(c)).join("")}</div></details>` : ""}</div>`;
  })()}`;
}
// The sandbox button. A visitor who left their sandbox gets back to the same copy, or can start a fresh one.
function sandboxCta() {
  if (!ACCOUNTS || !ACCOUNTS.sandboxOn) return "";
  return ACCOUNTS.sandboxBack
    ? `<div class="sandbox-cta"><button class="btn primary" data-sandbox>Back to your made-up company</button><span class="small muted">Your copy is kept for 7 days. <button class="linkish" data-sandbox-fresh>Start a fresh copy</button></span></div>`
    : `<div class="sandbox-cta"><button class="btn primary" data-sandbox>Try it with a made-up company</button><span class="small muted">No sign-up. Your own copy, deleted after 7 days.</span></div>`;
}

// Asking to use Leave Ledger for a real company. Approved by the admin, who then emails an invite link.
function accessView() {
  const A = UI.access, f = A.form;
  if (A.sent) return `<section class="panel access"><span class="ac-ic ok" aria-hidden="true">${SVG(ICONS.check, 30)}</span><h2>Thanks, ${esc(first(f.name))}. Your request is in.</h2>
    <p>Francis will reply to <b>${esc(f.email)}</b> within 1 business day. When it is approved, you get an email with a link to set up ${esc(f.company)}. It takes about 10 minutes.</p>
    <p class="small muted">Sign in with that same email address when you open the link, with Google or an emailed link.</p>
    <div class="btns"><button class="btn" data-access-close>${S && S.space ? "Back to the sandbox" : "Back"}</button></div></section>`;
  return `<section class="panel access" data-form="access"><h2>Use Leave Ledger for your company</h2>
    <p class="muted">Tell us a little about your company. We set up your own workspace and email you a link, usually within 1 business day.</p>
    <div class="row"><div class="field"><label for="ax-name">Your name</label><input type="text" id="ax-name" data-ax="name" value="${esc(f.name)}" maxlength="80" autocomplete="name"></div>
      <div class="field"><label for="ax-email">Work email</label><input type="email" id="ax-email" data-ax="email" value="${esc(f.email)}" maxlength="120" autocomplete="email"><span class="hint">Use the Google account you will sign in with.</span></div></div>
    <div class="row"><div class="field"><label for="ax-company">Company name</label><input type="text" id="ax-company" data-ax="company" value="${esc(f.company)}" maxlength="80" autocomplete="organization"></div>
      <div class="field"><label for="ax-hc">Number of employees</label><input type="number" id="ax-hc" data-ax="headcount" value="${esc(f.headcount)}" min="1"><span class="hint">This decides which California laws apply.</span></div></div>
    <div class="field"><label for="ax-city">City (optional)</label><input type="text" id="ax-city" data-ax="city" value="${esc(f.city)}" maxlength="60" placeholder="San Jose, CA"></div>
    <div class="field"><label for="ax-note">Anything we should know? (optional)</label><textarea id="ax-note" data-ax="note" maxlength="500" placeholder="For example: we have someone going on leave next month.">${esc(f.note)}</textarea></div>
    <p class="small muted">For now the preview uses made-up employee details only. We will tell you when real employee data is supported.</p>
    ${A.error ? `<p class="err" role="alert">${esc(A.error)}</p>` : ""}
    <div class="btns"><button class="btn primary" data-access-send ${A.busy ? "disabled" : ""}>${A.busy ? "Sending..." : "Send request"}</button><button class="btn" data-access-close>Cancel</button></div></section>`;
}
function reAccess() { if (S && S.space && !document.querySelector(".access-wrap")) render(); else renderLogin(); }
async function sendAccess() {
  const A = UI.access;
  A.busy = true; A.error = ""; reAccess();
  try { await api("access/request", A.form); A.sent = true; A.busy = false; reAccess(); }
  catch (e) { A.busy = false; A.error = e.message; reAccess(); }
}

// Shown for a week after an employee comes back, until they close it.
function welcomeBack(e, mine, el) {
  const c = mine.find((x) => { if (caseStatus(x).t !== "Returned") return false; const d = caseDates(x); if (!d.end) return false; const back = nextWorkday(d.end, D().company.holidays || []); return TODAY >= back && diffDays(back, TODAY) <= 6 && !store.get("ll-wb-" + x.id); });
  if (!c) return "";
  return `<section class="wback" role="status"><span class="wb-ic" aria-hidden="true">${SVG(ICONS.sun, 26)}</span><div><b>Welcome back, ${esc(first(e.name))}.</b>
    <span>${el.cfra.ok ? `Family leave left this year: ${plural(el.cfra.remaining, "week")}. ` : ""}Sick leave: ${e.sick} hours.</span></div><button class="btn sm" data-wb-close="${c.id}">Close</button></section>`;
}
function reqForm(f, R, p) {
  return `<section class="panel" data-form="req"><div class="panel-h"><h3>Ask for time off</h3>${UI.reqOpen ? `<button class="btn sm" data-req-close>Close</button>` : ""}</div>
      ${S.ai.on ? copilotBox() : ""}
      <div class="field"><label for="rq-reason">What is it for?</label><select id="rq-reason" data-bind="reason">${reasonOptions(f.reason, "emp")}</select></div>
      ${R.rel ? relSelect("rq-rel", R.rel, f.relation) : ""}
      ${daysForm(f) ? "" : `<div class="field"><label for="rq-start">First day off</label><input type="date" id="rq-start" value="${f.start}" data-bind="start"></div>`}
      ${lengthFields("rq-", f)}
      ${p ? previewHTML(p, f.reason) : `<p class="small muted">Add the days you need. You will see what you would get before anything is sent.</p>`}
      <p class="small muted">HR keeps the reason private. Your manager only sees the dates you are out.${f.reason === "repro" ? " Nobody will ask you for documentation." : ""}</p>
      <div class="btns"><button class="btn primary" data-submitreq>Send to HR</button></div>
    </section>`;
}
function empCase(c) {
  const p = planFor(c), steps = [];
  const cert = c.tasks.find((t) => t.key === "cert"), notice = c.tasks.find((t) => t.key === "notice");
  const prot = p.segs.filter((s) => s.lane === "protect" && s.cls !== "none");
  if (notice && !notice.done && !c.approvedOn) steps.push(`HR will confirm what you qualify for by <b>${fmtS(notice.due)}</b>.`);
  if (cert && !cert.done) steps.push(c.reason === "family_care" ? `Ask your ${c.opts.relation ? esc(relName(c.opts.relation).toLowerCase()) + "'s" : "family member's"} doctor to fill in the medical certification, then send it to HR by <b>${fmtS(cert.due)}</b>.` : `Ask your doctor to fill in the medical certification, then send it to HR by <b>${fmtS(cert.due)}</b>.`);
  if (p.pays.sdi || p.pays.pfl) steps.push(`Apply to the state (EDD) for pay while you are out. The steps and dates are below.`);
  if (p.days) { const pr = p.days.filter((x) => x.protected).length; if (pr) steps.push(`Your job is protected on ${pr === p.days.length ? "each of these days" : `${plural(pr, "day")} of them`}, and your health coverage stays the same. Need more days? Tell HR, and they can be added.`); }
  else if (prot.length) steps.push(`Your job is held for you from <b>${fmtS(prot[0].start)}</b> to <b>${fmtS(addDays(prot[prot.length - 1].end, -1))}</b>, and your health coverage stays the same.`);
  if (c.reason === "bereavement") steps.push("HR may ask for proof of the death within 30 days of your first day off.");
  if (c.reason === "sick") steps.push("Your next pay stub will show your new balance.");
  const s = caseStatus(c);
  // Where the request stands: Sent, then HR reviewing, then Confirmed (the designation or confirmation letter).
  const confirmKey = ["notice", "designate", "confirm", "record"].filter((k) => c.tasks.some((t) => t.key === k)).pop();
  const reviewed = c.tasks.find((t) => t.key === "notice" || t.key === "confirm" || t.key === "record");
  const confirmed = confirmKey && c.tasks.find((t) => t.key === confirmKey).done;
  const stage = confirmed || c.approvedOn ? 3 : reviewed && reviewed.done ? 2 : 1;
  // A clear answer first: confirmed (green), being reviewed, or sent. The bar below shows the same thing.
  const d = caseDates(c), lastDay = addDays(d.end, -1), back = nextWorkday(d.end, D().company.holidays || []);
  const wd = (x) => new Date(x + "T00:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  const confOn = c.approvedOn || (confirmed && c.tasks.find((t) => t.key === confirmKey).doneOn);
  const letter = (c.notices || []).length ? ` <button class="linkish" data-open-letters="${c.id}">Read HR's letter</button>` : "";
  // The same confirmation in the right tone: a small celebration for a new child, calm and kind after a loss.
  const tone = c.reason === "bonding" ? "joy" : ["bereavement", "repro"].includes(c.reason) ? "calm" : "";
  const burst = tone === "joy" && !store.get("ll-cele-" + c.id);
  if (burst && stage === 3) store.set("ll-cele-" + c.id, "1");
  const banner = s.t === "Returned" ? "" : stage === 3
    ? `<div class="status-banner ok ${tone} ${burst ? "burst" : ""}" role="status">${tone === "joy" ? `<span class="confetti" aria-hidden="true">${"<i></i>".repeat(8)}</span>` : ""}<span class="sb-ic" aria-hidden="true">✓</span><div><div class="sb-t">${tone === "joy" ? `Congratulations, ${esc(first(emp(c.empId).name))}. ` : ""}Confirmed by HR${confOn ? ` on ${fmtS(confOn)}` : ""}</div>
        <div>${p.days ? `You are off on ${plural(p.days.length, "day")}: ${p.days.map((x) => `<b>${wd(x.d)}</b>${x.h < (weeklyOf(emp(c.empId)) / 5) - 0.01 ? ` (${x.h} hours)` : ""}`).join(", ")}.` : `You are off <b>${wd(d.start)}</b>${lastDay !== d.start ? ` to <b>${wd(lastDay)}</b>` : ""}, and back at work <b>${wd(back)}</b>.`}${tone === "calm" ? " There is nothing else you need to do now. Take the time you need." : ""}</div>
        <div class="small">${c.approvedOn ? "Your manager was told the dates only, never the reason." : "Your manager sees the dates only, never the reason."}${letter}</div></div></div>`
    : `<div class="status-banner ${stage === 2 ? "wait" : "sent"}" role="status"><span class="sb-ic" aria-hidden="true">${stage === 2 ? "…" : "→"}</span><div><div class="sb-t">${stage === 2 ? "HR is reviewing your request" : "Sent to HR"}</div>
        <div>${stage === 2 ? "Not confirmed yet. HR has sent what you qualify for and will confirm your dates." : `Not confirmed yet.${reviewed && reviewed.due ? ` HR replies by <b>${fmtS(reviewed.due)}</b>.` : ""}`}</div></div></div>`;
  const track = s.t === "Returned" ? "" : `${banner}${journeyHTML(c, p, { stage, confOn, reviewed, d, back, wd, tone })}`;
  return `<section class="panel"><div class="panel-h"><h3 class="h-ic">${leaveIcon(kindOf(c.reason))}${esc(REASONS[c.reason].emp)}</h3><div class="btns" style="gap:6px">${stage === 3 && s.t !== "Returned" ? pill("✓ Confirmed", "ok") : ""}${pill(s.t, s.cls)}</div></div>${track}${timelineHTML(p)}
  <div><div class="label" style="margin-bottom:8px">What happens next</div><ol class="steps">${steps.map((x) => `<li><span>${x}</span></li>`).join("")}</ol></div>
  ${p.warnings.length ? `<div class="infobox">HR will go over a few details of this request with you before confirming dates.</div>` : ""}
  ${eddPanel(c, p, true)}
  ${(c.notices || []).length ? `<div><div class="label" style="margin-bottom:8px">Letters from HR</div><div class="stack" style="gap:8px">${c.notices.map((n, i) => [n, i]).reverse().map(([n, i]) => `<details class="more letter-item" data-letter-seen="${c.id}|${i}" ${n.seenAt ? "data-seen" : ""} ${OPEN_LETTERS.has(c.id + "|" + i) ? "open" : ""}><summary>${esc(n.subject)} <span class="muted small">· ${fmt(n.sentOn)}</span> ${n.ackAt ? pill("✓ Received", "ok") : pill("Please read and confirm", "warn")}</summary><div class="letter-text">${esc(n.body)}</div>
      <div class="btns" style="margin-top:8px">${n.ackAt ? `<span class="small muted">You confirmed receiving this on ${esc(tstamp(n.ackAt))}.</span>` : `<button class="btn primary sm" data-ack-letter="${c.id}|${i}">I received this letter</button><span class="small muted">This tells HR you have it. It does not mean you agree with it.</span>`}</div></details>`).join("")}</div></div>` : ""}</section>`;
}

// The leave as a path: sent, confirmed, filed with the state (when it pays), out, back. Plus a countdown and the next step.
function journeyHTML(c, p, { stage, confOn, reviewed, d, back, wd, tone }) {
  if (p.days) return journeyDays(c, p, { stage, confOn, reviewed, wd });
  const E2 = (p.pays.sdi || p.pays.pfl) ? eddSteps(c, p) : null, done = c.edd || {};
  const claimOpen = E2 && E2.claims.find((cl) => cl.steps.some((x) => !done[x.id]));
  const stops = [
    { t: "Sent to HR", sub: fmtS(c.requested), ok: true },
    { t: "Confirmed", sub: stage === 3 ? (confOn ? fmtS(confOn) : "") : stage === 2 ? "HR is reviewing" : reviewed && reviewed.due ? `HR replies by ${fmtS(reviewed.due)}` : "HR replies soon", ok: stage === 3 },
  ];
  if (E2) stops.push({ t: "File with the state", sub: claimOpen ? `By ${fmtS(claimOpen.window.to)}` : "Done", ok: !claimOpen, key: "edd" });
  stops.push({ t: TODAY >= d.start ? "On leave" : "Leave starts", sub: wd(d.start), ok: TODAY >= d.start });
  stops.push({ t: "Back at work", sub: wd(back), ok: false, home: true });
  const cur = stops.findIndex((x) => !x.ok);
  const doneN = stops.filter((x) => x.ok).length;
  const daysTo = (x) => diffDays(TODAY, x);
  const count = TODAY < d.start ? [daysTo(d.start), daysTo(d.start) === 1 ? "day until your leave starts" : "days until your leave starts"]
    : TODAY < back ? [daysTo(back), daysTo(back) === 1 ? "day until you are back" : "days until you are back"] : null;
  const rest = { calm: "Take the time you need.", joy: "Enjoy the time with your new child.", "": "Your job is protected while you are out." }[tone];
  const next = cur === 1 ? `HR confirms your dates next. You will see a green Confirmed here.`
    : stops[cur] && stops[cur].key === "edd" ? `Next, file with the state so you are paid while you are out. The steps and dates are below.`
    : TODAY < d.start ? `Nothing else to do before your leave. ${rest}` : rest;
  return `<div class="journey-h"><span class="small muted">${doneN} of ${stops.length} steps done · asked ${fmt(c.requested)}</span>${count && count[0] > 0 ? `<span class="countdown"><b>${count[0]}</b> ${count[1]}</span>` : ""}</div>
  <ol class="journey" aria-label="Your leave, step by step" style="--n:${stops.length};--fill:${((cur === -1 ? stops.length - 1 : cur) / (stops.length - 1)) * 100}%">${stops.map((x, i) => `<li class="${x.ok ? "done" : i === cur ? "now" : ""}" ${i === cur ? 'aria-current="step"' : ""}><span class="jdot" aria-hidden="true">${x.ok ? SVG(ICONS.check, 18) : x.home ? SVG(ICONS.home, 16) : ""}</span><b>${esc(x.t)}</b><span class="small muted">${esc(x.sub)}</span></li>`).join("")}</ol>
  <div class="nextline"><span class="nl-ic" aria-hidden="true">→</span><span>${next}</span>${stops[cur] && stops[cur].key === "edd" ? `<a class="btn primary sm" href="#edd-${c.id}">Start filing</a>` : ""}</div>`;
}

// Separate days off: sent, confirmed, filed with the state (when PFL pays), then the days themselves.
function journeyDays(c, p, { stage, confOn, reviewed, wd }) {
  const E2 = p.pays.pfl ? eddSteps(c, p) : null, done = c.edd || {};
  const claimOpen = E2 && E2.claims.find((cl) => cl.steps.some((x) => !done[x.id]));
  const taken = p.days.filter((x) => x.d < TODAY).length, next = p.days.find((x) => x.d >= TODAY);
  const stops = [
    { t: "Sent to HR", sub: fmtS(c.requested), ok: true },
    { t: "Confirmed", sub: stage === 3 ? (confOn ? fmtS(confOn) : "") : stage === 2 ? "HR is reviewing" : reviewed && reviewed.due ? `HR replies by ${fmtS(reviewed.due)}` : "HR replies soon", ok: stage === 3 },
  ];
  if (E2) stops.push({ t: "File with the state", sub: claimOpen ? `By ${fmtS(claimOpen.window.to)}` : "Done", ok: !claimOpen, key: "edd" });
  stops.push({ t: "Days off", sub: `${taken} of ${p.days.length} taken`, ok: taken === p.days.length, home: true });
  const cur = stops.findIndex((x) => !x.ok), doneN = stops.filter((x) => x.ok).length;
  const nd = next ? diffDays(TODAY, next.d) : null;
  const nextTxt = cur === 1 ? "HR confirms your days next. You will see a green Confirmed here."
    : stops[cur] && stops[cur].key === "edd" ? "Next, file with the state so you are paid for these days. The steps and dates are below."
    : next ? `Next day off: ${wd(next.d)}. Need another day? Tell HR and it can be added.` : "All your planned days are done. Need more? Tell HR.";
  return `<div class="journey-h"><span class="small muted">${doneN} of ${stops.length} steps done · asked ${fmt(c.requested)}</span>${nd !== null && nd > 0 ? `<span class="countdown"><b>${nd}</b> ${nd === 1 ? "day until your next day off" : "days until your next day off"}</span>` : nd === 0 ? `<span class="countdown">Today is a day off</span>` : ""}</div>
  <ol class="journey" aria-label="Your leave, step by step" style="--n:${stops.length};--fill:${((cur === -1 ? stops.length - 1 : cur) / (stops.length - 1)) * 100}%">${stops.map((x, i) => `<li class="${x.ok ? "done" : i === cur ? "now" : ""}" ${i === cur ? 'aria-current="step"' : ""}><span class="jdot" aria-hidden="true">${x.ok ? SVG(ICONS.check, 18) : x.home ? SVG(ICONS.home, 16) : ""}</span><b>${esc(x.t)}</b><span class="small muted">${esc(x.sub)}</span></li>`).join("")}</ol>
  <div class="nextline"><span class="nl-ic" aria-hidden="true">→</span><span>${nextTxt}</span>${stops[cur] && stops[cur].key === "edd" ? `<a class="btn primary sm" href="#edd-${c.id}">Start filing</a>` : ""}</div>`;
}

/* ---------- Manager ---------- */
function mgrView() {
  const m = emp(S.me.empId), team = D().team, cases = D().teamCases;
  const s0 = addDays(TODAY, -7), span = 7 * 13, e0 = addDays(s0, span);
  const pos = (d) => Math.max(0, Math.min(100, (diffDays(s0, d) / span) * 100));
  const weeks = []; for (let i = 0; i <= 13; i++) weeks.push(addDays(s0, i * 7));
  const marks = [1, 5, 9, 13];
  const f = UI.flag, leaves = cases.filter((c) => !c.flagged), flags = cases.filter((c) => c.flagged);
  const isOut = (c) => (c.days ? c.days.includes(TODAY) : c.start <= TODAY && c.end > TODAY);
  const outNow = leaves.filter(isOut).length;
  return `<div class="head"><div><h2 class="greet">${greeting()}, ${esc(first(m.name))}</h2><p class="sumline" style="margin-top:6px">${outNow ? `<b>${outNow}</b> of your ${team.length} team members ${outNow === 1 ? "is" : "are"} out today.` : `Everyone on your team of ${team.length} is in today.`} ${leaves.length - outNow > 0 ? `${leaves.length - outNow} upcoming.` : ""} ${(() => { const n = leaves.filter((c) => c.end > TODAY && !(c.coverage || "").trim()).length; return n ? `<b>${n}</b> still ${n === 1 ? "needs" : "need"} a coverage plan.` : leaves.length ? "Every leave has a coverage plan." : ""; })()}</p><p class="small muted">You see dates only. Reasons and medical details stay with HR.</p></div></div>
  <section class="panel"><div class="panel-h"><h3>Next 12 weeks</h3><span class="legend small"><span><i class="lgd cov"></i>Covered</span><span><i class="lgd nocov"></i>Needs a coverage plan</span><span class="muted">The dark line is today</span></span></div><div class="calw"><div class="cal">
    <div class="tl-axis">${marks.map((i, k) => `<span class="${k === 1 || k === 2 ? "mid" : ""}" style="${i === 13 ? "left:auto;right:0;transform:none" : "left:" + pos(weeks[i]) + "%"}">${fmtS(weeks[i])}</span>`).join("")}</div>
    ${team.map((t) => { const cs = leaves.filter((c) => c.empId === t.id); return `<div class="lane"><div class="ln"><div class="person">${avatar(t, "sm")}<div>${esc(t.name)}<div class="small muted">${esc(t.role)}</div></div></div></div><div class="track">${weeks.map((d) => `<span class="wk" style="left:${pos(d)}%"></span>`).join("")}
      ${cs.map((c) => { if (!c.end || c.end <= s0 || c.start >= e0) return ""; const cov = !!(c.coverage || "").trim();
        // Separate days: one small mark per day off.
        if (c.days) return c.days.filter((d) => d >= s0 && d < e0).map((d) => `<div class="sg ${cov ? "cov" : "nocov"} narrow dayx" style="left:${pos(d)}%;width:${Math.max(1.1, pos(addDays(d, 1)) - pos(d))}%" title="Out ${fmtS(d)}${cov ? ", covered" : ", needs a coverage plan"}"><span class="sr">Out ${fmtS(d)}</span></div>`).join("");
        const w = Math.max(1.2, pos(c.end) - pos(c.start)); return `<div class="sg ${cov ? "cov" : "nocov"} ${w < 8 ? "narrow" : ""}" style="left:${pos(c.start)}%;width:${w}%" title="Out ${range(c.start, c.end)}${cov ? ", covered" : ", needs a coverage plan"}">${w < 14 ? "Out" : cov ? `${SVG(ICONS.check, 13)} Out, covered` : "Out · who covers?"}</div>`; }).join("")}
      <div class="today-line" style="left:${pos(TODAY)}%"></div></div></div>`; }).join("")}
  </div></div></section>
  <div class="grid2">
    <section class="panel"><h3>Plan coverage</h3>${leaves.length ? leaves.map((c) => { const e = emp(c.empId); return `<div class="field" style="border-top:1px solid var(--line);padding-top:12px">
      <div class="panel-h"><div class="person">${avatar(e, "sm")}<b>${esc(e.name)}</b></div>${pill(c.status.t, c.status.cls)}</div>
      <div class="small">${c.days ? `Out on ${plural(c.days.length, "day")}: <span class="mono">${c.days.map(fmtS).join(", ")}</span>. Working the other days.` : `Out <span class="mono">${fmtS(c.start)}</span>, back <span class="mono">${fmtS(nextWorkday(c.end, D().company.holidays || []))}</span>.`} ${c.approved ? "Approved by HR." : c.days ? "HR confirms the days." : "HR confirms the return date."}</div>
      ${(c.notices || []).length ? `<details class="more"><summary class="small">Message from HR · ${fmtS(c.notices[c.notices.length - 1].sentOn)}</summary><div class="letter-text">${esc(c.notices[c.notices.length - 1].body)}</div></details>` : ""}
      <label for="cov-${c.id}" class="small" style="font-weight:600">Who covers what${(c.coverage || "").trim() ? ` <span class="pill ok">${SVG(ICONS.check, 12)} Covered</span>` : ` <span class="small muted" style="font-weight:400">Once you write a plan, the bar turns green.</span>`}</label><textarea id="cov-${c.id}" data-cov="${c.id}" placeholder="For example: Ben takes the Tuesday roasts. Saves when you click away.">${esc(c.coverage)}</textarea></div>`; }).join("") : '<p class="muted">Nobody on your team has time off coming up.</p>'}
      ${flags.length ? `<div class="small muted">Sent to HR, waiting on them: ${flags.map((c) => esc(emp(c.empId).name)).join(", ")}</div>` : ""}
      <div class="infobox">Please do not ask why someone is out, and do not contact them about work while they are on leave. Questions go to ${esc(D().company.hrContact)} in HR.</div></section>
    <section class="panel" data-form="flag"><h3>Did someone mention needing time off?</h3><p class="small muted">If a team member mentions time off for their health, a family member, a new child or a death, let HR know today. The legal clock starts when you hear about it, even if they never say the word leave.</p>
      <div class="field"><label for="fl-emp">Who?</label><select id="fl-emp" data-bind="empId"><option value="">Choose a team member</option>${team.map((t) => `<option value="${t.id}" ${t.id === f.empId ? "selected" : ""}>${esc(t.name)}</option>`).join("")}</select></div>
      <div class="field"><label for="fl-date">When did they tell you?</label><input type="date" id="fl-date" value="${f.heard}" max="${TODAY}" data-bind="heard"></div>
      <div class="field"><label for="fl-note">What did they say? (short, no medical details)</label><textarea id="fl-note" data-bind="note" placeholder="Asked for a few weeks off starting next month">${esc(f.note)}</textarea></div>
      <div class="btns"><button class="btn primary" data-flag>Let HR know</button></div></section>
  </div>`;
}

/* ---------- Sign in ---------- */
let ACCOUNTS = null;
async function renderLogin() {
  setChrome(false);
  const root = document.getElementById("root");
  if (!root._landmark) { root._landmark = new MutationObserver(() => { if (!root.querySelector("main, [role=main]") && root.firstElementChild) root.firstElementChild.setAttribute("role", "main"); }); root._landmark.observe(root, { childList: true }); }
  if (!ACCOUNTS) {
    try { ACCOUNTS = await (await fetch("/api/accounts")).json(); } catch (e) { ACCOUNTS = { accounts: [], configured: false }; }
  }
  if (ACCOUNTS.mode) { MODE = ACCOUNTS.mode; setChrome(false); }
  if (FB()) {
    if (ACCOUNTS.surveyDone != null) UI.survey.done = ACCOUNTS.surveyDone;
    if (!ME) await loadMe();
    return ACCOUNTS.invited ? renderPreviewLogin(root) : renderHome(root);
  }
  const L = UI.login, pw = store.get("ll-pw", sessionStorage) || "";
  const scen = (a) => a.label.split(" · ")[1] || (a.role === "hr" ? "Runs leave for the company" : "");
  const groups = [["HR", "hr"], ["Managers", "mgr"], ["Employees", "emp"]].map(([g, r]) => [g, ACCOUNTS.accounts.filter((a) => (a.role || (a.label.startsWith("HR") ? "hr" : a.label.startsWith("Manager") ? "mgr" : "emp")) === r)]);
  root.innerHTML = `<section class="login">
    <div class="panel welcome" style="gap:16px">
      <div><h1>Welcome</h1><p class="lede" style="margin-top:6px">This is a test site for Mesa Verde Coffee Roasters, a made-up coffee company in Oakland. Choose who you want to be and you will see the app the way they would.</p></div>
      <div class="field"><label for="lg-pw">Test password</label><input type="password" id="lg-pw" autocomplete="current-password" value="${esc(pw)}" placeholder="Enter it once, then tap a user"><span class="hint">Stays filled in for this tab, so switching users is one tap.</span></div>
      ${L.error ? `<p class="err" role="alert">${esc(L.error)}</p>` : ""}
      ${ACCOUNTS.configured ? "" : `<p class="err">This site has no test password yet. The site owner sets LL_TEST_PASSWORD in Netlify.</p>`}
      <p class="small muted">Everyone shares one set of sample data. A request sent as an employee shows up when you switch to HR.</p>
      <p class="small"><a href="/strategy">See the product strategy progress</a> (after signing in)</p>
    </div>
    <div class="stack">${groups.map(([g, list]) => `<div class="grp"><span class="label">${g}</span><div class="accts">${list.map((a) => { const nm = a.name || a.email.split("@")[0]; return `<button type="button" class="acct" data-pick="${esc(a.email)}">${avatar({ id: a.empId, name: nm })}<div><b>${esc(nm)}</b><span class="scn">${esc(scen(a))}</span></div></button>`; }).join("")}</div></div>`).join("")}</div>
  </section>`;
}
function personaCards() {
  const scen = (a) => a.label.split(" · ")[1] || (a.role === "hr" ? "Runs leave for the company" : "");
  const groups = [["HR", "hr"], ["Managers", "mgr"], ["Employees", "emp"]].map(([g, r]) => [g, ACCOUNTS.accounts.filter((a) => a.role === r)]);
  return `<div class="stack">${groups.map(([g, list]) => `<div class="grp"><span class="label">${g}</span><div class="accts">${list.map((a) => `<button type="button" class="acct" data-pick="${esc(a.email)}">${avatar({ id: a.empId, name: a.name })}<div><b>${esc(a.name)}</b><span class="scn">${esc(scen(a))}</span></div></button>`).join("")}</div></div>`).join("")}</div>`;
}
function renderPreviewLogin(root) {
  const L = UI.login;
  if (!ACCOUNTS.invited) {
    root.innerHTML = `<section class="login" style="grid-template-columns:minmax(0,520px);justify-content:center">
      <div class="panel welcome" style="gap:14px"><h1>Leave Ledger</h1>
        <p class="lede">California leave of absence, worked out for you: which leaves apply, what the state pays, and the notices and deadlines you owe.</p>
        ${sandboxCta()}
        <p>Invited to the early preview? Open the link you were sent. If it has stopped working, ask the sender for a new one.</p>
        ${L.error ? `<p class="err" role="alert">${esc(L.error)}</p>` : ""}
      </div></section>`;
    return;
  }
  root.innerHTML = `<section class="login">
    <div class="panel welcome" style="gap:16px">
      <div><h1>Welcome</h1><p class="lede" style="margin-top:6px">Thanks for trying Leave Ledger. You have your own copy of Mesa Verde Coffee Roasters, a made-up coffee company in Oakland, with a few leaves already in progress.${ACCOUNTS.sandbox ? " It is just for you and is deleted after 7 days." : ""}</p></div>
      <ol class="small" style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px">
        <li>Start as <b>Grace</b>, the HR admin, to see the leaves that need attention.</li>
        <li>Switch to an employee such as <b>Ben</b> and ask for time off in your own words.</li>
        <li>Switch to a manager such as <b>Dana</b> to see what managers can and cannot see.</li>
      </ol>
      <p class="small">Tap <b>Feedback</b> on any screen to tell us what works and what does not. When you are done, there is a 2-minute survey.</p>
      <div class="note-box">Please use made-up details only, no real names or health information. Text you type for Clerk, the built-in assistant, is processed by our AI provider to fill in the form. <a href="/privacy">Privacy</a></div>
      ${googleBar()}
      ${ACCOUNTS.sandbox ? `<p class="small"><button class="linkish" data-leave-sandbox>Back to the home page</button> · your copy is kept for 7 days.</p>` : ""}
      ${L.error ? `<p class="err" role="alert">${esc(L.error)}</p>` : ""}
    </div>
    ${personaCards()}
  </section>`;
}
async function signIn(email) {
  if (FB()) {
    try { const j = await api("login", { email }); UI.login.error = ""; UI.tab = null; UI.caseId = null; accept(j); seenPersona(email); render(); window.scrollTo(0, 0); }
    catch (e) { UI.login.error = e.message; renderLogin(); }
    return;
  }
  const pwEl = document.getElementById("lg-pw"); const pw = pwEl ? pwEl.value : "";
  if (!pw) { UI.login.error = "Enter the test password first, then tap a user."; await renderLogin(); document.getElementById("lg-pw").focus(); return; }
  store.set("ll-pw", pw, sessionStorage);
  try { const j = await api("login", { email, password: pw }); UI.login.error = ""; UI.tab = null; UI.caseId = null; accept(j); render(); window.scrollTo(0, 0); }
  catch (e) { UI.login.error = e.message; store.set("ll-pw", "", sessionStorage); renderLogin(); }
}

/* ---------- Shell ---------- */
function setChrome(on) {
  document.getElementById("views").hidden = true;
  const sbx = (S && S.space && S.space.sandbox) || (!on && ACCOUNTS && ACCOUNTS.sandbox);
  const tag = document.querySelector(".envtag"); if (tag) { tag.textContent = sbx ? "Sandbox" : FB() ? "Early preview" : "Test"; tag.hidden = false; }
  document.getElementById("fbBtn").hidden = !(on && FB());
  if (!(on && FB())) closeFeedback();
  document.getElementById("who").hidden = !on;
  if (!on) document.getElementById("tabs").hidden = true;
  document.getElementById("coName").innerHTML = on ? `${esc(D().company.name)}<span class="city"> · ${esc(D().company.city)}</span>` : "California leave, made simple";
}
let RENDERING = false;
// Keyboard and screen-reader users keep their place: after a redraw, focus returns to the same control,
// or, on a new screen, moves to its heading.
const screenKey = () => (S ? `${navHash()}|${UI.wiz ? UI.wiz.step : ""}|${UI.access.open}|${UI.reqOpen ? 1 : 0}|${UI.survey.open}` : "login");
function focusMark() {
  const a = document.activeElement; if (!a || a === document.body) return null;
  if (a.id) return "#" + CSS.escape(a.id);
  const d = [...a.attributes].find((x) => x.name.startsWith("data-")); return d ? `${a.tagName.toLowerCase()}[${d.name}="${CSS.escape(d.value)}"]` : null;
}
function keepFocus(before, screen) {
  if (document.activeElement && document.activeElement !== document.body) return;
  const same = screen === screenKey(), found = same && before ? document.querySelector(before) : null;
  // A choice from the closed More menu is hidden now, so focus moves to the new screen's heading.
  const el = found && !found.closest("[hidden]") ? found : null;
  if (el) { el.focus({ preventScroll: true }); return; }
  if (!same || before) {
    const h = document.querySelector("#root main h2, #root main h3, #root h1, #root h2");
    if (h) { h.setAttribute("tabindex", "-1"); h.focus({ preventScroll: true }); }
  }
}
function render() {
  // Replacing the page can blur a focused input, which fires change and asks for another render. Queue it instead.
  if (RENDERING) { queueMicrotask(render); return; }
  RENDERING = true;
  const before = focusMark(), screen = screenKey();
  try { renderNow(); syncNav(); keepFocus(before, screen); } finally { RENDERING = false; }
}
function renderNow() {
  if (!S) return renderLogin();
  setChrome(true);
  const me = emp(S.me.empId) || { id: S.me.empId, name: S.me.name };
  const roleName = { hr: "HR admin", mgr: S.me.label, emp: "Employee" }[S.me.role];
  const whoBtns = ORG() ? `<button class="btn sm" data-home>Spaces</button><button class="btn sm" data-signout>Sign out</button>`
    : FB() && ME && ME.user ? `<button class="btn sm" data-logout>Switch user</button><button class="btn sm" data-home>Spaces</button>`
    : FB() && S.space && S.space.sandbox ? `<button class="btn sm" data-logout>Switch user</button><button class="btn sm" data-leave-sandbox aria-label="Leave sandbox"><span class="lbl-wide">Leave sandbox</span><span class="lbl-narrow">Exit</span></button>` : `<button class="btn sm" data-logout>Switch user</button>`;
  document.getElementById("who").innerHTML = `${avatar(me)}<span class="meta"><span class="nm">${esc(S.me.name)}</span><span class="r">${esc(ORG() ? `${roleName} · ${S.space.name}` : roleName)}</span></span>${whoBtns}`;
  const tabs = document.getElementById("tabs"), list = tabsFor(S.me.role);
  tabs.hidden = list.length < 2;
  const late = S.me.role === "hr" ? lateCount() : 0;
  // HR sees To do, Leaves and Plan a leave; the rest sits under More. Phones show these as a bottom bar.
  const phone = window.matchMedia("(max-width:640px)").matches, menu = phone || S.me.role === "hr";
  const tabBtn = ([k, n]) => `<button class="${k === "myleave" && list.length > 2 && !phone ? "push" : ""}" data-tab="${k}" ${UI.tab === k ? 'aria-current="page"' : ""}>${n}${k === "overview" && late ? `<span class="count" title="${late} late or due today">${late}</span>` : ""}</button>`;
  if (menu && list.length > 4) {
    const main = list.slice(0, 3), rest = list.slice(3), inRest = rest.some(([k]) => k === UI.tab);
    tabs.innerHTML = main.map(tabBtn).join("") + `<button class="more-tab" data-more aria-haspopup="menu" aria-expanded="${!!UI.moreOpen}" ${inRest ? 'aria-current="page"' : ""}>More${phone ? "" : ` ${SVG('<path d="M6 9l6 6 6-6"/>', 14)}`}</button>`
      + `<div class="more-menu" role="menu" ${UI.moreOpen ? "" : "hidden"}>${rest.map(([k, n]) => `<button role="menuitem" data-tab="${k}" ${UI.tab === k ? 'aria-current="page"' : ""}>${n}</button>`).join("")}</div>`;
  } else tabs.innerHTML = list.map(tabBtn).join("");
  document.body.classList.toggle("has-bottom-tabs", phone && list.length > 1);
  // The More menu opens over the Feedback button's spot, so the button steps aside while it is open.
  document.body.classList.toggle("more-open", !!(phone && UI.moreOpen));
  const focusId = document.activeElement && document.activeElement.id;
  const v = viewOf();
  const html = UI.access.open ? accessView() : FB() && UI.survey.open ? surveyView() : UI.tab === "guide" ? guideView() : v === "emp" ? empView() : v === "mgr" ? mgrView() : { overview: hrOverview, cases: hrCases, plan: hrPlan, employees: hrEmployees, access: hrUsers, settings: hrSettings }[UI.tab]();
  const foot = FB()
    ? `<span>${ORG() ? (REAL() ? "Design partner workspace." : "Early preview workspace. Use made-up employee details only.") : S.space.sandbox ? "Sandbox with a made-up company, just for you. Deleted after 7 days." : "Early preview with a made-up company."} Based on California law as of November 2026. Not yet reviewed by a lawyer. Not legal advice. <a href="/privacy">Privacy</a></span>${UI.survey.open ? "" : `<button class="btn sm" data-survey>${UI.survey.done ? "Edit your survey answers" : "Take the 2-minute survey"}</button>`}`
    : `<span>Test site with a made-up company. Based on California law as of November 2026. Not yet reviewed by a lawyer. Not legal advice.</span><a href="/strategy">Product strategy progress</a>`;
  const ask = FB() && S.space.sandbox && !UI.access.open ? `<div class="askbar"><span><b>Like what you see?</b> Set up Leave Ledger for your own company.</span><button class="btn primary sm" data-access-open>Use it for my company</button></div>` : "";
  document.getElementById("root").innerHTML = `<main>${ask}${surveyBanner()}${html}<div class="foot">${foot}</div></main>`;
  if (focusId) { const el = document.getElementById(focusId); if (el) el.focus(); }
  if (v === "emp" && UI.reqAI.draft) {
    const map = { reason: ["rq-reason"], relation: ["rq-rel"], start: ["rq-start"], length: ["rq-wk", "rq-dy", "rq-hr", "rq-dis", "rq-bond"] };
    unsure(UI.reqAI.draft).forEach((k) => (map[k] || []).forEach((id) => document.getElementById(id)?.closest(".field")?.classList.add("needs-check")));
  }
  saveUI();
}
function toast(msg) { const t = document.getElementById("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 3000); }

/* ---------- Google sign-in, spaces and workspaces (preview site only) ---------- */
async function loadMe() { try { ME = await api("me"); } catch (e) { ME = { google: false, user: null, spaces: [], create: { ok: false } }; } return ME; }
const G_ICON = `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z"/><path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.97 10.72A5.4 5.4 0 0 1 3.68 9c0-.6.1-1.18.29-1.72V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.05l3.01-2.33z"/><path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z"/></svg>`;
const gButton = (label = "Sign in with Google") => `<a class="btn gbtn" href="/api/auth/google/start?next=/">${G_ICON}<span>${label}</span></a>`;
function googleBar() {
  if (!ME || !ME.google) return "";
  if (!ME.user) return ACCOUNTS && ACCOUNTS.sandbox ? "" : `<div class="gbar"><p class="small">Want to come back from another device, or set up your own workspace? Sign in with Google.</p>${gButton()}</div>`; // a sandbox stays in this browser
  return `<div class="gbar"><p class="small">Signed in as <b>${esc(ME.user.email)}</b>.</p><div class="btns"><button class="btn sm" data-home>Your spaces</button><button class="btn sm" data-signout>Sign out</button></div></div>`;
}
function renderHome(root) {
  setChrome(false);
  const L = UI.login, H = UI.home, f = H.form, u = ME && ME.user;
  const err = L.error || H.error;
  if (UI.access.open) { setChrome(false); root.innerHTML = `<section class="access-wrap">${accessView()}</section>`; return; }
  // An approved request carries the company's details, so the setup form starts filled in.
  if (u && ME.prefill && !H.prefilled) { H.prefilled = true; Object.assign(f, { name: f.name || ME.prefill.name || "", city: f.city || ME.prefill.city || "", headcount: ME.prefill.headcount || f.headcount }); }
  // Opened the setup link from an approved request, not signed in yet: one clear step.
  if (!u && UI.setup) {
    setChrome(false);
    root.innerHTML = `<section class="access-wrap"><div class="panel access"><span class="hero-badge">Your invite</span>
      <h2>Welcome. ${UI.setup.company ? `${esc(UI.setup.company)} is ready to set up.` : "Your workspace is ready to set up."}</h2>
      <p>Sign in${UI.setup.email ? ` as <b>${esc(UI.setup.email)}</b>` : ""} to start. Setup takes about 10 minutes, and your company details are already filled in.</p>
      ${ME && ME.google ? gButton() : ""}
      ${emailLinkBox()}
      ${err ? `<p class="err" role="alert">${esc(err)}</p>` : ""}
      <p class="small muted"><a href="/privacy">Privacy</a></p></div></section>`;
    return;
  }
  if (!u) {
    // The sign-in page. The cards on the right show the product at work, with made-up names.
    root.innerHTML = `<section class="hero">
      <div class="hero-copy">
        <span class="hero-badge">Early preview for California companies</span>
        <h1>Time off, handled with care.</h1>
        <p class="lede">When someone on your team needs leave, Leave Ledger works out what California requires, what the state pays them, and every notice you owe, then helps you send it.</p>
        ${sandboxCta()}
        <p class="small">Ready to use it for your company? <button class="linkish" data-access-open>Ask for access</button></p>
        ${ME && ME.google ? `<div class="hero-or">${gButton()}<span class="small muted">Invited to the preview? Open the link you were sent, or use the account your invite went to.</span></div>` : `<p class="small muted">Invited to the preview? Open the link you were sent.</p>`}
        ${emailLinkBox()}
        ${err ? `<p class="err" role="alert">${esc(err)}</p>` : ""}
        <p class="small promise"><b>Our promise:</b> Leave Ledger will never score, rank or predict employees based on their leave.</p>
        <p class="small muted"><a href="/privacy">Privacy</a></p>
      </div>
      <div class="hero-art" aria-hidden="true">
        <div class="float f1"><div class="fr"><span class="av c1">LK</span><div style="flex:1"><b>Lena's bonding leave</b><div class="small muted">Dec 3 to Jan 27</div></div><span class="pill ok">Confirmed</span></div>
          <div class="bars"><i class="d"></i><i class="d"></i><i class="n"></i><i></i></div><span class="small">Job protected for 8 weeks. The state pays about $547 a week.</span></div>
        <div class="float f2"><span class="ok-ic">${SVG(ICONS.check, 22)}</span><div><b>Eligibility notice sent</b><div class="small muted">2 days before the legal deadline</div></div></div>
        <div class="float f3"><span class="label">What the manager sees</span><span>Out Dec 3, back Jan 28. <span class="muted">Never the reason.</span></span></div>
      </div></section>`;
    return;
  }
  const sp = ME.spaces || [];
  const card = (x) => `<button type="button" class="acct space" data-space="${x.kind}|${x.id}" ${x.disabled || x.domainBlocked ? "disabled" : ""}>
    <div><b>${esc(x.name)}</b><span class="scn">${x.kind === "preview" ? (x.sandbox ? "Sandbox, deleted after 7 days" : "Sample company, your own copy") : esc(x.roleName)}${x.disabled ? " · turned off" : ""}${x.domainBlocked ? " · needs your company Google account" : ""}</span></div></button>`;
  const C = ME.create || { ok: false };
  root.innerHTML = `<section class="login">
    <div class="panel welcome" style="gap:14px">
      <div><h1>${u.name ? `Hi ${esc(u.name.split(" ")[0])}` : "Welcome"}</h1><p class="lede" style="margin-top:6px">Signed in as ${esc(u.email)}.</p></div>
      <div class="btns">${ME.admin ? `<a class="btn sm" style="text-decoration:none;color:inherit" href="/inbox">Inbox</a><a class="btn sm" style="text-decoration:none;color:inherit" href="/strategy">Strategy</a>` : ""}<button class="btn sm" data-signout>Sign out</button></div>
      ${err ? `<p class="err" role="alert">${esc(err)}</p>` : ""}
      <p class="small muted"><a href="/privacy">Privacy</a></p>
    </div>
    <div class="stack">
      ${(ME.pending || []).length ? `<div class="grp"><span class="label">Invitations</span>${ME.pending.map((x) => `<div class="banner"><span><b>${esc(x.name)}</b> invited you as ${esc(x.roleName)}<span class="small muted"> · from ${esc(x.invitedBy)}</span>${x.domainBlocked ? `<br><span class="small">Needs a Google Workspace account on @${esc(x.domain)}.</span>` : ""}</span><span class="btns" style="margin:0"><button class="btn sm" data-decline="${esc(x.id)}">Decline</button>${x.domainBlocked ? "" : `<button class="btn sm primary" data-accept="${esc(x.id)}">Accept</button>`}</span></div>`).join("")}<p class="small muted">Only accept invitations you expect.</p></div>` : ""}
      <div class="grp"><span class="label">Your spaces</span>
        ${sp.length ? `<div class="accts">${sp.map(card).join("")}</div>` : C.ok ? `<p class="small muted">None yet. Set one up below.</p>` : (ME.pending || []).length ? "" : `<div class="infobox">Nothing here yet. If you were invited, ask the sender to use ${esc(u.email)}, or open the invite link you were sent.</div>${ACCOUNTS && ACCOUNTS.sandboxOn ? `<div class="sandbox-cta" style="margin-top:8px"><button class="btn primary" data-sandbox>Try it with a made-up company</button><span class="small muted">No sign-up. Your own copy, deleted after 7 days.</span></div>` : ""}`}
      </div>
      ${C.ok ? `<section class="panel" data-form="home" ${ME.prefill && !sp.some((x) => x.kind === "org") ? 'style="order:-1"' : ""}><h3>${ME.prefill && ME.prefill.name && !sp.some((x) => x.kind === "org") ? `Set up ${esc(ME.prefill.name)}` : "Set up a workspace for your company"}</h3>
        <p class="small muted">Your own workspace, where you invite your HR team, managers and employees by email. They sign in with Google or an emailed link. Each user sees only what their role allows.</p>
        <div class="note-box"><b>Made-up details only for now.</b> Real employee names, dates and health information are not supported until the security review is done. Use made-up employees to try how it would work for your team.</div>
        <div class="row"><div class="field"><label for="ws-name">Company name</label><input type="text" id="ws-name" data-bind="name" value="${esc(f.name)}" maxlength="80" placeholder="Bayside Dental"></div>
          <div class="field"><label for="ws-city">City</label><input type="text" id="ws-city" data-bind="city" value="${esc(f.city)}" maxlength="60" placeholder="San Jose, CA"></div></div>
        <div class="row"><div class="field"><label for="ws-hc">Number of employees</label><input type="number" id="ws-hc" data-bind="headcount" data-num min="1" value="${esc(f.headcount)}"><span class="hint">This decides which laws apply.</span></div>
          <div class="field"><label for="ws-job">Your job title</label><input type="text" id="ws-job" data-bind="jobTitle" value="${esc(f.jobTitle)}" maxlength="60" placeholder="Office manager"></div></div>
        ${!u.name ? `<div class="field"><label for="ws-you">Your name</label><input type="text" id="ws-you" data-bind="yourName" value="${esc(f.yourName || "")}" maxlength="80" autocomplete="name"><span class="hint">Shown to your team on letters and notices.</span></div>` : ""}
        <div class="field"><span class="label" style="font-weight:600;font-size:.86rem;text-transform:none;letter-spacing:0;color:var(--ink)">Start with</span>
          <label class="check"><input type="radio" name="ws-start" data-bind="start" value="sample" ${f.start === "sample" ? "checked" : ""}>10 made-up employees and a few leaves, with you as the HR admin</label>
          <label class="check"><input type="radio" name="ws-start" data-bind="start" value="empty" ${f.start === "empty" ? "checked" : ""}>Just me. I will add made-up employees myself</label></div>
        <label class="check"><input type="checkbox" id="ws-agree" data-bind="agree" ${f.agree ? "checked" : ""}>I will use made-up employee details only</label>
        <div class="btns"><button class="btn primary" data-create ${H.busy ? "disabled" : ""}>${H.busy ? "Setting up..." : "Create workspace"}</button></div>
      </section>` : /invite/i.test(C.why || "") ? `<div class="infobox"><b>Want Leave Ledger for your company?</b> Ask for access and we will set up your workspace, usually within 1 business day.<div class="btns" style="margin-top:8px"><button class="btn primary sm" data-access-open>Ask for access</button></div></div>` : C.why && !sp.length ? "" : C.why ? `<p class="small muted">${esc(C.why)}</p>` : ""}
    </div>
  </section>`;
}
async function openSpace(kind, id) {
  UI.login.error = ""; UI.home.error = "";
  try {
    await api("space", { kind, id });
    UI.tab = null; UI.caseId = null; UI.users.list = null; UI.survey = { ...UI.survey, open: false, q: null, done: null };
    ACCOUNTS = null; await loadMe();
    if (kind === "preview") { renderLogin(); return; }
    accept(await api("state")); render(); window.scrollTo(0, 0);
  } catch (e) { if (e.message === "signed out") return; UI.home.error = e.message; renderLogin(); }
}
async function goHome() {
  S = null; ACCOUNTS = null; UI.survey.open = false; closeFeedback();
  await loadMe(); renderHome(document.getElementById("root")); window.scrollTo(0, 0);
}
async function signOutGoogle() {
  await api("auth/signout", {}).catch(() => {});
  S = null; ACCOUNTS = null; ME = null; UI.login.error = ""; closeFeedback(); renderLogin(); window.scrollTo(0, 0);
}
async function createWorkspace() {
  const H = UI.home, f = H.form;
  H.busy = true; H.error = ""; renderHome(document.getElementById("root"));
  try {
    await api("org/create", { ...f, headcount: +f.headcount });
    H.busy = false; H.form = { name: "", city: "", headcount: 20, jobTitle: "", start: "sample", lockDomain: false, agree: false };
    UI.tab = null; UI.caseId = null; await loadMe();
    accept(await api("state")); render(); window.scrollTo(0, 0); toast("Your workspace is ready");
  } catch (e) { if (e.message === "signed out") return; H.busy = false; H.error = e.message; renderHome(document.getElementById("root")); }
}

/* ---------- Workspace: Users (HR admins) ---------- */
async function loadUsers() {
  try { const j = await api("org/members"); Object.assign(UI.users, { list: j.members, domain: j.domain, canLock: j.canLock, lockReason: j.lockReason, myDomain: j.myDomain }); }
  catch (e) { if (e.message !== "signed out") UI.users.error = e.message; UI.users.list = UI.users.list || []; }
  render();
}
const ROLE_NAMES = { hr: "HR admin", mgr: "Manager", emp: "Employee" };
function sampleUsers() {
  const U = UI.users;
  if (!U.sample) { queueMicrotask(loadSampleUsers); return `<div class="head"><div><h2>Users</h2></div></div><section class="panel"><p class="muted">Loading...</p></section>`; }
  const roleOf = { hr: "HR admin", mgr: "Manager", emp: "Employee" };
  const solo = S.space.sandbox;
  return `<div class="head"><div><h2>Users</h2><p>Everyone who can use your copy of ${esc(D().company.name)}. Try the app as any of them${solo ? "" : ", or invite a colleague to explore it with you"}.</p></div></div>
  <div class="grid2 form">
    ${solo ? `<section class="panel"><h3>Just you</h3><p class="small muted">A sandbox is a private copy for one visitor and cannot be shared. Each colleague can open their own from the home page.</p></section>` : `<section class="panel" data-form="users"><h3>Invite a colleague</h3>
      <p class="small muted">They sign in at this site with this email, using Google or an emailed link, and see this same copy, with your changes.</p>
      <div class="field"><label for="us-email">Their email</label><input type="email" id="us-email" data-bind="email" value="${esc(U.email)}" placeholder="name@company.com" autocomplete="off"></div>
      ${U.error ? `<p class="err" role="alert">${esc(U.error)}</p>` : ""}
      <div class="btns"><button class="btn primary" data-invite-colleague ${U.busy ? "disabled" : ""}>Invite</button></div>
      ${U.colleagues.length ? `<div class="queue">${U.colleagues.map((c) => `<div class="qrow" style="grid-template-columns:minmax(0,1fr) auto auto"><div class="small">${esc(c.email)}</div>${c.joined ? pill("Signed in", "ok") : pill("Invited", "")}<button class="btn sm" data-uncolleague="${esc(c.email)}">Remove</button></div>`).join("")}</div>` : `<p class="small muted">No colleagues invited yet.</p>`}
    </section>`}
    <section class="panel"><h3>${U.sample.length} sample users</h3>
      <div class="tw"><table><thead><tr><th>User</th><th>Role</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>
      ${U.sample.map((a) => `<tr><td><div class="person">${avatar({ id: a.empId, name: a.name }, "sm")}<div><b>${esc(a.name)}</b><div class="small muted">${esc(a.label.split(" · ")[1] || "")}</div></div></div></td><td>${roleOf[a.role]}</td>
        <td>${a.email === S.me.email ? '<span class="small muted">You now</span>' : `<button class="btn sm" data-pick="${esc(a.email)}">Try as</button>`}</td></tr>`).join("")}
      </tbody></table></div>
    </section>
  </div>`;
}
async function loadSampleUsers() {
  try { const j = await api("preview/members"); Object.assign(UI.users, { sample: j.sample, colleagues: j.colleagues }); }
  catch (e) { if (e.message !== "signed out") UI.users.error = e.message; UI.users.sample = UI.users.sample || []; UI.users.colleagues = UI.users.colleagues || []; }
  render();
}
function hrUsers() {
  if (SAMPLE()) return sampleUsers();
  const U = UI.users;
  if (!U.list) { queueMicrotask(loadUsers); return `<div class="head"><div><h2>Users</h2></div></div><section class="panel"><p class="muted">Loading...</p></section>`; }
  const emps = D().employees, taken = new Set(U.list.map((m) => m.empId));
  const free = emps.filter((e) => !taken.has(e.id));
  const nameOf = (id) => (emps.find((e) => e.id === id) || {}).name || "Removed employee";
  return `<div class="head"><div><h2>Users</h2><p>Who can sign in to ${esc(S.space.name)}, and what they see. HR admins see everything, managers see dates and coverage for their team, and employees see their own leave.</p></div></div>
  <div class="grid2 form">
    <section class="panel" data-form="users"><h3>Invite a user</h3>
      <div class="field"><label for="us-email">Their email</label><input type="email" id="us-email" data-bind="email" value="${esc(U.email)}" placeholder="${U.domain ? "name@" + esc(U.domain) : "name@company.com"}" autocomplete="off"></div>
      <div class="field"><label for="us-emp">Which employee is this?</label><select id="us-emp" data-bind="empId"><option value="">Choose</option>${free.map((e) => `<option value="${e.id}" ${U.empId === e.id ? "selected" : ""}>${esc(e.name)} · ${esc(e.role)}</option>`).join("")}</select>${free.length ? "" : `<span class="hint">Everyone already has access. Add an employee first.</span>`}</div>
      <div class="field"><label for="us-role">Role</label><select id="us-role" data-bind="role">${Object.entries(ROLE_NAMES).map(([k, n]) => `<option value="${k}" ${U.role === k ? "selected" : ""}>${n}</option>`).join("")}</select></div>
      ${U.error ? `<p class="err" role="alert">${esc(U.error)}</p>` : ""}
      <div class="btns"><button class="btn primary" data-invite-user ${U.busy ? "disabled" : ""}>Invite</button></div>
      <p class="small muted">They sign in at this site with that email, using Google or an emailed link. There is no email sent yet, so tell them yourself.</p>
      ${U.lockReason === "sample" && !U.domain ? "" : `<h3>Company Google accounts only</h3>
      ${U.canLock || U.domain ? `<label class="check"><input type="checkbox" data-lock ${U.domain ? "checked" : ""}>Only allow @${esc(U.domain || U.myDomain)} accounts</label><span class="hint small muted">Users must sign in with a Google Workspace account on your company domain.</span>` : `<p class="small muted">Available when you sign in with a Google Workspace account on your company domain.</p>`}`}
    </section>
    <section class="panel"><h3>${U.list.length} ${U.list.length === 1 ? "user" : "users"}</h3>
      <div class="tw"><table><thead><tr><th>User</th><th>Employee</th><th>Role</th><th>Status</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>
      ${U.list.map((m) => { const self = m.email === S.space.user; return `<tr><td class="small">${esc(m.email)}${self ? ' <span class="muted">(you)</span>' : ""}</td><td>${esc(nameOf(m.empId))}</td>
        <td><select aria-label="Role for ${esc(m.email)}" data-user-role="${esc(m.email)}">${Object.entries(ROLE_NAMES).map(([k, n]) => `<option value="${k}" ${m.role === k ? "selected" : ""}>${n}</option>`).join("")}</select></td>
        <td>${m.joined ? pill("Signed in", "ok") : pill("Invited", "")}</td>
        <td>${self ? "" : `<button class="btn sm" data-user-remove="${esc(m.email)}">Remove</button>`}</td></tr>`; }).join("")}
      </tbody></table></div>
    </section>
  </div>`;
}
async function usersChange(body, okMsg) {
  const U = UI.users; U.busy = true; U.error = "";
  try { const j = await api("org/members", body); Object.assign(U, { list: j.members, domain: j.domain, busy: false }); accept(j); render(); if (okMsg) toast(okMsg); return true; }
  catch (e) { if (e.message === "signed out") return false; U.busy = false; U.error = e.message; render(); return false; }
}

/* ---------- Feedback and survey (prospect site only) ---------- */
const TAB_NAMES = { overview: "Today", cases: "Leaves", plan: "Plan a leave", employees: "Employees", team: "My team", myleave: "My leave" };
function screenName() {
  if (!S) return "Sign in";
  if (UI.survey.open) return "Survey";
  const who = { hr: "HR", mgr: "Manager", emp: "Employee" }[S.me.role];
  return `${who}: ${TAB_NAMES[UI.tab] || UI.tab}${UI.caseId ? " (leave detail)" : ""}`;
}
function seenPersona(email) {
  try { const s = new Set(JSON.parse(sessionStorage.getItem("ll-fb-seen") || "[]")); s.add(email); sessionStorage.setItem("ll-fb-seen", JSON.stringify([...s])); } catch (e) {}
}
const personasSeen = () => { try { return JSON.parse(sessionStorage.getItem("ll-fb-seen") || "[]").length; } catch (e) { return 0; } };
function surveyBanner() {
  if (!FB() || UI.survey.open || UI.survey.done !== false || UI.survey.later || personasSeen() < 2) return "";
  return `<div class="banner"><span><b>Done looking around?</b> Tell us what you think. It takes about 2 minutes.</span><span class="btns" style="margin:0"><button class="btn sm" data-survey-later>Later</button><button class="btn sm primary" data-survey>Take the survey</button></span></div>`;
}
const KINDS = [["like", "I like this"], ["confusing", "Confusing"], ["bug", "Something broke"], ["idea", "Idea"]];
function renderFeedback() {
  const pop = document.getElementById("fbPop"), F = UI.fb;
  pop.innerHTML = `<div class="cp-h"><h3 style="margin:0">Feedback</h3><button class="btn sm" style="margin-left:auto" data-fb-close aria-label="Close">Close</button></div>
    <p class="small muted" style="margin:0">About: ${esc(screenName())}</p>
    <div class="field"><span class="label" style="font-weight:600;font-size:.86rem">How is this screen?</span>
      <div class="scale" role="group" aria-label="Rating from 1 to 5">${[1, 2, 3, 4, 5].map((n) => `<button type="button" class="chip" data-fb-rate="${n}" aria-pressed="${F.rating === n}">${n}</button>`).join("")}</div>
      <div class="scale-ends"><span>1 Not useful</span><span>5 Very useful</span></div></div>
    <div class="chips" role="group" aria-label="Type">${KINDS.map(([k, n]) => `<button type="button" class="chip" data-fb-kind="${k}" aria-pressed="${F.kind === k}">${n}</button>`).join("")}</div>
    <div class="field"><label for="fb-note">What would you change? (optional)</label><textarea id="fb-note" placeholder="I expected to see...">${esc(F.note)}</textarea></div>
    ${S && S.space && S.space.kind === "org" ? "" : `<div class="field"><label for="fb-contact">Your email, if we can follow up (optional)</label><input type="email" id="fb-contact" value="${esc(F.contact || "")}" maxlength="120" autocomplete="email"></div>`}
    ${F.error ? `<p class="err" role="alert">${esc(F.error)}</p>` : ""}
    <div class="btns"><button class="btn primary" data-fb-send ${F.busy ? "disabled" : ""}>${F.busy ? "Sending..." : "Send"}</button></div>`;
}
function openFeedback() {
  UI.fb.open = true; renderFeedback();
  const pop = document.getElementById("fbPop"), btn = document.getElementById("fbBtn");
  pop.hidden = false; btn.setAttribute("aria-expanded", "true"); btn.textContent = "Close feedback";
  document.getElementById("fb-note")?.focus();
}
function closeFeedback() {
  UI.fb.open = false;
  const pop = document.getElementById("fbPop"), btn = document.getElementById("fbBtn");
  if (pop) pop.hidden = true; if (btn) { btn.setAttribute("aria-expanded", "false"); btn.textContent = "Feedback"; }
}
async function sendFeedback() {
  const F = UI.fb; F.note = document.getElementById("fb-note")?.value || F.note; F.contact = document.getElementById("fb-contact")?.value ?? F.contact ?? "";
  if (!F.rating && !F.note.trim()) { F.error = "Pick a number or write a note."; renderFeedback(); return; }
  F.busy = true; F.error = ""; renderFeedback();
  try {
    await api("feedback", { screen: screenName(), rating: F.rating, kind: F.kind, note: F.note, contact: F.contact });
    UI.fb = { open: false, rating: 0, kind: "", note: "", contact: F.contact, busy: false, error: "" }; closeFeedback(); toast("Thank you. We read every note."); // the email is kept for the next note
  } catch (e) { if (e.message === "signed out") return; F.busy = false; F.error = e.message; renderFeedback(); }
}
async function openSurvey() {
  const V = UI.survey; V.open = true; V.error = ""; closeFeedback();
  if (!V.q) {
    try { const j = await api("survey"); V.q = j.questions; V.a = j.answers ? { ...j.answers } : {}; V.done = !!j.answers; }
    catch (e) { if (e.message === "signed out") return; V.open = false; toast(e.message); return; }
  }
  render(); window.scrollTo(0, 0);
}
function surveyView() {
  const V = UI.survey;
  if (V.sent) return `<section class="panel survey"><h2>Thank you</h2><p>Your answers are in. They go straight to the team building Leave Ledger.</p><p class="small muted">You can keep using the preview, and send more feedback from any screen.</p><div class="btns"><button class="btn primary" data-survey-close>Back to the app</button></div></section>`;
  const qs = (V.q || []).map((q, i) => {
    const v = V.a[q.id], id = `sv-${q.id}`;
    let input = "";
    if (q.type === "choice") input = `<div class="chips" role="radiogroup" aria-labelledby="${id}">${q.options.map((o) => `<button type="button" class="chip" role="radio" aria-checked="${v === o}" aria-pressed="${v === o}" data-sv="${q.id}" data-val="${esc(o)}">${esc(o)}</button>`).join("")}</div>`;
    else if (q.type === "multi") input = `<div class="chips" role="group" aria-labelledby="${id}">${q.options.map((o) => `<button type="button" class="chip" aria-pressed="${(v || []).includes(o)}" data-sv-multi="${q.id}" data-val="${esc(o)}">${esc(o)}</button>`).join("")}</div><span class="hint small muted">Pick any that apply.</span>`;
    else if (q.type === "scale") input = `<div class="scale" role="radiogroup" aria-labelledby="${id}">${[1, 2, 3, 4, 5].map((n) => `<button type="button" class="chip" role="radio" aria-checked="${v === n}" aria-pressed="${v === n}" data-sv="${q.id}" data-val="${n}" data-num>${n}</button>`).join("")}</div><div class="scale-ends"><span>1 ${esc(q.low)}</span><span>5 ${esc(q.high)}</span></div>`;
    else input = q.id === "contact" ? `<input id="${id}-in" type="email" data-sv-text="${q.id}" value="${esc(v || "")}" placeholder="you@company.com" autocomplete="email">` : q.id === "price" ? `<input id="${id}-in" type="text" data-sv-text="${q.id}" value="${esc(v || "")}" placeholder="For example, $50 a month flat">` : `<textarea id="${id}-in" data-sv-text="${q.id}">${esc(v || "")}</textarea>`;
    return `<div class="q"><b id="${id}">${i + 1}. ${esc(q.q)}${q.optional ? ` <span class="muted" style="font-weight:400">(optional)</span>` : ""}</b>${input}</div>`;
  }).join("");
  return `<section class="panel survey">
    <div><h2>A few quick questions</h2><p class="muted" style="margin:4px 0 0">About 2 minutes. Your answers help decide what gets built next.</p></div>
    ${qs}
    ${V.error ? `<p class="err" role="alert">${esc(V.error)}</p>` : ""}
    <div class="btns"><button class="btn" data-survey-close>Not now</button><button class="btn primary" data-survey-send ${V.busy ? "disabled" : ""}>${V.busy ? "Sending..." : V.done ? "Update answers" : "Send answers"}</button></div>
  </section>`;
}
async function sendSurvey() {
  const V = UI.survey;
  document.querySelectorAll("[data-sv-text]").forEach((el) => { V.a[el.dataset.svText] = el.value; });
  V.busy = true; V.error = ""; render();
  try { await api("survey", { answers: V.a }); V.busy = false; V.done = true; V.sent = true; render(); window.scrollTo(0, 0); }
  catch (e) { if (e.message === "signed out") return; V.busy = false; V.error = e.message; render(); }
}
// Finishing a sign-in from an emailed link (?signin=...). The POST here is what signs in, not opening the link.
async function signInFromLink() {
  const u = new URL(location.href), t = u.searchParams.get("signin");
  if (!t) return;
  u.searchParams.delete("signin"); history.replaceState(null, "", u.pathname + (u.search || "") + u.hash);
  try { await api("auth/email/finish", { t }); ACCOUNTS = null; ME = null; UI.setup = null; }
  catch (e) { UI.login.error = e.message; }
}
// The emailed-link form, on the sign-in page and the setup screen.
function emailLinkBox() {
  const L = UI.emailLink;
  if (L.sent) return `<div class="infobox"><b>Check your email.</b> We sent a sign-in link to ${esc(L.email)}. It works once, for 15 minutes.${L.devLink ? ` <a href="${esc(L.devLink)}">Open it here</a> (local copy only).` : ""} <button class="linkish" data-email-again>Use a different email</button></div>`;
  if (!L.open) return `<p class="small">No Google account? <button class="linkish" data-email-open>Get a sign-in link by email</button></p>`;
  return `<div class="emailbox" data-form="emaillink"><label for="el-email">Your work email</label>
    <div class="row-inline"><input type="email" id="el-email" value="${esc(L.email)}" autocomplete="email" placeholder="you@company.com"><button class="btn primary" data-email-send ${L.busy ? "disabled" : ""}>${L.busy ? "Sending..." : "Email me a link"}</button></div>
    ${L.error ? `<p class="err" role="alert">${esc(L.error)}</p>` : ""}</div>`;
}
async function joinFromLink() {
  const u = new URL(location.href), code = u.searchParams.get("invite");
  if (!code) return;
  u.searchParams.delete("invite"); history.replaceState(null, "", u.pathname + (u.search || "") + u.hash);
  try { const r = await api("join", { code }); ACCOUNTS = null; if (r && r.setup) UI.setup = r.setup; }
  catch (e) { UI.login.error = e.message; }
}

/* ---------- Events ---------- */
document.addEventListener("click", async (ev) => {
  const b = ev.target.closest("button, tr[data-open]"); if (!b) return;
  if (b.dataset.pick) { signIn(b.dataset.pick); return; }
  if (b.dataset.space) { const [k, id] = b.dataset.space.split("|"); openSpace(k, id); return; }
  if (b.hasAttribute("data-home")) { goHome(); return; }
  if (b.hasAttribute("data-leave-sandbox")) {
    await api("sandbox/leave", {}).catch(() => {});
    S = null; ACCOUNTS = null; ME = null; UI.tab = null; UI.caseId = null; UI.access.open = false; closeFeedback(); renderLogin(); window.scrollTo(0, 0); return;
  }
  if (b.hasAttribute("data-sandbox") || b.hasAttribute("data-sandbox-fresh")) {
    b.disabled = true; UI.login.error = ""; UI.home.error = "";
    try { await api("sandbox", b.hasAttribute("data-sandbox-fresh") ? { fresh: true } : {}); ACCOUNTS = null; ME = null; UI.tab = null; renderLogin(); }
    catch (e) { if (e.message === "signed out") return; UI.login.error = e.message; UI.home.error = e.message; ACCOUNTS = null; renderLogin(); }
    return;
  }
  if (b.hasAttribute("data-signout")) { signOutGoogle(); return; }
  if (b.hasAttribute("data-email-open")) { UI.emailLink.open = true; UI.emailLink.email ||= (UI.setup && UI.setup.email) || ""; renderLogin(); setTimeout(() => document.getElementById("el-email")?.focus(), 0); return; }
  if (b.hasAttribute("data-email-again")) { Object.assign(UI.emailLink, { sent: false, open: true, devLink: "" }); renderLogin(); return; }
  if (b.hasAttribute("data-email-send")) {
    const L = UI.emailLink; L.email = document.getElementById("el-email").value.trim(); L.busy = true; L.error = ""; renderLogin();
    try { const r = await api("auth/email/start", { email: L.email }); Object.assign(L, { busy: false, sent: true, devLink: (r && r.devLink) || "" }); }
    catch (e) { Object.assign(L, { busy: false, error: e.message }); }
    renderLogin(); return;
  }
  if (b.hasAttribute("data-access-open")) {
    const A = UI.access; A.open = true; A.sent = false; A.error = "";
    if (ME && ME.user) { A.form.email ||= ME.user.email; A.form.name ||= ME.user.name || ""; }
    window.scrollTo(0, 0); reAccess(); document.getElementById("ax-name")?.focus(); return;
  }
  if (b.hasAttribute("data-access-close")) { const inApp = !!(S && S.space && !document.querySelector(".access-wrap")); UI.access.open = false; if (UI.access.sent) UI.access = { ...UI.access, sent: false, form: { ...UI.access.form, note: "" } }; inApp ? render() : renderLogin(); return; }
  if (b.hasAttribute("data-access-send")) { sendAccess(); return; }
  if (b.hasAttribute("data-create")) { createWorkspace(); return; }
  if (b.dataset.accept) {
    try { await api("org/accept", { id: b.dataset.accept }); UI.tab = null; UI.caseId = null; await loadMe(); accept(await api("state")); render(); window.scrollTo(0, 0); toast("Welcome in. Glad you are here."); }
    catch (e) { if (e.message !== "signed out") { UI.home.error = e.message; await loadMe(); renderHome(document.getElementById("root")); } }
    return;
  }
  if (b.dataset.decline) { await api("org/decline", { id: b.dataset.decline }).catch(() => {}); await loadMe(); renderHome(document.getElementById("root")); toast("Invitation declined"); return; }
  if (!S) return;
  if (b.dataset.letter) { const [cid, key] = b.dataset.letter.split("|"); openLetter(cid, key); render(); window.scrollTo(0, 0); setTimeout(() => document.getElementById("lt-body")?.focus(), 0); return; }
  if (b.dataset.letterView) { const [cid, i] = b.dataset.letterView.split("|"); UI.tab = "cases"; UI.caseId = cid; UI.letter = { caseId: cid, view: +i }; render(); window.scrollTo(0, 0); return; }
  if (b.hasAttribute("data-letter-close")) { readLetterFields(); UI.letter = null; render(); return; }
  if (b.hasAttribute("data-letter-copy")) { readLetterFields(); const { subject, body } = letterText(); try { await navigator.clipboard.writeText(`${subject}\n\n${body}`); toast("Copied. Paste it into your email."); } catch (e) { toast("Copying did not work here. Select the text and copy it yourself."); } return; }
  if (b.hasAttribute("data-letter-print")) { readLetterFields(); printLetter(); return; }
  if (b.hasAttribute("data-letter-reset")) { const L = UI.letter, c = D().cases.find((x) => x.id === L.caseId); const d = draftLetter(L.key, c, emp(c.empId), D().company, c.reason === "unknown" ? { el: null } : planFor(c), TODAY, S.me.name); Object.assign(L, { subject: d.subject, body: d.body }); render(); toast("Back to the first draft"); return; }
  if (b.hasAttribute("data-letter-save")) { readLetterFields(); const L = UI.letter; const j = await act({ type: "saveLetter", caseId: L.caseId, key: L.key, subject: L.subject, body: L.body }, "Draft saved"); if (j) L.saved = true; return; }
  if (b.hasAttribute("data-letter-send")) {
    readLetterFields(); const L = UI.letter;
    const j = await act({ type: "sendLetter", caseId: L.caseId, key: L.key, subject: L.subject, body: L.body, sentOn: L.sentOn, method: L.method });
    if (j) { const c = j.data.cases.find((x) => x.id === L.caseId); UI.letter = { caseId: L.caseId, view: c.notices.length - 1 }; render(); toast("Marked as sent. A copy is on the leave."); }
    return;
  }
  if (b.hasAttribute("data-req-open")) { UI.reqOpen = true; render(); document.getElementById("rq-text")?.focus(); return; }
  if (b.hasAttribute("data-req-close")) { UI.reqOpen = false; render(); return; }
  if (b.hasAttribute("data-setup-import")) { UI.tab = "employees"; UI.imp = { open: true, rows: null, raw: null, grid: null, map: {}, error: "", file: "", busy: false }; UI.addEmp.open = false; saveUI(); render(); return; }
  if (b.dataset.wbClose) { store.set("ll-wb-" + b.dataset.wbClose, "1"); render(); return; }
  if (b.dataset.walkFlow) { if (S.me.role !== "hr") return; UI.walk = { flow: b.dataset.walkFlow, i: 0 }; render(); return; }
  if (b.dataset.walk || b.dataset.walkTo) { const key = (S.me.role === "hr" && UI.walk && UI.walk.flow) || S.me.role, cur = UI.walk && UI.walk.flow === key ? UI.walk.i : 0; UI.walk = { flow: key, i: b.dataset.walkTo ? +b.dataset.walkTo : Math.max(0, cur + +b.dataset.walk) }; render(); return; }
  if (b.hasAttribute("data-wiz-start")) { UI.wiz = { step: 1, need: null, relation: "parent", start: (() => { let d = addDays(TODAY, 14); while (new Date(d + "T00:00:00Z").getUTCDay() !== 1) d = addDays(d, 1); return d; })(), due: addDays(TODAY, 90), bond: true, weeks: 4, days: 3, hours: 8 }; render(); window.scrollTo(0, 0); return; }
  if (b.dataset.wizNeed) {
    const W = UI.wiz; W.need = b.dataset.wizNeed; W.step = 2;
    // A loss or a sick day usually starts now, not weeks away, and the law gives 5 days for a loss.
    if (["bereavement", "repro", "sick"].includes(W.need) && !W.startTouched) W.start = nextWorkday(TODAY, D().company.holidays || []);
    if (["bereavement", "repro"].includes(W.need) && !W.daysTouched) W.days = 5;
    if (W.need === "jury" && !W.daysTouched) W.days = 1;
    if (W.need === "vote") { W.hours = 2; if (!W.startTouched) W.start = nextWorkday(TODAY, D().company.holidays || []); }
    render(); window.scrollTo(0, 0); return;
  }
  if (b.hasAttribute("data-wiz-back")) { UI.wiz.step = Math.max(1, UI.wiz.step - 1); render(); return; }
  if (b.hasAttribute("data-wiz-close")) { UI.wiz = null; render(); window.scrollTo(0, 0); return; }
  if (b.hasAttribute("data-wiz-next")) { document.querySelectorAll('[data-form="wiz"] [data-bind]').forEach((el) => { if (el.type === "radio" && !el.checked) return; UI.wiz[el.dataset.bind] = el.type === "checkbox" ? el.checked : el.hasAttribute("data-num") ? +el.value : el.value; }); if (daysEmpty({ ...UI.wiz, reason: UI.wiz.need })) { toast("Add at least one day off"); return; } UI.wiz.step = 3; render(); window.scrollTo(0, 0); return; }
  if (b.hasAttribute("data-wiz-use")) {
    const W = UI.wiz, o = wizOpts(W);
    Object.assign(UI.req, { reason: W.need, relation: o.relation, start: o.start, weeks: o.weeks, disWeeks: o.disWeeks, bondWeeks: o.bondWeeks, days: o.days, hours: o.hours, pattern: o.pattern === "days" ? "days" : "block", dates: o.dates || [] });
    UI.wiz = null; UI.tab = "myleave"; UI.reqOpen = true; render();
    setTimeout(() => { document.querySelector('[data-form="req"]')?.scrollIntoView({ behavior: "smooth", block: "start" }); }, 0);
    toast("Check the details, then send it to HR."); return;
  }
  if (b.dataset.dayAdd || b.dataset.dayDel) {
    const prefix = b.dataset.dayAdd || b.dataset.dayDel.split("|")[0];
    const target = { "pl-": UI.planner, "rq-": UI.req, "wz-": UI.wiz, "ce-": UI.ce }[prefix]; if (!target) return;
    target.dates = target.dates || [];
    if (b.dataset.dayDel) { const d = b.dataset.dayDel.split("|")[1]; target.dates = target.dates.filter((x) => x.d !== d); render(); return; }
    const d = document.getElementById(prefix + "nd")?.value, h = document.getElementById(prefix + "nh")?.value;
    if (!d) { toast("Pick a day first"); return; }
    const day = new Date(d + "T00:00:00Z").getUTCDay();
    if (day === 0 || day === 6 || (D().company.holidays || []).includes(d)) { toast("That day is a weekend or company holiday"); return; }
    target.dates = [...target.dates.filter((x) => x.d !== d), h ? { d, h: +h } : { d }];
    UI.dayDraft[prefix] = ""; render(); document.getElementById(prefix + "nd")?.focus(); return;
  }
  if (b.dataset.change) { const o = readChange(); if (o.pattern === "days" && !o.dates.length) { toast("Add at least one day off"); return; } await act({ type: "updateCase", caseId: b.dataset.change, opts: o }, "New dates saved. Deadlines updated."); UI.ce = null; render(); return; }
  if (b.dataset.returned) { await act({ type: "markReturned", caseId: b.dataset.returned, on: document.getElementById("ce-back")?.value }, "Marked as returned"); return; }
  if (b.dataset.unreturn) { await act({ type: "markReturned", caseId: b.dataset.unreturn, on: null }, "Return undone"); return; }
  if (b.dataset.dl) {
    if (b.dataset.dl !== "all") { downloadCSV(b.dataset.dl); return; }
    try { const j = await api("org/export"); download(`${slug(D().company.name)}-all-data-${TODAY}.json`, JSON.stringify(j, null, 2), "application/json"); toast("Downloaded"); } catch (e) { toast(e.message); }
    return;
  }
  if (b.hasAttribute("data-del-open")) { UI.del = { open: true, text: "", error: "" }; render(); document.getElementById("del-name")?.focus(); return; }
  if (b.hasAttribute("data-del-cancel")) { UI.del = { open: false, text: "", error: "" }; render(); return; }
  if (b.hasAttribute("data-del-go")) {
    UI.del.text = document.getElementById("del-name").value;
    try { await api("org/delete", { confirm: UI.del.text }); UI.del = { open: false, text: "", error: "" }; S = null; location.href = "/?deleted=1"; }
    catch (e) { if (e.message !== "signed out") { UI.del.error = e.message; render(); } }
    return;
  }
  if (b.dataset.legal) {
    const j = await act({ type: "sendToLegal", caseId: b.dataset.legal });
    if (j) { const c = D().cases.find((x) => x.id === b.dataset.legal), last = c.legalCopies[c.legalCopies.length - 1];
      if (last.delivery !== "email" && j.legal) { try { await navigator.clipboard.writeText(j.legal.subject + "\n\n" + j.legal.body); } catch (e) {} toast("Copied. Paste it into an email to legal."); } else toast("Sent to legal"); }
    return;
  }
  if (b.dataset.legalPreview) { UI.legalView = UI.legalView === b.dataset.legalPreview ? null : b.dataset.legalPreview; render(); return; }
  if (b.dataset.legalCopy) { const c = D().cases.find((x) => x.id === b.dataset.legalCopy), m = legalSummary(c, emp(c.empId), D().company, planFor(c), { ...caseDates(c), today: TODAY }, S.me.name); try { await navigator.clipboard.writeText(m.subject + "\n\n" + m.body); toast("Copied"); } catch (e) { toast("Select the text and copy it"); } return; }
  if (b.dataset.ackLetter) { const [caseId, i] = b.dataset.ackLetter.split("|"); act({ type: "ackLetter", caseId, idx: +i }, "Thanks. HR can see you received it."); return; }
  if (b.dataset.openLetters) { ev.preventDefault(); const sec = b.closest(".panel"); const det = sec && sec.querySelector(".letter-item"); if (det) { det.open = true; det.scrollIntoView({ behavior: "smooth", block: "center" }); } return; }
  if (b.hasAttribute("data-imp-open")) { UI.imp = { open: true, rows: null, raw: null, grid: null, map: {}, error: "", file: "", busy: false }; UI.addEmp.open = false; render(); return; }
  if (b.hasAttribute("data-imp-close")) { UI.imp.open = false; render(); return; }
  if (b.hasAttribute("data-imp-template")) {
    const url = URL.createObjectURL(new Blob([templateCSV()], { type: "text/csv" }));
    const a = document.createElement("a"); a.href = url; a.download = "leave-ledger-employees.csv"; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); return;
  }
  if (b.hasAttribute("data-imp-paste")) { readRoster(parseGrid(document.getElementById("imp-paste").value), "Pasted rows"); render(); return; }
  if (b.hasAttribute("data-map-open")) { UI.imp.showMap = true; render(); return; }
  if (b.hasAttribute("data-map-done")) { checkImport(); render(); return; }
  if (b.hasAttribute("data-map-clerk")) {
    const I = UI.imp; I.clerkBusy = true; I.clerkError = ""; render();
    try { const j = await api("roster/map", { columns: columnProfile(I.grid.header, I.grid.body) }); I.map = j.map; I.unsure = j.unsure || []; I.source = "clerk"; }
    catch (e) { I.clerkError = e.message; }
    I.clerkBusy = false; render(); return;
  }
  if (b.hasAttribute("data-imp-go")) {
    UI.imp.busy = true; render();
    const j = await act({ type: "importRoster", rows: UI.imp.raw, saveMap: { sig: UI.imp.sig, map: UI.imp.map } });
    UI.imp.busy = false;
    if (j && j.imported) { const r = j.imported; UI.imp = { open: false, rows: null, raw: null, grid: null, map: {}, error: "", file: "", busy: false }; render(); toast(`Imported: ${r.added} added, ${r.updated} updated${r.skipped ? `, ${r.skipped} left out` : ""}`); }
    else render();
    return;
  }
  if (b.dataset.apprOpen) { UI.appr = { caseId: b.dataset.apprOpen, notify: true, note: "" }; render(); return; }
  if (b.hasAttribute("data-appr-cancel")) { UI.appr.caseId = null; render(); return; }
  if (b.dataset.apprGo) {
    const kind = b.dataset.apprKind, A = UI.appr;
    const j = await act(kind === "approved" ? { type: "approveCase", caseId: b.dataset.apprGo, notify: A.notify, note: A.note } : { type: "notifyManager", caseId: b.dataset.apprGo, note: A.note });
    if (j) { UI.appr = { caseId: null, notify: true, note: "" }; render(); toast(kind === "approved" ? "Approved" : "New dates sent"); }
    return;
  }
  if (b.hasAttribute("data-addemp-open")) { UI.addEmp = { ...UI.addEmp, open: true, error: "", hire: UI.addEmp.hire || addDays(TODAY, -365) }; render(); document.getElementById("ae-name")?.focus(); return; }
  if (b.hasAttribute("data-addemp-cancel")) { UI.addEmp.open = false; render(); return; }
  if (b.hasAttribute("data-addemp")) {
    const A = UI.addEmp;
    try { const j = await api("action", { type: "addEmployee", employee: { name: A.name, email: A.email, role: A.role, hire: A.hire || addDays(TODAY, -365), hours12: A.hours12, sick: A.sick, hiQuarter: A.hiQuarter, shiftHours: A.shiftHours, weeklyHours: A.weeklyHours, mgr: A.mgr } }); accept(j); UI.addEmp = { open: false, name: "", email: "", role: "", hire: "", hours12: 1000, sick: 24, hiQuarter: 12000, shiftHours: 8, weeklyHours: 40, mgr: "", error: "" }; render(); toast("Employee added"); }
    catch (e) { if (e.message !== "signed out") { A.error = e.message; render(); } }
    return;
  }
  if (b.dataset.empRemove) {
    if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Tap again"; b.classList.add("primary"); setTimeout(() => { if (b.isConnected) { b.dataset.armed = ""; b.textContent = "Remove"; b.classList.remove("primary"); } }, 4000); return; }
    await act({ type: "removeEmployee", id: b.dataset.empRemove }, "Employee removed"); return;
  }
  if (b.hasAttribute("data-invite-user")) {
    const U = UI.users;
    if (await usersChange({ op: "invite", email: U.email.trim(), role: U.role, empId: U.empId }, "Invited. Ask them to sign in with that email.")) { U.email = ""; U.empId = ""; render(); }
    return;
  }
  if (b.hasAttribute("data-invite-colleague")) {
    const U = UI.users; U.busy = true; U.error = "";
    try { const j = await api("preview/members", { op: "invite", email: (document.getElementById("us-email")?.value || "").trim() }); Object.assign(U, { colleagues: j.colleagues, email: "", busy: false }); render(); toast("Invited. Ask them to sign in with that email."); }
    catch (e) { if (e.message !== "signed out") { U.busy = false; U.error = e.message; render(); } }
    return;
  }
  if (b.dataset.uncolleague) {
    try { const j = await api("preview/members", { op: "remove", email: b.dataset.uncolleague }); UI.users.colleagues = j.colleagues; render(); toast("Removed"); } catch (e) { if (e.message !== "signed out") toast(e.message); }
    return;
  }
  if (b.dataset.userRemove) {
    if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Tap again"; b.classList.add("primary"); setTimeout(() => { if (b.isConnected) { b.dataset.armed = ""; b.textContent = "Remove"; b.classList.remove("primary"); } }, 4000); return; }
    usersChange({ op: "remove", email: b.dataset.userRemove }, "Access removed"); return;
  }
  if (b.hasAttribute("data-clear")) {
    if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Tap again to clear every leave"; b.classList.add("primary"); return; }
    await act({ type: "clearCases" }, "All leaves cleared"); return;
  }
  if (b.id === "fbBtn") { UI.fb.open ? closeFeedback() : openFeedback(); return; }
  if (b.hasAttribute("data-fb-close")) { UI.fb.note = document.getElementById("fb-note")?.value || ""; UI.fb.contact = document.getElementById("fb-contact")?.value ?? UI.fb.contact; closeFeedback(); document.getElementById("fbBtn").focus(); return; }
  if (b.dataset.fbRate) { UI.fb.note = document.getElementById("fb-note")?.value || ""; UI.fb.contact = document.getElementById("fb-contact")?.value ?? UI.fb.contact; UI.fb.rating = UI.fb.rating === +b.dataset.fbRate ? 0 : +b.dataset.fbRate; renderFeedback(); return; }
  if (b.dataset.fbKind) { UI.fb.note = document.getElementById("fb-note")?.value || ""; UI.fb.contact = document.getElementById("fb-contact")?.value ?? UI.fb.contact; UI.fb.kind = UI.fb.kind === b.dataset.fbKind ? "" : b.dataset.fbKind; renderFeedback(); return; }
  if (b.hasAttribute("data-fb-send")) { sendFeedback(); return; }
  if (b.hasAttribute("data-survey")) { UI.survey.sent = false; openSurvey(); return; }
  if (b.hasAttribute("data-survey-later")) { UI.survey.later = true; render(); return; }
  if (b.hasAttribute("data-survey-close")) { UI.survey.open = false; UI.survey.sent = false; render(); window.scrollTo(0, 0); return; }
  if (b.hasAttribute("data-survey-send")) { sendSurvey(); return; }
  if (b.dataset.sv) {
    document.querySelectorAll("[data-sv-text]").forEach((el) => { UI.survey.a[el.dataset.svText] = el.value; });
    const v = b.hasAttribute("data-num") ? +b.dataset.val : b.dataset.val;
    UI.survey.a[b.dataset.sv] = UI.survey.a[b.dataset.sv] === v ? undefined : v; render(); return;
  }
  if (b.dataset.svMulti) {
    document.querySelectorAll("[data-sv-text]").forEach((el) => { UI.survey.a[el.dataset.svText] = el.value; });
    const cur = new Set(UI.survey.a[b.dataset.svMulti] || []); cur.has(b.dataset.val) ? cur.delete(b.dataset.val) : cur.add(b.dataset.val);
    UI.survey.a[b.dataset.svMulti] = [...cur]; render(); return;
  }
  if (b.hasAttribute("data-logout")) { await api("logout", {}).catch(() => {}); S = null; UI.login.error = ""; UI.survey.open = false; ACCOUNTS = FB() ? null : ACCOUNTS; if (FB()) await loadMe(); renderLogin(); window.scrollTo(0, 0); return; }
  if (b.dataset.lfilter) { UI.leavesFilter = b.dataset.lfilter; render(); return; }
  if (b.hasAttribute("data-more")) { UI.moreOpen = !UI.moreOpen; render(); return; }
  if (b.dataset.tab) { UI.moreOpen = false; UI.tab = b.dataset.tab; UI.caseId = null; if (b.dataset.tab === "access") { UI.users.list = null; UI.users.sample = null; } render(); window.scrollTo(0, 0); return; }
  if (b.dataset.open) { UI.tab = "cases"; UI.caseId = b.dataset.open; render(); window.scrollTo(0, 0); return; }
  if (b.hasAttribute("data-back")) { UI.caseId = null; render(); return; }
  if (b.dataset.taskDone) { const [caseId, key] = b.dataset.taskDone.split("|"); UI.justDone = b.dataset.taskDone; act({ type: "toggleTask", caseId, key, done: true }, "Done. Nice work."); return; }
  if (b.dataset.why) { UI.caseOpen = { ...(UI.caseOpen || {}), [b.dataset.why]: true }; render(); const el = document.getElementById("more-" + b.dataset.why); if (el) { el.scrollIntoView({ block: "start" }); el.querySelector("summary")?.focus(); } return; }
  if (b.hasAttribute("data-createcase")) {
    if (daysEmpty(UI.planner)) { toast("Add at least one day off"); return; }
    const f = UI.planner; const j = await act({ type: "createCase", empId: f.empId, reason: f.reason, opts: optsFrom(f) });
    if (j) { UI.tab = "cases"; UI.caseId = j.createdId; render(); window.scrollTo(0, 0); toast("Saved. The first notice is due in 5 business days."); } return;
  }
  if (b.hasAttribute("data-submitreq")) {
    if (daysEmpty(UI.req)) { toast("Add at least one day off"); return; }
    const f = UI.req, A = UI.reqAI;
    const j = await act({ type: "createCase", empId: S.me.empId, reason: f.reason, opts: optsFrom(f), intake: A.draft ? { text: A.sent, ai: A.draft } : undefined });
    if (j) { UI.reqAI = { text: "", sent: "", draft: null, busy: false, error: "" }; UI.reqOpen = false; render(); }
    if (j) { const c = j.data.cases.find((x) => x.id === j.createdId); const n = c && c.tasks.find((t) => t.key === "notice" || t.key === "confirm"); toast(n ? `Sent. HR will get back to you by ${fmtS(n.due)}.` : "Sent to HR."); window.scrollTo(0, 0); }
    return;
  }
  if (b.hasAttribute("data-flag")) {
    const f = UI.flag; if (!f.empId) { toast("First, pick who mentioned it."); return; }
    const j = await act({ type: "flag", empId: f.empId, heard: f.heard, note: f.note }, "Thanks. HR has it and will follow up.");
    if (j) { UI.flag = { empId: "", heard: TODAY, note: "" }; render(); } return;
  }
  if (b.dataset.convert) {
    const CV = UI.conv.caseId === b.dataset.convert ? UI.conv : { draft: null }, d = CV.draft && CV.draft.reason !== "unclear" ? CV.draft : null;
    const lens = {}; if (d) LEN_KEYS.forEach((k) => { if (d[k] != null) lens[k] = d[k]; });
    const j = await act({ type: "convert", caseId: b.dataset.convert, reason: document.getElementById("cv-reason").value, opts: { ...optsFrom(UI.planner), ...lens, relation: (d && d.relation) || "parent", start: document.getElementById("cv-start").value }, intake: CV.draft ? { ai: CV.draft, text: "" } : undefined }, "Leave type set");
    if (j) UI.conv = { caseId: null, draft: null, busy: false, error: "" };
    return;
  }
  if (b.hasAttribute("data-intake")) {
    const A = UI.reqAI, t = (document.getElementById("rq-text")?.value || "").trim();
    A.text = t; if (t.length < 4) { A.error = "Write a sentence or two about what you need."; render(); return; }
    A.busy = true; A.error = ""; render();
    try { const d = await askClerk(t); A.draft = d; A.sent = t; applyDraft(UI.req, d); }
    catch (e) { if (e.message === "signed out") return; A.error = e.message; }
    A.busy = false; render(); return;
  }
  if (b.dataset.suggest) {
    const c = D().cases.find((x) => x.id === b.dataset.suggest); if (!c) return;
    UI.conv = { caseId: c.id, draft: null, busy: true, error: "" }; render();
    try { UI.conv.draft = await askClerk(c.notes); } catch (e) { if (e.message === "signed out") return; UI.conv.error = e.message; }
    UI.conv.busy = false; render(); return;
  }
  if (b.dataset.delete) {
    if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Tap again to delete"; b.classList.add("primary"); setTimeout(() => { if (b.isConnected) { b.dataset.armed = ""; b.textContent = "Delete this leave"; b.classList.remove("primary"); } }, 4000); return; }
    const j = await act({ type: "deleteCase", caseId: b.dataset.delete }, "Deleted"); if (j) { UI.caseId = null; render(); } return;
  }
  if (b.hasAttribute("data-reset")) {
    if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = SAMPLE() ? "Tap again to reset your copy" : "Tap again to reset for everyone"; b.classList.add("primary"); return; }
    await act({ type: "reset" }, "Sample data is back"); return;
  }
});
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && UI.fb.open) { UI.fb.note = document.getElementById("fb-note")?.value || ""; UI.fb.contact = document.getElementById("fb-contact")?.value ?? UI.fb.contact; closeFeedback(); document.getElementById("fbBtn").focus(); return; }
  if (ev.key === "Enter" && ev.target.matches("tr[data-open]")) ev.target.click();
  if (ev.key === "Enter" && ev.target.id === "lg-pw") { ev.preventDefault(); store.set("ll-pw", ev.target.value, sessionStorage); toast("Now tap a user to sign in"); }
});
document.addEventListener("toggle", (ev) => {
  const d = ev.target; if (!d || !d.dataset || !d.dataset.mkey) return;
  UI.caseOpen = { ...(UI.caseOpen || {}), [d.dataset.mkey]: d.open };
}, true);
document.addEventListener("change", (ev) => {
  const el = ev.target;
  const formName = el.closest && el.closest("[data-form]")?.dataset.form;
  if (["home", "users", "addEmp"].includes(formName) && el.dataset.bind) {
    const t = { home: UI.home.form, users: UI.users, addEmp: UI.addEmp }[formName];
    t[el.dataset.bind] = el.type === "checkbox" ? el.checked : el.hasAttribute("data-num") ? Math.max(0, +el.value || 0) : el.value;
    return;
  }
  if (!S) return;
  if (el.name === "ce-pat" && UI.ce) { UI.ce.pattern = el.value; render(); return; }
  if (el.type === "date" && /^(pl|rq|wz|ce)-nd$/.test(el.id)) { UI.dayDraft[el.id.slice(0, 3)] = el.value; return; }
  if (el.dataset.userRole) { usersChange({ op: "role", email: el.dataset.userRole, role: el.value }, "Role changed"); return; }
  if (el.hasAttribute("data-lock")) { usersChange({ op: "lock", on: el.checked }, el.checked ? "Company accounts only" : "Any Google account can be invited"); return; }
  if (UI.letter && ["lt-on", "lt-how"].includes(el.id)) { readLetterFields(); return; }
  if (el.hasAttribute("data-imp-file")) {
    const f = el.files && el.files[0]; if (!f) return;
    if (f.size > 5e6) { UI.imp.error = "That file is over 5 MB. Is it the right one?"; render(); return; }
    if (/\.(xls|numbers|ods)$/i.test(f.name)) { UI.imp.error = "That spreadsheet type cannot be read here. Save it as Excel (.xlsx) or CSV, then upload that."; UI.imp.rows = null; UI.imp.grid = null; render(); return; }
    (async () => {
      try {
        if (/\.xlsx$/i.test(f.name)) { const { readXlsx } = await import("./xlsx.mjs"); readRoster(gridFromRows(await readXlsx(await f.arrayBuffer())), f.name); }
        else readRoster(parseGrid(await f.text()), f.name);
      } catch (e) { UI.imp.error = "That file did not open. Saving it as CSV usually fixes it."; UI.imp.grid = null; UI.imp.rows = null; }
      render();
    })(); return;
  }
  if (el.dataset.map) { const v = el.value; if (v === "") delete UI.imp.map[el.dataset.map]; else { const i = +v; for (const k of Object.keys(UI.imp.map)) if (UI.imp.map[k] === i) delete UI.imp.map[k]; UI.imp.map[el.dataset.map] = i; } UI.imp.source = UI.imp.source === "clerk" ? "clerk" : "you"; render(); return; }  if (el.id === "ap-notify") { UI.appr.notify = el.checked; render(); return; }
  if (el.dataset.edd) { const [caseId, step] = el.dataset.edd.split("|"); act({ type: "eddCheck", caseId, step, done: el.checked }, el.checked ? "Nice. One step closer to getting paid." : "Unticked"); return; }
  if (el.dataset.task) {
    const [caseId, key] = el.dataset.task.split("|");
    UI.justDone = el.checked ? el.dataset.task : null; clearTimeout(UI._jd); UI._jd = setTimeout(() => (UI.justDone = null), 1500);
    act({ type: "toggleTask", caseId, key, done: el.checked }, el.checked ? "Done. Nice work." : "Reopened. It is back on your list."); return;
  }
  if (el.dataset.emp) { const [id, field] = el.dataset.emp.split("|"); act({ type: "updateEmployee", id, field, value: el.value }, "Saved"); return; }
  if (el.dataset.co) {
    const field = el.dataset.co; let value = el.type === "checkbox" ? el.checked : el.value;
    if (field === "holidays") value = String(value).split(",").map((s) => s.trim()).filter(Boolean);
    act({ type: "updateCompany", field, value }, "Saved"); return;
  }
  if (el.dataset.cov) { act({ type: "setCoverage", caseId: el.dataset.cov, text: el.value }, "Saved. HR can see your coverage plan."); return; }
  if (el.dataset.casenote) { act({ type: "setHrNote", caseId: el.dataset.casenote, text: el.value }, "Note saved"); return; }
  bind(el);
});
document.addEventListener("input", (ev) => {
  if (ev.target.dataset && ev.target.dataset.ax) { UI.access.form[ev.target.dataset.ax] = ev.target.value; return; }
  const el = ev.target;
  if (el.id === "lv-q") { UI.leavesQ = el.value; render(); const i = document.getElementById("lv-q"); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } return; }
  if (UI.letter && ["lt-subject", "lt-body"].includes(el.id)) { UI.letter[el.id === "lt-body" ? "body" : "subject"] = el.value; return; }
  const formName = el.closest && el.closest("[data-form]")?.dataset.form;
  if (["home", "users", "addEmp"].includes(formName) && el.dataset.bind && el.type !== "checkbox" && el.type !== "radio") {
    const t = { home: UI.home.form, users: UI.users, addEmp: UI.addEmp }[formName];
    t[el.dataset.bind] = el.hasAttribute("data-num") ? Math.max(0, +el.value || 0) : el.value;
    return;
  }
  if (el.hasAttribute && el.hasAttribute("data-ai-text")) { UI.reqAI.text = el.value; return; }
  if (el.id === "ap-note") { UI.appr.note = el.value; refreshApproval(); return; }
  if (el.closest('[data-form="flag"]') && el.dataset.bind) UI.flag[el.dataset.bind] = el.value;
});
function bind(el) {
  const form = el.closest("[data-form]"); if (!form || !el.dataset.bind) return;
  const target = { planner: UI.planner, req: UI.req, flag: UI.flag, wiz: UI.wiz }[form.dataset.form];
  let v = el.type === "checkbox" ? el.checked : el.value; if (el.hasAttribute("data-num")) v = Math.max(0, +v || 0);
  if (el.type === "date" && !v) return;
  target[el.dataset.bind] = v;
  if (el.dataset.bind === "reason" && REASONS[v].rel === "bereave" && !REL.bereave.some((r) => r[0] === target.relation)) target.relation = "parent";
  // Voting is usually 2 hours and jury duty starts as 1 day; HR or the employee can change either.
  if (el.dataset.bind === "reason" && v === "vote") target.hours = 2;
  if (el.dataset.bind === "reason" && v === "jury") target.days = 1;
  if (!["flag", "wiz"].includes(form.dataset.form) || el.dataset.bind === "pattern") render(); // re-rendering on blur would swallow the next click
}

// Opening a letter on the employee's leave page records that it was read (once). No re-render, so the letter stays open.
const OPEN_LETTERS = new Set(); // letters the employee has open stay open when the page redraws
document.addEventListener("toggle", (ev) => {
  const d = ev.target; if (!d.dataset || !d.dataset.letterSeen) return;
  if (d.open) OPEN_LETTERS.add(d.dataset.letterSeen); else OPEN_LETTERS.delete(d.dataset.letterSeen);
  if (!d.open || d.hasAttribute("data-seen")) return;
  d.setAttribute("data-seen", ""); const [caseId, i] = d.dataset.letterSeen.split("|");
  api("action", { type: "letterSeen", caseId, idx: +i }).then((j) => accept(j)).catch(() => {});
}, true);
window.matchMedia("(max-width:640px)").addEventListener("change", () => { if (S) render(); });
// Pick up changes from other test users when the tab comes back into view.
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !S) return;
  const a = document.activeElement; if (a && (a.tagName === "TEXTAREA" || a.tagName === "INPUT")) return;
  try { accept(await api("state")); render(); } catch (e) {}
});

(async () => {
  await signInFromLink();
  await joinFromLink();
  const u0 = new URL(location.href), ae = u0.searchParams.get("auth_error");
  const AUTH_MSG = { cancelled: "Google sign-in was cancelled.", expired: "Sign-in took too long or started in another browser. Try again.", failed: "Sign-in could not be confirmed. Try again.", unreachable: "Could not reach Google. Try again.", unverified: "Your Google account email is not verified yet.", off: "Google sign-in is not set up yet." };
  if (ae) { UI.login.error = AUTH_MSG[ae] || "Sign-in did not work. Try again."; u0.searchParams.delete("auth_error"); history.replaceState(null, "", u0.pathname + (u0.search || "") + u0.hash); }
  if (u0.searchParams.has("deleted")) { u0.searchParams.delete("deleted"); history.replaceState(null, "", u0.pathname + (u0.search || "") + u0.hash); setTimeout(() => toast("Workspace deleted, with all its data and backups"), 300); }
  try { const site = await (await fetch("/api/site")).json(); MODE = site.mode || MODE; } catch (e) {}
  if (FB()) await loadMe();
  try {
    accept(await api("state"));
    if (FB() && UI.survey.done === null) { try { UI.survey.done = !!(await api("survey")).answers; } catch (e) {} }
    seenPersona(S.me.email); render();
  }
  catch (e) { if (e.message !== "signed out") renderLogin(); }
})();
