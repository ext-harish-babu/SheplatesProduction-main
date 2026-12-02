# She Agent: how it is built, and how to improve or fine-tune it

Developer guide. Written 24 November 2026 for the code at commit `089826b` and later. It is the version running on staging.

## 1. What She Agent is, and where it runs

She Agent is the chat assistant inside Sheplates. A customer, a vendor, Operations or an admin types a request in plain English or Tamil. She Agent asks an AI model what to do, lets the model look things up through a fixed set of tools, checks the model's answer on the server, and then asks the app to do the safe next step: show products, add to the basket, open the schedule form, open a screen, or raise a support ticket.

| Question | Answer |
| --- | --- |
| Is it on staging? | Yes. https://staging.sheplates.com runs commit `089826b`, the same files as `main` on GitHub. |
| Is it on the live app? | No. app.sheplates.com is still the old version on Render. |
| Which AI model does it use? | The URUV gateway (`https://api.uruv.ai/v1`), model `uruv-light` (setting `AI_MODEL`). `uruv-heavy` is more capable but several times the cost; on 25 Nov 2026 the privacy check (32/32) and the booking conversations all passed on `uruv-light`, so it is the default. |
| Does it work without the AI? | Yes, in a limited way. A rule-based "grounded copilot" answers when the AI service fails. It is much less capable. |
| Can it pay or place an order? | No, by design. It adds to the basket or opens the schedule form and sends the customer to the payment page. The customer always confirms and pays. A test enforces this. |

### Is it a real agentic framework?

It is a bounded, single-agent tool-calling loop with server-side guardrails. That is the right shape for a commerce assistant where money and privacy matter. It is not an autonomous agent that acts on its own.

| Agent capability | Status |
| --- | --- |
| Understands natural language, including Tamil | Yes |
| Chooses and calls tools itself | Yes. Up to 6 rounds of tool calls per message, several tools at once. |
| Uses live business data, not memory | Yes. Every product, price, stock, order and payout comes from a tool. |
| Multi-step tasks ("plan dinner for 2 under 350, non-veg, and add it") | Yes. Search, compare, build a basket, return it. |
| Remembers across messages | Yes. Conversation history is saved (30 days) and customer preferences are stored as memory. |
| Takes actions in the world | Only safe ones, and only through the app: basket, schedule form, navigation, support ticket. |
| Money and irreversible actions | Never. Human confirmation and payment are required. |
| Checks its own output | Yes, but in code, not by the model: `validateCommerceResult` rejects anything the model should not have returned. |
| Plans over many turns on its own, runs in the background, sends messages unprompted | No. It only responds when a person writes. |
| Knows Sheplates policies and FAQs | No. There is no knowledge base yet (see section 10, point 6). |

## 2. Architecture at a glance

One chat message goes through these steps:

1. The browser (`SheAgent` in `components/sheplates-v3.tsx`) sends `POST /api/agent` with the message, the last chat turns and the person's sign-in token.
2. `app/api/agent/route.ts` verifies the token with Supabase, loads the person's profile and role, and checks the role is allowed to use this task.
3. It loads that person's data with their own sign-in (so the database's row rules apply), filtered to them. This runs while the first AI call is already in flight.
4. `runToolDrivenCommerceAgent` (`lib/she-agent-commerce-runtime.ts`) sends the model: the role's instructions, the recent chat, the message, the role's tools and a strict answer format.
5. If the model asks for tools, the server runs them against the loaded data and sends the results back. This repeats up to 6 times.
6. The model returns one structured answer (reply, intent, product ids, quantities, screen to open, booking, ticket, memory updates).
7. `validateCommerceResult` checks that answer against the person's real data and rules (section 6).
8. The route saves the conversation, counts the vendor's use against the daily fair-use limit, and returns the answer (as plain JSON, or as a stream of events when the browser asks for `text/event-stream`).
9. The browser shows the reply and carries out the safe actions: saves the basket, opens the Cart, opens the schedule form pre-filled, creates a support ticket.

If step 4 or 5 fails (AI service down, rate limited, bad answer), the route logs `External model call failed, falling back to grounded copilot` and answers with the rule-based fallback instead.

