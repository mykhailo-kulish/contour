# Coverage: OWASP, PCI DSS and GDPR

What each part of the source becomes in the Bundles, and what is left out. A
rule in a Bundle says what must hold; it does not say how, and attaching it is
not evidence that it does.

## OWASP Top 10 (2025)

*Base* is OWASP Application Baseline, *API* is OWASP API Security, *Enc* is Encryption.

| Category | Rules |
| --- | --- |
| A01 Broken Access Control (SSRF included) | API: Access Is Denied By Default, Objects Are Checked Against The Caller, Only Exposed Functions Are Reachable, Sessions End, Callers Are Rate Limited; Base: No Caller-Supplied Destinations |
| A02 Security Misconfiguration | Base: Environments Are Built The Same Way, No Default Configuration In Production, Tenants Stay Apart; API: Browsers Are Told What To Trust |
| A03 Software Supply Chain Failures | Base: Dependencies Are Inventoried, No Known-Vulnerable Dependencies, Release Artifacts Are Verified |
| A04 Cryptographic Failures | Enc: Sensitive Data Is Encrypted, Keys Have A Lifecycle, Secrets Stay Out Of Code And Logs, No Weak Or Home-Made Cryptography, Passwords Are Never Recoverable; Base: All Traffic Is Encrypted; API: Sensitive Responses Are Not Cached |
| A05 Injection | Base: Input Never Becomes Code; API: Requests Are Validated |
| A06 Insecure Design | Base: Critical Flows Are Threat Modeled, Tenants Stay Apart; API: Abusable Flows Resist Automation |
| A07 Authentication Failures | API: Every Caller Is Authenticated, Sign-In Resists Guessing, Sensitive Operations Ask Again, Sessions End, Sign-In Reveals No Accounts; Base: No Default Configuration In Production |
| A08 Software or Data Integrity Failures | Base: Release Artifacts Are Verified, State Held By Callers Is Not Trusted |
| A09 Security Logging and Alerting Failures | Base: Security Events Are Logged, Security Alerts Are Acted On, Security Records Cannot Be Altered, Input Never Becomes Code, Failures Close, Not Open |
| A10 Mishandling of Exceptional Conditions | Base: Failures Close, Not Open, Unexpected Errors Are Handled In One Place, Resource Use Is Bounded |

Left out: how a team works (secure development training, developer workstations,
staged rollouts), optional techniques (honeytokens, behaviour analysis) and the
preparation for post-quantum cryptography.

## OWASP API Security Top 10 (2023)

| Risk | Rules |
| --- | --- |
| API1 Object Level Authorization | API: Objects Are Checked Against The Caller |
| API2 Authentication | API: Every Caller Is Authenticated, Sign-In Resists Guessing, Sensitive Operations Ask Again |
| API3 Object Property Level Authorization | API: Only Declared Fields Cross |
| API4 Resource Consumption | API: Callers Are Rate Limited, Requests Are Validated; Base: Resource Use Is Bounded |
| API5 Function Level Authorization | API: Access Is Denied By Default, Only Exposed Functions Are Reachable |
| API6 Sensitive Business Flows | API: Abusable Flows Resist Automation |
| API7 Server Side Request Forgery | Base: No Caller-Supplied Destinations |
| API8 Security Misconfiguration | Base: Environments Are Built The Same Way, No Default Configuration In Production, All Traffic Is Encrypted; API: Requests Are Validated, Only Declared Fields Cross, Only Exposed Functions Are Reachable, Browsers Are Told What To Trust |
| API9 Inventory Management | Base: Every Reachable Operation Is Modeled, Production Data Stays In Production |
| API10 Unsafe Consumption of APIs | Base: Other Systems' Data Is Not Trusted, All Traffic Is Encrypted, No Caller-Supplied Destinations |

Left out: unguessable object identifiers (a defence behind API1's check, not a
replacement), and uniform request parsing across a chain of proxies.

## PCI DSS (v4.0.1)

*Data*, *Access*, *Page* and *System* are the four PCI Bundles.

