# Proposal

## Why

Customers can cancel an order at any time until it ships. Late cancellations reach the warehouse after
picking has started, and the work is lost. Customers should be able to cancel by themselves only within
24 hours of ordering; after that, support staff decide.

## What Changes

- A customer's cancellation more than 24 hours after the order was placed is refused, with its own error.
- Support staff can still cancel at any time, as today.
- **BREAKING**: callers of the Customer API must handle one more way a cancellation can end.

## Capabilities

### New Capabilities

- `order-cancellation`: when a customer may cancel their own order, and what they are told when they may not.

### Modified Capabilities

None.

## Contour record

**Touched**

- Function `Cancel Own Order`: a new ending, `Window Closed`
- Function `Place Order`: records when the order was placed
- Data Object `Order`: a new fact, `placedAt`
- Interface `Customer API`: a response for the new ending

**Affected**

- Function `Cancel Order for Customer`: must keep working after the window
- Function `Fetch Order`: returns `Order`, which gains a field
- Interface `Operations API`: returns `Order`
- Interface `Order gRPC`: returns `Order`

**Binding rules**

| Rule | Binds | Comes from |
|---|---|---|
| Guardrail `All Or Nothing` | all | inherited from Order Management |
| Guardrail `Own Orders Only` | `Customer API` | Actor Customer |
| Requirement `Minimum Order Value` | `Place Order` | direct |
| Requirement `Web And Mobile` | `Customer API` | Actor Customer |
| Requirement `Staff Sign-On` | `Operations API` | Actor Support Staff |
| Requirement `Service To Service` | `Order gRPC` | Actor Billing |
| Requirement `Cancellation Window` (new) | `Cancel Own Order` | direct |

**Record change**

```yaml
Requirement:
- name: Cancellation Window                 # added
  description: >-
    A customer can cancel an order only within 24 hours of placing it. Later cancellations end as
    Window Closed, and the customer is referred to support.

Function: Cancel Own Order
  requirements: [Cancellation Window]       # added
  alternatives:
    Window Closed: The order was placed more than 24 hours ago.    # added

Function: Place Order
  behavior: The order is persisted with status pending and the time it was placed, for the customer who called.

DataObject: Order
  schema:
    placedAt: date-time                     # added

Interface: Customer API
  exposes:
    Cancel Own Order:
      responses:
        Window Closed: 409                  # added
```

## Impact

- The order service and its stored orders: existing orders need a `placedAt`.
- The web and mobile apps: a message for the new error.
