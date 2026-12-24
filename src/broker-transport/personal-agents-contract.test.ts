// The desktop's personal agents against the phone's half of the contract
// (vendor/personal-agents.ts). The shape checks are compile-time: `npm run build`
// typechecks this file, so a field the phone reads that the desktop renames or
// retypes fails the build, not the phone's Agents page.

import { describe, expect, it } from "vitest";
import {
  FREEABLE_ACTIONS as PHONE_FREEABLE, isPersonalAgentsChangedFrame, parsePersonalAgent,
  type PersonalAgent, type PersonalAgentActivity, type PersonalAgentBrowser, type PersonalAgentApprovalRow, type PersonalAgentCapability, type PersonalAgentPatch,
} from "./vendor/protocol.js";
import { FREEABLE_ACTIONS } from "../agents/types.js";
import type { PersonalAgentView, updatePersonalAgent } from "../agents/personal.js";
import type { ActivityEntry } from "../agents/activity.js";
import type { ApprovalRecordRow } from "../agents/approval-record.js";
import type { CapabilityView } from "../agents/personal-capabilities.js";
import type { AgentBrowserState } from "../agents/personal-browser-admin.js";
import { PERSONAL_AGENTS_CHANGED_FRAME } from "../agents/personal-agent-save.js";
import { ChatBridge, type LoopbackChatSocket } from "./chat-bridge.js";
import type { ControlTransport } from "../screen-stream/peer.js";

// What the desktop sends fits what the phone reads.
type ListRow = PersonalAgentView & { working: boolean };
const rowFits: PersonalAgent = {} as ListRow;
const activityFits: PersonalAgentActivity = {} as ActivityEntry;
const approvalFits: PersonalAgentApprovalRow = {} as ApprovalRecordRow;
const capabilityFits: PersonalAgentCapability = {} as CapabilityView;
const browserFits: PersonalAgentBrowser = {} as AgentBrowserState;
// Every field the phone may change is one the desktop's change takes.
type DesktopPatchKeys = keyof Parameters<typeof updatePersonalAgent>[1];
const patchFits: DesktopPatchKeys[] = [] as Array<keyof PersonalAgentPatch>;
void [rowFits, activityFits, approvalFits, capabilityFits, browserFits, patchFits];

describe("personal agents contract with the phone", () => {
  it("the phone frees exactly the actions the desktop can free", () => {
    expect([...PHONE_FREEABLE]).toEqual([...FREEABLE_ACTIONS]);
  });

  it("a desktop row parses whole on the phone", () => {
    const row: ListRow = {
      id: "tpl-1", name: "Steve", icon: "S", description: "Email", instructions: "Be brief.", chatId: "chat-1", working: true,
      jobs: [{ id: "job-1", name: "Email", purpose: "Mail.", schedule: "every day at 08:00", paused: true, triggers: [{ id: "t1", kind: "webhook" }], freed: { actions: ["publish"] } }],
      connectors: ["integration:email"], connectorTools: { "integration:email": ["email_read"] }, freed: { actions: ["external-comms"], delete: true },
      browser: "shared", blockedSites: ["a.example"], trustedSites: ["b.example"], helpers: [], tools: ["memory_search"], version: "1766570000000",
    };
    expect(parsePersonalAgent(JSON.parse(JSON.stringify(row)))).toEqual(row);
  });

  it("the desktop's agents-changed frame is the one the phone refreshes on, and the chat bridge relays it", () => {
    expect(isPersonalAgentsChangedFrame(PERSONAL_AGENTS_CHANGED_FRAME)).toBe(true);
    let toServer: ((text: string) => void) | null = null;
    let opened: (() => void) | null = null;
    const loopback: LoopbackChatSocket = {
      send: () => {}, onOpen: (h) => { opened = h; }, onMessage: (h) => { toServer = h; }, onClose: () => {}, close: () => {},
    };
    const sent: string[] = [];
    const transport: ControlTransport = { send: (text) => { sent.push(text); }, onMessage: () => {}, onClose: () => {} };
    new ChatBridge({ openLoopback: () => loopback }).attach(transport);
    opened!();
    toServer!(JSON.stringify(PERSONAL_AGENTS_CHANGED_FRAME));
    expect(sent.map((s) => JSON.parse(s)).some(isPersonalAgentsChangedFrame)).toBe(true);
  });
});
