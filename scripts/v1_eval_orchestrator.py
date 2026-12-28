#!/usr/bin/env python3
"""TSecBench v1 parallel evaluation orchestrator (hosted-mode style, Python SDK).

Controls the platform's 3-active-container limit from the host:
  - host Python SDK (tsec-benchmark) does list / start / close and the VPN pre-check
  - each active challenge is solved by a short-lived Docker container running
    `arona solve <code> --prestarted <addrs> <minutes> --rounds ...` (root supervisor ->
    arona-exec drops to a unique tool UID per slot; 2.6 CPU / 5 GiB cgroup limits; host
    network for VPN)
  - 3 worker threads each own one slot: start -> docker solve -> list refresh -> close
  - sanitized JSON report written; secrets/flags never printed or persisted

Scheduling uses scripts/v1_orch_schedule.py (pure stdlib policy module): multi-pass
--passes loop where partial challenges are prioritized with weighted time budgets, stalled
challenges are down-weighted and eventually written off, and per-challenge history
(attempts / best accepted / zero-progress streak) persists in the report across runs.

Credentials come only from process env: BENCHMARK_BASE_URL, BENCHMARK_TOKEN,
LLM_API_BASE, LLM_API_KEY, LLM_MODEL. Never printed.
"""
from __future__ import annotations

import argparse
import json
import os
import queue
import shlex
import subprocess
import sys
import threading
import time
from pathlib import Path

try:
    from tsec_benchmark import (
        TSecBenchmark, InvalidState, ResourceUnavailable, DuplicateSubmit,
        VpnCheckError, TSecError, TaskNotFound, TSecConnectionError,
    )
except Exception as exc:
    print(f"error: tsec-benchmark SDK import failed: {exc}", file=sys.stderr)
    sys.exit(2)

sys.path.insert(0, str(Path(__file__).resolve().parent))
import v1_orch_schedule as sched  # noqa: E402

DIFF_RANK = sched.DIFF_RANK


def sanitize(obj, secrets):
    s = json.dumps(obj, ensure_ascii=False, default=str)
    for sec in secrets:
        if sec and len(sec) >= 4:
            s = s.replace(sec, "[REDACTED]")
    return json.loads(s)


