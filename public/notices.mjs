/* Leave Ledger notices: first drafts of the letters HR owes, written from the case and the rules engine.
   Shared by the browser and the server. Deterministic on purpose: no AI writes legal content. HR reviews,
   edits and sends every letter. Never includes a diagnosis or the manager's note. Not legal advice. */
import { RULES, REASONS, fmt, addDays, plural, money, relName, weeklyBenefit, pdlHours, weeklyOf, nextWorkday } from "./engine.mjs";
export { nextWorkday };

// Which tasks have a letter, and its title.
export const LETTERS = {
  notice: "Eligibility and rights notice",
  designate: "Designation notice",
  return: "Return-to-work letter",
  confirm: "Leave confirmation",
  intake: "Check-in about time off",
};
export const hasLetter = (c, key) => !!LETTERS[key] && !(key === "confirm" && !["bereavement", "repro"].includes(c.reason)) && !(key === "intake" && c.reason !== "unknown");

const first = (n) => String(n || "").split(" ")[0];
const last = (end) => fmt(addDays(end, -1)); // plan end dates are exclusive
const segs = (P, cls) => P.segs.filter((s) => s.cls === cls);
const span = (list) => list.length ? { start: list[0].start, end: list[list.length - 1].end } : null;
const needs = {
  pregnancy_bonding: "your pregnancy, recovery from childbirth, and time to bond with your new child",
  own_health: "your own serious health condition",
  family_care: "caring for a family member with a serious health condition",
  bonding: "bonding with your new child",
  bereavement: "the death of a family member",
  repro: "a reproductive loss",
  sick: "sick leave",
};

function sign(co, hr, ask = true) {
  return `${ask ? "\nIf you have questions, or if your dates change, please contact me.\n" : ""}\nSincerely,\n${hr || co.hrContact || "HR"}\n${co.name}`;
}

