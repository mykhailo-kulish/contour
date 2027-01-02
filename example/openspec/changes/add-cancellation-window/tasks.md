# Tasks

## 1. Record when an order is placed

- [ ] 1.1 Store `placedAt` when `Place Order` accepts an order; a test shows an order below the minimum still stores nothing (`Minimum Order Value`, `All Or Nothing`)
- [ ] 1.2 Backfill `placedAt` from the creation time; a query shows that no order is left without one

## 2. Close the window

- [ ] 2.1 End `Cancel Own Order` as Window Closed after 24 hours; tests cover 23 hours, and 24 hours and one second (`Cancellation Window`)
- [ ] 2.2 Check ownership first; a test shows another customer's late order ends as Not Found (`Own Orders Only`)
- [ ] 2.3 A test shows a refused cancellation leaves the order unchanged and announces nothing (`All Or Nothing`)
- [ ] 2.4 Return 409 for Window Closed from the Customer API; a contract test covers it
- [ ] 2.5 A test shows support staff can still cancel a 3-day-old order with `Cancel Order for Customer`
