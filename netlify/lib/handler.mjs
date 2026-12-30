// Leave Ledger API logic. Storage is injected so this runs under Netlify Blobs or a local Map.
// Two modes: the test site (shared sample data, one password) and the preview site (LL_MODE=feedback)
// with invite links, Google sign-in, company workspaces, feedback, a survey and an admin inbox.
import crypto from "node:crypto";
import * as E from "../../public/engine.mjs";
import { eddIds } from "../../public/guide.mjs";
import { checkRows } from "../../public/roster.mjs";
import { managerNotice, sensitiveNote, legalSummary } from "../../public/notices.mjs";
import { mailOn, canEmail, sendMail } from "./mail.mjs";
import { loadRequests, cleanRequest, addRequest, inviteEmail, adminAlert, AKEY } from "./access.mjs";
import { runColumnMap } from "./rostermap.mjs";
import { listBackups, lastBackupRun, restoreBackup, exportBundle, deleteWorkspace, runBackups, KEEP_DAYS } from "./backup.mjs";
import STRATEGY from "./strategy-data.mjs";
import { runIntake, validate as validateDraft, changedFields, DEFAULT_MODEL } from "./intake.mjs";
import { DKEY, loadDecisions, cleanDecision, mirrorToGitHub } from "./decisions.mjs";
import GOLDEN from "./golden-data.mjs";
import { runCases, summarizeRun } from "./eval.mjs";
import { IKEY, FKEY, SKEY, SURVEY, loadInvites, validCode, newCode, addFeedback, cleanFeedback, cleanSurvey, summarize, aiGlobalOk, dict } from "./feedback.mjs";
import { json, err, redirect, withCookies, signObj, readObj, cookieOf, setCookie, safeEqual } from "./session.mjs";
import { googleOn, startGoogle, finishGoogle, upsertUser, userForGoogle, userForEmail, newLoginToken, useLoginToken, signInEmail, userCookie, clearUserCookie, currentUser, saveUser, isAdminEmail, safeNext, baseUrl } from "./google.mjs";
import { ROLES, EMAIL_RE, loadOrg, saveOrg, loadOrgIndex, orgDataKey, memberFor, domainOk, listPending, acceptInvite, declineInvite, cleanCreate, createOrg, acctFor, changeMembers } from "./orgs.mjs";

export { signObj, readObj, cookieOf, setCookie };

export const ACCOUNTS = [
  { email: "grace@mesaverde.example", empId: "e7", name: "Grace Okafor", role: "hr", label: "HR admin" },
  { email: "dana@mesaverde.example", empId: "e9", name: "Dana Ortiz", role: "mgr", label: "Manager · Roastery" },
  { email: "mei@mesaverde.example", empId: "e10", name: "Mei Lin", role: "mgr", label: "Manager · Café" },
  { email: "priya@mesaverde.example", empId: "e1", name: "Priya Raman", role: "emp", label: "Employee · on pregnancy leave" },
  { email: "marcus@mesaverde.example", empId: "e2", name: "Marcus Bell", role: "emp", label: "Employee · family care coming up" },
  { email: "sofia@mesaverde.example", empId: "e3", name: "Sofia Delgado", role: "emp", label: "Employee · under 12 months" },
  { email: "jordan@mesaverde.example", empId: "e4", name: "Jordan Kim", role: "emp", label: "Employee · medical leave" },
  { email: "tomas@mesaverde.example", empId: "e6", name: "Tomás Herrera", role: "emp", label: "Employee · bereavement" },
  { email: "alana@mesaverde.example", empId: "e5", name: "Alana Fuentes", role: "emp", label: "Employee · new hire" },
  { email: "ben@mesaverde.example", empId: "e8", name: "Ben Whitaker", role: "emp", label: "Employee · no leave yet" },
];
const VIEWS = { hr: ["hr", "emp"], mgr: ["mgr", "emp"], emp: ["emp"] };
const KEY = "data-v1";
const WEEK = 7 * 24 * 3600;
const FB_TTL = 30 * 24 * 3600;
export const isFeedback = (env) => String(env.LL_MODE || "").toLowerCase() === "feedback";
export const tenantKey = (t) => `t/${t}/data`;

export const todayPT = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

// Session cookie: test site {e}; preview copy {t: invite code, e: persona}; workspace {o: workspace id}.
const readSession = (req, env) => { const o = readObj(cookieOf(req), env); return o && (!o.k || o.k === "s") ? o : null; };
const sessCookie = (o, env) => setCookie(signObj({ k: "s", ...o }, o.t || o.o ? FB_TTL : WEEK, env), o.t || o.o ? FB_TTL : WEEK);
const clearSess = () => setCookie("", 0);
// Remembers this browser's sandbox for its 7 days, so a visitor who leaves it can come back to the same copy.
const SB_TTL = 7 * 24 * 3600;
const sbCookie = (code, env) => setCookie(signObj({ k: "sb", c: code }, SB_TTL, env), SB_TTL, "ll_sb");
async function mySandbox(req, env, store) {
  const o = readObj(cookieOf(req, "ll_sb"), env);
  if (!o || o.k !== "sb" || !o.c) return null;
  const rec = await store.get(sandboxKey(o.c), { type: "json" });
  return rec && rec.sandbox && !rec.disabled ? o.c : null;
}

/* ----- Saving a workspace without losing someone else's change -----
   Every change reads the whole workspace, changes it and writes it back. Two changes at the same moment
   (HR approves while an employee asks for leave) would otherwise let the later write erase the earlier one.
   load() remembers the version it read; saveIf() writes only if the workspace is still at that version. */
const tag = (D, etag) => { if (D && typeof D === "object") Object.defineProperty(D, "_etag", { value: etag || null, enumerable: false, configurable: true, writable: true }); return D; };
async function readTagged(store, key) {
  if (typeof store.getWithMetadata !== "function") return tag(await store.get(key, { type: "json" }), null);
  const r = await store.getWithMetadata(key, { type: "json" });
  return r ? tag(r.data, r.etag) : null;
}
// True when saved; false when someone else saved first, so the caller rereads and tries again.
export async function saveIf(store, key, D) {
  if (D && D._etag && typeof store.getWithMetadata === "function") {
    const r = await store.setJSON(key, D, { onlyIfMatch: D._etag });
    if (r && r.modified === false) return false;
    tag(D, r && r.etag);
    return true;
  }
  await store.setJSON(key, D);
  return true;
}
const SAVE_TRIES = 10, backoff = (i) => new Promise((r) => setTimeout(r, 10 + Math.random() * 40 * Math.min(i + 1, 6)));
// Reread, change and save, up to 10 times. fn returns an error message to stop without saving.
export async function mutate(store, today, key, fn) {
  for (let i = 0; i < SAVE_TRIES; i++) {
    const D = await load(store, today, key);
    if (!D) return { problem: "Not found" };
    const problem = await fn(D, i);
    if (problem) return { problem, D };
    if (await saveIf(store, key, D)) return { D };
    await backoff(i);
  }
  return { problem: "Someone else is changing this workspace right now. Please try again." };
}

export async function load(store, today, key = KEY, seed = true) {
  let D = await readTagged(store, key);
  if ((!D || !D.cases) && seed) {
    D = E.sampleData(today);
    D.log = [{ at: new Date().toISOString(), by: "System", text: "Sample data loaded" }];
    await store.setJSON(key, D);
    D = await readTagged(store, key);
  }
  // Copies made before the 2026 pay table still carry the 2025 cutoff; move them to 2026 once.
  if (D && D.company && D.company.band90 === 19936.8) { D.company.band90 = E.PAY2026.band90; D.company.band70 = E.PAY2026.band70; if (!(await saveIf(store, key, D))) D = await readTagged(store, key); }
  return D && D.cases ? D : null;
}

// What each signed-in account may see. Managers get dates only; employees get their own record.
// What a user can do, by role and kind of space. The screens follow this list and the server enforces it,
// so a sample copy, a real workspace and the test site offer the same product. Differences are about safety only.
export function capsFor(kind, role) {
  const hr = role === "hr";
  return {
    settings: hr, editCompany: hr, editEmployees: hr, letters: hr, changeLeave: hr, clerkStats: hr,
    reset: hr && kind !== "org",            // a real workspace never goes back to sample data
    clearLeaves: hr && kind === "org",
    users: hr && kind !== "test",           // the test site uses a shared password instead
    inviteUsers: hr && (kind === "org" || kind === "preview"),
    tryAs: kind === "preview" || kind === "test",
  };
}

// What the browser learns about Clerk: on or off, and a list price for the cost estimate. Never the supplier or model.
const PRICES = { "claude-haiku-5-5": [0.10, 0.50] };
// With real employee data, Clerk runs only once an AI agreement is in place (no keeping or training on the data): LL_AI_REAL_DATA_OK=yes.
const aiRealOk = (env, space) => !(space && space.realData) || env.LL_AI_REAL_DATA_OK === "yes";
function aiInfo(env, space) { const p = PRICES[env.LL_MODEL || DEFAULT_MODEL]; return { on: !!env.ANTHROPIC_API_KEY && aiRealOk(env, space), price: p ? { input: p[0], output: p[1] } : null }; }

// Locking to a company domain is for a workspace set up for a real company (started empty) by an HR admin on Google Workspace.
const lockAllowed = (R) => R.meta.start === "empty" && !!R.user.hd;

export function viewFor(D, acct, today, env = {}, space = { kind: "test" }) {
  const me = D.employees.find((e) => e.id === acct.empId);
  const out = { me: { email: acct.email, name: me.name, role: acct.role, label: acct.label, empId: me.id, views: VIEWS[acct.role] }, today, mode: isFeedback(env) ? "feedback" : "test", space, caps: { ...capsFor(space.kind, acct.role), ...(space.sandbox ? { inviteUsers: false } : {}) }, mail: { on: space.kind === "org" && mailOn(env) }, ai: aiInfo(env, space) };
  if (acct.role === "hr") return { ...out, data: D };
  // Employees get their own cases without HR notes, the manager's flag note, or intake text someone else wrote.
  // Letter drafts stay with HR; employees see only the letters HR marked as sent.
  const own = D.cases.filter((c) => c.empId === me.id && c.reason !== "unknown").map(({ hrNote, notes, intake, drafts, mgrNotices, ...c }) => (intake && intake.source === "employee" ? { ...c, intake } : c));
  const data = { company: D.company, employees: [me], cases: own, team: [], teamCases: [] };
  if (acct.role === "mgr") {
    data.team = D.employees.filter((e) => e.mgr === me.id).map((e) => ({ id: e.id, name: e.name, role: e.role }));
    data.teamCases = D.cases.filter((c) => data.team.some((t) => t.id === c.empId)).map((c) => {
      const d = E.caseDates(c, D);
      const st = c.reason === "unknown" ? { t: "Sent to HR", cls: "warn" } : E.caseStatus(c, D, today);
      // Only what California lets a manager know: dates, status, coverage, and the notices HR sent this manager.
      const notices = (c.mgrNotices || []).filter((n) => n.to === me.id).map(({ subject, body, sentOn, delivery }) => ({ subject, body, sentOn, delivery }));
      const days = c.reason !== "unknown" && E.isDays(c.reason, c.opts) ? (E.planFor(c, D).days || []).map((x) => x.d) : null;
      return { id: c.id, empId: c.empId, start: d.start, end: d.end, days, status: st, coverage: c.coverage, flagged: c.reason === "unknown", approved: !!c.approvedOn, notices };
    });
  }
  return { ...out, data };
}