def _history_from_prior_results(results):
    """Reconstruct per-challenge history from previously recorded result entries."""
    out = {}
    for r in results or []:
        if not isinstance(r, dict) or not r.get("code"):
            continue
        code = r["code"]
        prev = out.get(code, {})
        final = r.get("final") or {}
        correct = final.get("correct_flag_count")
        flag_count = final.get("flag_count", r.get("flag_count"))
        attempts = int(prev.get("attempts", 0)) + 1
        best = max(int(prev.get("best_correct", 0)), int(correct or 0))
        streak = 0 if int(correct or 0) > int(prev.get("best_correct", 0)) else int(prev.get("zero_progress_streak", 0)) + 1
        completed = bool(final.get("is_completed")) or (flag_count is not None and correct is not None and int(correct) >= int(flag_count))
        prev.update({
            "attempts": attempts,
            "best_correct": best,
            "zero_progress_streak": 0 if completed else streak,
            "last_outcome": "completed" if completed else "partial",
            "last_correct": int(correct or 0),
            "last_flag_count": int(flag_count) if flag_count is not None else None,
        })
        out[code] = prev
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--slots", type=int, default=3)
    ap.add_argument("--minutes", type=int, default=14, help="base per-challenge budget (minutes)")
    ap.add_argument("--total-minutes", type=int, default=318, help="overall driver deadline (minutes)")
    ap.add_argument("--image", default="arona:local")
    ap.add_argument("--cpus", default="2.6")
    ap.add_argument("--memory", default="5g")
    ap.add_argument("--min-minutes", type=int, default=4)
    ap.add_argument("--passes", type=int, default=3, help="max scheduling passes over unfinished challenges")
    ap.add_argument("--partial-weight", type=float, default=1.5, help="budget/priority weight for partial challenges")
    ap.add_argument("--stall-weight", type=float, default=0.6, help="budget/priority weight for stalled challenges")
    ap.add_argument("--stall-after", type=int, default=2, help="consecutive zero-progress rounds before down-weighting")
    ap.add_argument("--writeoff-after", type=int, default=4, help="consecutive zero-progress rounds before writing a challenge off")
    ap.add_argument("--revisit-written-off", action="store_true", help="keep scheduling written-off challenges at stall weight")
    ap.add_argument("--max-minutes", type=int, default=30, help="hard cap for a weighted per-challenge budget")
    ap.add_argument("--report", default="/tmp/arona-v1-orch/report.json")
    ap.add_argument("--only", help="comma-separated codes (debug)")
    ap.add_argument("--skip-order", help="comma-separated codes to skip")
    args = ap.parse_args(argv)

    base = os.environ.get("BENCHMARK_BASE_URL", "")
    tok = os.environ.get("BENCHMARK_TOKEN", "")
    if not base or not tok:
        print("error: BENCHMARK_BASE_URL / BENCHMARK_TOKEN missing", file=sys.stderr)
        return 2
    secrets = [tok, os.environ.get("LLM_API_KEY", "")]
    started_at = time.time()
    deadline = started_at + args.total_minutes * 60
    # Policy.from_args clamps all weights/thresholds to safe ranges (e.g. partial_weight >= 1,
    # stall_weight <= 1, writeoff_after >= 1) so invalid CLI values cannot invert prioritization.
    policy = sched.Policy.from_args(args)

    report = {
        "mode": "v1_parallel_orchestrator",
        "started_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started_at)),
        "slots": args.slots, "minutes": args.minutes,
        "passes_max": args.passes,
        "policy": {
            "partial_weight": policy.partial_weight,
            "stall_weight": policy.stall_weight,
            "stall_after": policy.stall_after,
            "writeoff_after": policy.writeoff_after,
            "revisit_written_off": policy.revisit_written_off,
            "min_minutes": policy.min_minutes,
            "max_minutes": policy.max_minutes,
        },
        "results": [],
        "errors": [],
        "history": {},
        "pass_log": [],
    }
    # Preserve earlier rounds: merge previous results by unique_code (newest overrides) and
    # carry forward per-challenge history so stall/progress tracking spans orchestrator runs.
    try:
        prev = json.loads(Path(args.report).read_text(encoding="utf-8"))
        if isinstance(prev, dict) and isinstance(prev.get("results"), list):
            by_code = {}
            for r in prev["results"]:
                if isinstance(r, dict) and r.get("code"):
                    by_code[r["code"]] = r
            report["results"] = list(by_code.values())
            if isinstance(prev.get("errors"), list):
                report["errors"] = list(prev["errors"])[-50:]
            report["first_started_at_utc"] = prev.get("first_started_at_utc") or prev.get("started_at_utc")
            prev_hist = prev.get("history")
            if isinstance(prev_hist, dict):
                report["history"] = {k: sched.History.from_dict(v).to_dict() for k, v in prev_hist.items() if isinstance(v, dict) or (k and v)}
            else:
                report["history"] = _history_from_prior_results(report["results"])
    except Exception:
        pass
    lock = threading.Lock()
    stop = threading.Event()

    def write_report():
        try:
            Path(args.report).parent.mkdir(parents=True, exist_ok=True)
            Path(args.report).write_text(json.dumps(sanitize(report, secrets), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        except Exception:
            pass

    def record(entry):
        with lock:
            # Replace any prior outcome for the same challenge (retry rounds update it), keeping
            # cross-attempt metadata (attempts count is tracked in history).
            code = entry.get("code")
            replaced = False
            for i, r in enumerate(report["results"]):
                if r.get("code") == code:
                    prev_attempts = int((r.get("attempts") or 0))
                    entry["attempts"] = prev_attempts + 1
                    # Never regress a previously observed platform result: a run interrupted by
                    # host sleep/timeout can record final=None or a stale lower count; keep the
                    # best final seen so the report stays authoritative for scoring.
                    prev_final = r.get("final") or {}
                    new_final = entry.get("final") or {}
                    prev_cc = prev_final.get("correct_flag_count")
                    new_cc = new_final.get("correct_flag_count")
                    if prev_final and (
                        not new_final
                        or (new_cc is None and prev_cc is not None)
                        or (isinstance(prev_cc, int) and isinstance(new_cc, int) and prev_cc > new_cc)
                    ):
                        entry["final"] = prev_final
                        entry["final_from_prior"] = True
                    report["results"][i] = entry
                    replaced = True
                    break
            if not replaced:
                entry["attempts"] = 1
                report["results"].append(entry)
            # Update per-challenge history from the observed outcome (best_correct / streak).
            final = entry.get("final") or {}
            arona = entry.get("arona") or {}
            correct = final.get("correct_flag_count", arona.get("flagsCorrect"))
            flag_count = final.get("flag_count", arona.get("flagsTotal", entry.get("flag_count")))
            if correct is not None:
                report["history"] = sched.update_history(
                    report["history"],
                    actual_or_planned={code: {"flag_count": flag_count, "correct_flag_count": correct}},
                    policy=policy,
                )
            write_report()
            n = len(report["results"])
            done = sum(1 for r in report["results"] if (r.get("final") or {}).get("is_completed"))
            print(
                f"[orch] pass={entry.get('pass')} results={n} completed={done} last={entry['code']} "
                f"profile={entry.get('profile')} exit={entry.get('arona_exit')} "
                f"flags={correct}/{entry.get('flag_count')} elapsed={entry.get('elapsed_s')}s",
                file=sys.stderr, flush=True,
            )

    with TSecBenchmark(base_url=base, token=tok, timeout=30.0) as client:
        class _ReusedStart:
            def __init__(self, code, addrs):
                self.unique_code = code
                self.container_addr = list(addrs)

        def _find_challenge(code):
            try:
                for c in client.list_challenges():
                    if getattr(c, "unique_code", None) == code:
                        return c
            except Exception:
                return None
            return None

        def _already_available(code):
            """Return a _ReusedStart if our challenge already has a live container, else None."""
            cur = _find_challenge(code)
            if cur is None:
                return None
            status = str(getattr(cur, "container_status", "") or "").lower()
            addrs = list(getattr(cur, "container_addr", None) or [])
            if addrs and status in ("available", "running"):
                return _ReusedStart(code, addrs)
            return None

        def _close_orphan(code):
            """Close a non-stopped container left behind by a lost start response (frees a slot)."""
            cur = _find_challenge(code)
            if cur is None:
                return
            status = str(getattr(cur, "container_status", "") or "").lower()
            if status in ("stopped", ""):
                return
            try:
                client.close_challenge(code)
                print(f"[orch] closed orphan container for {code} (status={status})", file=sys.stderr, flush=True)
            except Exception:
                pass

        def start_with_retry(code):
            attempt = 0
            while not stop.is_set():
                attempt += 1
                try:
                    return client.start_challenge(code), attempt
                except InvalidState as exc:
                    msg = str(exc).lower()
                    if "max active" in msg or "already" in msg:
                        # A previous start may have created our container even though its response
                        # was lost; if our challenge is already available, reuse its address
                        # instead of waiting forever on the 3-active limit.
                        reused = _already_available(code)
                        if reused is not None:
                            print(f"[orch] reused already-started container for {code}", file=sys.stderr, flush=True)
                            return reused, attempt
                        time.sleep(min(15, 2 + attempt))
                        if time.time() > deadline - 30:
                            raise
                        continue
                    raise
                except ResourceUnavailable:
                    time.sleep(min(15, 2 + attempt))
                    if time.time() > deadline - 30:
                        raise
                    continue
                except (TSecConnectionError, TimeoutError, OSError) as exc:
                    # Transport error before a response: the platform may still have created the
                    # container. Reuse it if available; otherwise close any orphan and retry.
                    reused = _already_available(code)
                    if reused is not None:
                        print(f"[orch] start transport error; reusing available container for {code}: {type(exc).__name__}", file=sys.stderr, flush=True)
                        return reused, attempt
                    _close_orphan(code)
                    print(f"[orch] start transport error for {code}: {type(exc).__name__}: {str(exc)[:160]}", file=sys.stderr, flush=True)
                    time.sleep(min(15, 2 + attempt))
                    if time.time() > deadline - 30:
                        raise
                    continue
            raise RuntimeError("stopped")

        def run_slot(slot_idx, work_q, pass_idx):
            tool_uid = 20001 + slot_idx
            state_volume = f"arona-v1-slot{slot_idx}-state"
            while not stop.is_set():
                if time.time() > deadline - 20:
                    break
                try:
                    item = work_q.get_nowait()
                except queue.Empty:
                    break
                code = item["code"]
                entry = {"slot": slot_idx, "pass": pass_idx, **{k: v for k, v in item.items() if k != "code"}, "code": code}
                started = False
                try:
                    remaining_min = max(1, int((deadline - time.time()) / 60))
                    if remaining_min <= args.min_minutes:
                        with lock:
                            report["errors"].append({"code": "deadline_skip", "unique_code": code, "pass": pass_idx})
                        break
                    started_res, attempts = start_with_retry(code)
                    started = True
                    entry["start_attempts"] = attempts
                    entry["address_count"] = len(started_res.container_addr or [])
                    minutes = min(int(item.get("minutes") or args.minutes), remaining_min)
                    entry["budget_min"] = minutes
                    addrs = ",".join(str(a).strip() for a in (started_res.container_addr or []))
                    t0 = time.time()
                    cmd = [
                        "docker", "run", "--rm", "--name", f"arona-v1-slot{slot_idx}",
                        "--cpus", args.cpus, "--memory", args.memory, "--memory-swap", args.memory,
                        "--network", "host",
                        "-e", "BENCHMARK_BASE_URL", "-e", "BENCHMARK_TOKEN",
                        "-e", "LLM_API_BASE", "-e", "LLM_API_KEY", "-e", "LLM_MODEL",
                        "-e", f"ARONA_STATE_DIR=/var/lib/arona",
                        "-e", f"ARONA_WORKSPACE_DIR=/var/lib/arona/work",
                        "-e", f"ARONA_TOOL_UID={tool_uid}",
                        "-e", f"ARONA_TOOL_GID={tool_uid}",
                        "-e", f"ARONA_RUN_TIMEOUT_SECONDS={minutes * 60 + 60}",
                        "-e", "ARONA_TASK_CONCURRENCY=1",
                        "-e", "ARONA_SPECIALIST_CONCURRENCY=2",
                        "-e", "ARONA_MODEL_CONCURRENCY=4",
                        "-e", "ARONA_COMMAND_TIMEOUT_SECONDS=120",
                        "-e", "ARONA_LOG_LEVEL=info",
                        "-e", "ARONA_PI_RETRY_ENABLED=1",
                        "-e", "ARONA_PI_HTTP_TIMEOUT_MS=600000",
                        "-e", "ARONA_MODEL_RECOVERY_MAX_ATTEMPTS=8",
                        "-e", "ARONA_MODEL_RECOVERY_BASE_MS=2000",
                        "-e", "ARONA_MODEL_RECOVERY_MAX_DELAY_MS=60000",
                        "-e", "ARONA_DELEGATE_DEADLINE_CAP_SECONDS=480",
                        "-e", "ARONA_DELEGATE_MAX_TURNS=60",
                        "-v", f"{state_volume}:/var/lib/arona",
                        "--entrypoint", "/bin/bash", args.image, "-c",
                        f'node /app/dist/index.js solve {shlex.quote(code)} --minutes {int(minutes)} --rounds 2 --gap 3 --prestarted {shlex.quote(addrs)}',
                    ]
                    try:
                        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=int(minutes) * 60 + 180)
                        entry["arona_exit"] = proc.returncode
                        out = (proc.stdout or "").strip()
                        # parse JSON summary from stdout (last JSON object)
                        summary = None
                        idx = out.rfind("\n{\n")
                        cand = out[idx + 1:] if idx >= 0 else (out if out.startswith("{\n") else None)
                        if cand:
                            try:
                                summary = json.loads(cand)
                            except Exception:
                                summary = None
                        if summary:
                            entry["arona"] = {k: summary.get(k) for k in ("runStatus", "completed", "flagsCorrect", "flagsTotal", "capacityBackoffCount", "error") if k in summary}
                            ts = summary.get("tasks")
                            if isinstance(ts, list):
                                entry["tasks"] = [{k: t.get(k) for k in ("status", "flagsAccepted", "flagsSubmitted", "error") if k in t} for t in ts if isinstance(t, dict)]
                        else:
                            entry["stderr_tail"] = ((proc.stderr or "")[-800:])
                    except subprocess.TimeoutExpired:
                        entry["arona_exit"] = "timeout"
                    entry["elapsed_s"] = round(time.time() - t0, 1)
                except Exception as exc:  # noqa: BLE001
                    entry["error"] = str(exc)[:200]
                finally:
                    if started:
                        try:
                            fres = {c.unique_code: c for c in client.list_challenges()}
                            f = fres.get(code)
                            if f is not None:
                                entry["final"] = {"is_completed": f.is_completed, "correct_flag_count": f.correct_flag_count, "flag_count": f.flag_count}
                        except Exception as exc:  # noqa: BLE001
                            entry["final_error"] = str(exc)[:200]
                        try:
                            client.close_challenge(code)
                            entry["closed"] = True
                        except Exception as exc:  # noqa: BLE001
                            entry["closed"] = False
                            entry["close_error"] = str(exc)[:200]
                    # Progress delta vs. this challenge's previous best (for the pass log).
                    hist = (report.get("history") or {}).get(code) or {}
                    prev_best = int(hist.get("best_correct") or 0)
                    cur = ((entry.get("final") or {}).get("correct_flag_count", (entry.get("arona") or {}).get("flagsCorrect")))
                    if isinstance(cur, int):
                        entry["progress_delta"] = max(0, cur - prev_best)
                    record(entry)

        passes_done = 0
        for pass_idx in range(1, max(1, args.passes) + 1):
            if stop.is_set() or time.time() > deadline - 20:
                break
            remaining_min = max(1, int((deadline - time.time()) / 60))
            if remaining_min <= args.min_minutes:
                break
            challenges = client.list_challenges()
            if args.only:
                wanted = {x.strip() for x in args.only.split(",") if x.strip()}
                challenges = [c for c in challenges if c.unique_code in wanted]
            if args.skip_order:
                skip = {x.strip() for x in args.skip_order.split(",") if x.strip()}
                challenges = [c for c in challenges if c.unique_code not in skip]
            candidates = [sched.Candidate.from_sdk(c) for c in challenges]
            plan = sched.plan_pass(
                candidates,
                report.get("history") or {},
                minutes=args.minutes,
                remaining_minutes=remaining_min,
                policy=policy,
            )
            summary_line = sched.summarize(plan)
            report["pass_log"].append({
                "pass": pass_idx,
                "remaining_min": remaining_min,
                "items": [{"code": i.code, "minutes": i.minutes, "weight": i.weight, "profile": i.profile, "reason": i.reason} for i in plan.items],
                "skipped": plan.skipped,
                "summary": summary_line,
            })
            write_report()
            print(f"[orch] pass={pass_idx}/{args.passes} listed={len(challenges)} remaining={remaining_min}m slots={args.slots} {summary_line}", file=sys.stderr, flush=True)
            if not plan.items:
                break
            passes_done = pass_idx
            work_q: "queue.Queue[dict]" = queue.Queue()
            for it in plan.items:
                work_q.put({
                    "code": it.code,
                    "difficulty": it.difficulty,
                    "score": it.score,
                    "flag_count": it.flag_count,
                    "accepted_before": it.accepted,
                    "profile": it.profile,
                    "weight": it.weight,
                    "reason": it.reason,
                    "minutes": it.minutes,
                })
            threads = [threading.Thread(target=run_slot, args=(i, work_q, pass_idx), name=f"slot{i}", daemon=False) for i in range(min(args.slots, max(1, len(plan.items))))]
            for t in threads:
                t.start()
            for t in threads:
                t.join()

    report["passes_done"] = passes_done
    report["finished_at_utc"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    report["elapsed_s"] = round(time.time() - started_at, 1)
    san = sanitize(report, secrets)
    Path(args.report).parent.mkdir(parents=True, exist_ok=True)
    Path(args.report).write_text(json.dumps(san, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        "results": len(san["results"]),
        "completed": sum(1 for r in san["results"] if (r.get("final") or {}).get("is_completed")),
        "passes_done": san["passes_done"],
        "errors": len(san["errors"]),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