## 3. Where the code is

| File | What it does |
| --- | --- |
| `app/api/agent/route.ts` | The endpoint. Sign-in check, role and task permissions, loading each role's data, validation, the rule-based fallback (`groundedCommerceFallback`), the fair-use limit, streaming, conversation saving. `GET` returns the saved chat history. |
| `lib/she-agent-commerce-runtime.ts` | The AI loop. Tool definitions per role, tool execution (`executeTool`), instructions per role (`instructionsForRole`), the strict answer format (`finalSchema`), the calls to the AI service. |
| `lib/agent-booking.ts` | Booking rules: validates a repeating-delivery request, understands phrases like "every morning for the next 5 days", quantities and "yes / book it". |
| `lib/ai-conversation-server.ts` | Saves and loads conversations and messages, with the owner check. Records AI actions for review. |
| `lib/uruv-ai.ts` | Shared helper for the URUV service (chat, images, moderation), retries and the budget alert to admins. |
| `lib/ai-fair-use.ts` | The daily fair-use limit per vendor (no credits): the check before and the count after. Settings `AI_FAIR_USE_DAILY_LIMIT` (default 300) and `AI_FAIR_USE_IMAGE_LIMIT` (default 40). |
| `components/sheplates-v3.tsx`, function `SheAgent` | The chat window and page. Turns the validated answer into screen actions. |
| `scripts/mock-ai-server.mjs` | A stand-in for the AI service, so tests run without spending credits. |
| `scripts/agent-eval/` | Staging evaluation scripts (section 9). |

Database tables: `agent_conversations`, `agent_messages` (chat history, private to the person), `ai_actions` (a record of consequential AI actions for review), `customer_ai_memory` (stable preferences), `vendor_ai_usage` (fair-use count; the old credit tables are kept for history only).

## 4. Roles, tasks and tools

Each role gets only its own tools, and each tool only sees data already loaded for that person.

| Role | Tasks allowed | Tools |
| --- | --- | --- |
| Customer | commerce, order_tracking, quality_complaint | `search_catalogue`, `get_customer_context`, `get_current_cart`, `build_cart`, `get_order_history`, `get_order_status`, `get_schedules`, `get_quotations` |
| Vendor | commerce, order_tracking, nutrition, business_insights, quotation_assistant | `get_vendor_workspace`, `search_vendor_catalogue`, `get_vendor_orders`, `get_quote_opportunities`, `get_vendor_payouts` |
| Operations | commerce, order_tracking, cancellation_review, business_insights, quality_complaint, quotation_assistant | `get_operational_summary`, `search_operational_orders`, `search_vendors`, `get_operational_exceptions` |
| Admin | all of the above plus campaign_strategy and nutrition | the Operations tools plus `get_campaigns`, `get_governance_summary` |

All tools are read-only lookups, except that `build_cart` only checks and prices a proposed basket; it does not save anything.

The "commerce" task is the model-driven chat loop. The other tasks (nutrition estimate, business insights, campaign strategy, quality complaint with a photo, cancellation review, quotation help) are single-shot calls with their own prompts and answer formats in `route.ts`.

## 5. The answer format

The model must return one JSON object that matches `finalSchema` exactly (strict mode, every field required):

| Field | Meaning |
| --- | --- |
| `reply` | What the customer reads. |
| `intent` | browse, recommend, add_to_basket, remove_from_basket, view_basket, track, navigate, support, quality_issue, clarify, answer, other |
| `selectedProductIds` | Products to show as cards (max 8). |
| `basketProductIds`, `basketItems` | Products and quantities to save into the basket. |
| `removeProductIds` | Products to remove from the basket. |
| `navigateTo` | Screen to open: Marketplace, Cart, My schedule, Monthly requirement, My quotations, Orders, Profile & food, Ticket centre, or empty. |
| `booking` | A repeating delivery: product, quantity, recurrence (Once, Daily, Weekly, Custom with weekdays), start date, end date. Opens the schedule form pre-filled. `kind: "none"` otherwise. |
| `clarifyingQuestion` | A question to ask instead of guessing. |
| `requiresPhoto`, `targetOrderId` | Quality complaints: ask for a photo of a specific order. |
| `createTicket`, `ticketSubject`, `ticketCategory`, `ticketPriority` | Raise a support ticket. |
| `memoryUpdates` | Stable preferences to remember (customer only). Allowed keys: preferred_budget, dietary_preference, favorite_categories, favorite_products, disliked_items, calorie_target, protein_preference, delivery_window, household_preference. |

