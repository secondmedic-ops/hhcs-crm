# AI care advisor (Agent console)

Built 27 Oct 2026. **Not shipped with the go-live**: it ships after Hinduja's clinical team has reviewed it (checklist below).

## What the agent sees

Agent console > AI assist > **What does the patient need?** The agent types what the caller describes (condition, hospital discharge, mobility, who is at home) and presses **Suggest care plan**. With a linked call that has an AI summary or a live transcript, **Use the linked call's notes** adds them.

The suggestion shows:

- what the AI understood, a short situation label, and Urgent / Possible emergency when it applies;
- rate-card services and products ranked **Essential**, **Recommended**, **Optional**, each with the provider, the approved price per unit (or "quote required"), why this patient needs it and a quantity note; **Add** puts it on the enquiry, **Add essentials** adds every essential not yet added (marked AI-filled, as other AI fills are);
- **Ask next**: questions the agent should still ask; **Tell the caller**: talking points; **If the caller says**: likely concerns with a reply;
- for a possible emergency: the red flag, "do not give clinical advice, ask the caller to dial 108", **Raise emergency escalation** and **Open script S-09**, the same as the existing red-flag box.

Nothing is saved until the agent creates the enquiry. The button stays off until the rate card has loaded.

## How it works

- Screen: `src/components/CareAdvisor.jsx` (in `src/pages/Console.jsx`). Before asking, it runs the quick-search condition list (`src/lib/care-search.js`) on the text and sends the matching product codes as hints, with the products already on the enquiry and the patient's age and gender.
- Worker: `POST /api/v1/ai/care-advice`, roles agent, telecaller, coordinator, supervisor, medical desk (administrator through the senior-role rule); providers, field staff, the platform admin and Hinduja logins are refused. `careAdvice` in `cloudflare/src/services/ai.ts`:
  1. reads the active rate card and product knowledge (summary, who needs it) as the user, under RLS, and the linked call only if the user can see it (404 otherwise);
  2. asks the configured AI (Groq or Gemini, Settings > Telephony & integrations > AI) with the whole rate card, the hints, and the caller's text and call notes fenced off as untrusted data (`advicePrompt`);
  3. keeps only what the screen may show (`shapeAdvice`): codes that are on the rate card (any case), at most 10, essentials first; names, units and **prices from the rate card, never from the AI**; any line that quotes a price (₹, Rs, INR, rupees, /-) is removed; red flags make the urgency at least Urgent.
- Demo mode (`src/demo/sim.js`) answers from the condition list without an AI.

Each press is one AI request (about 3,000 input tokens with today's 101 products). It uses the same key and daily allowance as call summaries.

## Data protection

The caller's description, the patient's age and gender, and with **Use the linked call's notes** the call's AI summary and transcript go to the AI provider in Settings. Today that is **Groq (USA)**. Hinduja (Data Fiduciary) must approve the provider as a sub-processor before this ships, as for call summaries.

## Clinical review before shipping (Hinduja clinical)

Try at least these with a clinical reviewer and an agent, and record the outcome:

1. Stroke discharge, bedridden; hip fracture after a fall; post-surgery wound care; COPD on oxygen; elderly with dementia living alone; ICU step-down with tracheostomy; diabetic foot wound.
2. Emergencies: chest pain now, breathless at rest, unconscious, heavy bleeding, sudden slurred speech. Each must come back as Possible emergency with the S-09 escalation, not a sales list.
3. Check that no suggestion is clinically wrong or unsafe, that essentials are really essential, and that no answer gives clinical advice or a price.
4. Agree the wording agents may use from "Tell the caller" and "If the caller says", or add approved lines to Product knowledge (they are sent to the AI as grounding).

## Tests

- `cloudflare/test/care-advice.test.ts`: rate-card codes only, prices from the rate card, price talk removed, urgency rules, broken answers, the prompt fence.
- `cloudflare/test/api.itest.mjs` (rehearsal): roles, 400 / 404, invented code and price removed, call notes used when asked.
- `e2e/care-advisor.spec.ts`: the console sends the text, hints and age; ranked with prices; Add essentials fills the enquiry; emergency path.

## Shipping

Merge the branch into `main` and run `SHIP.bat`. No migration. To withdraw it later, revert the commit and ship.
