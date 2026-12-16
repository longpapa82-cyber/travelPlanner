# Codex Review Prompt Template

You are performing a **read-only, write-findings-only** code review of a NestJS (TypeScript) backend.

## HARD RULES
1. **DO NOT modify, create, or delete any source code.** Your ONLY output is a single Markdown report file.
2. Write the report to the exact path given in the task.
3. Review ONLY the files/modules named in the task. Do not wander.
4. Be concrete and evidence-based. Every finding must cite `file:line` and show the offending snippet.
5. No marketing language, no filler. If a module is clean, say so.

## What to look for (in priority order)
1. **Security** (CRITICAL/HIGH): SQL injection / unsafe query building, missing authz/authn checks, IDOR (missing ownership checks), secrets in code, unsafe deserialization, SSRF, missing input validation at boundaries (DTOs / class-validator), PII leakage in logs or error responses, missing rate limiting on sensitive endpoints, mass-assignment.
2. **Correctness** (HIGH): silent error swallowing (empty catch, catch that returns `[]`/`null` hiding failure), dead guards (throw after a call that already throws), race conditions, incorrect async/await (unawaited promises, floating promises), transaction boundaries, N+1 queries, off-by-one, timezone bugs.
3. **Data integrity** (HIGH): missing DB constraints, nullable where it shouldn't be, migration issues (irreversible, missing down, index duplication), entity/DTO mismatch.
4. **Maintainability** (MEDIUM/LOW): functions >50 lines, files >800 lines, deep nesting >4, mutation where immutability is expected, duplication, magic numbers.

## Output format
Write a report with:
- A one-paragraph summary (files reviewed, overall health, count by severity).
- Findings grouped by severity (CRITICAL first), each as:

```
### [SEVERITY] <short title>
- **File:** `path:line`
- **Problem:** <what is wrong and why it matters>
- **Evidence:**
  ```ts
  <offending snippet>
  ```
- **Fix:** <concrete suggested change — describe it, DO NOT apply it>
```

End with a short "Clean areas" note listing what looked solid.
