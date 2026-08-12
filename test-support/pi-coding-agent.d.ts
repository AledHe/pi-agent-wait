declare module "@earendil-works/pi-coding-agent" {
  export interface EventBus {
    on(channel: string, handler: (data: unknown) => void): () => void;
    emit(channel: string, data: unknown): void;
  }

  export interface ExtensionUIContext {
    setWidget(key: string, lines: string[] | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }): void;
    setStatus(key: string, text: string | undefined): void;
  }

  export interface ExtensionContext {
    hasUI: boolean;
    ui: ExtensionUIContext;
    sessionManager: {
      getSessionId(): string;
    };
  }

  export interface ToolResult {
    content: Array<{ type: "text"; text: string }>;
    details?: unknown;
    terminate?: boolean;
  }

  export interface ToolDefinition {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: unknown;
    execute(
      toolCallId: string,
      params: any,
      signal: AbortSignal,
      onUpdate: ((result: ToolResult) => void) | undefined,
      ctx: ExtensionContext,
    ): Promise<ToolResult>;
  }

  export interface ExtensionAPI {
    events: EventBus;
    registerTool(tool: ToolDefinition): void;
    sendMessage(
      message: { customType: string; content: string; display?: boolean; details?: unknown },
      options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
    ): void;
    on(
      event: string,
      handler: (
        event: unknown,
        ctx: ExtensionContext,
      ) =>
        | void
        | { action: "continue" | "handled" | "transform"; text?: string }
        | Promise<void | { action: "continue" | "handled" | "transform"; text?: string }>,
    ): void;
  }
}
