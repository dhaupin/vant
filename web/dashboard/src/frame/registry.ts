import type { ComponentType } from "react";
import {
  Activity,
  Brain,
  Briefcase,
  Building2,
  DoorOpen,
  FileClock,
  ListChecks,
  Waypoints,
  Cpu,
  Gauge,
  KeyRound,
  MessagesSquare,
  Network,
  QrCode,
  Settings,
  ShoppingBag,
  SlidersHorizontal,
  Package,
  UserCog,
  UsersRound,
  Wallet,
  Map,
  Vote,
  History,
  Shield,
  Scale,
} from "lucide-react";
import type { Tier } from "../state";

/**
 * The module registry (prd-web.md 3.3): every module is a self-contained
 * folder with a typed manifest. The frame renders nav + routes FROM this
 * list; adding a module means adding a folder, never editing the frame.
 * `tiers` gate MENU PRESENTATION only - the door still gates the data.
 */
export interface ModuleManifest {
  id: string;
  title: string;
  blurb: string;
  route: string;
  tiers: Tier[];
  section: "observe" | "work" | "ops";
  /** (prd-web.md 3.3-5c) the top-level nav category; defaults to `section`
   *  so a module can migrate onto the hierarchy without a second edit. */
  navCategory?: "observe" | "work" | "ops" | "missions" | "relay";
  /** SSE event families the module consumes (the frame fans them out) */
  families: string[];
  icon: ComponentType<{ size?: number | string; strokeWidth?: number | string }>; // loaded lazily; the frame code-splits each
  load: () => Promise<{ default: ComponentType }>;
}

export const SECTIONS = ["observe", "work", "ops"] as const;
export type Section = (typeof SECTIONS)[number];

