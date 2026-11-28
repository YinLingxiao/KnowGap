"""Pure interval scheduling for knowledge-point reviews."""

from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Iterable, Literal, Mapping

from app.learner.mastery import Level

REVIEW_INTERVALS = (1, 3, 7, 14)
REVIEW_LIMIT = 5
REVIEW_MINUTES = 15
HIGH_CONFIDENCE = 0.80
INITIAL_STEPS = {"unmastered": 1, "learning": 3, "mastered": 7}

ReviewReason = Literal["misconception", "quiz_mistake", "mastery"]


@dataclass(frozen=True)
class ReviewPoint:
    knowledge_id: str
    knowledge_name: str
    level: Level
    confidence: float
    evidence_date: date | None
    reason: ReviewReason


@dataclass(frozen=True)
class ReviewHistory:
    completed_date: date | None = None
    completed_step: int | None = None
    open_date: date | None = None
    open_step: int | None = None
    deferred_until: datetime | None = None


@dataclass(frozen=True)
class ReviewItem:
    knowledge_id: str
    knowledge_name: str
    reason: ReviewReason
    due_date: date
    scheduled_date: date
    duration_minutes: int
    review_step: int
    missed: bool


def calculate_due(
    points: Iterable[ReviewPoint], history: Mapping[str, ReviewHistory], *, today: date, as_of: datetime,
) -> list[ReviewItem]:
    items = []
    for point in points:
        if point.level == "insufficient_evidence" or point.evidence_date is None or point.evidence_date > today:
            continue
        if point.level == "mastered" and point.confidence >= HIGH_CONFIDENCE:
            continue
        previous = history.get(point.knowledge_id, ReviewHistory())
        if previous.deferred_until is not None and previous.deferred_until > as_of:
            continue
        if previous.open_step is not None:
            if previous.open_date is None or previous.open_date >= today:
                continue
            due, step, missed = previous.open_date, previous.open_step, True
        elif previous.completed_date is not None and previous.completed_step in REVIEW_INTERVALS:
            index = REVIEW_INTERVALS.index(previous.completed_step)
            step = REVIEW_INTERVALS[min(index + 1, len(REVIEW_INTERVALS) - 1)]
            due, missed = max(point.evidence_date, previous.completed_date) + timedelta(days=step), False
        else:
            step = INITIAL_STEPS[point.level]
            due, missed = point.evidence_date + timedelta(days=step), False
        if due <= today:
            items.append(ReviewItem(
                point.knowledge_id, point.knowledge_name, point.reason, due, today, REVIEW_MINUTES, step, missed,
            ))
    items.sort(key=lambda item: (not item.missed, item.due_date, item.review_step, item.knowledge_id))
    return items[:REVIEW_LIMIT]