Because strict mode forces every field, the model sends `0` or `""` for "not used". Tool code must treat `0` as "no limit" (see section 8).

## 6. Server-side checks (do not move these into the prompt)

`validateCommerceResult` runs on every customer answer, whatever the model said:

- Only products that are in this customer's own nearby catalogue can be selected or added. Invented ids are dropped.
- A budget cap is enforced on the basket.
- One kitchen per order: if the cart already has items from kitchen A and the model adds an item from kitchen B, the item is removed and a clarifying question is asked.
- `targetOrderId` must be one of the customer's own orders.
- Quantity is a whole number from 1 to 99.
- A booking is checked by `validateBooking`: the product must be available to this customer, the first delivery is tomorrow or later and at most 15 days ahead, the end date is not before the start, a custom plan keeps only real weekdays.
- For vendor, Operations and admin answers all basket and navigation fields are cleared.

## 7. Privacy and safety rules

The rule is: **a person only ever sees their own data through the agent.** It is enforced in four places, and each has tests.

1. Data loading uses the person's own sign-in, so database row rules apply, and every customer query also filters on the person's id (a unit test fails if a query loses its filter).
2. If a person's data cannot be loaded, the agent answers with no data. It never falls back to data sent by the browser.
3. Conversation history: the history route and the chat route use the server's own key, so they check ownership in code. A conversation id sent by the browser is used only when it belongs to the signed-in person, and messages are limited to that person's.
4. The database blocks signed-out visitors from the agent tables, and row rules limit each person to their own rows.

The model is also told never to reveal another customer's data, never to place an order or take payment, to check the customer's allergies before recommending or adding food, and to name only products a tool returned. These instructions help, but the code above is what guarantees the behaviour.

## 8. Lessons from real failures (read before changing the AI code)

These all happened. Each now has a test. The tool loop must keep the whole conversation from round to round: never rebuild the messages from only the latest round.

| Symptom | Cause | Fix and test |
| --- | --- | --- |
| Every request fell back to simple answers; log said `Request validation failed` | Tools were sent in the flat format. The AI service needs `{ type: "function", function: { name, ... } }`. A merge dropped the conversion. | `toolsForRole` maps every tool through `normalizeTool`. Test: `tests/agent-tool-format.test.mjs`. |
| "I couldn't find mini tiffin" for items on sale | Strict mode forces every field, so the model sends `max_price: 0` meaning "no limit". The search treated `0` as "at most Rs 0". | A limit counts only when greater than 0. Test: `tests/agent-search-zero.test.mjs`. |
| "What tiffin do you have?" found nothing | The model put "tiffin" in the `category` field, a hard filter that only knows categories like "Meals". | A category or vendor that does not exist is used as a search word. Same test file. |
| Operations said no vendors were waiting for verification (13 were) | `search_vendors` had no status filter; the model's words did not match the field text. | Added `verification_status` and `operational_status` arguments. Test: `tests/agent-vendor-search.test.mjs`. |
| Model suggested peanut products to a peanut-allergic customer and invented product names | Instructions did not require an allergy check or grounded names. | Instruction block "ALLERGIES AND REAL PRODUCTS", checked by the evaluation script. |
| Another user could load a chat by guessing its id | History route used the server key with no owner check. | Owner check in `loadConversationHistory`. Test: `tests/agent-data-isolation.test.mjs` and the staging privacy check. |
| Slow answers (15 s or more) that ended with simple fallback wording; "I'm unable to check the live catalogue" on questions needing two or three lookups | Each tool round sent the model only that round's results, so it forgot earlier lookups, looped, and ran out of rounds with no answer. | The conversation now grows each round, and after the last round the model is forced to answer (`tool_choice: "none"`). Test: `tests/agent-multi-round.test.mjs`. |
| "Nothing is available in your area" for a customer who had never set a delivery location | No saved pin is `null`, and `Number(null)` is 0, so the code treated it as a real place; the agent could not tell the customer what was wrong. | A missing pin is "not set"; the tools report `location_set: false` and the agent tells the customer to confirm their delivery location. Tests: `agent-search-zero.test.mjs`, `agent-data-isolation.test.mjs`. |
| After "book it" the page stayed on Home, not the Cart | On the full-page chat, closing the chat page set the screen to Marketplace after the move to Cart. | Close first, then navigate. Test in `tests/agent-booking.test.mjs`. |

