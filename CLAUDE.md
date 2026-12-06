# Working rules for AI coding sessions

Read this before changing anything in this repo.

## Ask first
Ask Francis before committing or pushing anything. The weekly strategy task may push files under `strategy/` only, and must tell him.

## Protected rules: pull request only (decided Nov 27, 2026)
Changes to these never go straight to `main`. Push a branch, open a pull request, and wait for Francis to merge it. Netlify deploys every push to `main`, so a direct push here ships unreviewed legal logic.

- `public/engine.mjs`: eligibility, leave and pay rules
- `tests/rules-cases.json`: the rules answer key
- `public/notices.mjs`: notices and the `SENSITIVE` filter on HR's note to a manager
- `netlify/lib/intake.mjs`: Clerk's output checks (`validate`)
- `netlify/lib/rostermap.mjs`: Clerk's column matching checks (`validateMap`)
- `netlify/lib/handler.mjs`, only these parts: `capsFor`, `viewFor`, `aiRealOk` and anything that reads `LL_AI_REAL_DATA_OK`

Everything else may go to `main` once Francis says to commit. `.github/workflows/protected-rules.yml` opens an issue if a protected change reaches `main` without a merged pull request.

## Never build (decided Nov 27, 2026)
Leave Ledger will never score, rank or predict employees based on their leave, and leave data never feeds discipline or performance decisions. Do not build features, exports or reports that do this, even if asked by a customer. California SB 947 applies from July 1, 2027.

## Copy
No em dashes or en dashes in UI or outward-facing copy. In UI copy say "users" and "admin", never "people" or "person". The AI is "Clerk". No model or supplier names in the product UI. No "demo" wording. No pricing on the site.

## Data
Made-up employee data only until a workspace passes the design partner checklist in `strategy/product-decisions.md`.