// Returns { subject, body } for a task key, or null when the task has no letter.
export function draftLetter(key, c, emp, co, P, today, hr) {
  if (!hasLetter(c, key)) return null;
  const name = first(emp.name);
  const head = `${fmt(today)}\n\nDear ${name},\n\n`;
  const el = P && P.el;

  if (key === "intake") {
    return {
      subject: "Checking in about time off",
      body: `${head}We understand you may need some time away from work. We want to make sure you get any leave you are entitled to, and we may owe you information within the next few days.\n\nWhen you are ready, please let me know:\n- the first day you expect to be away, and about how long;\n- whether the time is for your own health, to care for a family member, for a new child, or for another reason.\n\nYou do not need to share a diagnosis or medical details. What you tell us stays with HR; your manager only sees the dates you are out.\n${sign(co, hr)}`,
    };
  }

  if (key === "confirm") {
    const isR = c.reason === "repro";
    const prot = span(segs(P, "short"));
    const days = Math.min(c.opts.days, RULES.bereave.days);
    const who = c.reason === "bereavement" && c.opts.relation ? ` We are very sorry for the loss of your ${relName(c.opts.relation).toLowerCase()}.` : isR ? " We are very sorry for your loss." : "";
    const dates = prot ? `${fmt(prot.start)} to ${last(prot.end)}` : `starting ${fmt(c.opts.start)}`;
    const lines = [
      `${head}This confirms your ${isR ? "reproductive loss" : "bereavement"} leave, ${dates} (${plural(days, "workday")}).${who}`,
      el && !el.short.ok ? `\nBecause you have worked here for less than 30 days, this leave is not required by law, and it is approved under company policy.` : `\nCalifornia law gives you up to 5 workdays for each ${isR ? "reproductive loss" : "death of a family member"}. The days do not need to be taken in a row, and they must be used within 3 months of the ${isR ? "event" : "death"}.`,
      `\nThis time is unpaid unless you choose to use sick leave, vacation, or other paid time off. Let me know which you would like to use.`,
      isR ? `\nYou do not need to give us any documentation. Your request is confidential.` : `\nWe may ask for documentation of the death, such as an obituary or funeral program, within 30 days of your first day of leave.`,
      `\nYour job is protected while you are away, and we will not treat you differently for taking this leave.`,
    ];
    return { subject: `Your ${isR ? "reproductive loss" : "bereavement"} leave`, body: lines.join("\n") + `\n${sign(co, hr)}` };
  }

  // Large leaves: pregnancy, own health, family care, bonding.
  const pdl = span(segs(P, "pdl")), cfra = span(segs(P, "cfra")), fmla = span(segs(P, "fmla"));
  const protectedEnd = [pdl, cfra].filter(Boolean).map((s) => s.end).sort().pop();
  // The first day back at work: the day after the leave, moved past weekends and company holidays.
  const back = nextWorkday(P.end, co.holidays || []);
  // Whether any protected leave applies. The rights paragraph and the certification only belong when one does.
  const prot = !!(pdl || cfra || (fmla && el && el.fmla.ok));
  const job = emp.role && emp.role !== "Employee" ? `your job as ${emp.role}` : "your job";
  const wba = weeklyBenefit(emp, co);
  const pay = [];
  if (P.pays.sdi) pay.push(`State Disability Insurance (SDI) may pay you while you cannot work. File with the Employment Development Department (EDD) at SDI Online within ${RULES.sdi.fileWithin} days of your first day out. The first 7 days are a waiting period; you may use sick leave or vacation for them.`);
  if (P.pays.pfl) pay.push(P.days ? `Paid Family Leave (PFL) can pay for separate days of care. File with EDD at SDI Online within ${RULES.pfl.fileWithin} days of your first day off, then report the days on each claim.` : `Paid Family Leave (PFL) may pay you for up to 8 weeks. File with EDD at SDI Online within ${RULES.pfl.fileWithin} days of your first day of family leave.`);
  if (pay.length && wba) pay.push(`Based on the wages we have, EDD may pay about ${money(wba.amount)} a week. EDD decides the final amount.`);

  if (key === "notice") {
    const p = [P.days
      ? `${head}We received your request for leave for ${needs[c.reason]}, on separate days: ${P.days.map((x) => fmt(x.d)).join(", ")}. This letter explains the leave you qualify for and what happens next.`
      : `${head}We received your request for leave for ${needs[c.reason]}, starting ${fmt(c.opts.start)}. This letter explains the leave you qualify for and what happens next.`];
    if (c.reason === "pregnancy_bonding") {
      p.push(el.pdl.ok
        ? `\nPregnancy Disability Leave (PDL). You qualify. California law gives you up to 4 months of leave for any time you are unable to work because of pregnancy, childbirth, or a related condition. For your schedule of ${weeklyOf(emp)} hours a week, that is about ${pdlHours(emp)} hours. You do not need to have worked here for any minimum time.`
        : `\nPregnancy Disability Leave (PDL). Our company has fewer than 5 employees, so PDL does not apply. Please talk with me about other options.`);
    }
    if (c.reason !== "pregnancy_bonding" || c.opts.bondWeeks > 0) {
      const what = c.reason === "pregnancy_bonding" ? "after your pregnancy leave, to bond with your new child" : "for this leave";
      p.push(el.cfra.ok
        ? `\nCalifornia Family Rights Act (CFRA) leave. You qualify ${what}. You may take up to 12 weeks in a 12-month period; you have ${plural(el.cfra.remaining, "week")} available.${c.reason === "bonding" || c.reason === "pregnancy_bonding" ? " Bonding leave must be finished within one year of the birth or placement." : ""}`
        : `\nCalifornia Family Rights Act (CFRA) leave. You do not qualify yet. These requirements are not met:\n${el.cfra.checks.filter((x) => !x.ok).map((x) => `- ${x.t}`).join("\n")}\n${c.reason === "own_health" ? "If your condition is a disability, you may still be entitled to time off as a reasonable accommodation. Let's talk about what you need." : "We will let you know what other options may be available."}`);
    }
    // FMLA family care covers only a spouse, child or parent (29 CFR 825.113, 825.122); CFRA covers more relatives.
    const fmlaRel = c.reason !== "family_care" || ["spouse", "child", "parent"].includes(c.opts.relation);
    if (el.fmla.covered && el.fmla.ok && !fmlaRel) {
      p.push(`\nFamily and Medical Leave Act (FMLA). Federal FMLA does not cover care for a ${relName(c.opts.relation).toLowerCase()}, so this time counts only as California leave.`);
    } else if (el.fmla.covered) {
      p.push(el.fmla.ok
        ? `\nFamily and Medical Leave Act (FMLA). You also qualify for federal FMLA leave. It runs at the same time as your state leave, not in addition to it.`
        : `\nFamily and Medical Leave Act (FMLA). You do not qualify for federal FMLA leave. These requirements are not met:\n${el.fmla.checks.filter((x) => !x.ok).map((x) => `- ${x.t}`).join("\n")}`);
    }
    const cert = c.tasks.find((t) => t.key === "cert");
    if (prot && cert && c.reason !== "bonding") {
      p.push(c.reason === "family_care"
        ? `\nMedical certification. Please ask your ${c.opts.relation ? relName(c.opts.relation).toLowerCase() + "'s" : "family member's"} health care provider to complete a certification form and return it to me by ${fmt(cert.due)}. I will send you the form. It asks only whether they have a serious health condition, when it started, and how long you will need to care for them. You do not need to share a diagnosis.`
        : `\nMedical certification. Please ask your health care provider to complete a certification form and return it to me by ${fmt(cert.due)}. I will send you the form. It asks only whether there is a serious health condition, when it started, and how long you will need to be away. You do not need to share a diagnosis.`);
    }
    // Pregnancy disability leave is protected, but bonding time after it is not when CFRA does not apply.
    const bondUnprotected = c.reason === "pregnancy_bonding" && c.opts.bondWeeks > 0 && el.pdl.ok && !el.cfra.ok;
    p.push(prot
      ? `\nYour rights while on leave.\n- Your group health coverage continues on the same terms as if you were working.\n- When you return, you will get the same job or a comparable one.\n- We will not retaliate against you for asking for or taking this leave.${bondUnprotected ? "\nThese protections cover your pregnancy disability leave. The bonding time after it is not protected by state or federal leave law, so the law does not hold your job or health coverage during those weeks. Let's talk about what we can do under company policy." : ""}`
      : `\nWhat this means. Because this leave is not protected by state or federal leave law, the law does not hold your job or your health coverage while you are away. We will not retaliate against you for asking. Let's talk about what we can do under company policy.`);
    if (pay.length) p.push(`\nPay while you are away. We do not pay you during this leave, but the State of California may:\n${pay.map((x) => `- ${x}`).join("\n")}\nEDD's ${P.pays.sdi && P.pays.pfl ? "brochures DE 2515 and DE 2511 explain" : P.pays.sdi ? "brochure DE 2515 explains" : "brochure DE 2511 explains"} more. I will give you a copy, and they are also at edd.ca.gov.`);
    return { subject: `Your leave request: what you qualify for`, body: p.join("\n") + `\n${sign(co, hr)}` };
  }

  if (key === "designate" && P.days) {
    // Separate days off: list the days, and count only the hours taken.
    const pr = P.days.filter((x) => x.protected), np = P.days.filter((x) => !x.protected);
    const p = [`${head}This letter confirms how your leave is counted.`];
    if (pr.length) p.push(`\nThese days are California Family Rights Act leave${fmla ? ", and federal FMLA leave at the same time" : ""}:\n${pr.map((x) => `- ${fmt(x.d)}${x.h < weeklyOf(emp) / 5 - 0.01 ? ` (${x.h} hours)` : ""}`).join("\n")}\nOnly the hours you take count against your 12 weeks: ${+pr.reduce((a, x) => a + x.h, 0).toFixed(1)} hours so far.`);
    if (np.length) p.push(`\nThese days are not protected by CFRA${el.cfra.ok ? ", because they go past your remaining balance" : ""}:\n${np.map((x) => `- ${fmt(x.d)}`).join("\n")}`);
    p.push(`\nIf you need more days, tell me and I will add them. You work your normal schedule on the other days.`);
    if (pay.length) p.push(`\nReminder about state pay:\n${pay.map((x) => `- ${x}`).join("\n")}`);
    return { subject: `Your leave: days and how they are counted`, body: p.join("\n") + `\n${sign(co, hr)}` };
  }
  if (key === "designate") {
    const p = [`${head}This letter confirms how your leave is counted.`];
    if (pdl) p.push(`\n- Pregnancy Disability Leave: ${fmt(pdl.start)} to ${last(pdl.end)}.`);
    if (cfra) p.push(`${pdl ? "" : "\n"}- California Family Rights Act leave: ${fmt(cfra.start)} to ${last(cfra.end)}. This counts as ${plural(Math.round((Date.parse(cfra.end) - Date.parse(cfra.start)) / 864e5 / 7 * 100) / 100, "week")} of your 12-week CFRA entitlement.`);
    if (fmla) p.push(`- Federal FMLA leave runs at the same time: ${fmt(fmla.start)} to ${last(fmla.end)}.`);
    if (!pdl && !cfra) p.push(`\nYour leave does not qualify as job-protected leave under California law. ${c.reason === "own_health" ? "We will continue to talk with you about any accommodation you need." : "Please talk with me about the options available."}`);
    const fitNote = c.reason === "own_health" || (c.reason === "pregnancy_bonding" && !(c.opts.bondWeeks > 0));
    if (protectedEnd) p.push(`\nYour expected return date is ${fmt(back)}.${fitNote ? " Before you return, please give us a note from your health care provider confirming that you can return to work, and listing any restrictions." : ""}`);
    if (pay.length) p.push(`\nReminder about state pay:\n${pay.map((x) => `- ${x}`).join("\n")}`);
    return { subject: `Your leave: dates and how they are counted`, body: p.join("\n") + `\n${sign(co, hr)}` };
  }

  if (key === "return") {
    return {
      subject: `Your return to work on ${fmt(back)}`,
      body: `${head}We are looking forward to having you back. Your return date is ${fmt(back)}.\n\nYou will return to ${job}${co.name ? ` at ${co.name}` : ""}${prot ? ", or a comparable one, with the same pay and benefits" : ""}.${c.reason === "own_health" || (c.reason === "pregnancy_bonding" && !(c.opts.bondWeeks > 0)) ? "\n\nIf you have not already, please send a note from your health care provider confirming that you can return to work, and listing any restrictions. We will talk with you about any accommodation you need." : ""}\n\nIf you need to change your return date, please let me know as soon as you can.\n${sign(co, hr, false)}`,
    };
  }
  return null;
}