const newId = () => "c" + Date.now().toString(36) + crypto.randomBytes(2).toString("hex");
const trim = (s, n = 1000) => String(s ?? "").slice(0, n);

const realDate = (d) => { const t = Date.parse(d + "T00:00:00Z"); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d; };
function validOpts(reason, o) {
  if (typeof reason !== "string" || !Object.hasOwn(E.REASONS, reason) || reason === "unknown") return "Unknown leave type";
  // Separate days off: a list of real dates, each a full or part day.
  if (o.pattern === "days") {
    if (!E.DAYS_REASONS.includes(reason)) return "Separate days off are for an own or family health condition.";
    if (!Array.isArray(o.dates) || !o.dates.length) return "Add at least one day off.";
    if (o.dates.length > 120) return "That is more than 120 days. Plan it as one block instead.";
    for (const x of o.dates) if (!x || typeof x.d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(x.d) || !realDate(x.d) || (x.h != null && !(+x.h > 0 && +x.h <= 24))) return "One of the days is not a real date or has the wrong hours.";
    o = { ...o, start: [...o.dates].map((x) => x.d).sort()[0] };
  } else if (o.pattern != null && o.pattern !== "block") return "Unknown leave pattern";
  // A real calendar date, so 2026-02-31 is refused rather than rolled into March.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.start || "") || !realDate(o.start)) return "Pick the first day off.";
  // Years far out roll past 9999 when days are added, which date math cannot read back. Leave plans live in this century.
  if (o.start < "2000-01-01" || o.start > "2099-12-31" || (o.pattern === "days" && o.dates.some((x) => x.d < "2000-01-01" || x.d > "2099-12-31"))) return "Pick a date between 2000 and 2099.";
  if (o.relation != null && (typeof o.relation !== "string" || o.relation.length > 20)) return "Unknown family member";
  // Family care and bereavement cover only the family members the law lists; the screens and Clerk offer just those.
  const relList = E.REASONS[reason].rel && E.REL[E.REASONS[reason].rel];
  if (relList && o.relation != null && !relList.some(([k]) => k === o.relation)) return "Unknown family member";
  const n = (v, lo, hi) => Number.isFinite(+v) && +v >= lo && +v <= hi;
  if (!n(o.weeks ?? 1, 1, 52) || !n(o.disWeeks ?? 1, 1, 30) || !n(o.bondWeeks ?? 0, 0, 12) || !n(o.days ?? 1, 1, reason === "jury" ? 60 : 20) || !n(o.hours ?? 1, 1, reason === "vote" ? 8 : 80)) return "Length is out of range";
  return null;
}
const cleanOpts = (o) => {
  const base = { start: o.start, weeks: +o.weeks || 1, disWeeks: +o.disWeeks || 1, bondWeeks: +o.bondWeeks || 0, days: +o.days || 1, hours: +o.hours || 1, relation: trim(o.relation, 20) || "parent" };
  if (o.pattern !== "days") return base;
  const dates = E.leaveDays({ dates: o.dates.map((x) => ({ d: x.d, h: x.h == null ? 0 : Math.round(+x.h * 4) / 4 })) });
  return { ...base, start: dates[0].d, pattern: "days", dates };
};

// Keeps what Clerk read next to what the user finally sent. This is the correction signal.
// Intake records (what was asked, what Clerk suggested, what HR decided) are kept for four years, as California's
// rules on automated decision systems in employment ask (2 CCR § 11013(c), in force Oct 1, 2025).
// Older entries are dropped; a very high cap keeps one workspace's data from growing without bound.
export const INTAKE_KEEP_DAYS = 4 * 365 + 1, INTAKE_MAX = 20000;
export function keepFourYears(log, now = Date.now()) {
  const cut = new Date(now - INTAKE_KEEP_DAYS * 864e5).toISOString();
  return (log || []).filter((x) => x && String(x.at || "") >= cut).slice(0, INTAKE_MAX);
}

function attachIntake(D, c, a, today, source) {
  if (!a.intake || typeof a.intake !== "object" || !a.intake.text) return;
  const ai = validateDraft(a.intake.ai, today);
  const changed = ai ? changedFields(ai, c.reason, c.opts) : [];
  c.intake = { text: trim(a.intake.text, 1200), ai, changed, at: new Date().toISOString(), source };
  const lenOf = (o) => o ? (o.weeks ?? o.days ?? o.hours ?? (o.disWeeks != null ? `${o.disWeeks}+${o.bondWeeks}` : null)) : null;
  D.intakeLog = [{ at: c.intake.at, source, caseId: c.id, text: c.intake.text,
    ai: ai ? { reason: ai.reason, relation: ai.relation, start: ai.start, length: lenOf(ai), confidence: ai.confidence, flag: ai.flag } : null,
    final: { reason: c.reason, relation: c.opts.relation, start: c.opts.start, length: lenOf({ ...c.opts, weeks: ["own_health", "family_care", "bonding"].includes(c.reason) ? c.opts.weeks : null, days: ["bereavement", "repro"].includes(c.reason) ? c.opts.days : null, hours: c.reason === "sick" ? c.opts.hours : null, disWeeks: c.reason === "pregnancy_bonding" ? c.opts.disWeeks : null }) },
    changed }, ...(D.intakeLog || [])];
  D.intakeLog = keepFourYears(D.intakeLog);
}

