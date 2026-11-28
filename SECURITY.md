# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.2.x | Yes |
| < 0.2 | No |

## Reporting a vulnerability

Please do not open a public issue. Email **info@ligatrix.com** with:

- a description of the issue and its impact;
- the steps or a minimal webhook that reproduces it;
- the version of ligatrix-integrations and of Node.js you used;
- any suggested fix, if you have one.

We acknowledge every report within 2 business days, keep you informed while we work on a fix, and credit you in the release
notes if you wish.

## What this package relies on

- Webhook secrets and the portal's intake token are read from the environment. A token in the configuration file is
  refused; the secrets in `examples/` are demo values, labelled as such, and must never be used for real.
- A webhook is trusted only after its signature matches over the exact bytes received and its timestamp is inside the
  window. Anything else is kept in the dead-letter queue and never delivered.
- The store folder holds the idempotency keys and the dead-letter queue, including the bodies of refused webhooks. Its
  files are written owner-only (mode 0600); keep the folder off shared storage.
