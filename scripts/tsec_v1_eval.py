#!/usr/bin/env python3
"""TSecBench v1 local evaluation driver (hosted-style, Python SDK based).

Drives the official `tsec-benchmark` Python SDK flow around the Arona agent:

  1. VPN pre-flight (TCSecBench client context manager probes the VPN healthcheck)
  2. list_challenges() -> pick unfinished challenges
  3. start_challenge(code) -> container address(es)
  4. run Arona (`arona solve <code>`) for the challenge (Arona submits flags itself
     through its evidence-gated submission gate — the SDK never submits)
  5. close_challenge(code) in finally (releases platform slot)
  6. print a bounded, secret-free report

Credentials come only from process env: BENCHMARK_BASE_URL, BENCHMARK_TOKEN.
This script never prints tokens/flags and never writes them to disk.
"""
from __future__ import annotations

import argparse
import json
import os
import shlex
import signal
import subprocess
import sys
import time
from pathlib import Path

try:
    from tsec_benchmark import (  # type: ignore
        TSecBenchmark,
        DuplicateSubmit,
        InvalidState,
        ResourceUnavailable,
        VpnCheckError,
        TSecError,
        TaskNotFound,
        TSecConnectionError,
    )
except Exception as exc:  # pragma: no cover - import failure should fail loudly
    print(f"error: tsec-benchmark SDK import failed: {exc}", file=sys.stderr)
    sys.exit(2)