// Returns an error string, or null after mutating D.
function apply(D, acct, a, today, kind = "test") {
  const caps = capsFor(kind, acct.role);
  if (a.type === "reset" && !caps.reset) return kind === "org" ? "Not available in a workspace" : "HR only";
  if (a.type === "clearCases" && !caps.clearLeaves) return "Unknown action";
  const hr = acct.role === "hr", me = acct.empId;
  const emp = (id) => D.employees.find((e) => e.id === id);
  const kase = (id) => D.cases.find((c) => c.id === id);
  const who = emp(me).name;
  const log = (text) => { D.log = [{ at: new Date().toISOString(), by: who, text }, ...(D.log || [])].slice(0, 200); };
  switch (a.type) {
    case "createCase": {
      if (D.cases.length >= 500) return "This copy has reached its limit of 500 leaves. Delete some first.";
      if (!hr && D.cases.filter((c) => c.empId === me).length >= 20) return "You have 20 requests on record. Ask HR to clear old ones first.";
      const target = emp(a.empId);
      if (!target) return "Unknown employee";
      if (!hr && a.empId !== me) return "Here you can ask for time off for yourself. For someone else, let HR know.";
      const bad = validOpts(a.reason, a.opts || {}); if (bad) return bad;
      const opts = cleanOpts(a.opts);
      const plan = E.buildPlan(target, D.company, a.reason, opts);
      const c = { id: newId(), empId: a.empId, reason: a.reason, requested: today, opts, source: hr ? "hr" : "employee", tasks: E.makeTasks(a.reason, today, plan, D.company), coverage: "", notes: "" };
      attachIntake(D, c, a, today, hr ? "hr" : "employee");
      D.cases.unshift(c); log(`${hr ? "Opened" : "Requested"} ${E.REASONS[a.reason].hr.toLowerCase()} for ${target.name}${c.intake ? " (Clerk intake)" : ""}`); a._id = c.id; return null;
    }
    case "flag": {
      if (D.cases.length >= 500) return "This copy has reached its limit of 500 leaves. Ask HR to delete some first.";
      if (D.cases.filter((c) => c.reason === "unknown" && c.empId === a.empId).length >= 5) return "HR already has 5 open flags for this employee.";
      const target = emp(a.empId);
      if (!target || (target.mgr !== me && !hr)) return "Pick someone on your team";
      const heard = /^\d{4}-\d{2}-\d{2}$/.test(a.heard || "") && a.heard <= today ? a.heard : today;
      const c = { id: newId(), empId: a.empId, reason: "unknown", requested: heard, opts: { start: "" }, source: "manager", tasks: E.makeTasks("unknown", heard, { start: heard, end: heard }, D.company), coverage: "", notes: trim(a.note, 500) };
      D.cases.unshift(c); log(`Flagged a possible leave for ${target.name}`); return null;
    }
    case "toggleTask": {
      if (!hr) return "HR only";
      const c = kase(a.caseId); if (!c || !E.markTask(c, a.key, a.done, today, D.company.holidays)) return "Task not found";
      log(`${a.done ? "Completed" : "Reopened"} "${c.tasks.find((t) => t.key === a.key).label}" for ${emp(c.empId).name}`); return null;
    }
    case "setCoverage": {
      const c = kase(a.caseId); if (!c) return "Case not found";
      if (!hr && emp(c.empId).mgr !== me) return "Not your team";
      c.coverage = trim(a.text); log(`Updated coverage plan for ${emp(c.empId).name}`); return null;
    }
    case "setHrNote": {
      if (!hr) return "HR only";
      const c = kase(a.caseId); if (!c) return "Case not found"; c.hrNote = trim(a.text, 4000); return null;
    }
    case "convert": {
      if (!hr) return "HR only";
      const c = kase(a.caseId); if (!c || c.reason !== "unknown") return "Case not found";
      const bad = validOpts(a.reason, a.opts || {}); if (bad) return bad;
      const done = c.tasks.filter((t) => t.done);
      c.reason = a.reason; c.opts = cleanOpts(a.opts);
      const plan = E.buildPlan(emp(c.empId), D.company, c.reason, c.opts);
      c.tasks = E.makeTasks(c.reason, c.requested, plan, D.company).map((t) => { const o = done.find((x) => x.key === t.key); return o ? { ...t, done: true, doneOn: o.doneOn } : t; });
      if (a.intake) attachIntake(D, c, { intake: { ...a.intake, text: c.notes || a.intake.text } }, today, "manager");
      log(`Set leave type for ${emp(c.empId).name}: ${E.REASONS[c.reason].hr}`); return null;
    }
    case "letterSeen":
    case "ackLetter": {
      // Proof of delivery: the employee opened the letter in Leave Ledger, and confirmed they received it.
      const c = kase(a.caseId); if (!c || c.empId !== me) return "Not your leave";
      const n = (c.notices || [])[a.idx]; if (!n || !Number.isInteger(a.idx)) return "Letter not found";
      const now = new Date().toISOString();
      if (!n.seenAt) n.seenAt = now;
      if (a.type === "ackLetter" && !n.ackAt) { n.ackAt = now; n.ackBy = who; log(`${who} confirmed receiving "${n.subject}"`); }
      return null;
    }
    case "eddCheck": {
      // The employee ticks off EDD filing steps on their own leave; HR can tick them too.
      const c = kase(a.caseId); if (!c || c.reason === "unknown") return "Case not found";
      if (!hr && c.empId !== me) return "Not your leave";
      if (!eddIds(c, E.planFor(c, D)).includes(a.step)) return "Unknown step";
      c.edd = c.edd || {};
      if (a.done) c.edd[a.step] = today; else delete c.edd[a.step];
      return null;
    }
    case "approveCase":
    case "notifyManager": {
      // Approving a leave can tell the manager the dates. The notice is built here, from a fixed template,
      // so it never carries the reason. HR may add a short note, which is checked for words that give the reason away.
      if (!hr) return "HR only";
      const c = kase(a.caseId); if (!c || c.reason === "unknown") return "Case not found";
      if (a.type === "approveCase" && c.approvedOn) return "This leave is already approved";
      if (a.type === "notifyManager" && !c.approvedOn) return "Approve the leave first, then you can send this.";
      const note = trim(a.note, 400).trim(), bad = sensitiveNote(note);
      if (bad) return `Leave "${bad}" out of the note. The manager may know the dates, not the reason.`;
      const e = emp(c.empId), m = e && e.mgr ? emp(e.mgr) : null;
      if (a.type === "notifyManager" && !m) return "There is no manager on file yet. Add one on the Employees tab, then try again.";
      if (a.type === "approveCase") { c.approvedOn = today; c.approvedBy = who; log(`Approved ${e.name}'s leave`); }
      if (m && (a.type === "notifyManager" || a.notify !== false)) {
        const d = E.caseDates(c, D), P = E.planFor(c, D);
        const msg = managerNotice(a.type === "approveCase" ? "approved" : "update", { emp: e, mgr: m, co: D.company, start: d.start, end: d.end, days: P.days ? P.days.map((x) => x.d) : null, protectedLeave: P.segs.some((x) => x.lane === "protect" && x.cls !== "none"), hr: who, note });
        c.mgrNotices = [...(c.mgrNotices || []), { kind: a.type === "approveCase" ? "approved" : "update", to: m.id, ...msg, start: d.start, end: d.end, sentOn: today, by: who, delivery: "app" }].slice(-20);
        a._mail = { caseId: c.id, to: m.id };
        log(`Told ${m.name} the dates for ${e.name}`);
      }
      return null;
    }
    case "sendToLegal": {
      // After HR approves, HR can send legal a copy of the decision. Recorded on the leave either way.
      if (!hr) return "HR only";
      const c = kase(a.caseId); if (!c || c.reason === "unknown") return "Case not found";
      if (!c.approvedOn) return "Approve the leave first, then you can send this.";
      const to = String(D.company.legalEmail || "").trim();
      if (!to) return "Add your legal contact's email in Settings first";
      const d = E.caseDates(c, D), msg = legalSummary(c, emp(c.empId), D.company, E.planFor(c, D), { ...d, today }, who);
      c.legalCopies = [...(c.legalCopies || []), { at: new Date().toISOString(), by: who, to, delivery: "copy" }].slice(-20);
      a._legal = { caseId: c.id, msg, to };
      log(`Sent ${emp(c.empId).name}'s leave decision to legal`); return null;
    }
    case "importRoster": {
      // The server checks every row again; the browser preview is only a convenience.
      if (!hr) return "HR only";
      if (!Array.isArray(a.rows) || a.rows.length > 1000) return "Bad file";
      const rows = a.rows.map((r) => Object.fromEntries(Object.entries(r && typeof r === "object" ? r : {}).filter(([k, v]) => typeof k === "string" && k.length < 40 && ["string", "number"].includes(typeof v)).map(([k, v]) => [k, String(v).slice(0, 200)])));
      const checked = checkRows(rows, D.employees, today);
      const ids = new Map();
      for (const r of checked.filter((x) => x.action === "add")) {
        const id = "e" + crypto.randomBytes(4).toString("hex"); ids.set("row:" + r.line, id);
        D.employees.push({ id, name: r.data.name, email: r.data.email, role: r.data.role || "Employee", hire: r.data.hire, hours12: r.data.hours12 ?? 0, hoursEst: !!r.data.hoursEst, cfraUsed: 0, fmlaUsed: 0, sick: r.data.sick ?? 0, sickUsedYr: 0, reproUsed: 0, hiQuarter: r.data.hiQuarter ?? 0, shiftHours: r.data.shiftHours ?? 8, weeklyHours: r.data.weeklyHours ?? 40, mgr: null });
      }
      for (const r of checked.filter((x) => x.action === "update")) {
        const e = emp(r.match), d = r.data;
        Object.assign(e, { name: d.name, email: d.email, hire: d.hire });
        if (d.role) e.role = d.role;
        for (const k of ["weeklyHours", "shiftHours", "sick", "hiQuarter"]) if (d[k] != null) e[k] = d[k];
        if (d.hours12 != null) { e.hours12 = d.hours12; e.hoursEst = !!d.hoursEst; }
      }
      for (const r of checked.filter((x) => x.action !== "skip" && x.data.mgr !== undefined)) {
        const e = emp(r.match || ids.get("row:" + r.line)); const mid = r.data.mgr ? ids.get(r.data.mgr) || r.data.mgr : null;
        e.mgr = mid; if (mid) emp(mid).isMgr = true;
      }
      const n = (k) => checked.filter((x) => x.action === k).length;
      a._import = { added: n("add"), updated: n("update"), skipped: n("skip") };
      // Remember how this file's columns were matched, so next month's upload of the same export is one step.
      if (a.saveMap && typeof a.saveMap.sig === "string" && a.saveMap.map && typeof a.saveMap.map === "object") {
        const map = Object.fromEntries(Object.entries(a.saveMap.map).filter(([k, v]) => /^[a-z_0-9]{2,40}$/.test(k) && Number.isInteger(v) && v >= 0 && v < 200));
        const maps = { ...(D.importMaps || {}) }; maps[trim(a.saveMap.sig, 2000)] = { map, at: today };
        D.importMaps = Object.fromEntries(Object.entries(maps).sort((x, y) => (y[1].at > x[1].at ? 1 : -1)).slice(0, 10));
      }
      log(`Imported employees: ${a._import.added} added, ${a._import.updated} updated`);
      return null;
    }
    case "updateCase": {
      // New dates or length. Steps already done stay done; open deadlines move with the new plan.
      if (!hr) return "HR only";
      const c = kase(a.caseId); if (!c || c.reason === "unknown") return "Case not found";
      const bad = validOpts(c.reason, { ...c.opts, ...(a.opts || {}) }); if (bad) return bad;
      const before = E.caseDates(c, D), beforeDays = (E.planFor(c, D).days || []).map((x) => x.d);
      c.opts = cleanOpts({ ...c.opts, ...(a.opts || {}) });
      const done = c.tasks.filter((t) => t.done);
      const plan = E.buildPlan(emp(c.empId), D.company, c.reason, c.opts);
      c.tasks = E.makeTasks(c.reason, c.requested, plan, D.company).map((t) => { const o = done.find((x) => x.key === t.key); return o ? { ...t, done: true, doneOn: o.doneOn } : t; });
      const certDone = c.tasks.find((t) => t.key === "cert" && t.done); if (certDone) E.markTask(c, "cert", true, certDone.doneOn, D.company.holidays);
      const after = E.caseDates(c, D);
      log(`Changed dates for ${emp(c.empId).name}: ${before.start} to ${before.end} became ${after.start} to ${after.end}`);
      // A manager who was already told the dates gets the new ones, so the old message never stands alone.
      const e = emp(c.empId), m = e && e.mgr ? emp(e.mgr) : null;
      const daysChanged = JSON.stringify(beforeDays) !== JSON.stringify((plan.days || []).map((x) => x.d));
      if (c.approvedOn && m && (before.start !== after.start || before.end !== after.end || daysChanged) && (c.mgrNotices || []).some((n) => n.to === m.id) && a.notify !== false) {
        const msg = managerNotice("update", { emp: e, mgr: m, co: D.company, start: after.start, end: after.end, days: plan.days ? plan.days.map((x) => x.d) : null, protectedLeave: plan.segs.some((x) => x.lane === "protect" && x.cls !== "none"), hr: who, note: "" });
        c.mgrNotices = [...(c.mgrNotices || []), { kind: "update", to: m.id, ...msg, start: after.start, end: after.end, sentOn: today, by: who, delivery: "app" }].slice(-20);
        a._mail = { caseId: c.id, to: m.id };
        log(`Told ${m.name} the new dates for ${e.name}`);
      }
      return null;
    }
    case "markReturned": {
      if (!hr) return "HR only";
      const c = kase(a.caseId); if (!c || c.reason === "unknown") return "Case not found";
      if (a.on === null) { delete c.returnedOn; log(`Undid the return for ${emp(c.empId).name}`); return null; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(a.on || "") || a.on > today) return "Pick the day they came back, today or earlier";
      if (a.on < c.opts.start) return "That return date is before the leave began. Check the dates.";
      c.returnedOn = a.on;
      E.markTask(c, "return", true, a.on, D.company.holidays);
      log(`${emp(c.empId).name} returned to work on ${a.on}`); return null;
    }
    case "saveLetter":
    case "sendLetter": {
      if (!hr) return "HR only";
      const c = kase(a.caseId); if (!c) return "Case not found";
      if (!c.tasks.some((t) => t.key === a.key)) return "Task not found";
      const subject = trim(a.subject, 200).trim(), body = trim(a.body, 20000).trim();
      if (!subject || !body) return "The letter needs a subject and some text";
      c.drafts = c.drafts || {};
      if (a.type === "saveLetter") { c.drafts[a.key] = { subject, body, at: new Date().toISOString(), by: who }; return null; }
      const sentOn = /^\d{4}-\d{2}-\d{2}$/.test(a.sentOn || "") && a.sentOn <= today ? a.sentOn : today;
      const method = ["app", "email", "hand", "mail", "other"].includes(a.method) ? a.method : "app";
      c.notices = [...(c.notices || []), { key: a.key, subject, body, sentOn: method === "app" ? today : sentOn, method, by: who, at: new Date().toISOString() }].slice(-50);
      if (method === "app") a._letterMail = { caseId: c.id, idx: c.notices.length - 1 };
      delete c.drafts[a.key];
      E.markTask(c, a.key, true, sentOn, D.company.holidays);
      log(`Sent "${subject}" to ${emp(c.empId).name}`); return null;
    }
    case "deleteCase": {
      if (!hr) return "HR only";
      const c = kase(a.caseId); if (!c) return "Case not found";
      D.cases = D.cases.filter((x) => x.id !== a.caseId); log(`Deleted a case for ${emp(c.empId).name}`); return null;
    }
    case "updateEmployee": {
      if (!hr) return "HR only";
      const e = emp(a.id); if (!e) return "Employee not found";
      if (["hours12", "sick", "sickUsedYr", "cfraUsed", "hiQuarter"].includes(a.field)) e[a.field] = Math.max(0, Math.min(1e6, +a.value || 0));
      else if (a.field === "shiftHours") e.shiftHours = Math.max(1, Math.min(24, +a.value || 8));
      else if (a.field === "weeklyHours") e.weeklyHours = Math.max(1, Math.min(80, +a.value || 40));
      else if (a.field === "email") { const v = trim(a.value, 120).trim().toLowerCase(); if (v && !EMAIL_RE.test(v)) return "That email does not look right. Check for a typo."; if (v && D.employees.some((x) => x.id !== e.id && x.email === v)) return "Another employee has that email"; e.email = v; }
      else if (a.field === "name" || a.field === "role") { const v = trim(a.value, 80).trim(); if (!v) return "Enter a value"; e[a.field] = v; }
      else if (a.field === "hire") { if (!/^\d{4}-\d{2}-\d{2}$/.test(a.value || "") || a.value > today) return "Pick a hire date on or before today"; e.hire = a.value; }
      else if (a.field === "mgr") { if (a.value && (!emp(a.value) || a.value === e.id)) return "Pick a manager from the list."; e.mgr = a.value || null; if (a.value) emp(a.value).isMgr = true; }
      else return "Field not editable";
      log(`Updated ${e.name}: ${a.field}`); return null;
    }
    case "updateCompany": {
      if (!hr) return "HR only";
      const co = D.company, f = a.field;
      if (f === "name") co.name = trim(a.value, 80) || co.name;
      else if (f === "headcount") co.headcount = Math.max(1, Math.min(100000, Math.round(+a.value || 1)));
      else if (f === "within75") co.within75 = !!a.value;
      else if (f === "wbaMax" || f === "band90") co[f] = Math.max(0, +a.value || 0);
      else if (f === "hris") co.hris = trim(a.value, 60);
      else if (f === "legalEmail") { const v = trim(a.value, 120).trim().toLowerCase(); if (v && !EMAIL_RE.test(v)) return "That email does not look right. Check for a typo."; co.legalEmail = v; }
      else if (f === "sickCity") { if (a.value && !E.LOCAL_SICK[a.value]) return "Pick a city from the list"; co.sickCity = a.value || ""; }
      else if (f === "holidays") co.holidays = (Array.isArray(a.value) ? a.value : []).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s)).slice(0, 40);
      else return "Field not editable";
      log(`Changed company setting: ${f}`); return null;
    }
    case "addEmployee": {
      if (!hr) return "HR only";
      if (D.employees.length >= 250) return "This workspace has reached its employee limit";
      const e = a.employee || {};
      const name = trim(e.name, 80).trim(); if (!name) return "Add the employee's name.";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(e.hire || "") || e.hire > today) return "Pick a hire date on or before today";
      if (e.mgr && !emp(e.mgr)) return "Pick a manager from the list.";
      const n = (v, hi) => Math.max(0, Math.min(hi, Math.round(+v || 0)));
      const id = "e" + crypto.randomBytes(4).toString("hex");
      const email = trim(e.email, 120).trim().toLowerCase();
      if (email && !EMAIL_RE.test(email)) return "That email does not look right. Check for a typo.";
      if (email && D.employees.some((x) => x.email === email)) return "Another employee has that email";
      D.employees.push({ id, name, email, role: trim(e.role, 80).trim() || "Employee", hire: e.hire, hours12: n(e.hours12, 4000), cfraUsed: 0, fmlaUsed: 0, sick: n(e.sick, 400), sickUsedYr: 0, reproUsed: 0, hiQuarter: n(e.hiQuarter, 1e6), shiftHours: Math.max(1, Math.min(24, +e.shiftHours || 8)), weeklyHours: Math.max(1, Math.min(80, +e.weeklyHours || 40)), mgr: e.mgr || null });
      if (e.mgr) emp(e.mgr).isMgr = true;
      log(`Added ${name}`); a._id = id; return null;
    }
    case "removeEmployee": {
      if (!hr) return "HR only";
      const e = emp(a.id); if (!e) return "Employee not found";
      if (e.id === me) return "You cannot remove yourself";
      if (D.cases.some((c) => c.empId === e.id)) return `${e.name} has leaves on record. Delete those first.`;
      D.employees = D.employees.filter((x) => x.id !== e.id);
      D.employees.forEach((x) => { if (x.mgr === e.id) x.mgr = null; });
      log(`Removed ${e.name}`); return null;
    }
    case "clearCases": {
      if (!hr) return "HR only";
      D.cases = []; D.log = [{ at: new Date().toISOString(), by: who, text: "Cleared all leaves" }]; return null;
    }
    case "reset": {
      if (!hr) return "HR only";
      const fresh = E.sampleData(today);
      const keep = { intakeLog: D.intakeLog || [], aiUsage: D.aiUsage || {}, ...(D.activity ? { activity: D.activity } : {}) };
      Object.keys(D).forEach((k) => delete D[k]); Object.assign(D, fresh, keep);
      D.log = [{ at: new Date().toISOString(), by: who, text: "Reset to sample data" }]; return null;
    }
  }
  return "Unknown action";
}
/* ---------- Failed-attempt throttle (admin password, invite codes) ---------- */
const clientIp = (req) => req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
const thKey = (name, req) => `throttle/${name}/${crypto.createHash("sha256").update(clientIp(req)).digest("hex").slice(0, 32)}`;
async function throttled(store, req, name, max) {
  const o = await store.get(thKey(name, req), { type: "json" });
  return !!(o && Date.now() - o.start < 15 * 60 * 1000 && o.count >= max);
}
async function failed(store, req, name) {
  const k = thKey(name, req), o = await store.get(k, { type: "json" });
  const fresh = !o || Date.now() - o.start >= 15 * 60 * 1000;
  await store.setJSON(k, fresh ? { start: Date.now(), count: 1 } : { ...o, count: o.count + 1 });
}

