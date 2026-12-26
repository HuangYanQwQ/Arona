#!/usr/bin/env python3
"""TSecBench v1 orchestrator scheduling policy (pure stdlib; no SDK/network dependencies).

Decides, for one pass of the parallel orchestrator, which unfinished challenges to run,
in what order, and with what per-challenge time budget, based on:

  - current platform state: is_completed, flag_count (total), correct_flag_count (accepted)
  - prior history per challenge: attempts, best_correct, zero_progress_streak, last_outcome

Rules (generic; nothing benchmark- or task-specific):
  - completed challenges are skipped;
  - a *partial* challenge (0 < correct < flag_count) is prioritized and weighted UP
    (--partial-weight, default 1.5) because remaining flags are usually cheaper to recover;
  - a fresh challenge (no attempts yet) runs at 1.0x;
  - a challenge that made no progress (correct <= best_correct) for --stall-after
    consecutive rounds is down-weighted (--stall-weight, default 0.6) and sorted later;
  - after --writeoff-after consecutive zero-progress rounds a challenge is written off
    (skipped by default; pass --revisit-written-off to include it at the stall weight);
  - per-challenge minutes are clamped to [min_minutes, remaining_minutes];
  - the budget is scaled by the item weight relative to the reference minutes
    (--minutes), never exceeding remaining_minutes; when the weight is above 1.0 but
    time is scarce, the extra time is only granted while remaining slack allows it.

This module is imported by v1_eval_orchestrator.py and unit-tested from vitest via a
small Python driver (tests/scripts/v1_orch_schedule.test.ts).
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Mapping, Sequence

DIFF_RANK = {"easy": 0, "medium": 1, "hard": 2}
DEFAULT_PARTIAL_WEIGHT = 1.5
DEFAULT_STALL_WEIGHT = 0.6
DEFAULT_STALL_AFTER = 2
DEFAULT_WRITE_OFF_AFTER = 4


def _int_or(v: Any, default: int = 0) -> int:
    try:
        if isinstance(v, bool):
            return int(v)
        if isinstance(v, (int, float)) and math.isfinite(v):
            return int(v)
        if isinstance(v, str) and v.strip().lstrip("-").isdigit():
            return int(v.strip())
    except Exception:
        pass
    return default


def _float_or(v: Any, default: float) -> float:
    try:
        if isinstance(v, (int, float)) and math.isfinite(v):
            return float(v)
        if isinstance(v, str):
            return float(v.strip())
    except Exception:
        pass
    return default


@dataclass
class History:
    """Per-challenge history accumulated across orchestrator rounds and runs."""

    attempts: int = 0
    best_correct: int = 0
    zero_progress_streak: int = 0
    last_outcome: str = ""
    last_correct: int = 0
    last_flag_count: int | None = None
    total_minutes: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "attempts": self.attempts,
            "best_correct": self.best_correct,
            "zero_progress_streak": self.zero_progress_streak,
            "last_outcome": self.last_outcome,
            "last_correct": self.last_correct,
            "last_flag_count": self.last_flag_count,
            "total_minutes": round(self.total_minutes, 2),
        }

    @classmethod
    def from_dict(cls, raw: Any) -> "History":
        if not isinstance(raw, Mapping):
            return cls()
        return cls(
            attempts=max(0, _int_or(raw.get("attempts"), 0)),
            best_correct=max(0, _int_or(raw.get("best_correct"), 0)),
            zero_progress_streak=max(0, _int_or(raw.get("zero_progress_streak"), 0)),
            last_outcome=str(raw.get("last_outcome") or "")[:40],
            last_correct=max(0, _int_or(raw.get("last_correct"), 0)),
            last_flag_count=(_int_or(raw.get("last_flag_count"), 0) or None),
            total_minutes=max(0.0, _float_or(raw.get("total_minutes"), 0.0)),
        )


@dataclass
class Policy:
    partial_weight: float = DEFAULT_PARTIAL_WEIGHT
    stall_weight: float = DEFAULT_STALL_WEIGHT
    stall_after: int = DEFAULT_STALL_AFTER
    writeoff_after: int = DEFAULT_WRITE_OFF_AFTER
    revisit_written_off: bool = False
    min_minutes: int = 4
    max_minutes: int = 30

    @classmethod
    def from_args(cls, args: Any) -> "Policy":
        min_minutes = max(1, _int_or(getattr(args, "min_minutes", 4), 4))
        max_minutes = max(min_minutes, _int_or(getattr(args, "max_minutes", 30), 30))
        stall_after = max(1, _int_or(getattr(args, "stall_after", DEFAULT_STALL_AFTER), DEFAULT_STALL_AFTER))
        writeoff_after = max(1, _int_or(getattr(args, "writeoff_after", DEFAULT_WRITE_OFF_AFTER), DEFAULT_WRITE_OFF_AFTER))
        return cls(
            partial_weight=max(1.0, min(3.0, _float_or(getattr(args, "partial_weight", DEFAULT_PARTIAL_WEIGHT), DEFAULT_PARTIAL_WEIGHT))),
            stall_weight=max(0.2, min(1.0, _float_or(getattr(args, "stall_weight", DEFAULT_STALL_WEIGHT), DEFAULT_STALL_WEIGHT))),
            stall_after=stall_after,
            writeoff_after=writeoff_after,
            revisit_written_off=bool(getattr(args, "revisit_written_off", False)),
            min_minutes=min_minutes,
            max_minutes=max_minutes,
        )


@dataclass
class Candidate:
    code: str
    difficulty: str = ""
    score: float = 0.0
    flag_count: int | None = None
    correct: int | None = None
    is_completed: bool = False

    @classmethod
    def from_sdk(cls, c: Any) -> "Candidate":
        """Build from a tsec-benchmark challenge object (attributes) or a dict."""
        def get(name: str, alt: str | None = None) -> Any:
            if isinstance(c, Mapping):
                return c.get(name, c.get(alt) if alt else None)
            if alt and hasattr(c, alt) and not hasattr(c, name):
                return getattr(c, alt)
            return getattr(c, name, None)

        flag_count_raw = get("flag_count", "total_flag_count")
        correct_raw = get("correct_flag_count", "correct_flags")
        fc = _int_or(flag_count_raw, -1)
        cc = _int_or(correct_raw, -1)
        return cls(
            code=str(get("unique_code", "uniqueCode") or ""),
            difficulty=str(get("difficulty") or ""),
            score=_float_or(get("total_score", "score"), 0.0),
            flag_count=fc if fc >= 0 else None,
            correct=cc if cc >= 0 else None,
            is_completed=bool(get("is_completed", "isCompleted") or False),
        )

    def flags_total(self) -> int | None:
        return self.flag_count if self.flag_count and self.flag_count > 0 else None

    def accepted(self) -> int:
        return max(0, self.correct or 0)

    def remaining(self) -> int | None:
        total = self.flags_total()
        if total is None:
            return None
        return max(0, total - self.accepted())

    def is_partial(self) -> bool:
        total = self.flags_total()
        if self.is_completed or total is None:
            return False
        return 0 < self.accepted() < total

    def is_done(self) -> bool:
        total = self.flags_total()
        if self.is_completed:
            return True
        if total is not None and self.accepted() >= total:
            return True
        return False


@dataclass
class PlannedItem:
    code: str
    difficulty: str
    score: float
    flag_count: int | None
    accepted: int
    remaining: int | None
    minutes: int
    weight: float
    priority: float
    reason: str
    attempts: int
    zero_progress_streak: int
    profile: str  # fresh | partial | retry | stalled | writeoff-ignored


@dataclass
class ScheduleResult:
    items: list[PlannedItem] = field(default_factory=list)
    skipped: list[dict[str, Any]] = field(default_factory=list)


def _profile_for(cand: Candidate, hist: History, policy: Policy) -> tuple[str, float, str]:
    """Return (profile, weight, reason) for one unfinished challenge.

    Order matters: stalled/write-off applies to ANY unfinished challenge that has made no
    progress for enough consecutive rounds — including partial ones (a partial challenge stuck
    at 2/4 for many rounds must stop consuming a 1.5x budget forever). Partial challenges that
    made recent progress stay prioritized with the partial weight.
    """
    if hist.attempts > 0 and hist.zero_progress_streak >= policy.writeoff_after:
        return "stalled", policy.stall_weight, f"write-off candidate (0 progress x{hist.zero_progress_streak})"
    if hist.attempts > 0 and hist.zero_progress_streak >= max(1, policy.stall_after):
        base = "partial" if cand.is_partial() else "retry"
        suffix = f" ({base})" if base == "partial" else ""
        return "stalled", policy.stall_weight, f"no progress x{hist.zero_progress_streak}{suffix}"
    if cand.is_partial():
        return "partial", policy.partial_weight, f"partial {cand.accepted()}/{cand.flags_total()}"
    if hist.attempts <= 0:
        return "fresh", 1.0, "first attempt"
    # A retry whose last round made progress: full budget.
    return "retry", 1.0, f"retry attempt {hist.attempts + 1}"


def plan_pass(
    candidates: Sequence[Candidate],
    history: Mapping[str, Mapping[str, Any] | History] | None,
    *,
    minutes: int = 14,
    remaining_minutes: int = 600,
    policy: Policy | None = None,
) -> ScheduleResult:
    """Plan one orchestrator pass.

    Returns items sorted by priority (highest first) plus the list of skipped challenges with
    a reason. Each item's `minutes` is clamped to [policy.min_minutes, remaining_minutes] and
    capped by policy.max_minutes; a partial item gets its weighted extra only when enough
    time remains before the driver deadline.
    """
    pol = policy or Policy()
    hist_map: dict[str, History] = {}
    for code, raw in (history or {}).items():
        hist_map[code] = raw if isinstance(raw, History) else History.from_dict(raw)

    result = ScheduleResult()
    for cand in candidates:
        if not cand.code:
            continue
        if cand.is_done():
            result.skipped.append({"code": cand.code, "reason": "completed"})
            continue
        hist = hist_map.get(cand.code, History())
        profile, weight, reason = _profile_for(cand, hist, pol)
        if profile == "stalled" and hist.zero_progress_streak >= pol.writeoff_after and not pol.revisit_written_off:
            result.skipped.append({"code": cand.code, "reason": f"written off after {hist.zero_progress_streak} zero-progress rounds"})
            continue
        base = float(minutes)
        if profile == "partial":
            # Weighted extra budget for partials: grant the extra only when the driver has slack.
            extra = base * (weight - 1.0)
            if remaining_minutes < base + extra + pol.min_minutes:
                weight_eff = 1.0
                reason += " (no slack for extra budget)"
            else:
                weight_eff = weight
            target = base * weight_eff
        else:
            target = base * weight
        mins = int(round(target))
        mins = max(pol.min_minutes, min(pol.max_minutes, mins))
        mins = min(mins, max(1, remaining_minutes))
        total = cand.flags_total()
        remaining = cand.remaining()
        # Priority: partial first (by remaining flags asc, i.e. closest to completion first),
        # then retries with recent progress, then fresh by difficulty/score, stalled last.
        tier = {"partial": 3, "retry": 2, "fresh": 1, "stalled": 0}.get(profile, 0)
        diff_rank = DIFF_RANK.get(cand.difficulty.lower(), 9)
        rem_key = remaining if remaining is not None else (total if total is not None else 99)
        priority = tier * 1_000_000.0 + weight * 10_000.0 + (100 - min(99, rem_key)) * 100.0 - diff_rank * 10.0 + cand.score / 1000.0
        result.items.append(
            PlannedItem(
                code=cand.code,
                difficulty=cand.difficulty,
                score=cand.score,
                flag_count=total,
                accepted=cand.accepted(),
                remaining=remaining,
                minutes=mins,
                weight=weight_eff if profile == "partial" else weight,
                priority=priority,
                reason=reason,
                attempts=hist.attempts,
                zero_progress_streak=hist.zero_progress_streak,
                profile=profile,
            )
        )
    result.items.sort(key=lambda it: (-it.priority, DIFF_RANK.get(it.difficulty.lower(), 9), -it.score, it.code))
    return result


def update_history(
    prior: Mapping[str, Mapping[str, Any] | History] | None,
    *,
    actual_or_planned: Mapping[str, Mapping[str, Any] | PlannedItem | Candidate],
    policy: Policy | None = None,
) -> dict[str, dict[str, Any]]:
    """Merge fresh platform observations with prior history.

    `actual_or_planned` maps code -> {flag_count, correct} (Candidate, dict or PlannedItem).
    A round counts as progress when the accepted count is strictly greater than the prior
    best or the prior last_correct; otherwise zero_progress_streak increments.
    Attempts increments for each observed unfinished run entry. Completed codes are reset
    to streak 0.
    """
    _ = policy or Policy()
    out: dict[str, dict[str, Any]] = {}
    for code, raw in (prior or {}).items():
        out[code] = (raw.to_dict() if isinstance(raw, History) else History.from_dict(raw).to_dict())
    for code, obs in actual_or_planned.items():
        if not code:
            continue
        h = History.from_dict(out.get(code, {}))
        if isinstance(obs, Candidate):
            flag_count, correct = obs.flag_count, obs.correct
        elif isinstance(obs, PlannedItem):
            flag_count, correct = obs.flag_count, obs.accepted
        elif isinstance(obs, Mapping):
            flag_count = _int_or(obs.get("flag_count"), -1)
            correct = _int_or(obs.get("correct_flag_count"), _int_or(obs.get("correct"), -1))
            flag_count = flag_count if flag_count >= 0 else None
            correct = correct if correct >= 0 else None
        else:
            continue
        if correct is None:
            continue
        h.attempts += 1
        made_progress = correct > h.best_correct
        h.best_correct = max(h.best_correct, correct)
        h.last_correct = correct
        h.last_flag_count = flag_count
        h.zero_progress_streak = 0 if made_progress else h.zero_progress_streak + 1
        h.last_outcome = "completed" if (flag_count is not None and correct >= flag_count) else "partial"
        out[code] = h.to_dict()
    return out


def summarize(plan: ScheduleResult) -> str:
    if not plan.items:
        return f"plan: 0 items ({len(plan.skipped)} skipped)"
    parts = [f"{it.code}:{it.profile}:{it.minutes}m(w={it.weight:g})" for it in plan.items[:12]]
    more = f" +{len(plan.items) - 12} more" if len(plan.items) > 12 else ""
    return f"plan: {len(plan.items)} items, skipped={len(plan.skipped)} -> " + ", ".join(parts) + more


__all__ = [
    "Candidate",
    "History",
    "PlannedItem",
    "Policy",
    "ScheduleResult",
    "DEFAULT_PARTIAL_WEIGHT",
    "DEFAULT_STALL_WEIGHT",
    "DEFAULT_STALL_AFTER",
    "DEFAULT_WRITE_OFF_AFTER",
    "DIFF_RANK",
    "plan_pass",
    "update_history",
    "summarize",
]
