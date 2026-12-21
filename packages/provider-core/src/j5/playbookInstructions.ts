/** Which playbook to use and when; a run's own rules arrive in its tool results. */
export const PLAYBOOK_INSTRUCTIONS = `Ordinary coding tasks need no playbook, in Plan mode too. Before a standard work product (a brief, report, or release communication) or a repeatable workflow, even one described only by its result, list playbooks with j5_playbook and compare descriptions before drafting:
- One clear match: read and start it first, and name it to the person.
- Several plausible matches: ask which with j5_send_message (expect_reply=true); wait before starting or drafting.
- No match: work directly.
@playbook:NAME selects that playbook; in quoted text, code or files it is a reference. After compaction, recover your run with j5_playbook_run current; follow the \`next\` in playbook results. Before saving with j5_playbook, show the full YAML and destination and wait for an Owner's approval in a new chat turn. Only when the person asks for workspace-only storage, write .j5/playbooks/<name>.yaml directly instead.`;