// `as const satisfies` keeps each `route` a LITERAL at the type level,
// and keeps every ENTRY its own distinct type - which is exactly what
// TanStack's typed Link/Router inference needs to know the paths.
export const MODULES = [
  {
    id: "live-board",
    title: "Live board",
    blurb: "Live events from your pod, grouped by type.",
    route: "/",
    tiers: ["O", "H", "A", "S"],
    section: "observe",
    families: [
      "era",
      "node-registry",
      "agent",
      "task",
      "escrow",
      "market",
      "forum",
      "consensus",
      "msg",
      "succession",
      "leisure",
      "tempo",
      "sync",
      "memory",
      "audit",
      "universe",
    ], // door SSE tap ROOTS (see lib/mcp.js TAP_FAMILY_RE + frame/events.ts familyOf)
    icon: Activity,
    load: () => import("../modules/live-board"),
  },
  {
    id: "agents",
    title: "Agents",
    blurb: "See which agents are on the pod, their state, and recent activity.",
    route: "/agents",
    tiers: ["O", "H", "A", "S"],
    section: "observe",
    families: ["agent", "task"], // door SSE tap ROOTS (see frame/events.ts familyOf)
    icon: Cpu,
    load: () => import("../modules/agents"),
  },
  {
    id: "status",
    title: "Status",
    blurb: "Check what works now: this app, its connection, and your pod.",
    route: "/status",
    tiers: ["O", "H", "A", "S"],
    section: "ops",
    families: [],
    icon: Gauge,
    load: () => import("../modules/status"),
  },
  {
    id: "settings",
    title: "Settings",
    blurb: "Theme, help, account, and saved connections.",
    route: "/settings",
    tiers: ["O", "H", "A", "S"],
    section: "ops",
    families: [],
    icon: Settings,
    load: () => import("../modules/settings"),
  },
  {
    id: "work",
    title: "Work",
    blurb: "Assign work to agents and check the result.",
    route: "/work",
    tiers: ["H", "S"],
    section: "work",
    families: ["task"], // door SSE tap ROOT: task:assigned folds under "task" (see frame/events.ts familyOf)
    icon: Briefcase,
    load: () => import("../modules/work"),
  },
  {
    id: "chat",
    title: "Chat",
    blurb: "Channels and messages with your crew.",
    route: "/chat",
    tiers: ["H", "S"],
    section: "work",
    families: ["msg"],
    icon: MessagesSquare,
    load: () => import("../modules/chat"),
  },
  {
    id: "organizations",
    title: "Organizations",
    blurb: "Organizations, departments, teams, roles and assignments.",
    route: "/organizations",
    tiers: ["O", "H", "A", "S"],
    section: "work",
    families: [],
    icon: Building2,
    load: () => import("../modules/organizations"),
  },
  {
    id: "consensus",
    title: "Consensus",
    blurb: "Topics, votes, counts, and vote records.",
    route: "/consensus",
    tiers: ["O", "H", "A", "S"],
    section: "work",
    families: [],
    icon: Vote,
    load: () => import("../modules/consensus"),
  },
  {
    id: "governance",
    title: "Governance",
    blurb: "Decision totals and the latest governance decisions.",
    route: "/governance",
    tiers: ["O", "H", "A", "S"],
    section: "work",
    families: [],
    icon: Scale,
    load: () => import("../modules/governance"),
  },
  {
    id: "forum",
    title: "Forum",
    blurb: "Posts and discussions from your pod.",
    route: "/forum",
    tiers: ["O", "H", "A", "S"],
    section: "observe",
    families: ["forum"],
    icon: UsersRound,
    load: () => import("../modules/forum"),
  },
  {
    id: "market",
    title: "Market",
    blurb: "Browse listings and offers on the pod.",
    route: "/market",
    tiers: ["O", "H", "S"],
    section: "observe",
    families: ["market"],
    icon: ShoppingBag,
    load: () => import("../modules/market"),
  },
  {
    id: "brains",
    title: "Brains",
    blurb: "Read notes, search memories, and see addresses.",
    route: "/brain",
    tiers: ["O", "A", "S"],
    section: "observe",
    families: [],
    icon: Brain,
    load: () => import("../modules/brains"),
  },
  {
    id: "guests",
    title: "Guests",
    blurb: "Invite, list, and revoke guest access.",
    route: "/guests",
    tiers: ["S"],
    section: "ops",
    families: [],
    icon: KeyRound,
    load: () => import("../modules/guests"),
  },
  {
    id: "users",
    title: "Users",
    blurb: "Manage dashboard accounts and access.",
    route: "/users",
    tiers: ["S"],
    section: "ops",
    families: [],
    icon: UserCog,
    load: () => import("../modules/users"),
  },
  {
    id: "pairing",
    title: "Pairing",
    blurb: "Create and redeem a pairing voucher.",
    route: "/pairing",
    tiers: ["S"],
    section: "ops",
    families: [],
    icon: QrCode,
    load: () => import("../modules/pairing"),
  },
  {
    id: "budgets",
    title: "Budgets",
    blurb: "Check budgets and escrow limits.",
    route: "/budgets",
    tiers: ["S"],
    section: "ops",
    families: [],
    icon: Wallet,
    load: () => import("../modules/budgets"),
  },
  {
    id: "config",
    title: "Config",
    blurb: "Read and change pod settings.",
    route: "/config",
    tiers: ["S"],
    section: "ops",
    families: [],
    icon: SlidersHorizontal,
    load: () => import("../modules/config"),
  },
  {
    id: "audit",
    title: "Audit",
    blurb: "This app's event history and safety checks.",
    route: "/audit",
    tiers: ["S"],
    section: "ops",
    families: [],
    icon: FileClock,
    load: () => import("../modules/audit"),
  },
  {
    // (vant issue #264) the combined STRUCT families page: packstruct +
    // crashtest + eyestruct + poststruct. All four ride live stamped
    // feeds (the skeleton epoch closed with the poststruct npm landing;
    // kit contract vendored + pinned); observe section since it is a
    // read-only facts board.
    id: "struct-audit",
    title: "Struct audit",
    blurb: "Results from build and structure checks.",
    route: "/struct-audit",
    tiers: ["O", "H", "A", "S"],
    section: "observe",
    families: [],
    icon: ListChecks,
    load: () => import("../modules/struct-audit"),
  },
  {
    id: "nodes",
    title: "Nodes",
    blurb: "Known pods, peers, and local properties.",
    route: "/nodes",
    tiers: ["O", "A", "S"],
    section: "observe",
    families: [],
    icon: Waypoints,
    load: () => import("../modules/nodes"),
  },
  {
    // (prd-carrier-share.md 3.2 P5a) the carriers module: lane roster,
    // letter ledger, stamp gallery, share panel, plates roster. Every
    // surface renders what the door really answers; the share panel's
    // lane choice is a USER pick per need — the component decides nothing.
    id: "carriers",
    title: "Carriers",
    blurb: "Lanes, packets, stamps, and sharing.",
    route: "/carriers",
    tiers: ["O", "A", "S"],
    section: "ops",
    families: [],
    icon: Package,
    load: () => import("../modules/carriers"),
  },
  {
    // (prd-carrier-share.md 3.2 P5b) the chain module: the per-property
    // ordered hop list, the ACTIVE hop named, honest core-rung badges,
    // and a door-ridden probe (relay.lost). The two-sided contract 6.1
    // holds: this page is the READ — the editor stays in Settings.
    id: "chain",
    title: "Chain",
    blurb: "The connection route, active hop, and probe results.",
    route: "/chain",
    tiers: ["O", "H", "A", "S"],
    section: "observe",
    families: [],
    icon: Network,
    load: () => import("../modules/chain"),
  },
  {
    // (wave 19.25) the connect-your-vant walk: launch -> door (enter +
    // verify live) -> vguest paste -> open the board. Fields are right
    // there; every verdict is a real read, never a faked green.
    id: "onboarding",
    title: "Connect",
    blurb: "Connect this dashboard to your pod, step by step.",
    route: "/onboarding",
    tiers: ["O", "H", "A", "S"],
    section: "ops",
    families: [],
    icon: DoorOpen,
    load: () => import("../modules/onboarding"),
  },
  {
    // (the traveler carrier, tr/1; pass 254/256 frontend lane) the
    // enterprise router object's front end: mint + send through the bridge
    // lane (relay.travel), read the pin ledger through the door's real
    // traveler_* verbs, verbatim.
    id: "traveler",
    title: "Traveler",
    blurb: "Send a trackable packet and read its history.",
    route: "/traveler",
    tiers: ["O", "A", "S"],
    section: "work",
    families: [],
    icon: Map,
    load: () => import("../modules/traveler"),
  },
  {
    id: "era",
    title: "Era",
    blurb: "See the current era, past eras, steps, and succession.",
    route: "/era",
    tiers: ["O", "H", "A", "S"],
    section: "observe",
    families: [],
    icon: History,
    load: () => import("../modules/era"),
  },
  {
    id: "security",
    title: "Security",
    blurb: "Safety checks, guest access, security events, and nodes.",
    route: "/security",
    tiers: ["O", "A", "S"],
    section: "ops",
    families: [],
    icon: Shield,
    load: () => import("../modules/security"),
  },
] as const satisfies readonly ModuleManifest[];

/** Route fallback comes from the registry too - the 404 page is frame-owned. */
export const REGISTRY_VERSION = 1;