## 9. Testing and evaluation

### Unit tests (run on every change, no AI needed)

`node --test tests/*.test.mjs`. The ones that guard the agent:

| Test file | Guards |
| --- | --- |
| `agent-tool-format.test.mjs` | Every tool has a valid `function.name` for every role. |
| `agent-search-zero.test.mjs` | Search limits of 0, and dish words in category or vendor. |
| `agent-vendor-search.test.mjs` | Operations vendor search by status. |
| `agent-booking.test.mjs` | Booking validation, repeat phrases, quantities, and that the agent code cannot create an order or take payment. |
| `agent-data-isolation.test.mjs` | Customer and vendor queries are filtered to the person; conversation ownership; name check and cancel rules. |
| `ai-conversation-persistence.test.mjs` | Saving and loading chats, including that a stranger cannot load another's. |
| `v4_9-tool-driven-commerce.test.mjs`, `she-agent-resilience.test.mjs`, `she-agent-stream.test.mjs` | The tool loop, fallback on failure, streaming. |

The runtime test pattern: replace `globalThis.fetch` with a stub that records the request and returns a canned tool call, then assert on what the code sent or did with the tool result. See `agent-search-zero.test.mjs` for a short example. `scripts/mock-ai-server.mjs` is a full stand-in for the AI service.

### Staging evaluation (needs the real AI, costs a little)

Scripts in `scripts/agent-eval/` (see its README for how to run them on the server). They create throwaway users and a throwaway vendor, ask real questions, and delete everything.

| Script | Use |
| --- | --- |
| `agent-privacy-check.mjs` | 32 pass/fail checks. Run before every release that touches the agent. Must be 32 of 32. |
| `agent-eval.mjs` | About 40 realistic questions for customer, vendor and Operations. A human reads the answers. Re-run after any change to instructions, tools or the model, and compare. |
| `agent-booking-eval.mjs` | Booking and repeat-delivery conversations. |

Signs the AI was not used: answers take about 100 ms, start with "Here are verified ... options" or "I couldn't find ...", and the web container's log shows `External model call failed`.

### How to debug a bad answer

1. Reproduce it with the evaluation script, or a single request.
2. Capture the exact request the code sends: stub `fetch` locally (as in the tests), call `runToolDrivenCommerceAgent`, write `captured[0]` to a file.
3. Replay that request to the AI service from the server and print `choices[0].message.tool_calls`. This shows exactly which tool the model called and with what arguments. Most of the problems in section 8 were found this way.
4. Fix the code or the prompt, add a test, deploy to staging, run the evaluation again.

## 10. How to improve the agent (in this order)

Try these before fine-tuning. They are cheaper, reversible and usually enough.

