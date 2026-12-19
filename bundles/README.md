# Global Bundles

Generic Contour v0.7 Bundles (`contour.md`, Section 3.6), for any System to
attach. A Bundle applies only where an element references it, and applies
whole, together with the Bundles it includes.

| Bundle | File | Includes | Attach to |
| --- | --- | --- | --- |
| OWASP Application Baseline | `owasp.yaml` | Encryption | The System |
| OWASP API Security | `owasp.yaml` | — | Each Actor (binds the Interfaces that serve it) |
| GDPR Personal Data | `gdpr.yaml` | Encryption | Each Data Object and Event holding personal data |
| GDPR System Obligations | `gdpr.yaml` | — | The System |
| Domain-Driven Design | `ddd.yaml` | Clean Core | The System |
| Hexagonal Architecture | `hexagonal.yaml` | Clean Core | Each Component built in this style |
| Modular Monolith | `modular-monolith.yaml` | — | The Component that is the monolith |
| Clean Core | `clean-core.yaml` | — | Included by DDD and Hexagonal; or on its own |
| Encryption | `encryption.yaml` | — | Included by OWASP and GDPR; or on its own |

Where a Bundle is attached decides what it binds: its Requirements bind only
that element, its Guardrails bind that element and everything it contains,
and on an Actor both bind the Interfaces that serve the Actor. That is why
OWASP and GDPR are each split in two.

Each Bundle holds only rules the model does not already enforce; the file
headers say which parts of each style are already structural in Contour.
Rule names and wording are Contour's own. Citations (OWASP Top 10 2021, OWASP
API Security Top 10 2023, GDPR articles) point to the source; they are not
legal advice.

```yaml
System: Order Management
  bundles: [OWASP Application Baseline, GDPR System Obligations, Domain-Driven Design]

Component: order-service
  bundles: [Hexagonal Architecture]

Actor: Customer
  bundles: [OWASP API Security]

DataObject: Order
  bundles: [GDPR Personal Data]
```

The schema and checker do not read Bundles yet (see `contour-v0.7-notes.md`,
Still to do); these files are written to the format they are expected to take.
