import { isAbsolute, relative } from "path";

export function relativizePath(value: string): string {
  if (!value) return value;
  if (isAbsolute(value)) {
    const rel = relative(process.cwd(), value);
    return rel || value;
  }
  return value;
}

export function relativizeCommand(command: string): string {
  if (!command) return command;
  const parts = command.split(" ");
  if (parts.length === 0) return command;
  const first = parts[0];
  if (isAbsolute(first)) {
    parts[0] = relativizePath(first);
  }
  return parts.join(" ");
}
