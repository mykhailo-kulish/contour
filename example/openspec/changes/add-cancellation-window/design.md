# Design

## Context

See proposal.md for the reason and for the record change. Orders do not store when they were placed today.

## Goals / Non-Goals

**Goals:**

- One place decides whether the window is closed: `Cancel Own Order`.

**Non-Goals:**

- A window for support staff, or a different window per product.

## Decisions

- **Check ownership before the window.** `Own Orders Only` says another customer's order ends as Not Found.
  Checking the window first would answer Window Closed and reveal that the order exists.
- **Check the window before any write.** `All Or Nothing` forbids cancelling first and undoing it later.
- **Backfill `placedAt` from each order's creation time.** The alternative, treating a missing time as
  within the window, would leave old orders open to cancellation for good.

## Risks / Trade-offs

- [Clocks differ between servers] → use the database's time for both placing and cancelling.
