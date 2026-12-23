import type {
  ConnectionState,
  HarnessProcessor,
  HarnessRun,
  HarnessRunStatus,
  HarnessStep,
  ProtocolEvent,
} from "./types";

export async function request<T = unknown>(
  method: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  return (await window.api.request(method, payload)) as T;
}

export function onEvent(handler: (event: ProtocolEvent) => void): () => void {
  return window.api.onEvent(handler);
}

export function onState(handler: (state: ConnectionState) => void): () => void {
  return window.api.onState(handler);
}

export async function getConnectionState(): Promise<ConnectionState> {
  return window.api.getConnectionState();
}

export async function getLogDir(): Promise<string> {
  return window.api.getLogDir();
}

export async function openPath(target: string): Promise<string> {
  return window.api.openPath(target);
}

export async function openSettings(
  focus?: "cookies" | "network" | "downloadTool" | "download",
): Promise<void> {
  return window.api.openSettings(focus);
}

export async function openExtractWindow(url: string): Promise<void> {
  return window.api.openExtractWindow(url);
}

export async function quitApp(): Promise<void> {
  return window.api.quit();
}

export async function harnessListProcessors(): Promise<HarnessProcessor[]> {
  const reply = await request<{ processors?: unknown }>("harness.listProcessors");
  return Array.isArray(reply?.processors) ? (reply.processors as HarnessProcessor[]) : [];
}

export async function harnessRun(input: {
  taskId: string;
  steps?: HarnessStep[];
  runId?: string;
}): Promise<{ runId: string; status: HarnessRunStatus }> {
  return request("harness.run", input);
}

export async function harnessGetRun(runId: string): Promise<HarnessRun> {
  return request("harness.getRun", { runId });
}

export async function harnessListRuns(input: { taskId?: string; limit?: number } = {}): Promise<HarnessRun[]> {
  const reply = await request<{ runs?: unknown }>("harness.listRuns", input);
  return Array.isArray(reply?.runs) ? (reply.runs as HarnessRun[]) : [];
}

export async function harnessCancelRun(runId: string): Promise<boolean> {
  const reply = await request<{ cancelled?: boolean }>("harness.cancelRun", { runId });
  return reply?.cancelled === true;
}

export function isHarnessRunFinished(run: Pick<HarnessRun, "status" | "active">): boolean {
  return run.status === "completed" || run.status === "failed" || !run.active;
}