/* ---------- The manager's notice ----------
   California keeps the reason for leave private: medical information (Civil Code 56.20), the CFRA rule
   against asking about a diagnosis, and the confidentiality rules for bereavement and reproductive loss leave
   (Gov. Code 12945.7, 12945.6). So the manager gets the dates, the expected return, and what not to do.
   Never the leave type, the reason, pay, eligibility or anything medical. */
const DAYNAME = (s) => new Date(s + "T00:00:00Z").toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
const longDate = (s) => `${DAYNAME(s)}, ${fmt(s)}`;
// The next workday on or after a date (weekends and company holidays skipped).

// Words that would give away the reason. HR's optional note is checked for these before it goes to a manager.
const SENSITIVE = /\b(pregnan\w*|baby|birth|matern\w*|patern\w*|adopt\w*|foster\w*|bond\w*|miscarr\w*|stillbirth|ivf|fertility|surrogac\w*|surg\w*|cancer|chemo\w*|diagnos\w*|illness|ill|sick|disab\w*|medical|doctor|hospital\w*|therapy|mental|depress\w*|anxiety|injur\w*|condition|health|died|death|funeral|bereave\w*|passed away|grief|cfra|fmla|pdl|sdi|pfl|edd|dad|mom|father|mother|parents?|sons?|daughters?|wife|husband|spouse|child|children|kids?|grand\w+|siblings?|brother|sister|caring|caregiv\w*|expect\w*|due\s+(?:date|in|on|around|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*)|newborn|infant|labou?r|gave birth|c-?section|cesarean|ob(?:\/gyn|gyn)?|prenatal|postpartum|postnatal|nursing|lactat\w*|operat(?:ion|ions|ed)|post-?op|recover\w*|rehab\w*|treatment\w*|procedure|clinic|physical therapy|stroke|heart attack|tumou?r|broken|fractur\w*|concussion|covid|flu|virus|infection|chronic|hospice|dying|terminal|grieving|mourning|loss|lost (?:a|her|his|their)|widow\w*|stress|burnout|breakdown|psych\w*|counsel\w*|rehab|addiction|sober\w*|detox|alcohol|drug|substance|pregnancy|abortion|leave of absence|baby shower)\b/i;
export const sensitiveNote = (t) => { const m = String(t || "").match(SENSITIVE); return m ? m[0] : null; };

