# She Agent evaluation scripts

Run these only on staging (they use the server's own keys and create then delete throwaway users). See `docs/SHE_AGENT_DEVELOPER_GUIDE.md`.

| Script | What it checks |
| --- | --- |
| `agent-privacy-check.mjs` | 32 pass/fail checks: one customer cannot read another's chat or orders through the agent, the database or the history route; product-name check; cancel rules |
| `agent-eval.mjs` | about 40 realistic questions for customer, vendor and Operations; prints answers for a human to read |
| `agent-booking-eval.mjs` | booking and repeat-delivery conversations and the safety cases |

Every run prints `source`, `intent`, the screen it asks the app to open, and the time in milliseconds. If you see answers that start with "Here are verified ... options" or "I couldn't find ..." and take about 100 ms, the AI model was not used and the rule-based fallback answered: look at the web container's log for `External model call failed`.