/* ---------- Who is asking, and which copy of the data they are in ---------- */
// Returns { kind: "test" | "preview" | "org" | null, key, acct, user, invite, invites, meta, member, D }.
async function resolve(req, store, env, today) {
  const s = readSession(req, env);
  if (!isFeedback(env)) return { kind: "test", key: KEY, acct: s && s.e ? ACCOUNTS.find((a) => a.email === s.e) || null : null };
  const user = await currentUser(req, store, env);
  const R = { kind: null, user, s };
  if (s && s.t) {
    const invites = await loadInvites(store), inv = invites.items[s.t] || (validCode(s.t) ? await store.get(sandboxKey(s.t), { type: "json" }) : null);
    // A copy opened through Google sign-in (s.u) stays open only while that account still has access.
    const stillIn = !s.u || (user && user.sub === s.u && previewAllowed(inv, user));
    if (inv && !inv.disabled && stillIn) return { ...R, kind: "preview", id: s.t, key: tenantKey(s.t), invite: inv, invites, acct: s.e ? ACCOUNTS.find((a) => a.email === s.e) || null : null, u: s.u || null };
  }
  if (s && s.o && user) {
    const meta = await loadOrg(store, s.o), member = memberFor(meta, user);
    if (meta && !meta.disabled && member && domainOk(meta, user)) {
      const D = await load(store, today, orgDataKey(meta.id), false);
      if (D) return { ...R, kind: "org", id: meta.id, key: orgDataKey(meta.id), meta, member, D, acct: acctFor(member, D) };
    }
  }
  return R;
}
const spaceInfo = (R) => R.kind === "org" ? { kind: "org", id: R.id, name: R.meta.name, domain: R.meta.domain, user: R.user.email, realData: !!R.meta.realData } : R.kind === "preview" ? { kind: "preview", id: R.id, user: R.user ? R.user.email : null, sandbox: !!(R.invite && R.invite.sandbox) } : { kind: "test" };

/* ---------- Sandbox: anyone, no sign-up, one made-up copy per visitor ----------
   A sandbox is a sample copy (like an invite's) whose record lives under sb/<code>, not in the invite list,
   so it never shows among invites, cannot be linked to a Google account or used to create a workspace,
   and is deleted with its data after SANDBOX_DAYS by the daily job. */
export const SANDBOX_DAYS = 7;
export const sandboxKey = (code) => `sb/${code}`;
export async function cleanupSandboxes(store, now = Date.now()) {
  let removed = 0, cursor;
  do {
    const r = await store.list({ prefix: "sb/", ...(cursor ? { cursor } : {}) });
    for (const { key } of r.blobs || []) {
      const rec = await store.get(key, { type: "json" }), code = key.slice(3);
      if (!rec || now - Date.parse(rec.created) > SANDBOX_DAYS * 864e5) { await store.delete(tenantKey(code)); await store.delete(key); removed++; }
    }
    cursor = r.cursor;
  } while (cursor);
  return removed;
}
const surveyId = (R) => (R.kind === "org" ? "org:" + R.id : R.id);

// The spaces a signed-in user can open: preview copies from invites, and company workspaces.
async function spacesFor(store, user, linkCode) {
  const invites = await loadInvites(store), out = [];
  const codes = new Set([...(user ? user.invites || [] : []), ...(linkCode ? [linkCode] : [])]);
  for (const c of codes) { const inv = invites.items[c]; if (inv && !inv.disabled) out.push({ kind: "preview", id: c, name: "Mesa Verde Coffee Roasters", note: "Sample company, your own copy" }); }
  // The sandbox this browser is in (never linked to an account, so only listed while its cookie is here).
  if (linkCode && !invites.items[linkCode] && validCode(linkCode) && (await store.get(sandboxKey(linkCode), { type: "json" }))) out.push({ kind: "preview", id: linkCode, name: "Mesa Verde Coffee Roasters", note: "Sandbox, deleted after 7 days", sandbox: true });
  if (user) for (const id of user.orgs || []) {
    const meta = await loadOrg(store, id), m = memberFor(meta, user);
    if (meta && m) out.push({ kind: "org", id, name: meta.name, role: m.role, roleName: ROLES[m.role], disabled: !!meta.disabled, domainBlocked: !domainOk(meta, user), mine: meta.createdBy === user.sub });
  }
  return out;
}
function canCreate(env, user, spaces) {
  if (!user) return { ok: false, why: "Sign in first." };
  if (isAdminEmail(env, user.email)) return { ok: true };
  const rule = String(env.LL_WORKSPACE_SIGNUP || "invited").toLowerCase();
  if (rule === "off") return { ok: false, why: "New workspaces are not open yet." };
  // Counts every workspace this user has ever created, so handing off HR does not reset the limit.
  const owned = Math.max(user.orgsCreated || 0, spaces.filter((x) => x.kind === "org" && x.mine).length);
  if (owned >= 2) return { ok: false, why: "You can create up to 2 workspaces in the preview." };
  if (rule === "open" || spaces.some((x) => x.kind === "preview" && !x.sandbox)) return { ok: true }; // a sandbox is not an invite
  return { ok: false, why: "Creating a workspace needs an invite to the preview." };
}

// Links a preview invite to a Google account, so that user can come back from any device.
async function linkInvite(store, user, code) {
  const invites = await loadInvites(store), inv = invites.items[code];
  if (!user || !inv || inv.disabled) return;
  inv.users = inv.users || [];
  if (!inv.users.some((u) => u.sub === user.sub)) { inv.users.push({ sub: user.sub, email: user.email, name: user.name, at: new Date().toISOString() }); await store.setJSON(IKEY, invites); }
  user.invites = user.invites || [];
  if (!user.invites.includes(code)) { user.invites.push(code); await saveUser(store, user); }
}
// Preview invites sent to a specific email are picked up when that user signs in with Google.
// Google accounts that may open a sample copy: the invite's own email, invited colleagues, and anyone who
// signed in after opening the invite link (removing a colleague removes them from that list too).
const previewAllowed = (inv, user) => (inv.email && inv.email === user.email) || (inv.colleagues || []).some((c) => c.email === user.email) || (inv.users || []).some((u) => u.sub === user.sub);
async function claimInviteEmails(store, user) {
  const invites = await loadInvites(store);
  for (const [code, inv] of Object.entries(invites.items)) {
    const asked = (inv.email && inv.email === user.email) || (inv.colleagues || []).some((x) => x.email === user.email);
    if (asked && !inv.disabled) await linkInvite(store, user, code);
  }
}

// Settings pasted into Netlify often pick up a stray space, line break or wrapping quotes. None of our settings
// can contain line breaks, and none start or end with spaces or quotes, so those are removed before use.
export function cleanEnv(env = {}) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string") { out[k] = v; continue; }
    let t = v.replace(/[\r\n\u200B\uFEFF]/g, "").trim();
    if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) t = t.slice(1, -1).trim();
    out[k] = t === "" ? undefined : t;
  }
  return out;
}

