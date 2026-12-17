# Muse connector templates

See the [setup steps](../README.md#muse-setup). Each folder is independently
deployable inside Muse. All three require the platform credential helper. There
is no laptop-side Python daemon. The clients reject redirects and use the
runtime HTTPS proxy host on port 3130 if HTTPS_PROXY or https_proxy is set.
Use only a trusted, operator-configured proxy. The broker must restrict the
credential to your exact host. The separate T3 endpoint must enforce its own
tool policy, since a client allowlist alone cannot constrain a stolen key. The
normal T3 client forwards every advertised tool by default, runs new threads and
delegated tasks in T3's `auto` mode unless `MUSE_T3_RUNTIME_MODE` changes it,
and needs `--approve` for its approval list. The full-access copy defaults to
`full-access` and skips approvals.
