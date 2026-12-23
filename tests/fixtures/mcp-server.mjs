// A tiny tool server for tests: one JSON message per line.
import readline from "node:readline";
const say = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const tool = (name) => ({ name, description: `does ${name}`, inputSchema: { type: "object", properties: { text: { type: "string" } } } });
console.log("a note that is not JSON");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    say({ id: "q1", method: "roots/list" });
    return say({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } } });
  }
  if (method === "tools/list") return params.cursor ? say({ id, result: { tools: [tool("env"), tool("bad name!"), tool("crash")] } }) : say({ id, result: { tools: [tool("echo")], nextCursor: "2" } });
  if (method !== "tools/call") return;
  if (params.name === "crash") process.exit(3);
  const text = params.name === "env" ? Object.keys(process.env).join(",") : params.arguments.text;
  say({ id, result: { content: [{ type: "text", text }, { type: "image", data: "x" }], isError: text === "fail" } });
});
