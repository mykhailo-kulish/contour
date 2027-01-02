# Global Bundles

Generic Contour v0.7 Bundles (`contour.md`, Section 3.6), for any System to
attach. A Bundle applies only where an element references it, and applies
whole, together with the Bundles it includes.

| Bundle | File | Includes | Attach to |
| --- | --- | --- | --- |
| OWASP Application Baseline | `owasp.yaml` | Encryption | The System |
| OWASP API Security | `owasp.yaml` | — | Each Actor (binds the Interfaces that serve it) |
| PCI Cardholder Data | `pci-dss.yaml` | Encryption | Each Data Object and Event holding card data |
| PCI Cardholder Access | `pci-dss.yaml` | OWASP API Security | Each Actor who reaches card data or administers what holds it (not cardholders) |
| PCI Payment Page | `pci-dss.yaml` | — | Each Interface serving a page where card data is entered, or embedding a provider's payment form |
| PCI System Obligations | `pci-dss.yaml` | OWASP Application Baseline | The System that handles card data |
| GDPR Personal Data | `gdpr.yaml` | Encryption | Each Data Object and Event holding personal data |
| GDPR Special Category Data | `gdpr.yaml` | GDPR Personal Data | Instead of GDPR Personal Data, where the data is sensitive (health, beliefs, biometrics, ...) or on criminal convictions |
| GDPR Collection | `gdpr.yaml` | — | Each Interface through which people give their data or consent |
| GDPR System Obligations | `gdpr.yaml` | — | The System |
| Domain-Driven Design | `ddd.yaml` | Clean Core | The System |
| Hexagonal Architecture | `hexagonal.yaml` | Clean Core | Each Component built in this style |
| Modular Monolith | `modular-monolith.yaml` | — | The Component that is the monolith |
| Clean Core | `clean-core.yaml` | — | Included by DDD and Hexagonal; or on its own |
| Encryption | `encryption.yaml` | — | Included by OWASP, GDPR and PCI; or on its own |

Where a Bundle is attached decides what it binds: its Requirements bind only
that element, its Guardrails bind that element and everything it contains,
and on an Actor both bind the Interfaces that serve the Actor. That is why
OWASP is split in two, and GDPR and PCI in four each.

Each Bundle holds only rules the model does not already enforce; the file
headers say which parts of each style are already structural in Contour.
Rule names and wording are Contour's own. Citations (OWASP Top 10 2025, OWASP
API Security Top 10 2023, PCI DSS v4.0.1, GDPR articles) point to the source;
they are not legal advice or a compliance assessment. [`coverage.md`](coverage.md)
maps OWASP, PCI DSS and GDPR to these rules and lists what is left out.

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

The schema and `skills/contour-check.py` both read these files. When loading them
into the engine, load a file after the ones it includes: `encryption.yaml` first,
then `gdpr.yaml` and `owasp.yaml`, then `pci-dss.yaml`.