export async function handle(req, store, env) {
  env = cleanEnv(env);
  try { return await route_(req, store, env); }
  catch (e) { if (String(e.message).startsWith("Set LL_SECRET")) return err(e.message, 503); throw e; }
}
async function route_(req, store, env) {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/?/, "");
  const today = todayPT();
  const FB = isFeedback(env);
  if (FB && String(env.LL_SECRET || "").length < 24) return err("Set LL_SECRET in Netlify (at least 24 random characters), then redeploy.", 503);

  // Refuse cross-site form posts. Browsers send Origin on POST; same-site requests match our own address.
  if (req.method === "POST") {
    const origin = req.headers.get("origin");
    if (origin && origin !== url.origin && origin !== baseUrl(req, env)) return err("Request blocked", 403);
  }

  if (route === "site" && req.method === "GET") return json({ mode: FB ? "feedback" : "test", google: FB && googleOn(env), contact: FB ? env.LL_CONTACT_EMAIL || null : null });
  if (route.startsWith("admin")) return FB ? handleAdmin(req, route, store, env, today) : err("Not found", 404);
  if (route.startsWith("auth/") || route === "me" || route === "space" || route.startsWith("org") || route.startsWith("preview")) {
    if (!FB) return err("Not found", 404);
  }

  /* ----- Google sign-in ----- */
  if (route === "auth/google/start" && req.method === "GET") {
    if (!googleOn(env)) return redirect("/?auth_error=off");
    return startGoogle(req, env);
  }
  if (route === "auth/google/callback" && req.method === "GET") {
    const r = await finishGoogle(req, env);
    const clear = setCookie("", 0, "ll_oauth");
    const sep = (p) => (p.includes("?") ? "&" : "?");
    if (r.error) return redirect(r.next + sep(r.next) + "auth_error=" + r.error, [clear]);
    const user = await userForGoogle(store, r.claims);
    if (r.intent === "admin") {
      if (!isAdminEmail(env, user.email)) return redirect("/inbox?auth_error=notadmin", [clear]);
      return redirect("/inbox", [clear, setCookie(signObj({ k: "admin", em: user.email }, ADMIN_TTL, env), ADMIN_TTL, "ll_admin")]);
    }
    // Workspace invites are shown on the spaces screen to accept or decline; nothing is joined automatically.
    await claimInviteEmails(store, user);
    const s = readSession(req, env);
    if (s && s.t) await linkInvite(store, user, s.t);
    // A setup link opened before signing in is linked to whichever Google account signs in next.
    const j = readObj(cookieOf(req, "ll_join"), env);
    if (j && j.k === "join" && validCode(j.c)) await linkInvite(store, user, j.c);
    await saveUser(store, user);
    return redirect(safeNext(r.next), [clear, userCookie(user, env), ...(j ? [setCookie("", 0, "ll_join")] : [])]);
  }
  // Sign in with a link sent by email, for users without a Google account. The link opens the app, which then
  // finishes the sign-in with a POST, so email scanners that open links do not use it up.
  if (FB && route === "auth/email/start" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const email = String(b.email || "").toLowerCase().trim().slice(0, 120);
    if (!EMAIL_RE.test(email)) return err("That email does not look right. Check for a typo.");
    if (await throttled(store, req, "emaillink", 5)) return err("That is a lot of links from here. Wait 15 minutes, then try again.", 429);
    await failed(store, req, "emaillink");
    const t = await newLoginToken(store, email), link = `${baseUrl(req, env)}/?signin=${t}`;
    const m = signInEmail(link);
    const sent = mailOn(env) ? await sendMail(env, { to: email, subject: m.subject, text: m.text }) : { status: "off" };
    if (sent.status !== "sent" && env.LL_DEV_EMAIL_LINKS === "show") return json({ ok: true, devLink: link });
    if (sent.status !== "sent") return err("Sign-in by email is not available right now. Use Google, or try again later.", 503);
    return json({ ok: true });
  }
  if (FB && route === "auth/email/finish" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const email = await useLoginToken(store, b.t);
    if (!email) return err("That sign-in link has expired or was already used. Ask for a new one.", 400);
    const user = await userForEmail(store, email);
    await claimInviteEmails(store, user);
    const s = readSession(req, env);
    if (s && s.t) await linkInvite(store, user, s.t);
    const j = readObj(cookieOf(req, "ll_join"), env);
    if (j && j.k === "join" && validCode(j.c)) await linkInvite(store, user, j.c);
    await saveUser(store, user);
    return withCookies(json({ ok: true }), [userCookie(user, env), ...(j ? [setCookie("", 0, "ll_join")] : [])]);
  }
  if (route === "auth/signout" && req.method === "POST") return withCookies(json({ ok: true }), [clearUserCookie(), clearSess()]);

  const R = await resolve(req, store, env, today);

  if (route === "me" && req.method === "GET") {
    // An invite approved while this user was already signed in is picked up here, without signing out and in.
    if (R.user) await claimInviteEmails(store, R.user);
    const linkCode = R.kind === "preview" && R.s && R.s.t ? R.id : null;
    const spaces = await spacesFor(store, R.user, linkCode);
    const pending = R.user ? await listPending(store, R.user) : [];
    let prefill = null;
    if (R.user) { const iv = await loadInvites(store); for (const c of R.user.invites || []) { const p = iv.items[c] && iv.items[c].prefill; if (p) { prefill = p; break; } } }
    return json({ prefill, mode: "feedback", google: googleOn(env), admin: !!(R.user && isAdminEmail(env, R.user.email)), user: R.user ? { email: R.user.email, name: R.user.name, hd: R.user.hd } : null, current: R.kind ? { ...spaceInfo(R), persona: !!R.acct } : null, spaces, pending, create: canCreate(env, R.user, spaces) });
  }
  if ((route === "org/accept" || route === "org/decline") && req.method === "POST") {
    if (!R.user) return err("Sign in first.", 401);
    const body = await req.json().catch(() => ({}));
    if (route === "org/decline") { await declineInvite(store, R.user, String(body.id || "")); return json({ ok: true }); }
    const problem = await acceptInvite(store, R.user, String(body.id || ""));
    if (problem) return err(problem, 403);
    await saveUser(store, R.user);
    return json({ ok: true }, 200, { "set-cookie": sessCookie({ o: body.id }, env) });
  }
  if (route === "space" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    if (body.kind === "preview") {
      const inv0 = (await loadInvites(store)).items[body.id];
      const ok = (R.kind === "preview" && R.id === body.id) || (R.user && inv0 && previewAllowed(inv0, R.user));
      const all = await loadInvites(store), inv = all.items[body.id] || (ok && R.invite && R.invite.sandbox ? R.invite : null);
      if (!ok || !inv || inv.disabled) return err("That preview is not available.", 403);
      if (!inv.joined && !inv.sandbox) { inv.joined = new Date().toISOString(); await store.setJSON(IKEY, all); }
      await load(store, today, tenantKey(body.id));
      return json({ ok: true }, 200, { "set-cookie": sessCookie({ t: body.id, ...(R.user ? { u: R.user.sub } : {}) }, env) });
    }
    if (body.kind === "org") {
      if (!R.user) return err("Sign in first.", 401);
      const meta = await loadOrg(store, body.id), m = memberFor(meta, R.user);
      if (!meta || !m) return err("You do not have access to that workspace.", 403);
      if (meta.disabled) return err("That workspace is turned off.", 403);
      if (!domainOk(meta, R.user)) return err(`This workspace only allows @${meta.domain} Google accounts.`, 403);
      if (!(R.user.orgs || []).includes(meta.id)) { R.user.orgs = [...(R.user.orgs || []), meta.id]; await saveUser(store, R.user); }
      return json({ ok: true }, 200, { "set-cookie": sessCookie({ o: meta.id }, env) });
    }
    if (body.kind === "none") return json({ ok: true }, 200, { "set-cookie": clearSess() });
    return err("Bad request");
  }
  if (route === "org/create" && req.method === "POST") {
    if (!R.user) return err("Sign in first.", 401);
    const gate = canCreate(env, R.user, await spacesFor(store, R.user, null));
    if (!gate.ok) return err(gate.why, 403);
    const hadName = !!R.user.name;
    const o = cleanCreate(await req.json().catch(() => ({})), R.user);
    if (o.error) return err(o.error);
    if (!hadName) await saveUser(store, R.user);
    const { meta, D } = createOrg(o, R.user, today);
    if (isAdminEmail(env, R.user.email)) meta.test = true; // the site admin's own workspaces are trials
    await store.setJSON(orgDataKey(meta.id), D);
    await saveOrg(store, meta);
    R.user.orgs = [...(R.user.orgs || []), meta.id]; R.user.orgsCreated = (R.user.orgsCreated || 0) + 1; await saveUser(store, R.user);
    return json({ ok: true, id: meta.id }, 200, { "set-cookie": sessCookie({ o: meta.id }, env) });
  }

  if (route === "accounts" && req.method === "GET") {
    const list = ACCOUNTS.map(({ email, label, empId, name, role }) => ({ email, label, empId, name, role }));
    if (!FB) return json({ mode: "test", accounts: list, configured: !!env.LL_TEST_PASSWORD });
    const pv = R.kind === "preview";
    return json({ mode: "feedback", invited: pv, sandbox: !!(pv && R.invite.sandbox), sandboxBack: !pv && !!(await mySandbox(req, env, store)), sandboxOn: String(env.LL_SANDBOX || "on").toLowerCase() !== "off", accounts: pv ? list : [], configured: !!(env.LL_SECRET || env.LL_ADMIN_PASSWORD), surveyDone: !!(pv && (await surveyOf(store, R.id))) });
  }

  /* ----- Asking to use Leave Ledger for a real company. Anyone can ask; the admin approves. ----- */
  if (FB && route === "access/request" && req.method === "POST") {
    if (await throttled(store, req, "access", 5)) return err("That is a lot of requests from here. Wait 15 minutes, then try again.", 429);
    const r = cleanRequest(await req.json().catch(() => ({})));
    if (r.error) return err(r.error);
    await failed(store, req, "access");
    const how = await addRequest(store, r, R.kind === "preview" ? (R.invite && R.invite.sandbox ? "sandbox" : "sample") : R.user ? "signed in" : "sign-in page");
    if (how === "added" && mailOn(env)) {
      const to = String(env.LL_ADMIN_EMAILS || "").split(/[\s,]+/).filter(Boolean)[0];
      if (to) { const m = adminAlert(r); await sendMail(env, { to, subject: m.subject, text: m.text, replyTo: r.email }); }
    }
    return json({ ok: true });
  }

  if (FB && route === "sandbox" && req.method === "POST") {
    if (String(env.LL_SANDBOX || "on").toLowerCase() === "off") return err("The sandbox is closed right now.", 403);
    // Back to this browser's own copy, unless the visitor asked for a fresh one.
    const body = await req.json().catch(() => ({}));
    const mine = body.fresh ? null : await mySandbox(req, env, store);
    if (mine) return json({ ok: true, back: true }, 200, { "set-cookie": sessCookie({ t: mine }, env) });
    if (await throttled(store, req, "sandbox", 5)) return err("Too many sandboxes from here. Wait 15 minutes, or keep using the one you have.", 429);
    const max = Number(env.LL_SANDBOX_DAILY) || 200, day = (await store.get("sandbox-day", { type: "json" })) || { day: today, n: 0 };
    if (day.day !== today) { day.day = today; day.n = 0; }
    if (day.n >= max) return err("The sandbox is full for today. Try again tomorrow.", 429);
    day.n++; await store.setJSON("sandbox-day", day);
    await failed(store, req, "sandbox"); // counts creations per address for the limit above
    let code = newCode(); while ((await loadInvites(store)).items[code] || (await store.get(sandboxKey(code), { type: "json" }))) code = newCode();
    const now = new Date().toISOString();
    await store.setJSON(sandboxKey(code), { name: "Sandbox visitor", sandbox: true, created: now, joined: now, disabled: false, users: [], colleagues: [] });
    await load(store, today, tenantKey(code));
    return withCookies(json({ ok: true }), [sessCookie({ t: code }, env), sbCookie(code, env)]);
  }

  if (FB && route === "join" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const code = String(body.code || "").toLowerCase().trim();
    if (await throttled(store, req, "join", 20)) return err("Too many tries. Wait 15 minutes, then open your invite link again.", 429);
    const all = await loadInvites(store);
    const inv = validCode(code) && all.items[code];
    if (!inv || inv.disabled) { await failed(store, req, "join"); return err("This invite link is not active. Ask the sender for a new one.", 403); }
    if (!inv.joined) { inv.joined = new Date().toISOString(); await store.setJSON(IKEY, all); }
    // An invite from an approved access request opens the user's own setup, not the made-up company.
    if (inv.prefill) {
      if (R.user) await linkInvite(store, R.user, code);
      const out = json({ ok: true, setup: { company: inv.prefill.name || "", email: inv.email || "", signedIn: !!R.user } });
      return R.user ? out : withCookies(out, [setCookie(signObj({ k: "join", c: code }, 30 * 86400, env), 30 * 86400, "ll_join")]);
    }
    await load(store, today, tenantKey(code));
    if (R.user) await linkInvite(store, R.user, code);
    return json({ ok: true }, 200, { "set-cookie": sessCookie({ t: code }, env) });
  }

  if (route === "login" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const acct = ACCOUNTS.find((a) => a.email === String(body.email || "").toLowerCase().trim());
    if (FB) {
      // Preview copies: no password. The invite is the key; picking a user just switches the view.
      if (R.kind !== "preview") return err("Open the invite link you were sent to start.", 401);
      if (!acct) return err("Pick one of the users listed.");
      const { D } = await mutate(store, today, R.key, (X) => { touch(X, acct.email, "persona"); });
      return json(viewFor(D, acct, today, env, spaceInfo(R)), 200, { "set-cookie": sessCookie({ t: R.id, e: acct.email, ...(R.u ? { u: R.u } : {}) }, env) });
    }
    if (!env.LL_TEST_PASSWORD) return err("This site has no test password yet. Set LL_TEST_PASSWORD in Netlify, then redeploy.", 503);
    const pw = String(body.password || "");
    if (!acct || !safeEqual(pw, env.LL_TEST_PASSWORD)) return err("That email and password do not match a test account.", 401);
    const D = await load(store, today);
    return json(viewFor(D, acct, today, env), 200, { "set-cookie": sessCookie({ e: acct.email }, env) });
  }
  // Leaving the sandbox: back to the sign-in page. The copy stays for its 7 days and the sign-in page offers the way back.
  if (FB && route === "sandbox/leave" && req.method === "POST") return json({ ok: true }, 200, { "set-cookie": clearSess() });
  if (route === "logout" && req.method === "POST") {
    // Preview: keep the invite so "Switch user" goes back to the picker. Workspace: back to the spaces list.
    const keep = R.kind === "preview" ? sessCookie({ t: R.id, ...(R.u ? { u: R.u } : {}) }, env) : clearSess();
    return json({ ok: true }, 200, { "set-cookie": keep });
  }

  if (FB && (R.kind === "preview" || R.kind === "org") && route === "survey" && req.method === "GET") return json({ questions: SURVEY, answers: (await surveyOf(store, surveyId(R)))?.answers || null });
  if (FB && (R.kind === "preview" || R.kind === "org") && route === "survey" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const r = cleanSurvey(body.answers);
    if (r.error) return err(r.error);
    const o = (await store.get(SKEY, { type: "json" })) || {};
    o.byInvite = dict(o.byInvite);
    o.byInvite[surveyId(R)] = { at: new Date().toISOString(), persona: R.acct ? R.acct.email : null, user: R.user ? R.user.email : null, answers: r.answers };
    await store.setJSON(SKEY, o);
    return json({ ok: true });
  }

  /* ----- Tests page: the site admin only. Unit test results from this deploy, deploy history, Clerk accuracy over time. ----- */
  if (route === "tests" && req.method === "GET") {
    const adm = adminSession(req, env);
    const gAdmin = R.user && isAdminEmail(env, R.user.email) ? R.user.email : null;
    if (!adm && !gAdmin) return err("Not found", 404);
    const cur = await loadTestResults();
    const history = await recordDeploy(store, cur);
    const runs = ((await store.get(EVKEY, { type: "json" })) || { runs: [] }).runs.filter((r) => r.summary);
    for (const r of runs) await rememberClerkRun(store, r);
    const clerk = ((await store.get(CLERK_HIST, { type: "json" })) || { runs: [] }).runs;
    return json({ viewer: gAdmin || (adm && adm.em) || "Admin", current: cur, history, clerk, clerkBar: 90, golden: GOLDEN.cases.length });
  }

  /* ----- Strategy page: test-site users, or the site admin on the preview site ----- */
  if (route === "strategy" || route === "strategy/decision") {
    let who = null, canEdit = false;
    if (FB) {
      // The site admin: signed in to the inbox, or signed in to the app with a Google account listed in LL_ADMIN_EMAILS.
      const adm = adminSession(req, env);
      const gAdmin = R.user && isAdminEmail(env, R.user.email) ? R.user.email : null;
      if (!adm && !gAdmin) return err("Not found", 404); // prospects never learn the page exists
      who = gAdmin || adm.em || "Admin"; canEdit = true;
    } else {
      if (!R.acct) return err("Signed out", 401);
      who = R.acct.email; canEdit = R.acct.role === "hr";
    }
    if (route === "strategy" && req.method === "GET") {
      const dec = await loadDecisions(store);
      return json({ ...STRATEGY, viewer: who, admin: FB, decisions: Object.values(dec.items), canEdit, github: { on: !!env.LL_GITHUB_TOKEN, last: dec.github || null } });
    }
    if (route === "strategy/decision" && req.method === "POST") {
      if (!canEdit) return err("Only the HR admin account can record decisions.", 403);
      const body = await req.json().catch(() => ({}));
      const d = cleanDecision(body);
      if (d.error) return err(d.error);
      const dec = await loadDecisions(store);
      const prev = dec.items[d.key];
      const me = ACCOUNTS.find((x) => x.email === who);
      const history = prev ? [{ at: prev.at, status: prev.status, answer: prev.answer }, ...(prev.history || [])].slice(0, 20) : [];
      dec.items[d.key] = { ...d, at: new Date().toISOString(), by: me ? me.name : FB ? "Site admin" : who, history };
      const ghErr = await mirrorToGitHub(dec, env);
      dec.github = { at: new Date().toISOString(), ok: !ghErr, error: ghErr === "not set up" ? null : ghErr, on: !!env.LL_GITHUB_TOKEN };
      await store.setJSON(DKEY, dec);
      return json({ decisions: Object.values(dec.items), github: dec.github });
    }
    return err("Not found", 404);
  }

  const acct = R.acct;
  if (!acct) return err("Signed out", 401);

  if (FB && route === "feedback" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const f = cleanFeedback(body);
    if (f.error) return err(f.error);
    const ok = await addFeedback(store, { ...f, at: new Date().toISOString(), invite: R.kind === "preview" ? R.id : null, org: R.kind === "org" ? R.id : null, persona: acct.email, user: R.user ? R.user.email : null, role: acct.role }, R.kind === "org" ? "org:" + R.id : R.id);
    if (!ok) return err("Thanks, that is a lot of feedback for one day. Please send more tomorrow.", 429);
    return json({ ok: true });
  }

  /* ----- Sample copy users: the sample people (Try as) and colleagues invited by Google email ----- */
  if (R.kind === "preview" && route === "preview/members") {
    if (acct.role !== "hr") return err("HR only", 403);
    const inv = R.invite;
    const out = () => json({
      sample: ACCOUNTS.map(({ email, name, role, label, empId }) => ({ email, name, role, label, empId })),
      colleagues: (inv.colleagues || []).map((c) => ({ ...c, joined: (inv.users || []).some((u) => u.email === c.email) })),
      signedIn: (inv.users || []).map(({ email, name }) => ({ email, name })),
    });
    if (req.method === "GET") return out();
    if (inv.sandbox) return err("A sandbox is just for you. Each visitor gets their own copy.", 403);
    if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const email = String(body.email || "").toLowerCase().trim();
      inv.colleagues = inv.colleagues || [];
      if (body.op === "invite") {
        if (!EMAIL_RE.test(email)) return err("Enter a valid email address.");
        if (inv.colleagues.some((c) => c.email === email)) return err("That colleague is already invited.");
        if (inv.colleagues.length >= 10) return err("You can invite up to 10 colleagues to a sample copy.");
        inv.colleagues.push({ email, invitedBy: R.user ? R.user.email : acct.name, at: new Date().toISOString() });
      } else if (body.op === "remove") {
        inv.colleagues = inv.colleagues.filter((c) => c.email !== email);
        inv.users = (inv.users || []).filter((u) => u.email !== email);
      } else return err("Bad request");
      await store.setJSON(IKEY, R.invites);
      return out();
    }
  }

  /* ----- Workspace data: export, backups, delete (HR admins only) ----- */
  if (R.kind === "org" && route === "org/export" && req.method === "GET") {
    if (acct.role !== "hr") return err("HR only", 403);
    const { D, problem } = await mutate(store, today, R.key, (X) => { X.log = [{ at: new Date().toISOString(), by: acct.name || R.user.name, text: "Downloaded all workspace data" }, ...(X.log || [])].slice(0, 200); });
    if (problem) return err(problem, 409);
    return json(exportBundle(R.meta, D, today));
  }
  if (R.kind === "org" && route === "org/backups" && req.method === "GET") {
    if (acct.role !== "hr") return err("HR only", 403);
    return json({ days: await listBackups(store, R.id), keep: KEEP_DAYS });
  }
  if (R.kind === "org" && route === "org/delete" && req.method === "POST") {
    if (acct.role !== "hr") return err("HR only", 403);
    const body = await req.json().catch(() => ({}));
    if (String(body.confirm || "").trim().toLowerCase() !== String(R.meta.name).trim().toLowerCase()) return err("Type the workspace name exactly to confirm.");
    await deleteWorkspace(store, R.id);
    const audit = (await store.get("deleted-orgs", { type: "json" })) || { items: [] };
    audit.items = [{ id: R.id, name: R.meta.name, by: R.user.email, at: new Date().toISOString(), employees: R.D.employees.length, leaves: R.D.cases.length }, ...audit.items].slice(0, 200);
    await store.setJSON("deleted-orgs", audit);
    R.user.orgs = (R.user.orgs || []).filter((x) => x !== R.id); await saveUser(store, R.user);
    return json({ ok: true }, 200, { "set-cookie": sessCookie({}, env) });
  }

  /* ----- Workspace users (HR admins only) ----- */
  if (R.kind === "org" && route === "org/members" && req.method === "GET") {
    if (acct.role !== "hr") return err("HR only", 403);
    return json({ members: R.meta.members.map(({ sub, ...m }) => ({ ...m, joined: !!sub })), domain: R.meta.domain, canLock: lockAllowed(R), lockReason: lockAllowed(R) ? null : R.meta.start !== "empty" ? "sample" : "no-domain", myDomain: R.user.hd || null });
  }
  if (R.kind === "org" && route === "org/members" && req.method === "POST") {
    if (acct.role !== "hr") return err("HR only", 403);
    const body = await req.json().catch(() => ({}));
    if (body.op === "lock") {
      if (body.on) {
        if (R.meta.start !== "empty") return err("Company accounts only is for a workspace set up for your own company, not one with made-up employees.");
        if (!R.user.hd) return err("Only Google Workspace accounts can lock a workspace to their company domain.");
        const off = R.meta.members.filter((m) => !m.email.endsWith("@" + R.user.hd));
        if (off.length) return err(`Remove users outside @${R.user.hd} first: ${off.map((m) => m.email).join(", ")}`);
        R.meta.domain = R.user.hd;
      } else R.meta.domain = null;
    } else {
      const problem = await changeMembers(store, R.meta, R.D, acct, body);
      if (problem) return err(problem);
      if (!(await saveIf(store, R.key, R.D))) return err("Someone else just changed this workspace. Reload and try again.", 409);
    }
    await saveOrg(store, R.meta);
    return json({ ok: true, members: R.meta.members.map(({ sub, ...m }) => ({ ...m, joined: !!sub })), domain: R.meta.domain, ...viewFor(R.D, acct, today, env, spaceInfo(R)) });
  }


  const getD = async () => R.D || (await load(store, today, R.key));

  if (route === "state" && req.method === "GET") {
    const D = await getD();
    // Last-seen tracking only: if someone saved meanwhile, skip it rather than overwrite their change.
    if (FB && touch(D, acct.email, "view")) await saveIf(store, R.key, D);
    return json(viewFor(D, acct, today, env, spaceInfo(R)));
  }

  if ((route === "intake" || route === "roster/map") && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    if (route === "roster/map" && acct.role !== "hr") return err("HR only", 403);
    if (!aiRealOk(env, spaceInfo(R))) return err("Clerk is off in this workspace. Fill in the form yourself.", 403);
    const D = await getD();
    const u = D.aiUsage && D.aiUsage.day === today ? D.aiUsage : { day: today, count: 0, by: {}, input: 0, output: 0, month: (D.aiUsage && D.aiUsage.month) || {} };
    const perUser = +(env.LL_AI_PER_USER_DAY || (FB ? 15 : 40)), perDay = +(FB ? env.LL_AI_PER_SPACE_DAY || env.LL_AI_PER_INVITE_DAY || 30 : env.LL_AI_DAY || 400);
    const limitMsg = FB ? "Clerk has reached today's limit here. Fill in the form yourself, or try again tomorrow." : "Clerk has reached today's test limit. Fill in the form yourself, or try again tomorrow.";
    if ((u.by[acct.email] || 0) >= perUser || u.count >= perDay) return err(limitMsg, 429);
    const g = FB ? await aiGlobalOk(store, today, +(env.LL_AI_DAY || 400)) : null;
    if (g && !g.ok) return err(limitMsg, 429);
    const res = route === "roster/map" ? await runColumnMap(body.columns, env) : await runIntake(body.text, today, env);
    if (res.error) {
      if (res.upstream) {
        // The AI provider refused or failed. Logged for Netlify's function logs and kept for the admin inbox.
        console.error("AI provider error", JSON.stringify(res.upstream));
        await store.setJSON("ai-last-error", { at: new Date().toISOString(), route, model: env.LL_MODEL || DEFAULT_MODEL, ...res.upstream });
      }
      return err(res.error, res.status || 502);
    }
    if (g) await g.bump();
    const mk = today.slice(0, 7);
    // Count this Clerk call on the latest copy of the workspace.
    await mutate(store, today, R.key, (X) => {
      const v = X.aiUsage && X.aiUsage.day === today ? X.aiUsage : { day: today, count: 0, by: {}, input: 0, output: 0, month: (X.aiUsage && X.aiUsage.month) || {} };
      v.count++; v.by[acct.email] = (v.by[acct.email] || 0) + 1; v.input += res.usage.input; v.output += res.usage.output;
      const vm = (v.month || {})[mk] || { requests: 0, input: 0, output: 0, ms: 0 };
      vm.requests++; vm.input += res.usage.input; vm.output += res.usage.output; vm.ms += res.usage.ms; v.month = { [mk]: vm };
      X.aiUsage = v; if (FB) touch(X, acct.email, "intake");
    });
    if (route === "roster/map") return json({ map: res.map, unsure: res.unsure });
    return json({ draft: res.draft, ms: res.usage.ms });
  }

  if (route === "action" && req.method === "POST") {
    const raw = await req.json().catch(() => null);
    if (!raw || typeof raw.type !== "string") return err("Bad request");
    // Emails go out once, even if the save below has to be redone because someone else saved first.
    const mailed = new Map(), mailOnce = async (k, msg) => { if (!mailed.has(k)) mailed.set(k, await sendMail(env, msg)); return mailed.get(k); };
    for (let attempt = 0; ; attempt++) {
    const a = structuredClone(raw);
    const D = attempt === 0 && R.D && R.D._etag ? R.D : await load(store, today, R.key);
    // In a workspace, an employee with sign-in access cannot be removed until their access is removed.
    if (R.kind === "org" && a.type === "removeEmployee" && R.meta.members.some((m) => m.empId === a.id)) return err("This employee has sign-in access. Remove it under Users first.");
    const problem = apply(D, acct, a, today, R.kind);
    if (problem) return err(problem, problem === "HR only" || problem.startsWith("Not your") || problem.startsWith("Not available") ? 403 : 400);
    if (FB) touch(D, acct.email, "action", a.type);
    if (a._legal) {
      const c = D.cases.find((x) => x.id === a._legal.caseId), rec = c.legalCopies[c.legalCopies.length - 1];
      if (canEmail(env, R.kind, a._legal.to)) { const r = await mailOnce("legal", { to: a._legal.to, subject: a._legal.msg.subject, text: a._legal.msg.body, replyTo: acct.email && !/\.example$/.test(acct.email) ? acct.email : undefined }); rec.delivery = r.status === "sent" ? "email" : "failed"; }
    }
    if (a._letterMail) {
      // A letter sent through Leave Ledger is also emailed to the employee in a real workspace with email set up.
      const c = D.cases.find((x) => x.id === a._letterMail.caseId), n = c.notices[a._letterMail.idx], e = D.employees.find((x) => x.id === c.empId);
      const member = R.kind === "org" ? (R.meta.members || []).find((x) => x.empId === e.id) : null, to = e.email || (member && member.email) || "";
      if (canEmail(env, R.kind, to)) {
        const r = await mailOnce("letter", { to, subject: n.subject, text: n.body + `\n\nPlease confirm you received this letter in Leave Ledger: ${baseUrl(req, env)}`, replyTo: acct.email && !/\.example$/.test(acct.email) ? acct.email : undefined });
        n.emailTo = to; n.emailAt = new Date().toISOString(); n.emailStatus = r.status === "sent" ? "sent" : "failed"; if (r.id) n.emailId = r.id;
      }
    }
    if (a._mail) {
      // Email the manager in a real workspace when email is set up; otherwise the notice waits on their My team page.
      const c = D.cases.find((x) => x.id === a._mail.caseId), n = c.mgrNotices[c.mgrNotices.length - 1];
      const m = D.employees.find((x) => x.id === a._mail.to), member = R.kind === "org" ? (R.meta.members || []).find((x) => x.empId === m.id) : null;
      const to = m.email || (member && member.email) || "";
      if (canEmail(env, R.kind, to)) {
        const r = await mailOnce("manager", { to, subject: n.subject, text: n.body + `\n\nYou can also read this in Leave Ledger: ${baseUrl(req, env)}`, replyTo: acct.email && !/\.example$/.test(acct.email) ? acct.email : undefined });
        n.delivery = r.status === "sent" ? "email" : "failed"; n.toEmail = to;
      }
    }
    if (R.kind === "org" && a.type === "updateCompany" && a.field === "name") { R.meta.name = D.company.name; await saveOrg(store, R.meta); }
    if (!(await saveIf(store, R.key, D))) {
      if (attempt < SAVE_TRIES - 1) { await backoff(attempt); continue; }
      return err("Someone else is changing this workspace right now. Please try again.", 409);
    }
    return json({ ...viewFor(D, acct, today, env, spaceInfo(R)), createdId: a._id || null, imported: a._import || null, legal: a._legal ? a._legal.msg : null });
    }
  }
  return err("Not found", 404);
}

