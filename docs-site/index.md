---
layout: home
title: Parabola documentation
hero:
  name: Parabola
  text: Settlement infrastructure for native USDC
  tagline: An SDK, a durable runtime, chain indexers, operator tools, and signed webhooks, built on Circle's CCTP V2.
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: Integration guide
      link: /guide/integration
features:
  - title: One call to move USDC
    details: transfer() runs burn, attestation, and mint behind a single function and returns the transaction hashes for both sides.
    link: /guide/arc-to-stellar
    linkText: Arc to Stellar
  - title: Durable execution
    details: Idempotency keys, saved progress, leases between workers, and an evidence reconciler resume a transfer from its last confirmed phase.
    link: /guide/operations
    linkText: Operations
  - title: Chain indexers
    details: Burn and mint events are matched against stored transfers, with reorg handling, ledger hash verification, and persistent cursors.
    link: /concepts/architecture
    linkText: Architecture
  - title: Operator tools
    details: A command line tool, an authenticated HTTP API, metrics, and structured logs for the people who run transfers in production.
    link: /guide/operations
    linkText: CLI and API
  - title: Signed webhooks
    details: HMAC SHA256 signatures, retries with backoff, a dead letter list with replay, and endpoint management.
    link: /guide/webhooks
    linkText: Webhooks
  - title: A provider boundary
    details: Chain adapters implement one contract and pass a conformance harness, so the platform does not depend on any single chain.
    link: /guide/conformance
    linkText: Conformance
---
