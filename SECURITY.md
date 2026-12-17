# Security policy

The latest 0.1.x release is the supported line. Retire pre-release installs.
For active exposure first disconnect the tunnel, stop the process, revoke
credentials and invalidate affected sessions.

Use [GitHub private reporting](https://github.com/vemru/T3Muse-bridge/security/advisories/new).
If unavailable, request a private contact from @vemru in a public issue
without technical details. Include the version, platform, impact and a
minimal reproduction using synthetic data in the private report. Never
attach live URLs, keys, profiles or private pages. Expect a maintainer
acknowledgement and coordinated disclosure on a best-effort basis. There
is no guaranteed response time.

In scope are authentication, local exposure, policy escapes, connector
credential handling, unsafe output and distribution integrity. Provider
accounts, site content, third-party tunnels and T3 itself are managed
separately. Report integration defects here and provider flaws to their
owners. Do not probe other users' machines.

See the [threat model](docs/THREAT_MODEL.md) before exposing a route.