// kind: "approved" for the first notice, "update" when the dates change later.
export function managerNotice(kind, { emp, mgr, co, start, end, days, protectedLeave, hr, note }) {
  const name = first(emp.name), full = emp.name;
  const lastDay = addDays(end, -1), back = nextWorkday(end, co.holidays || []);
  const oneDay = start === lastDay;
  // Separate days off: the manager gets the list of days, still nothing about why.
  const sep = Array.isArray(days) && days.length > 0;
  const when = sep ? `on ${plural(days.length, "day")} between ${fmt(days[0])} and ${fmt(days[days.length - 1])}` : `${fmt(start)}${oneDay ? "" : ` to ${fmt(lastDay)}`}`;
  const subject = kind === "update" ? `Updated dates: ${full} is out ${when}` : `${full} will be out ${when}`;
  const lines = [
    `Hi ${first(mgr.name)},`,
    "",
    kind === "update" ? `HR has updated the dates for ${full}'s approved time off. Please use these dates from now on.` : `HR has approved time off for ${full}.`,
    "",
    ...(sep ? ["Out on these days:", ...days.map((d) => `- ${longDate(d)}`), `${name} works as usual on the other days. HR will tell you if days are added or changed.`]
      : [oneDay ? `Out: ${longDate(start)}` : `Out: ${longDate(start)} through ${longDate(lastDay)}`, `Expected back: ${longDate(back)}`]),
    ...(protectedLeave ? ["", `${name}'s job is protected while away. ${name} comes back to the same job, or one just like it, with the same pay.`] : []),
    "",
    "What to do now",
    `- Plan coverage for these dates. You can write the plan on your My team page in Leave Ledger.`,
    `- If the team asks, say ${name} is out and when ${name} is expected back. That is all anyone needs.`,
    "",
    "Please do not",
    `- Ask ${name}, or anyone else, why ${name} is out, or about health or family matters. Send any questions to HR.`,
    `- Ask ${name} to work while away. If something urgent comes up, like a password or where a file is, check with HR first.`,
    `- Count this time against ${name} in attendance, reviews, schedules or promotions.`,
    "",
    `The reason for this time off stays with HR, as California law requires. ${kind === "update" ? "" : "If the dates change, HR will let you know."}`.trim(),
    ...(note ? ["", `Note from HR: ${note}`] : []),
    "",
    `${hr || co.hrContact || "HR"}`,
    co.name,
  ];
  return { subject, body: lines.join("\n") };
}