| Requirement | Rules | Left out |
| --- | --- | --- |
| 1 Network security controls | System: Card Data Environment Is Defined, Only Needed Traffic Reaches Card Data, Stored Card Data Is Not Reachable From Outside | Upkeep of the network rule sets (1.2.1, 1.2.2, 1.2.6-1.2.8), wireless (1.3.3), anti-spoofing and address disclosure (1.4.3, 1.4.5), people's devices (1.5) |
| 2 Secure configurations | through OWASP Application Baseline: No Default Configuration In Production, Environments Are Built The Same Way, All Traffic Is Encrypted | Separating functions of different security levels on one host (2.2.3), justifying insecure services (2.2.5), wireless (2.3) |
| 3 Protect stored account data | Data: Card Data Retention Is Defined, Card Number Is Masked When Shown, No Authentication Data After Authorisation, Authentication Data Is Encrypted Until Authorisation, Card Number Is Unreadable At Rest, Card Data Keys Are Never In The Clear, Card Data Stays Out Of Logs And Telemetry, Card Number Is Not Copied Out; through Encryption: Keys Have A Lifecycle | Issuers (3.3.3), manual key handling and custodians' acknowledgement (3.7.6, 3.7.8) |
| 4 Cryptography in transmission | Data: Card Number Crosses Only Strong Transport, Card Number Is Not Sent In Messages; System: Cryptography Is Inventoried | Wireless (4.2.1.2) |
| 5 Malicious software | System: Malware And Tampering Are Detected | Anti-phishing (5.4) |
| 6 Secure systems and software | System: Custom Code Is Reviewed Before Release, Vulnerabilities Are Found And Fixed, Public Web Applications Are Shielded, Changes Are Controlled, Production Is Kept Apart, Live Card Numbers Stay Out Of Testing; Page: Payment Page Scripts Are Inventoried, Only Authorised Scripts Run; through both OWASP Bundles: common attacks (6.2.4), secure development (6.2.1, in part), component inventory (6.3.2) | Developer training (6.2.2) |
| 7 Need to know | Access: Access Follows Need To Know, System Accounts Are Managed, No Direct Queries Of Stored Card Data; through OWASP API Security: Access Is Denied By Default | |
| 8 Identify and authenticate | Access: Every User Has Their Own Identity, No Shared Accounts, Third-Party Access Opens Only When Needed, Card Data Access Needs Two Factors, Sign-In Limits Are Met, Passwords Meet The Standard, System Accounts Are Managed, System Accounts Are Not Used By People; through Encryption: Passwords Are Never Recoverable, Secrets Stay Out Of Code And Logs (8.3.2, 8.6.2); through OWASP API Security: Sensitive Operations Ask Again (8.3.3) | Guidance to users (8.3.8), physical tokens (8.3.11) |
| 9 Physical access | — | All of it: buildings, paper and removable media, and card terminals have no place in the model |
| 10 Log and monitor | System: Card Data Access Is Logged, Audit Logs Are Kept And Reviewed, Audit Logs Are Protected, Failed Security Controls Are Noticed | Reviews of the logs of other components (10.4.2), how clocks are run (10.6.2, 10.6.3) |
| 11 Test security | System: Vulnerabilities Are Found And Fixed, Malware And Tampering Are Detected; Page: Payment Page Tampering Is Detected | Rogue wireless access points (11.2) |
| 12 Policies and programs | System: Card Data Environment Is Defined, Cryptography Is Inventoried, Card Data Providers Are Vetted, Card Data Goes Only To Vetted Providers, Card Data Incidents Have A Plan; through OWASP Application Baseline: Security Alerts Are Acted On (12.10.5) | Security policy, acceptable use, risk analyses, technology review, awareness and incident training, staff screening (12.1, 12.2, 12.3.1, 12.3.2, 12.3.4, 12.6, 12.7, 12.10.4) |

Each requirement's first section (documented policies, assigned roles),
requirements marked "for service providers only", and the appendices for
multi-tenant providers and designated entities are left out too.

## GDPR (Regulation (EU) 2016/679)