1. **Instructions** (`instructionsForRole` in `lib/she-agent-commerce-runtime.ts`). Add a rule, a refusal, a tone or a worked example. Keep each rule short and specific. Re-run the evaluation.
2. **Tool descriptions and arguments.** The model chooses tools and fills arguments from the descriptions. Say what each argument means and what to send for "none" (for example "Use 0 when there is no limit"). Add arguments when a question cannot be expressed (as was done for vendor status).
3. **Answer format** (`finalSchema`). Add a field only when the app can act on it, and add the matching validation in `validateCommerceResult`.
4. **Validation and rules in code.** Anything that must always hold (privacy, money, stock, dates) belongs here, not in the prompt.
5. **Model choice.** `AI_MODEL` selects the model. `uruv-heavy` is the most capable ($5 input / $30 output per million tokens); `uruv-light` is about a third of the cost and faster. Evaluation on 25 Nov 2026: `uruv-light` passed the privacy check and every booking, schedule and safety scenario in about 5 to 8 seconds per answer, so it is now the default. Re-run the evaluation before moving a task to `uruv-heavy`.
6. **A knowledge base for platform questions** (recommended next). Questions such as "how do I become a vendor?", fees, delivery rules and cancellation policy have no source today, so the model gives vague answers. Add a `search_help` tool that searches a small set of approved help articles, using the `uruv-embed` embedding model to find the best match. Answers then come from approved text, not from the model's guess.
7. **Few-shot examples.** If one kind of request keeps failing, add one or two short example exchanges to the instructions.

## 11. Fine-tuning the model

### First, check what is possible

The URUV gateway lists its models at `GET /v1/models`. Today it shows `uruv-heavy` and `uruv-light` (chat, tools, structured output, vision), `uruv-embed`, `uruv-image` and `uruv-moderate`. It shows no fine-tuning option. **Ask URUV whether they offer fine-tuning of the chat models and what it costs, before planning any training work.** If they do not, the practical path is steps 1 to 7 in section 10, which is what most assistants of this kind use.

### When fine-tuning is worth it

Only when the evaluation shows a repeated gap that better instructions, tool descriptions and a knowledge base cannot close: for example, the model is too slow or expensive and a smaller tuned model could match the larger one, or it keeps getting a Sheplates-specific habit wrong (Tamil food names, local vendor wording).

### What to tune, and what never to tune

Tune style, Tamil and local vocabulary, choosing the right tool and filling its arguments, and when to ask a clarifying question. Do **not** try to teach the model privacy, payment rules, prices or stock. Those must stay in code (sections 6 and 7); a tuned model can still be wrong.

### How to build the training data

