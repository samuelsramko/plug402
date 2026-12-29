# Security

plug402 signs x402 payments with your keys under your spend policy, so a bug in it can move funds.

## Report privately

Use GitHub's private vulnerability reporting: [report a vulnerability](https://github.com/samuelsramko/plug402/security/advisories/new) (also under the Security tab, "Report a vulnerability"). Do not open a public issue. Include the package and version, what a paid server or an attacker can do, and steps to reproduce on a testnet. Never include a key that holds real funds.

Please report, for example:

- a payment that the spend policy should have refused, or anything signed before the policy allowed it;
- a request paid more than once;
- a receipt or ledger that contains more than the spec allows (`spec/README.md`), such as private keys, payment payloads, full URLs, headers or response bodies.

Fixes go into the latest 0.x release of each package.
