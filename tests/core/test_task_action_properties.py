"""Property-style exhaustive checks for task action invariants (INV-1, INV-3)."""

from __future__ import annotations

import itertools

from src.core.download_task import TaskRunIntent, TaskStatus
from src.core.task_actions import (
    TaskAction,
    TaskActionOutcome,
    decide_task_action,
    normalize_restored_state,
)

TERMINAL = {TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED}


def test_terminal_states_never_regress_except_explicit_retry():
    """INV-1: completed/failed/cancelled do not move to active states except retry."""
    for status, intent, action, active in itertools.product(
        TERMINAL,
        TaskRunIntent,
        TaskAction,
        (False, True),
    ):
        decision = decide_task_action(status, intent, action, worker_active=active)
        if action is TaskAction.RETRY and status in (
            TaskStatus.FAILED,
            TaskStatus.CANCELLED,
        ):
            assert decision.outcome in (
                TaskActionOutcome.APPLIED,
                TaskActionOutcome.DEFERRED,
            )
            assert decision.next_status in (TaskStatus.PENDING, TaskStatus.PAUSED)
            assert decision.next_intent is TaskRunIntent.RUN
            assert decision.reset_for_retry is True
            continue
        assert decision.outcome is TaskActionOutcome.SKIPPED
        assert decision.next_status is status
        assert decision.next_intent is intent
        assert decision.reset_for_retry is False


def test_completed_never_accepts_retry():
    for intent, active in itertools.product(TaskRunIntent, (False, True)):
        decision = decide_task_action(
            TaskStatus.COMPLETED,
            intent,
            TaskAction.RETRY,
            worker_active=active,
        )
        assert decision.outcome is TaskActionOutcome.SKIPPED
        assert decision.next_status is TaskStatus.COMPLETED


def test_user_pause_intent_survives_normalize_round_trip():
    """INV-3: explicit pause stays paused across restore normalization."""
    status, intent = normalize_restored_state(
        TaskStatus.PAUSED, TaskRunIntent.PAUSE
    )
    assert status is TaskStatus.PAUSED
    assert intent is TaskRunIntent.PAUSE
    assert normalize_restored_state(status, intent) == (status, intent)


def test_shutdown_interrupted_run_requeues_as_pending():
    """INV-3: downloading+run normalizes to pending+run, not cancelled."""
    status, intent = normalize_restored_state(
        TaskStatus.DOWNLOADING, TaskRunIntent.RUN
    )
    assert status is TaskStatus.PENDING
    assert intent is TaskRunIntent.RUN


def test_pause_on_active_work_always_records_pause_intent():
    for status, active in itertools.product(
        (TaskStatus.PENDING, TaskStatus.DOWNLOADING),
        (False, True),
    ):
        decision = decide_task_action(
            status, TaskRunIntent.RUN, TaskAction.PAUSE, worker_active=active
        )
        assert decision.outcome is TaskActionOutcome.APPLIED
        assert decision.next_status is TaskStatus.PAUSED
        assert decision.next_intent is TaskRunIntent.PAUSE
