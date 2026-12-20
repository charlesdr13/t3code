// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type { Inputs } from "./records.ts";
import type { Command } from "./scheduler.ts";

const protocol = 1;
export const root = NodePath.join(NodeOS.homedir(), ".j5-evals");
const socket = NodePath.join(root, "scheduler.sock");
export type Request = (
  | { command: "submit"; inputs: Omit<Inputs, "capacity"> }
  | { command: Command; id: string; jobId?: string | undefined; caseId?: string | undefined }
) & { tokenFile?: string | undefined };
export const init = () => {
  NodeFS.mkdirSync(root, { recursive: true, mode: 0o700 });
  const info = NodeFS.lstatSync(root);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error("The eval directory must be private and owned by you: " + root);
};

const connect = () =>
  new Promise<NodeNet.Socket | undefined>((resolve, reject) => {
    const client = NodeNet.connect(socket);
    const onError = (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(undefined);
      else reject(error);
    };
    client.once("error", onError);
    client.once("connect", () => {
      client.off("error", onError);
      resolve(client);
    });
  });

const launch = () =>
  new Promise<void>((resolve, reject) => {
    // A new session alone still belongs to the submitting agent's systemd scope.
    const runtime = process.env.XDG_RUNTIME_DIR;
    const scope =
      process.platform === "linux" &&
      runtime &&
      NodeFS.existsSync(NodePath.join(runtime, "systemd/private")) &&
      process.env.PATH?.split(NodePath.delimiter).some((dir) =>
        NodeFS.existsSync(NodePath.join(dir, "systemd-run")),
      );
    const args = [NodePath.join(import.meta.dirname, "launch.ts"), "daemon"];
    const child = NodeChildProcess.spawn(
      scope ? "systemd-run" : process.execPath,
      scope ? ["--user", "--scope", "--quiet", "--collect", "--", process.execPath, ...args] : args,
      { detached: true, cwd: root, stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Scheduler exited before binding its socket.")));
    child.once("message", (reply: { error?: string }) => {
      child.disconnect();
      child.unref();
      if (reply.error) reject(new Error(reply.error));
      else resolve();
    });
  });

export const request = async (message: Request) => {
  let client = await connect();
  if (!client) {
    await launch();
    client = await connect();
  }
  if (!client) throw new Error("Scheduler unavailable.");
  client.write(JSON.stringify({ protocol, message }) + "\n");
  let data = "";
  for await (const chunk of client.setEncoding("utf8")) data += chunk;
  if (!data) throw new Error("Scheduler disconnected. Check run status before retrying.");
  const reply = JSON.parse(data) as { error?: string; value: unknown };
  if (reply.error) throw new Error(reply.error);
  return reply.value;
};

export const serve = async (
  handler: (message: Request) => unknown,
  busy: () => boolean,
  prepare: () => Promise<void>,
) => {
  // An empty SQLite file provides a crash-released OS lock on Linux and macOS. No data is stored.
  const lock = new NodeSqlite.DatabaseSync(NodePath.join(root, "startup.lock"), { timeout: 30000 });
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const existing = await connect();
    if (existing) {
      existing.destroy();
      return;
    }
    NodeFS.rmSync(socket, { force: true });
    await prepare();
    let clients = 0;
    const server = NodeNet.createServer((client) => {
      clients++;
      client.once("close", () => clients--);
      client.on("error", () => {});
      let data = "";
      client.setEncoding("utf8").on("data", (chunk) => {
        data += chunk;
        if (!data.includes("\n")) return;
        client.pause();
        try {
          const input = JSON.parse(data) as { protocol: number; message: Request };
          if (input.protocol !== protocol)
            throw new Error(
              "Incompatible scheduler protocol. Let active runs drain before retrying.",
            );
          client.end(JSON.stringify({ value: handler(input.message) }));
        } catch (cause) {
          client.end(
            JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause) }),
          );
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    let idle = false;
    const timer = setInterval(() => {
      if (clients || busy()) {
        idle = false;
        return;
      }
      if (!idle) {
        idle = true;
        return;
      }
      clearInterval(timer);
      server.close();
    }, 15000);
  } finally {
    lock.close();
  }
};