*Data* is GDPR Personal Data, *Special* is GDPR Special Category Data, *Collection*
is GDPR Collection, *System* is GDPR System Obligations.

| Articles | Rules | Left out |
| --- | --- | --- |
| 5 Principles | Data: Purpose And Basis Are Recorded, Collect Only What The Purpose Needs, No Use Beyond The Recorded Purpose, Personal Data Can Be Corrected, Retention Period Is Defined, Personal Data Stays Out Of Logs And Test Data | |
| 6-8 Lawful basis and consent | Data: Purpose And Basis Are Recorded, No Use Beyond The Recorded Purpose; Collection: Consent Is Asked Separately And Plainly, Consent Can Be Shown And Withdrawn, Children's Consent Comes From A Parent | Weighing legitimate interests (6(1)(f)) |
| 9-10 Special categories, convictions | Special: Special Category Condition Is Recorded, No Special Category Use Without A Condition | Which condition applies; professional secrecy (9(3)) |
| 12-14 Informing people | Collection: People Are Told When Data Is Collected; System: Data Subject Requests Are Answered Within A Month, People Are Told Of Data From Elsewhere | Data that no longer identifies anyone to the controller (11) |
| 15-21 Rights | Data: Personal Data Can Be Given To Its Subject, Personal Data Can Be Corrected, Personal Data Is Erasable, Use Of Personal Data Can Be Restricted, Personal Data Can Be Exported, Use Of Personal Data Can Be Objected To; Collection: The Right To Object Is Pointed Out; System: Recipients Learn Of Changes | |
| 22 Automated decisions | System: No Significant Decision By Automation Alone; Special: No Automated Decision On Special Category Data | |
| 25 By design and by default | Data: Collect Only What The Purpose Needs, Personal Data Is Reached Only By Those Who Need It, Personal Data Stays Out Of Logs And Test Data; Collection: Privacy Is The Default | |
| 28-30 Processors and records | System: Processors Are Bound By Contract, Personal Data Goes Only To Recorded Recipients, Processing Is Recorded; Data: Personal Data Is Reached Only By Those Who Need It | Joint controllers (26), representatives in the Union (27), a processor's own records (30(2)) |
| 32 Security | through Encryption: Sensitive Data Is Encrypted, Keys Have A Lifecycle, Secrets Stay Out Of Code And Logs, No Weak Or Home-Made Cryptography, Passwords Are Never Recoverable; System: Security Is Restorable And Tested; Data: Personal Data Is Reached Only By Those Who Need It | Article 32 names no further controls: attach the OWASP Bundles for them |
| 33-34 Breaches | System: Breaches Can Be Reported Within 72 Hours, People Are Told Of Serious Breaches | A processor telling its controller (33(2)) |
| 35-36 Impact assessment | System: High-Risk Processing Is Assessed First | |
| 44-49 Transfers | Data: No Transfer Without Safeguards | Binding corporate rules (47), orders from foreign courts (48) |

Left out altogether: data protection officers (37-39), codes of conduct and
certification (40-43), the authorities, remedies and fines (51-84), and the
matters left to national law, employment and research among them (23, 85-91).

Two GDPR rules are Contour's reading, not the Regulation's words, and say "from"
in their citation: Personal Data Stays Out Of Logs And Test Data, and Personal
Data Goes Only To Recorded Recipients.

The rules follow the Regulation as first published. As of December 2026, press
reports say an amendment (Omnibus IV) was adopted that frees most organisations
under 1,000 people from the records of Article 30, and that it was not yet
published in the Official Journal; and that a proposal to lengthen the 72 hours
of Article 33 was not yet law. Check both before relying on these two rules.

### How this was checked

The OWASP tables were made from OWASP's own published text, and the PCI DSS
rules and citations from the standard, *Requirements and Testing Procedures*,
v4.0.1, June 2024. Requirements it dates 31 March 2025 are treated as in force.
The GDPR rules were checked against the full text of the Regulation in a
third-party copy of the EUR-Lex edition; EUR-Lex itself was not reachable. The
rules shorten what they cite: where a rule and its source differ, the source is
right.
