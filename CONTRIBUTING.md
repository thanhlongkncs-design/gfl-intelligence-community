# Contributing

Run `npm run check` before submitting a change. For server or database behavior, run the PostgreSQL integration checks described in the README. For user-visible changes, exercise the relevant Playwright journey as well.

Keep freight routes, units, currency and quotation states consistent across fixtures. Use fictional contacts and companies, reserved domains such as `example.test`, fabricated identifiers and independently invented rates. Keep copies of customer data, carrier responses, screenshots from real systems and private operating documents outside the repository. Cite the source and redistribution terms for any contributed dataset, documentation or media.

Keep operational transport local. A carrier or AI protocol test may use an in-process fake or a literal loopback server. Test that refusals and application errors leave the corresponding external action unperformed. Keep business rules in shared modules when both the web and server need them. Add a migration for persisted schema changes.

Report suspected secrets, customer information or vulnerabilities privately to the repository maintainer. Describe the affected location and impact without pasting the values or data.
