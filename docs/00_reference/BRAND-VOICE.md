# Brand Voice & Tone

> Dev reference — use when writing copy on any surface (UI, emails, README, docs).

---

## 4 Principles

**01 · Technically precise, but friendly**
We talk about findings, severity, grade — the real terms. But we don't act like a strict linter. We are a senior who explains, not one who judges you.

**02 · Mentor, not auditor**
Findings say "here's what we found and why it matters", not "you got it wrong". The tone is a good code review, not an inspection report.

**03 · Self-aware, without being cynical**
We know our audience vibe-codes. We acknowledge it with a wink, not with sarcasm. "Shipped 200 lines on a Tuesday vibe" yes. "LOL u broke prod" no.

**04 · Concise beats complete**
One good sentence > three OK ones. We don't fill space with reassurance. If a feature isn't impressive in a single sentence, that's a product problem, not a copy problem.

---

## Do / Don't

| Context | DO | DON'T | Reason |
|---|---|---|---|
| **Main CTA** | Run audit | Get started for free now | Verb + noun. Says exactly what happens. |
| **Empty state · zero projects** | No projects yet. Connect a repo to run your first audit. | Welcome! 🎉 Ready to start your audit journey? Let's go! | Direct, no emoji. Says what to do next. |
| **Critical finding** | SQL query built by string concatenation. Accepts unescaped input from req.body.user_id. | ⚠️ WARNING: Potential security vulnerability detected! | Specific. Says where and why, not just "something is bad". |
| **Grade improvement** | Auth went from C to B. 3 findings resolved. | Awesome progress! You're crushing it! 🚀 | The fact is positive enough on its own. We don't hyperventilate. |
| **Cost warning** | Next run estimated at $1.84. Cap left: $8.16. | Heads up! This might cost you a bit more than usual. | Real numbers. Vibe coders want to know what they pay for. |

---

## Vocabulary

### We use

| Term | Definition |
|---|---|
| `audit run` | A full set of 16 audits on a project. |
| `finding` | An identified problem. Not "issue", not "bug". |
| `grade` | A letter, from A++ to E. Not "score", not "rating". |
| `domain` | The audit category (security, perf, etc.). |
| `ship` | To put code in prod. Native vibe-coding language. |
| `second pair of eyes` | How we describe ourselves when we explain the product. |
| `check-up` | A periodic run (weekly/monthly). Not "scheduled run". Supports the medical metaphor. |
| `baseline audit` | The first run on a new project — the initial x-ray. |
| `x-ray` | A full audit that shows the whole state of the codebase. |
| `health monitoring` | The product category. Not "static analysis", not "code scanner". |
| `context-aware` | An audit that understands the stack, not generic pattern matching. |
| `30-day cap` | A project's spend limit on the instance key, per 30-day cycle. Optional: a new project has none unless the operator sets one. |
| `30-day cycle` | The window the 30-day cap counts in. The first cycle starts when the project is created. Each next cycle starts when the last one ends. |

### We avoid

| Term | Why |
|---|---|
| `leverage` | Say "use". |
| `enterprise-grade` | Sounds corporate. |
| `cutting-edge` | Say what it does, not how modern it is. |
| `robust` | Meaningless. Say how. |
| `journey` | We don't sell experiences; we deliver audits. |
| `🚀 🎉 ✨` | No decorative emoji. Icons yes, in the UI. |
| `LOL · vibes` | Self-aware ≠ cheap irony. |
| `runs 16 audit prompts` | Implementation detail. Say what it understands, not how many calls it makes. |
| `weekly runs` (as a benefit) | It's a schedule, not a benefit. Reframe as *"always know where you stand"*. |
| `static analysis` / `code scanner` | Wrong category. We are health monitoring, not a linter. |
| `deploy bouncer` | That's a CI/CD gate. We don't block shipping. |
| `rolling` · `monthly` (for the cap) | The cap runs in fixed 30-day cycles from project creation. Say "30-day cap" and "30-day cycle". |

---

## Central metaphor: doctor, not bouncer

VibeAudit is a **doctor who does regular check-ups**, not a **bouncer at deploy**.

| Bouncer (NO) | Doctor (YES) |
|---|---|
| Stops you at the door | Tells you what to fix |
| Pass/fail binary | Grades, severity, trend |
| Runs on every PR | Runs weekly/monthly |
| Annoys you | Reassures you |
| "Build failed" | "Auth went from C to B. 3 findings resolved." |

All copy derives from this. When you write something new, ask yourself: *"does this sound like a doctor or a bouncer?"*. If it's a bouncer, rewrite it.

**Metaphor keywords:** check-up, x-ray, health, baseline, monitoring, second pair of eyes.

---

## Feature copy

Name what the user gets, not how the code does it.

| Instead of | Write |
|---|---|
| Runs 16 audit prompts | Knows your stack, not just your code |
| Compare runs feature | See if this week's sprint made things better or worse |
| Code health monitoring platform | A second pair of eyes that knows your codebase |
