// A tiny language server for the tests of src/lsp.rs.
let data = Buffer.alloc(0);
const send = (message) => {
  const text = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
  process.stdout.write(`Content-Length: ${text.length}\r\n\r\n`);
  process.stdout.write(text);
};
const at = (line, character) => ({ line, character });
const answers = {
  initialize: () => ({ capabilities: { documentFormattingProvider: true } }),
  "textDocument/completion": () => ({ items: [{ label: "print", kind: 3, insertText: "print($1)", insertTextFormat: 2 }] }),
  "textDocument/hover": () => ({ contents: { kind: "markdown", value: "```rust\nfn a()\n```\n---\nSays hi" } }),
  "textDocument/definition": ({ textDocument }) => [{ uri: textDocument.uri.replace("a.rs", "b.rs"), range: { start: at(4, 0), end: at(4, 1) } }],
  "textDocument/references": ({ textDocument }) => [{ uri: textDocument.uri, range: { start: at(0, 3), end: at(0, 4) } }, { uri: textDocument.uri.replace("a.rs", "b.rs"), range: { start: at(4, 0), end: at(4, 1) } }],
  "textDocument/rename": ({ textDocument, newName }) => ({
    changes: { [textDocument.uri]: [{ range: { start: at(0, 3), end: at(0, 4) }, newText: newName }] },
    documentChanges: [{ textDocument: { uri: textDocument.uri.replace("a.rs", "b.rs") }, edits: [{ range: { start: at(4, 0), end: at(4, 1) }, newText: newName }] }],
  }),
  "textDocument/formatting": () => [{ range: { start: at(0, 0), end: at(0, 1) }, newText: "x" }],
};
function take({ id, method, params }) {
  if (method === "textDocument/didOpen") {
    // Asks something first, as real servers do.
    send({ id: "q1", method: "workspace/configuration", params: { items: [{}, {}] } });
  }
  const text = method === "textDocument/didOpen" ? params.textDocument.text : method === "textDocument/didChange" ? params.contentChanges[0].text : "";
  const from = text.indexOf("bad");
  if (from >= 0) {
    send({ method: "textDocument/publishDiagnostics", params: { uri: params.textDocument.uri, diagnostics: [
      { range: { start: at(0, from), end: at(0, from + 3) }, severity: 1, message: "bad word" },
      { range: { start: at(0, 0), end: at(0, 1) }, severity: 4, message: "a hint" },
    ] } });
  }
  if (method === "textDocument/didChange" && params.contentChanges[0].text === "crash") process.exit(1);
  if (id !== undefined && answers[method]) send({ id, result: answers[method](params) });
}
process.stdin.on("data", (chunk) => {
  data = Buffer.concat([data, chunk]);
  for (;;) {
    const end = data.indexOf("\r\n\r\n");
    if (end < 0) return;
    const size = Number(/Content-Length: (\d+)/i.exec(data.subarray(0, end).toString())[1]);
    if (data.length < end + 4 + size) return;
    const message = JSON.parse(data.subarray(end + 4, end + 4 + size).toString());
    data = data.subarray(end + 4 + size);
    take(message);
  }
});
