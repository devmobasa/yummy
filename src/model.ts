export type EngineId = "pi" | "codex";

export type EngineOverrides = {
  model?: string;
  reasoning?: string;
};

export type ResumeToken = {
  engine: EngineId;
  value: string;
};

export type ActionPhase = "started" | "updated" | "completed";
export type ActionLevel = "debug" | "info" | "warning" | "error";

export type Action = {
  id: string;
  kind: string;
  title: string;
  detail?: Record<string, unknown>;
};

export type StartedEvent = {
  type: "started";
  engine: EngineId;
  resume: ResumeToken;
  title?: string;
  meta?: Record<string, unknown>;
};

export type ActionEvent = {
  type: "action";
  engine: EngineId;
  action: Action;
  phase: ActionPhase;
  ok?: boolean;
  message?: string;
  level?: ActionLevel;
};

export type CompletedEvent = {
  type: "completed";
  engine: EngineId;
  ok: boolean;
  answer: string;
  resume?: ResumeToken;
  error?: string;
  usage?: Record<string, unknown>;
};

export type TakopiEvent = StartedEvent | ActionEvent | CompletedEvent;
