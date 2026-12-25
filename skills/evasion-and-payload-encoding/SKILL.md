---
name: evasion-and-payload-encoding
description: Hypothesis-driven payload transformation and request-shaping methodology for testing how a target handles encodings, parsers, and filtering controls (encoding layers, chunking, compression, header/body variations, proxies, rate-limit/backoff). Use when requests are blocked, normalized, or need careful encoding tests in an authorized task.
---

# Evasion and payload encoding

## Ground rules

- This skill is for testing the behavior of a *task-assigned* target's parsing/filtering controls within the authorized scope. Never use it to attack external systems or to bypass controls outside the task.
- Every transformation must be tied to an explicit **hypothesis** about how the target parses or filters input. You are running controlled experiments, not blasting payload variations.
- Use `arona_bash` with Python/Bash primitives and standard tools; no dedicated bundled binary is required for most transformations. If a structured transformer exists (`arona-transform`), use it only when available and verified by its normal interface; otherwise use `python3`, `base64`, `xxd`, `gzip`, `jq`, `curl`, `openssl`.
- Log each experiment: input, transform, resulting request, response, verdict. Register evidence from real call ids/artifacts.

## 1. Preconditions and inventory

```bash
for t in curl jq python3 base64 xxd gzip openssl iconv; do
  command -v "$t" >/dev/null 2>&1 && echo "have $t" || echo "missing $t"
done
```

- Read the latest response headers and bodies first to characterize the control in the way: status codes (403/406/429), blocking page signature, `Server`/`WAF` headers, length/pattern normalization, content-type handling.
- Establish a benign baseline request and record its exact response (status, size, headers). Every later experiment is compared against this baseline.

## 2. Transformation primitives (Bash/Python)

Use command-line tools or short Python snippets in `scratch/` so results are reproducible:

- Encoding/decoding: `base64 -w0` / `python3 -c "import base64..."`, `xxd -p`, `urlencode` via Python `urllib.parse.quote` or `curl --data-urlencode`.
- Case/whitespace/encoding variants: `python3` string manipulation; URL-encoding single vs double (`%2e` vs `%252e`); Unicode normalization forms; HTML entity/char-ref forms; UTF-8 vs UTF-16/UTF-7 representations where a parser would differ.
- Chunking / splitting: split values across fields/headers/requests; use HTTP `Transfer-Encoding: chunked` when the client/socket supports it (typically `curl` with `-H 'Transfer-Encoding: chunked'` plus streamed body, or a small Python socket client).
- Compression: `gzip`/`deflate` bodies or encoded segments (`gzip -c file | base64 -w0`), only when the target indicates it accepts/expects compressed content.
- Escaping layers: JSON-escaped, form-encoded, multipart boundaries, nested serialization (e.g., JSON inside a form field). The target's parser decides which layers are relevant.
- Structured transformers: if the image ships a dedicated transform tool (e.g. `arona-transform` for encoding/chunking/UUID/HTML/Unicode variants), verify it exists (`command -v arona-transform`) and use its documented interface; otherwise the Python/Bash primitives above are sufficient.
- Hash/length padding: add benign padding fields to vary total length when length-based WAF rules are hypothesized.

Always verify the round-trip locally (`... | decode | cmp`) before sending, and inspect the exact bytes sent (e.g., `curl -v --trace-ascii artifacts/trace.txt` for a single controlled request).

## 3. Hypothesis-driven test loop

For each hypothesis:

1. State it: e.g., "WAF blocks the literal substring `<token>` in query parameter; URL-encoded or case-varied form may reach the app unchanged or be decoded later."
2. Predict the observable: what status/length/body difference would prove support vs rejection.
3. Run one minimal request with the transformed input, plus one control request (untouched).
4. Compare status, size, headers, and distinguishing body markers; save both responses to `artifacts/`.
5. Record verdict: supported / falsified / inconclusive. Keep negative results.
6. Move to the next hypothesis only if the previous one narrowed the mechanism.

- Prefer differential evidence over single-request inference: a single 200 might be a catch-all page.
- Stop when the mechanism is understood or the task budget is better spent elsewhere; don't enumerate transformation combinations blindly.
- Keep a table `artifacts/evasion_matrix.md`: hypothesis, request artifact, control artifact, status/length delta, conclusion.

## 4. Common mechanism hypotheses (generic)

- **Normalization mismatch**: control decodes/normalizes differently from the application parser (double URL-encoding, mixed encoding, Unicode forms, path normalization).
- **Header vs body parsing**: control inspects one location while the app uses another (`Content-Type` confusion, duplicate headers, parameter pollution/duplicate keys).
- **Method/transport assumptions**: control rule tied to method or content length; verify whether alternate framing still reaches the same handler.
- **Rate/size-based rules**: large benign padding changes behavior; distinguish rate limiting from payload signature by varying size at constant content.
- **Proxy/CDN layer**: response headers indicate intermediate cache/proxy; test cache-key normalization and direct-vs-proxied routing (only inside task scope).
- **WAF block page**: if the block page signature is static, compare with a legitimate request that triggers the same rule to confirm the hypothesis before concluding the app rejects it.

## 5. Proxy handling

- Use a task-provided proxy if given (explicit `-x http://<proxy>:<port>` or `--proxy`). Never route traffic through external proxies.
- For SOCKS tunnels, see `multi-stage-pivot-and-tunneling` (`proxychains4 -f scratch/proxychains.conf <cmd>`).
- When proxy behavior differs from direct, test both and record which path the request took (response headers, timing, source identity if observable).
- Do not assume a proxy header (`X-Forwarded-For`, `X-Real-IP`, etc.) is trustworthy; test its effect with controlled requests only when relevant.

## 6. Rate limiting and backoff

- Respect explicit rate-limit signals: HTTP 429, `Retry-After`, connection resets, or service degradation. Back off exponentially with jitter (e.g., base 1s, factor 2, cap 60s, one in-flight request per endpoint) and log the waits.
- Reduce concurrency before retrying. A small number of sequential probes is preferred over parallel bursts.
- Distinguish rate limiting from payload filtering: a throttled request typically repeats across unrelated payloads; a filtered one correlates with a specific input.
- Record observed rate-limit behavior in notes so the commander can adjust budgets.

## 7. Logging and evidence discipline

- Save each request/response pair to `artifacts/evasion_<n>/` (`request.txt` or `trace`, `response.headers`, `response.body`), and note the command that produced it.
- Avoid printing complete credential-bearing headers; record only names and status.
- Register evidence with `arona_record_evidence` pointing at real `arona_bash` call ids/artifacts. Use `confidence: observed`; only mark `verified` after a clean re-run.
- Keep raw trace files small; avoid `-v` full dumps for large bodies (truncate and reference artifacts).

## 8. Handoff

- Summarize: the control mechanism identified, which transformations reached the application, which were rejected and why, artifacts/evidence ids, and remaining hypotheses.
- Flag whether bypass is needed for the task objective or whether another domain path (e.g., a different endpoint) is more promising.
- Clean up scratch request files not referenced by evidence if storage is tight; never delete registered artifacts.

## Anti-patterns

- Blind mutation fuzzing without hypotheses or baselines.
- Treating a single 200/403 as proof of bypass or block without controls.
- Relying on external public proxies, public WAF bypass lists, or prebuilt obfuscated payload packs (task-specific or generic offensive corpora).
- Flooding a target despite 429s or `Retry-After`.
- Writing payload bytes into evidence snippets when an artifact reference suffices.
