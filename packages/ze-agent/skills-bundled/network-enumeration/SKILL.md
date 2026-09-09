---
name: network-enumeration
description: Authorized network and service enumeration for pentest/CTF campaigns, including bounded host discovery, port/service fingerprinting, route mapping, and evidence capture.
---
# Network Enumeration

1. Confirm the exact authorized hosts/CIDRs and rate constraints.
2. Start with bounded discovery, then targeted TCP/UDP service probes.
3. Publish `asset`, `service`, and `route` facts with tool-evidence references.
4. Split each independently reachable host or service into its own child step.
5. Treat timeouts, filtering, and unreachable targets as distinct outcomes; never infer a closed port from silence alone.
