export type FindingComponent = "env" | "llm" | "jev" | "audit" | "resources";

export interface Finding {
  level: "error" | "warning";
  component: FindingComponent;
  text: string;
}