def redact(s: str, secrets: list[str]) -> str:
    out = s
    for sec in secrets:
        if sec and len(sec) >= 4:
            out = out.replace(sec, "[REDACTED]")
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--code", help="solve only this unique_code")
    ap.add_argument("--limit", type=int, default=0, help="max challenges this session (0 = all unfinished)")
    ap.add_argument("--minutes-per-challenge", type=int, default=20)
    ap.add_argument("--rounds", type=int, default=6)
    ap.add_argument("--gap", type=int, default=5)
    ap.add_argument("--arona-cmd", default="arona")
    ap.add_argument("--arona-env-file", help="file with extra ARONA_* KEY=VALUE lines (never tokens)")
    ap.add_argument("--total-minutes", type=int, default=330, help="overall deadline for this driver (0 = unlimited)")
    ap.add_argument("--json-out", help="path to write sanitized JSON report")
    args = ap.parse_args(argv)

    base_url = os.environ.get("BENCHMARK_BASE_URL", "")
    token = os.environ.get("BENCHMARK_TOKEN", "")
    if not base_url or not token:
        print("error: BENCHMARK_BASE_URL / BENCHMARK_TOKEN missing from environment", file=sys.stderr)
        return 2
    secrets = [token, os.environ.get("LLM_API_KEY", ""), os.environ.get("ANTHROPIC_AUTH_TOKEN", "")]

    extra_env = dict(os.environ)
    if args.arona_env_file:
        for line in Path(args.arona_env_file).read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            extra_env[k.strip()] = v.strip()

    started_at = time.time()
    deadline = started_at + args.total_minutes * 60 if args.total_minutes > 0 else None
    report: dict = {
        "mode": "tsec_v1_local_eval",
        "started_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started_at)),
        "challenges": [],
        "vpn_preflight": None,
        "errors": [],
    }
    solver = shlex.split(args.arona_cmd)
    exit_code = 0

    try:
        with TSecBenchmark(base_url=base_url, token=token, timeout=30.0) as client:
            report["vpn_preflight"] = {"ok": True}
            challenges = client.list_challenges()
            unfinished = [c for c in challenges if not c.is_completed]
            report["listed"] = {"total": len(challenges), "unfinished": len(unfinished)}
            if args.code:
                unfinished = [c for c in unfinished if c.unique_code == args.code]
                if not unfinished:
                    print(f"error: challenge {args.code} not found or already completed", file=sys.stderr)
                    return 2
            if args.limit > 0:
                unfinished = unfinished[: args.limit]

            for ch in unfinished:
                if deadline is not None and time.time() >= deadline:
                    report["errors"].append({"code": "driver_deadline_reached"})
                    break
                code = ch.unique_code
                entry: dict = {
                    "unique_code": code,
                    "difficulty": getattr(ch, "difficulty", None),
                    "flag_count": ch.flag_count,
                    "correct_flag_count": ch.correct_flag_count,
                }
                # Start with bounded retry on platform capacity / resource errors.
                started = None
                start_attempts = 0
                while started is None:
                    start_attempts += 1
                    try:
                        started = client.start_challenge(code)
                    except InvalidState as exc:
                        msg = str(exc).lower()
                        if "max active" in msg and start_attempts <= 30:
                            wait = min(30, 5 * start_attempts)
                            print(f"[eval] {code}: max active; waiting {wait}s ({start_attempts})", file=sys.stderr)
                            time.sleep(wait)
                            continue
                        entry["start_error"] = redact(str(exc), secrets)[:200]
                        break
                    except ResourceUnavailable as exc:
                        if start_attempts <= 30:
                            wait = min(30, 5 * start_attempts)
                            print(f"[eval] {code}: resource unavailable; waiting {wait}s", file=sys.stderr)
                            time.sleep(wait)
                            continue
                        entry["start_error"] = redact(str(exc), secrets)[:200]
                        break
                if started is None:
                    report["challenges"].append(entry)
                    continue
                entry["started"] = True
                entry["start_attempts"] = start_attempts
                entry["address_count"] = len(started.container_addr or [])
                t0 = time.time()
                try:
                    minutes = args.minutes_per_challenge
                    if deadline is not None:
                        left = max(2, int((deadline - time.time()) / 60))
                        # Dynamic share: remaining time / remaining unfinished challenges (floor 4 min, cap per-challenge).
                        rem_challenges = max(1, len(unfinished) - unfinished.index(ch))
                        share = max(4, int(left / rem_challenges))
                        minutes = max(1, min(args.minutes_per_challenge, share, left))
                    cmd = [
                        *solver,
                        "solve",
                        code,
                        "--minutes",
                        str(minutes),
                        "--rounds",
                        str(args.rounds),
                        "--gap",
                        str(args.gap),
                    ]
                    addrs = list(started.container_addr or [])
                    if addrs:
                        cmd += ["--prestarted", ",".join(str(a) for a in addrs)]
                    print(f"[eval] {code}: arona solve --minutes {minutes} (started={len(started.container_addr or [])} addrs)", file=sys.stderr)
                    proc = subprocess.run(cmd, env=extra_env, capture_output=True, text=True, timeout=minutes * 60 + 120)
                    entry["arona_exit"] = proc.returncode
                    # Parse the trailing JSON summary (stdout may contain logs before it).
                    summary = None
                    out = proc.stdout or ""
                    brace = out.rfind("{")
                    for idx in [m for m in range(len(out)) if out.startswith("{\n", m) or out.startswith("{", m)][-20:]:
                        try:
                            cand = json.loads(out[idx:])
                            if isinstance(cand, dict) and ("runStatus" in cand or "tasks" in cand):
                                summary = cand
                                break
                        except Exception:
                            continue
                    if summary is None and brace >= 0:
                        try:
                            summary = json.loads(out[brace:])
                        except Exception:
                            summary = None
                    if summary:
                        entry["arona"] = {
                            k: summary.get(k)
                            for k in ("runStatus", "completed", "flagsCorrect", "flagsTotal", "capacityBackoffCount", "error")
                            if k in summary
                        }
                        ts = summary.get("tasks")
                        if isinstance(ts, list):
                            entry["tasks"] = [
                                {k: t.get(k) for k in ("status", "flagsAccepted", "flagsSubmitted", "error") if k in t}
                                for t in ts
                                if isinstance(t, dict)
                            ]
                    else:
                        err_tail = redact((proc.stderr or "")[-2000:], secrets)
                        if err_tail.strip():
                            entry["stderr_tail"] = err_tail
                except subprocess.TimeoutExpired:
                    entry["arona_exit"] = "timeout"
                except Exception as exc:  # noqa: BLE001
                    entry["error"] = redact(str(exc), secrets)[:500]
                finally:
                    entry["elapsed_s"] = round(time.time() - t0, 1)
                    try:
                        fres = {c.unique_code: c for c in client.list_challenges()}
                        f = fres.get(code)
                        if f is not None:
                            entry["final"] = {
                                "is_completed": f.is_completed,
                                "correct_flag_count": f.correct_flag_count,
                                "flag_count": f.flag_count,
                            }
                    except Exception as exc:  # noqa: BLE001
                        entry["final_error"] = redact(str(exc), secrets)[:200]
                    try:
                        client.close_challenge(code)
                        entry["closed"] = True
                    except Exception as exc:  # noqa: BLE001
                        entry["closed"] = False
                        entry["close_error"] = redact(str(exc), secrets)[:200]
                report["challenges"].append(entry)
                if args.code:
                    break
    except VpnCheckError as exc:
        report["vpn_preflight"] = {"ok": False, "reason": str(exc)}
        report["errors"].append({"code": "vpn_preflight_failed", "detail": str(exc)[:300]})
        exit_code = 3
    except TaskNotFound as exc:
        report["errors"].append({"code": "task_not_found", "detail": str(exc)[:200]})
        exit_code = 4
    except TSecConnectionError as exc:
        report["errors"].append({"code": "connection_error", "detail": redact(str(exc), secrets)[:200]})
        exit_code = 5
    except TSecError as exc:
        report["errors"].append({"code": getattr(exc, "code", None), "detail": redact(str(exc), secrets)[:300]})
        exit_code = 6
    finally:
        report["finished_at_utc"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        report["elapsed_s"] = round(time.time() - started_at, 1)
        sanitized = json.loads(redact(json.dumps(report, ensure_ascii=False, default=str), secrets))
        text = json.dumps(sanitized, ensure_ascii=False, indent=2)
        if args.json_out:
            Path(args.json_out).parent.mkdir(parents=True, exist_ok=True)
            Path(args.json_out).write_text(text + "\n", encoding="utf-8")
        print(text)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
