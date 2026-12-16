"""Latency limits for the hook tests.

The limits are budgets measured on a developer machine, where they stay strict.
A shared CI runner is slower and noisy, so there they are only a backstop
against a gross regression: three times looser.
"""
import os
import time

FACTOR = 3 if os.environ.get("CI") else 1


def limit(value):
    return value * FACTOR


def best_of(n, fn):
    """Fastest of `n` runs, in seconds: the least disturbed by other load."""
    best = float("inf")
    for _ in range(n):
        start = time.perf_counter()
        fn()
        best = min(best, time.perf_counter() - start)
    return best
