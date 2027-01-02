# Spec Delta

## Purpose

Says when customers can cancel their own orders by themselves, and what they are told when they cannot.

## ADDED Requirements

### Requirement: Customers cancel within 24 hours

The system SHALL let a customer cancel their own order up to and including 24 hours after placing it, and
SHALL refuse a later cancellation without changing the order.

Contour: Cancel Own Order

#### Scenario: Within the window

- **GIVEN** a customer's order placed 23 hours ago that has not shipped
- **WHEN** the customer cancels it
- **THEN** the order is cancelled

#### Scenario: Window closed

- **GIVEN** a customer's order placed 24 hours and one second ago that has not shipped
- **WHEN** the customer cancels it
- **THEN** the cancellation is refused as Window Closed and the customer is referred to support
- **AND** the order is unchanged and no cancellation is announced

#### Scenario: Someone else's late order

- **GIVEN** an order placed 3 days ago by another customer
- **WHEN** the customer cancels it
- **THEN** the answer is Not Found, as for an order that does not exist

### Requirement: The order time is recorded

The system SHALL record when each order was placed, at the moment it is accepted.

Contour: Place Order

#### Scenario: A new order

- **WHEN** a customer's order is accepted
- **THEN** the order carries the time it was placed
