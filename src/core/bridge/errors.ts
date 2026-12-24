import type { AgentAuditStatus } from "../../types";

export class BridgeControlError extends Error {
  readonly code: string;
  readonly auditStatus: AgentAuditStatus;

  constructor(code: string, auditStatus: AgentAuditStatus, message: string) {
    super(message);
    this.name = "BridgeControlError";
    this.code = code;
    this.auditStatus = auditStatus;
  }
}
