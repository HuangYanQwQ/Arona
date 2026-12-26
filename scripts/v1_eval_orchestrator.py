#!/usr/bin/env python3
"""TSecBench v1 parallel evaluation orchestrator (hosted-mode style, Python SDK).

Controls the platform's 3-active-container limit from the host:
  - host Python SDK (tsec-benchmark) does list / start / close and the VPN pre-check
  - each active challenge is solved by a short-lived Docker container running
    `arona solve <code> --prestarted <addrs>` (root supervisor -> arona-exec drops to a
    unique tool UID per slot; 2.6 CPU / 5 GiB cgroup limits; host network for VPN)
  - 3 worker threads each own one slot: start -> docker solve -> list refresh -> close
  - sanitized JSON report written; secrets/flags never printed or persisted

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

DIFF_RANK = {"easy": 0, "medium": 1, "hard": 2}


def sanitize(obj, secrets):
    s = json.dumps(obj, ensure_ascii=False, default=str)
    for sec in secrets:
        if sec and len(sec) >= 4:
            s = s.replace(sec, "[REDACTED]")
    return json.loads(s)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--slots", type=int, default=3)
    ap.add_argument("--minutes", type=int, default=14, help="per-challenge budget (minutes)")
    ap.add_argument("--total-minutes", type=int, default=318, help="overall driver deadline (minutes)")
    ap.add_argument("--image", default="arona:local")
    ap.add_argument("--cpus", default="2.6")
    ap.add_argument("--memory", default="5g")
    ap.add_argument("--min-minutes", type=int, default=4)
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

    report = {
        "mode": "v1_parallel_orchestrator",
        "started_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started_at)),
        "slots": args.slots, "minutes": args.minutes,
        "results": [],
        "errors": [],
    }
    # Preserve earlier rounds: merge previous results by unique_code (newest overrides).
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
    except Exception:
        pass
    lock = threading.Lock()
    work_q: "queue.Queue[dict]" = queue.Queue()
    stop = threading.Event()

    with TSecBenchmark(base_url=base, token=tok, timeout=30.0) as client:
        challenges = client.list_challenges()
        todo = [c for c in challenges if not c.is_completed]
        if args.only:
            wanted = [x.strip() for x in args.only.split(",") if x.strip()]
            todo = [c for c in todo if c.unique_code in wanted]
        if args.skip_order:
            skip = {x.strip() for x in args.skip_order.split(",")}
            todo = [c for c in todo if c.unique_code not in skip]
        todo.sort(key=lambda c: (DIFF_RANK.get(getattr(c, "difficulty", ""), 9), getattr(c, "total_score", 0), c.unique_code))
        for c in todo:
            work_q.put({"code": c.unique_code, "difficulty": getattr(c, "difficulty", ""), "score": getattr(c, "total_score", 0), "flags": c.flag_count})
        print(f"[orch] listed={len(challenges)} todo={len(todo)} slots={args.slots} per={args.minutes}m total={args.total_minutes}m", file=sys.stderr, flush=True)

        def record(entry):
            with lock:
                # Replace any prior outcome for the same challenge (retry rounds update it).
                code = entry.get("code")
                replaced = False
                for i, r in enumerate(report["results"]):
                    if r.get("code") == code:
                        report["results"][i] = entry
                        replaced = True
                        break
                if not replaced:
                    report["results"].append(entry)
                try:
                    Path(args.report).parent.mkdir(parents=True, exist_ok=True)
                    Path(args.report).write_text(json.dumps(sanitize(report, secrets), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                except Exception:
                    pass
                n = len(report["results"])
                done = sum(1 for r in report["results"] if (r.get("final") or {}).get("is_completed"))
                print(f"[orch] results={n} completed={done} last={entry['code']} exit={entry.get('arona_exit')} flags={((entry.get('final') or {}).get('correct_flag_count'))}/{entry.get('flag_count')} elapsed={entry.get('elapsed_s')}s", file=sys.stderr, flush=True)

        def start_with_retry(code):
            attempt = 0
            while not stop.is_set():
                attempt += 1
                try:
                    return client.start_challenge(code), attempt
                except InvalidState as exc:
                    msg = str(exc).lower()
                    if "max active" in msg or "already" in msg:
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
            raise RuntimeError("stopped")

        def run_slot(slot_idx):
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
                entry = {"slot": slot_idx, **item}
                started = False
                try:
                    remaining_min = max(1, int((deadline - time.time()) / 60))
                    if remaining_min <= args.min_minutes:
                        with lock:
                            report["errors"].append({"code": "deadline_skip", "unique_code": code})
                        break
                    started_res, attempts = start_with_retry(code)
                    started = True
                    entry["start_attempts"] = attempts
                    entry["address_count"] = len(started_res.container_addr or [])
                    minutes = min(args.minutes, remaining_min)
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
                        "-v", f"{state_volume}:/var/lib/arona",
                        "--entrypoint", "/bin/bash", args.image, "-c",
                        f'node /app/dist/index.js solve {shlex.quote(code)} --minutes {int(minutes)} --rounds 2 --gap 3 --prestarted {shlex.quote(addrs)}',
                    ]
                    entry["budget_min"] = int(minutes)
                    try:
                        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=int(minutes) * 60 + 180)
                        entry["arona_exit"] = proc.returncode
                        out = (proc.stdout or "").strip()
                        # parse JSON summary from stdout (last JSON object)
                        summary = None
                        idx = out.rfind("\n{\n")
                        cand = out[idx+1:] if idx >= 0 else (out if out.startswith("{\n") else None)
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
                    record(entry)

        threads = [threading.Thread(target=run_slot, args=(i,), name=f"slot{i}", daemon=False) for i in range(args.slots)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
    report["finished_at_utc"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    report["elapsed_s"] = round(time.time() - started_at, 1)
    san = sanitize(report, secrets)
    Path(args.report).parent.mkdir(parents=True, exist_ok=True)
    Path(args.report).write_text(json.dumps(san, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"results": len(san["results"]), "completed": sum(1 for r in san["results"] if (r.get("final") or {}).get("is_completed")), "errors": san["errors"]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
