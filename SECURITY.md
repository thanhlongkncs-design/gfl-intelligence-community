# Security policy

## Scope

This Community Edition is a local TEST/MOCK logistics simulator. Use synthetic records only; do not configure real carrier credentials, import customer data, or treat simulated outputs as live transport commitments.

The current main branch is the reporting target. There is no published supported-version or response-time guarantee.

## Reporting a vulnerability or confidential data

Report suspected vulnerabilities, exposed credentials, personal information, or commercially sensitive data privately to the maintainer.

If GitHub private vulnerability reporting is enabled, use the repository's **Security** tab to report the issue. Otherwise, contact the maintainer privately through an available contact channel. Do not post sensitive findings, credentials, real shipment records, or exploit details in public issues or pull requests.

Include the affected commit, file or feature, a minimal reproduction using synthetic inputs, and the potential impact. Redact sensitive values. Do not test against live carrier systems, customer accounts, or services without authorization.

## Contributions

Follow [CONTRIBUTING.md](CONTRIBUTING.md). Keep test transports confined to local stubs, preserve the TEST/MOCK boundary, and do not commit private configuration or carrier evidence.