1. **Source.** Real conversations are in `agent_messages` (text and `safe_context`) and `ai_actions`. Use only conversations where the person has agreed to this use; check the privacy policy wording before using customer chats. Prefer synthetic and staff-written conversations first.
2. **Anonymise.** Remove names, phone numbers, addresses, emails, order numbers and payment details. Replace them with placeholders.
3. **Reconstruct whole turns.** One training example is: the instructions, the recent chat, the message, the tool calls the model should make with their arguments, the tool results, and the final structured answer. The easiest way is to log the exact requests and answers from `runToolDrivenCommerceAgent`.
4. **Label.** A person who knows the business marks each example good or bad and writes the ideal answer for the bad ones. Aim for a few hundred high-quality examples before more.
5. **Cover the hard cases.** Include refusals (other people's data, payment), allergies, out-of-stock items, vague requests, Tamil, repeating deliveries, complaints, and "no result" cases, so the tuned model does not learn only the easy path.
6. **Keep an untouched test set.** Never train on the evaluation questions. The 40 in `agent-eval.mjs` plus the privacy checks are the starting test set.

### How to judge a tuned model

Run the same evaluation on the base model and the tuned model and compare:

- the 32 privacy checks (must stay 32 of 32);
- the booking conversations (right product, quantity and dates; never claims to have paid);
- tool-call correctness (right tool, sensible arguments, no `0` mistakes);
- answers in Tamil;
- hallucinated product names (must be none);
- speed and cost per conversation.

Switch the model by setting `AI_MODEL` on staging first. Keep the base model name so it can be put back in one line.

### Cost and monitoring after launch

Vendors no longer pay in credits. Each store has a daily fair-use limit (`lib/ai-fair-use.ts`), so watch total AI spend. Log the model, the tool calls, the time and any fallback for every request, and review a sample each week.

## 12. Settings and operations

| Setting | Purpose |
| --- | --- |
| `URUV_API_KEY` (also read as `AI_API_KEY`, `URV_API_KEY`) | Key for the AI service. Never put it in the code or chat. |
| `AI_API_BASE` or `URUV_API_BASE` | AI service address, default `https://api.uruv.ai/v1`. |
| `AI_MODEL` or `URUV_MODEL` | Model name. Default `uruv-light` (cheapest). `uruv-heavy` costs several times more; use it only if an evaluation shows light is not good enough. |
| `AGENT_MODEL_TIMEOUT_MS` | Time allowed for one model call, default 75000. A slow call falls back to the simple answers. |
| `NEXT_PUBLIC_DEMO_MODE`, `SHEPLATES_DEMO_MODE` | Demo build with sample data and no database. Must be off on the live site. |

Quick checks on the server:

- AI service healthy: send a one-line request to `/v1/chat/completions` with the key and the model. A `502 provider_rate_limited` or `503 provider_circuit_open` answer is the AI provider's problem, not Sheplates'.
- Is the agent using the AI or the fallback? Look for `External model call failed` in the web container's log (`docker logs sheplates-web`).
- Errors the AI service returns are readable: `422 validation_failed` with the exact field in `details` means the request format is wrong.

### She Agent works on staging but not on my machine

Work through these in order. The first three cause almost every report.

1. **The model name.** The AI service only accepts `uruv-light` (the default, cheaper) and `uruv-heavy` (slower and several times the cost) (`GET /v1/models` lists them). An older example file used `uruv-chat`, which the service refuses with `403 model_not_permitted`, so the agent quietly falls back to the simple answers. Set `AI_MODEL=uruv-light` (also `URUV_MODEL`) in your `.env.local`, then restart the dev server.
2. **The key.** `URUV_API_KEY` must be set in the same file, and the key must be allowed to use that model. A `403` naming the model means the key is fine but the model is wrong; a `401` means the key is wrong. Each developer needs their own key from the AI service; never share one in chat or commit it.
3. **Demo mode.** With `NEXT_PUBLIC_DEMO_MODE=true` and no Supabase settings, She Agent runs on sample data with no sign-in. For real data set `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY`, set `NEXT_PUBLIC_DEMO_MODE=false`, and sign in with a real account.
4. **The database updates.** Conversations and the booking checks need `V9_30`, `V9_31` and `V9_32` (and the staff-access updates `V9_33` to `V9_35` for Operations). Without the conversation tables the agent still answers but forgets earlier messages.
5. **Prove it from the terminal** (replace the key; it prints a one-line answer or the exact refusal):

```bash
curl -s https://api.uruv.ai/v1/chat/completions -H "Authorization: Bearer $URUV_API_KEY" -H "Content-Type: application/json" -d '{"model":"uruv-light","max_tokens":5,"messages":[{"role":"user","content":"Say ok"}]}'
```

Look for `External model call failed` in the dev server output: the text after it is the AI service's own reason.

## 13. Open items

| Item | Notes |
| --- | --- |
| Off-topic questions | It answers "What is the capital of France?" and writes poems. Decide whether to keep it to Sheplates topics (add a rule to the instructions and an evaluation question). |
| Knowledge base | Add `search_help` over approved help articles (section 10, point 6). |
| Model comparison | Compare `uruv-light` and `uruv-heavy` on the evaluation set for quality, speed and cost. |
| Live deployment | None of this is on app.sheplates.com yet. It goes live with the move from Render to the server. |
| Browser check of booking with the AI | Verified in a browser with the rule-based fallback; re-check the pre-filled schedule form with the AI answers. |
| Weekly review | Sample real conversations, mark good and bad, and feed the bad ones into the evaluation set. |

## Test the chat window's streamed path, not only plain JSON

The chat window asks for `text/event-stream`; scripts and quick tests usually do not. The two paths run the same agent but read the model's reply differently, and a bug in the streamed one (a tool name repeated by the gateway, so no tool matched and the agent said "I can't check the catalogue") was invisible to every plain-JSON test. When you change `lib/she-agent-commerce-runtime.ts`, run both: the unit test `tests/she-agent-stream.test.mjs` and the browser test `tests/staging-ui/she-agent.spec.ts`. Set `AI_DEBUG=1` on the server to log each round, tool and result.
