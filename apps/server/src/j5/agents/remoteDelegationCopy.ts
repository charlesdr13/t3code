export const remoteWorktreeRefusal = (message: string) =>
  message.replace(
    "t3_thread_launch with environmentId and a worktree workspaceStrategy",
    'j5_spawn_agent only for an explicitly requested Peer Agent, with environment_id, project_id and workspace: { type: "worktree", base_ref: "<branch or commit>" }',
  );