/* ---------- A copy for legal ----------
   HR approves first, then can send legal a plain summary of what was decided and why: the leave, the dates,
   each eligibility test and its result, the letters sent and their delivery record. HR's own choice to share. */
export function legalSummary(c, emp, co, P, dates, hr) {
  const yes = (b) => (b ? "Yes" : "No"), L = [];
  const segs = (cls) => P.segs.filter((s) => s.cls === cls);
  const span = (cls) => { const x = segs(cls); return x.length ? `${fmt(x[0].start)} to ${fmt(addDays(x[x.length - 1].end, -1))}` : null; };
  L.push(`Company: ${co.name}`, `Prepared by: ${hr} on ${fmt(c.approvedOn || dates.today)}`, "");
  L.push(`Employee: ${emp.name}, ${emp.role}, hired ${fmt(emp.hire)}`, `Hours worked in the last 12 months: ${Number(emp.hours12).toLocaleString("en-US")}${emp.hoursEst ? " (estimated)" : ""}`);
  L.push(`Leave: ${REASONS[c.reason].hr}${c.opts.relation && REASONS[c.reason].rel ? `, ${relName(c.opts.relation)}` : ""}`, `Requested: ${fmt(c.requested)}`, `Dates: ${fmt(dates.start)} to ${fmt(addDays(dates.end, -1))}`);
  L.push(`Approved: ${c.approvedOn ? `${fmt(c.approvedOn)} by ${c.approvedBy || hr}` : "Not yet"}`, "");
  L.push("Eligibility");
  const block = (name, b, cite) => { if (!b) return; L.push(`- ${name}: ${b.ok ? "qualifies" : "does not qualify"}${cite ? ` (${cite})` : ""}`); for (const x of b.checks || []) L.push(`    ${x.ok ? "[x]" : "[ ]"} ${x.t}`); };
  const el = P.el;
  if (c.reason === "pregnancy_bonding") block("Pregnancy Disability Leave", el.pdl, RULES.pdl.cite);
  if (["pregnancy_bonding", "own_health", "family_care", "bonding"].includes(c.reason)) { block("CFRA", el.cfra, RULES.cfra.cite); if (el.fmla.covered) { block("FMLA", el.fmla, RULES.fmla.cite); if (el.fmla.ok && c.reason === "family_care" && !["spouse", "child", "parent"].includes(c.opts.relation)) L.push(`    FMLA does not cover care for a ${relName(c.opts.relation).toLowerCase()}, so this leave counts only under CFRA.`); } }
  if (["bereavement", "repro"].includes(c.reason)) block(c.reason === "repro" ? "Reproductive loss leave" : "Bereavement leave", el.short);
  if (c.reason === "sick") block("Paid sick leave", el.sick, RULES.sick.cite);
  L.push("", "Protected time and state pay");
  for (const [cls, n] of [["pdl", "Pregnancy Disability Leave"], ["cfra", "CFRA"], ["fmla", "FMLA (runs at the same time)"], ["sdi", "State Disability Insurance"], ["pfl", "Paid Family Leave"]]) { const s = span(cls); if (s) L.push(`- ${n}: ${s}`); }
  for (const w of P.warnings) L.push(`- Note: ${w.t}`);
  L.push("", "Letters sent");
  const notices = c.notices || [];
  if (!notices.length) L.push("- None yet");
  for (const n of notices) L.push(`- ${n.subject}: sent ${fmt(n.sentOn)} (${n.method === "app" ? "through Leave Ledger" : n.method})${n.emailStatus === "sent" ? `, emailed to ${n.emailTo}` : ""}${n.seenAt ? ", opened by the employee" : ""}${n.ackAt ? `, receipt confirmed ${n.ackAt.slice(0, 10)}` : ", receipt not confirmed"}`);
  L.push("", "Steps for HR");
  for (const t of c.tasks) L.push(`- ${t.done ? "[x]" : "[ ]"} ${t.label}${t.due ? ` (due ${fmt(t.due)})` : ""}${t.done && t.doneOn ? `, done ${fmt(t.doneOn)}` : ""}`);
  L.push("", "This summary comes from Leave Ledger's rules engine and HR's records. It is not legal advice.");
  return { subject: `Leave decision for legal review: ${emp.name}`, body: L.join("\n") };
}