// Activity per copy, kept inside that copy's own data. Returns true when it is worth saving.
function touch(D, email, kind, type) {
  const A = D.activity || (D.activity = { first: new Date().toISOString(), last: null, views: 0, actions: 0, intakes: 0, personas: {}, types: {} });
  const now = Date.now(), stale = !A.last || now - Date.parse(A.last) > 10 * 60 * 1000;
  A.last = new Date(now).toISOString();
  if (kind === "persona") A.personas[email] = (A.personas[email] || 0) + 1;
  if (kind === "view") { A.views++; if (!A.personas[email]) { A.personas[email] = 1; return true; } return stale; }
  if (kind === "action") { A.actions++; A.types[type] = (A.types[type] || 0) + 1; }
  if (kind === "intake") A.intakes++;
  return true;
}
async function surveyOf(store, id) {
  const o = await store.get(SKEY, { type: "json" });
  return dict(o && o.byInvite)[id] || null;
}

/* ---------- Admin inbox (preview site only) ---------- */
const EVKEY = "clerk-eval-v1";
// Every finished Clerk run, summary only, so accuracy over time outlives the 10 full runs kept above.
const CLERK_HIST = "clerk-eval-history-v1";
export async function rememberClerkRun(store, run) {
  if (!run || !run.summary) return;
  const h = (await store.get(CLERK_HIST, { type: "json" })) || { runs: [] };
  if (h.runs.some((r) => r.id === run.id)) return;
  const { misses, ...s } = run.summary;
  h.runs = [{ id: run.id, at: run.at, ...s, misses: (misses || []).length }, ...h.runs].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100);
  await store.setJSON(CLERK_HIST, h);
}
// The unit test results saved by scripts/run-tests.mjs during this deploy's build. Missing when tests ran without it.
export async function loadTestResults() {
  try { return (await import("./test-results.mjs")).default; } catch (e) { return null; }
}
// Each deploy's result, newest first, last 30. Added the first time the page is opened on that deploy.
const TEST_HIST = "test-history-v1";
export async function recordDeploy(store, cur) {
  const h = (await store.get(TEST_HIST, { type: "json" })) || { deploys: [] };
  if (cur && !h.deploys.some((d) => d.at === cur.at)) {
    const areas = {};
    for (const t of cur.tests) { const a = (areas[t.area] ||= { passed: 0, failed: 0 }); t.ok ? a.passed++ : a.failed++; }
    h.deploys = [{ build: cur.build, sha: cur.sha, context: cur.context, at: cur.at, ms: cur.ms, passed: cur.passed, failed: cur.failed, areas }, ...h.deploys].slice(0, 30);
    await store.setJSON(TEST_HIST, h);
  }
  return h.deploys;
}
// A valid admin cookie: Google sign-in by an email in LL_ADMIN_EMAILS, or the admin password.
function adminSession(req, env) {
  const o = readObj(cookieOf(req, "ll_admin"), env);
  return o && o.k === "admin" && (o.em ? isAdminEmail(env, o.em) : !!env.LL_ADMIN_PASSWORD) ? o : null;
}
const ADMIN_TTL = 7 * 24 * 3600; // admin stays signed in for a week
async function handleAdmin(req, route, store, env, today) {
  if (route === "admin/config" && req.method === "GET") return json({ password: !!env.LL_ADMIN_PASSWORD, google: googleOn(env) && !!env.LL_ADMIN_EMAILS });
  if (route === "admin/login" && req.method === "POST") {
    if (!env.LL_ADMIN_PASSWORD) return err("Password sign-in is off. Use Google, or set LL_ADMIN_PASSWORD in Netlify.", 503);
    const body = await req.json().catch(() => ({}));
    if (await throttled(store, req, "admin", 8)) return err("That is a lot of tries. Wait 15 minutes, then try again.", 429);
    if (!safeEqual(String(body.password || ""), env.LL_ADMIN_PASSWORD)) { await failed(store, req, "admin"); return err("That password did not match. Please try again.", 401); }
    return json({ ok: true }, 200, { "set-cookie": setCookie(signObj({ k: "admin" }, ADMIN_TTL, env), ADMIN_TTL, "ll_admin") });
  }
  if (route === "admin/logout" && req.method === "POST") return json({ ok: true }, 200, { "set-cookie": setCookie("", 0, "ll_admin") });
  if (!adminSession(req, env)) return err("Signed out", 401);

  const invites = await loadInvites(store);
  if (route === "admin/state" && req.method === "GET") {
    const fb = (await store.get(FKEY, { type: "json" })) || { items: [] };
    const sv0 = await store.get(SKEY, { type: "json" }), sv = { byInvite: dict(sv0 && sv0.byInvite) };
    const ix = await loadOrgIndex(store);
    const list = [];
    for (const [code, inv] of Object.entries(invites.items)) {
      const D = inv.joined ? await store.get(tenantKey(code), { type: "json" }) : null;
      list.push({ code, ...inv, users: (inv.users || []).map(({ email, name, at }) => ({ email, name, at })), activity: D && D.activity ? D.activity : null, cases: D ? D.cases.length : 0, survey: !!sv.byInvite[code] });
    }
    list.sort((a, b) => (b.created || "").localeCompare(a.created || ""));
    const orgs = [];
    for (const id of Object.keys(ix.items)) {
      const meta = await loadOrg(store, id); if (!meta) continue;
      const D = await store.get(orgDataKey(id), { type: "json" });
      orgs.push({ id, name: meta.name, ownerEmail: meta.ownerEmail, created: meta.created, disabled: !!meta.disabled, domain: meta.domain,
        users: meta.members.length, joined: meta.members.filter((m) => m.sub).length, employees: D ? D.employees.length : 0, cases: D ? D.cases.length : 0,
        activity: D && D.activity ? D.activity : null, survey: !!sv.byInvite["org:" + id], test: !!meta.test, partner: !!meta.realData, partnerSince: meta.partnerSince || null });
    }
    orgs.sort((a, b) => b.created.localeCompare(a.created));
    const backups = await lastBackupRun(store), deleted = ((await store.get("deleted-orgs", { type: "json" })) || { items: [] }).items.slice(0, 20);
    // Test copies (the admin's own trials) are left out of the survey numbers.
    // Sandbox visitors are anonymous, so their surveys are counted apart from the kill criteria too.
    const isSandbox = (k) => !k.startsWith("org:") && !invites.items[k];
    const isTestOnly = (k) => k.startsWith("org:") ? !!orgs.find((o) => o.id === k.slice(4) && o.test) : !!(invites.items[k] && invites.items[k].test);
    const isTest = (k) => isTestOnly(k) || isSandbox(k); // left out of the kill criteria numbers
    let active = 0, cur;
    do { const r = await store.list({ prefix: "sb/", ...(cur ? { cursor: cur } : {}) }); active += (r.blobs || []).length; cur = r.cursor; } while (cur);
    const sday = (await store.get("sandbox-day", { type: "json" })) || {};
    const sandboxes = { active, today: sday.day === today ? sday.n : 0, surveys: Object.keys(sv.byInvite).filter(isSandbox).length };
    const real = Object.fromEntries(Object.entries(sv.byInvite).filter(([k]) => !isTest(k)));
    const name = (f) => f.org ? ((ix.items[f.org] || {}).name || "Workspace") + " (workspace)" : (invites.items[f.invite] && invites.items[f.invite].name) || "Sandbox visitor";
    const sname = (k) => k.startsWith("org:") ? ((ix.items[k.slice(4)] || {}).name || "Workspace") + " (workspace)" : (invites.items[k] && invites.items[k].name) || "Sandbox visitor";
    return json({
      requests: (await loadRequests(store)).items.slice(0, 200),
      invites: list, orgs, backups, deleted, sandboxes,
      // Sandbox feedback is shown (it is real feedback), labeled; only the admin's own tests are hidden by default.
      feedback: fb.items.map((f) => { const k = f.org ? "org:" + f.org : f.invite || ""; return { ...f, who: name(f), test: isTestOnly(k), sandbox: !f.org && isSandbox(k) }; }),
      surveys: Object.entries(sv.byInvite).map(([k, s]) => ({ invite: k, who: sname(k), test: isTestOnly(k), sandbox: isSandbox(k), ...s })).sort((a, b) => b.at.localeCompare(a.at)),
      summary: { ...summarize(real), testExcluded: Object.keys(sv.byInvite).filter((k) => !isSandbox(k)).length - Object.keys(real).length, sandboxExcluded: Object.keys(sv.byInvite).filter(isSandbox).length },
      questions: SURVEY,
      google: googleOn(env),
      clerk: { on: !!env.ANTHROPIC_API_KEY, lastError: await store.get("ai-last-error", { type: "json" }), cases: GOLDEN.cases.length, runs: ((await store.get(EVKEY, { type: "json" })) || { runs: [] }).runs.filter((r) => r.summary).map(({ results, ...r }) => r).slice(0, 5) },
    });
  }
  /* Clerk accuracy run: the 50-case golden set against the live model, 10 cases per request so each
     request stays well inside the function time limit. Results are kept for the last 10 runs. */
  if (route === "admin/eval/start" && req.method === "POST") {
    if (!env.ANTHROPIC_API_KEY) return err("Add ANTHROPIC_API_KEY in Netlify first.", 503);
    const o = (await store.get(EVKEY, { type: "json" })) || { runs: [] };
    const day = new Date().toISOString().slice(0, 10);
    if (o.runs.filter((r) => r.at.startsWith(day)).length >= 5) return err("That is 5 runs today. Try again tomorrow.", 429);
    const run = { id: "r" + Date.now().toString(36), at: new Date().toISOString(), model: env.LL_MODEL || DEFAULT_MODEL, total: GOLDEN.cases.length, results: [], summary: null };
    o.runs = [run, ...o.runs].slice(0, 10);
    await store.setJSON(EVKEY, o);
    return json({ run: run.id, total: run.total, batch: 10 });
  }
  if (route === "admin/eval/batch" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const from = Math.max(0, Math.floor(+body.from || 0));
    const o = (await store.get(EVKEY, { type: "json" })) || { runs: [] };
    const run = o.runs.find((r) => r.id === body.run);
    if (!run || run.summary) return err("That run is finished or missing.", 404);
    const slice = GOLDEN.cases.slice(from, from + 10).filter((c) => !run.results.some((r) => r.id === c.id));
    const res = await runCases(slice, GOLDEN.today, env);
    const fresh = (await store.get(EVKEY, { type: "json" })) || o, r2 = fresh.runs.find((r) => r.id === run.id) || run;
    r2.results = [...r2.results, ...res];
    if (r2.results.length >= r2.total) r2.summary = summarizeRun(r2.results, r2.model);
    await store.setJSON(EVKEY, fresh);
    if (r2.summary) await rememberClerkRun(store, r2);
    return json({ done: !!r2.summary, count: r2.results.length, total: r2.total, summary: r2.summary });
  }
  if (route === "admin/invite" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const nm = String(body.name || "").slice(0, 80).trim();
    if (!nm) return err("Give the invite a name, for example the user and company.");
    const email = String(body.email || "").toLowerCase().trim();
    if (email && !EMAIL_RE.test(email)) return err("That email does not look right.");
    let code = newCode(); while (invites.items[code]) code = newCode();
    invites.items[code] = { name: nm, note: String(body.note || "").slice(0, 300).trim(), email: email || null, created: new Date().toISOString(), disabled: false, joined: null, users: [] };
    await store.setJSON(IKEY, invites);
    return json({ ok: true, code });
  }
  // Approve: make an invite tied to the requester's email, remember their company details, and email them the link.
  if (route === "admin/request" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const o = await loadRequests(store), r = o.items.find((x) => x.id === body.id);
    if (!r) return err("Request not found", 404);
    if (body.action === "decline") { r.status = "declined"; r.decided = new Date().toISOString(); await store.setJSON(AKEY, o); return json({ ok: true }); }
    if (body.action === "reopen") { r.status = "new"; delete r.decided; await store.setJSON(AKEY, o); return json({ ok: true }); }
    if (body.action !== "approve") return err("Unknown action");
    let code = r.invite && invites.items[r.invite] ? r.invite : null;
    if (!code) {
      code = newCode(); while (invites.items[code]) code = newCode();
      invites.items[code] = { name: `${r.name}, ${r.company}`.slice(0, 80), note: "From an access request", email: r.email, created: new Date().toISOString(), disabled: false, joined: null, users: [],
        prefill: { name: r.company, city: r.city, headcount: r.headcount } };
      await store.setJSON(IKEY, invites);
    }
    const link = `${baseUrl(req, env)}/?invite=${code}`, m = inviteEmail(r, link);
    const sent = mailOn(env) ? await sendMail(env, { to: r.email, subject: m.subject, text: m.text, replyTo: String(env.LL_ADMIN_EMAILS || "").split(/[\s,]+/).filter(Boolean)[0] || undefined }) : { status: "off" };
    Object.assign(r, { status: "approved", decided: new Date().toISOString(), invite: code, emailed: sent.status === "sent" });
    await store.setJSON(AKEY, o);
    return json({ ok: true, code, link, emailed: sent.status === "sent", mail: sent.status, email: m });
  }
  if (route === "admin/invite/update" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const inv = invites.items[body.code];
    if (!inv) return err("Invite not found", 404);
    if ("disabled" in body) inv.disabled = !!body.disabled;
    if ("test" in body) inv.test = !!body.test;
    if ("name" in body) inv.name = String(body.name || "").slice(0, 80).trim() || inv.name;
    if ("note" in body) inv.note = String(body.note || "").slice(0, 300).trim();
    await store.setJSON(IKEY, invites);
    if (body.resetData) {
      const fresh = E.sampleData(today);
      fresh.log = [{ at: new Date().toISOString(), by: "System", text: "Sample data loaded" }];
      await store.setJSON(tenantKey(body.code), fresh);
    }
    return json({ ok: true });
  }
  if (route === "admin/backups" && req.method === "GET") {
    const id = new URL(req.url).searchParams.get("id");
    if (!(await loadOrg(store, id))) return err("Workspace not found", 404);
    return json({ days: await listBackups(store, id) });
  }
  if (route === "admin/backups/run" && req.method === "POST") return json(await runBackups(store, today));
  if (route === "admin/org/restore" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    if (!(await loadOrg(store, body.id))) return err("Workspace not found", 404);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.day || "")) return err("Pick a day");
    const problem = await restoreBackup(store, body.id, body.day, today);
    return problem ? err(problem) : json({ ok: true });
  }
  if (route === "admin/org/update" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const meta = await loadOrg(store, body.id);
    if (!meta) return err("Workspace not found", 404);
    if ("disabled" in body) meta.disabled = !!body.disabled;
    if ("test" in body) meta.test = !!body.test;
    // Design partner: the site admin allows real employee data for this one workspace, once the bar in strategy/product-decisions.md is met.
    if ("partner" in body) { meta.realData = !!body.partner; meta.partnerSince = body.partner ? today : null; meta.madeUpOnly = !body.partner; }
    await saveOrg(store, meta);
    return json({ ok: true });
  }
  return err("Not found", 404);
}
