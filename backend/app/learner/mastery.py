"""Pure scoring rules. All times are UTC and the caller supplies the clock."""

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Iterable, Literal

Level = Literal["unmastered", "learning", "mastered", "insufficient_evidence"]

EVIDENCE_HALF_LIFE_DAYS = 30
CONFIDENCE_HALF_LIFE_DAYS = 90
MIN_EVENTS = 2
MIN_EFFECTIVE_WEIGHT = 1.35
MIN_CONFIDENCE = 0.30
FULL_CONFIDENCE_WEIGHT = 3.0
UNMASTERED_BELOW = 0.40
MASTERED_FROM = 0.75

# Input values describe the strength and direction of observable evidence.
# Inferred dialogue is weaker than a direct quote and a quiz is graded by code.
QUIZ_WEIGHT = 1.25
RESOLVED_THREAD_WEIGHT = 0.75
INFERRED_WEIGHT = 0.5
MISCONCEPTION_SUPPORT = {"suspected": 0.20, "needs_review": 0.05}
MISCONCEPTION_CORRECTION = {"improving": 0.78, "resolved": 0.95}


@dataclass(frozen=True)
class Evidence:
    event_id: str
    created_at: str
    kind: Literal["misconception", "mastery", "quiz", "resolved_thread"]
    supports: bool = True
    status: str = ""
    inferred: bool = False


@dataclass(frozen=True)
class Mastery:
    level: Level
    score: float | None
    confidence: float
    last_evidence_at: str | None


def _timestamp(value: str) -> datetime | None:
    try:
        date = datetime.fromisoformat(value)
    except ValueError:
        return None
    return date.replace(tzinfo=date.tzinfo or timezone.utc).astimezone(timezone.utc)


def _value(item: Evidence) -> tuple[float, float]:
    if item.kind == "quiz":
        return float(item.supports), QUIZ_WEIGHT
    if item.kind == "resolved_thread":
        return 0.85, RESOLVED_THREAD_WEIGHT

    weight = INFERRED_WEIGHT if item.inferred else 1.0
    if item.kind == "misconception":
        if item.supports:
            return MISCONCEPTION_SUPPORT.get(item.status, 0.15), weight
        return MISCONCEPTION_CORRECTION.get(item.status, 0.82), weight
    if item.supports:
        return (0.70 if item.status == "uncertain" else 0.95), weight
    return 0.25, weight


def calculate_mastery(evidence: Iterable[Evidence], *, as_of: datetime) -> Mastery:
    """Count independent events. Two memories derived from one turn count once."""
    events: dict[str, list[tuple[datetime, float, float]]] = {}
    for item in evidence:
        date = _timestamp(item.created_at)
        if date is not None and date <= as_of:
            events.setdefault(item.event_id, []).append((date, *_value(item)))
    if not events:
        return Mastery("insufficient_evidence", None, 0.0, None)

    def age_in_days(date: datetime) -> float:
        return (as_of - date).total_seconds() / 86400

    latest = max(date for observations in events.values() for date, _, _ in observations)
    total_weight = weighted_value = 0.0
    for observations in events.values():
        original_weight = sum(weight for _, _, weight in observations)
        value = sum(value * weight for _, value, weight in observations) / original_weight
        date = max(date for date, _, _ in observations)
        weight = max(weight for _, _, weight in observations) * 2 ** (-age_in_days(date) / EVIDENCE_HALF_LIFE_DAYS)
        total_weight += weight
        weighted_value += value * weight

    # Even a long history loses confidence when untouched. Decay both its
    # contribution to the score and the confidence ceiling since the last event.
    confidence = min(1.0, total_weight / FULL_CONFIDENCE_WEIGHT) * 2 ** (-age_in_days(latest) / CONFIDENCE_HALF_LIFE_DAYS)
    score = weighted_value / total_weight if total_weight else None
    level: Level = "insufficient_evidence"
    if score is not None and len(events) >= MIN_EVENTS and total_weight >= MIN_EFFECTIVE_WEIGHT and confidence >= MIN_CONFIDENCE:
        if score < UNMASTERED_BELOW:
            level = "unmastered"
        elif score < MASTERED_FROM:
            level = "learning"
        else:
            level = "mastered"
    return Mastery(level, score, confidence, latest.isoformat())
