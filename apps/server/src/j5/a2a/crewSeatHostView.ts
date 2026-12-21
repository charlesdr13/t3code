import { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import type { CrewSeatHostView } from "@t3tools/contracts/j5";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CrewThread, CrewSeatHost } from "./AgentCrewInstanceService.ts";

const decodeShell = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadShell)),
);

/** A seat on another machine as its clients show it: what its follower last read there. */
export const crewSeatHostView = (
  member: CrewThread & { readonly host: CrewSeatHost },
  machine: string | null,
): CrewSeatHostView => ({
  environmentId: member.host.environmentId,
  machine,
  threadId: member.threadId,
  notStarted: member.hostFollow?.notStarted ?? true,
  readAt: member.hostFollow?.readAt ?? null,
  goneAt: member.hostFollow?.goneAt ?? null,
  shell:
    member.hostFollow?.shellJson == null
      ? null
      : Option.getOrNull(decodeShell(member.hostFollow.shellJson)),
});
