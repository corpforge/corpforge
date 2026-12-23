import http from "node:http";
import type { AddressInfo } from "node:net";

export type FakeModelStep =
  | { text: string }
  | { tool: string; input: Record<string, unknown> }
  | { error: string };

export interface FakeModelRequest {
  newInput: string;
  body: string;
  tools: Array<{ name: string }>;
}

export async function startFakeAnthropicApi(
  respond: (request: FakeModelRequest, index: number) => FakeModelStep,
) {
  const requests: FakeModelRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      const parsed = JSON.parse(body) as {
        model: string;
        messages: Array<{ role: string; content: unknown }>;
        tools?: Array<{ name: string }>;
      };
      const tools = parsed.tools ?? [];
      let step: FakeModelStep = { text: "ok" };
      let index = 0;
      if (tools.some((tool) => tool.name === "Bash")) {
        const lastAssistant = parsed.messages.findLastIndex((message) => message.role === "assistant");
        const newInput = parsed.messages.slice(lastAssistant + 1).map((message) => message.content);
        const request = { newInput: JSON.stringify(newInput), body, tools };
        index = requests.push(request);
        step = respond(request, index - 1);
      }
      if ("error" in step) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: step.error } }));
        return;
      }
      const isTool = "tool" in step;
      const send = (event: Record<string, unknown>) =>
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      send({
        type: "message_start",
        message: {
          id: `msg_${Date.now()}_${index}`, type: "message", role: "assistant", model: parsed.model, content: [],
          stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 },
        },
      });
      send({
        type: "content_block_start",
        index: 0,
        content_block: "tool" in step
          ? { type: "tool_use", id: `toolu_${index}`, name: step.tool, input: {} }
          : { type: "text", text: "" },
      });
      send({
        type: "content_block_delta",
        index: 0,
        delta: "tool" in step
          ? { type: "input_json_delta", partial_json: JSON.stringify(step.input) }
          : { type: "text_delta", text: step.text },
      });
      send({ type: "content_block_stop", index: 0 });
      send({
        type: "message_delta",
        delta: { stop_reason: isTool ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 5 },
      });
      send({ type: "message_stop" });
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
