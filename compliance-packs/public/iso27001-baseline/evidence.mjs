/**
 * Declarative compliance pack: data only, no executable logic.
 *
 * This file is the default-export entry that `packstruct lint --deep`
 * probes. It maps selected ISO/IEC 27001:2022 Annex A controls to
 * allow-listed read-only pod evidence queries. The pod remains the
 * authority for enforcement and audit, and an export of this evidence
 * is self-attested, not a compliance certificate.
 */
export default {
  schema: "vant-compliance-pack/1",
  id: "iso27001-baseline",
  title: "ISO/IEC 27001:2022 baseline evidence",
  description:
    "Selected Annex A controls mapped to read-only Vant pod evidence: monitoring posture, audit logging, and the guest access roster.",
  standard: {
    id: "ISO/IEC 27001:2022",
    name: "Information security management systems",
    scope: "Selected Annex A controls mapped to Vant pod evidence",
  },
  retentionDays: 90,
  notice:
    "This pack lists evidence queries only. It does not enforce policy, and an export does not certify compliance.",
  controls: [
    {
      id: "A.8.16",
      title: "Monitoring activities",
      objective:
        "Networks, systems and applications are monitored for anomalous behaviour, and appropriate actions are taken.",
      queries: [
        { id: "vaf-posture", tool: "vant_vaf_status", args: {} },
        { id: "qos-posture", tool: "qos_status", args: {} },
        { id: "pod-health", tool: "vant_health", args: {} },
      ],
    },
    {
      id: "A.8.15",
      title: "Logging",
      objective:
        "Logs that record activities, exceptions and other relevant events are produced, stored and protected.",
      queries: [
        { id: "audit-recent", tool: "vant_audit_list", args: { limit: 25 } },
      ],
    },
    {
      id: "A.5.15",
      title: "Access control",
      objective:
        "Rules that control physical and logical access to information and other associated assets are established and implemented.",
      queries: [
        { id: "guest-roster", tool: "guest_list", args: {} },
      ],
    },
  ],
};
