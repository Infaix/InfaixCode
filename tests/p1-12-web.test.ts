import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isBlockedAddress, webFetch, webSearch, htmlToText , pinnedFetch } from "../packages/runtime/src/tools/web.ts";

describe("isBlockedAddress", () => {
  it("blocks IPv4 loopback", () => {
    assert.equal(isBlockedAddress("127.0.0.1"), true);
    assert.equal(isBlockedAddress("127.1.1.1"), true);
  });

  it("blocks IPv4 private ranges", () => {
    assert.equal(isBlockedAddress("10.0.0.0"), true);
    assert.equal(isBlockedAddress("10.0.0.5"), true);
    assert.equal(isBlockedAddress("10.255.255.255"), true);
    assert.equal(isBlockedAddress("172.16.0.0"), true);
    assert.equal(isBlockedAddress("172.31.255.255"), true);
    assert.equal(isBlockedAddress("192.168.0.1"), true);
    assert.equal(isBlockedAddress("192.168.255.255"), true);
  });

  it("blocks IPv4 special ranges", () => {
    assert.equal(isBlockedAddress("0.0.0.0"), true);
    assert.equal(isBlockedAddress("0.1.1.1"), true);
    assert.equal(isBlockedAddress("169.254.169.254"), true); // link-local
    assert.equal(isBlockedAddress("100.64.0.0"), true); // CGNAT
    assert.equal(isBlockedAddress("100.127.255.255"), true);
    assert.equal(isBlockedAddress("224.0.0.1"), true); // multicast
    assert.equal(isBlockedAddress("239.255.255.255"), true);
    assert.equal(isBlockedAddress("240.0.0.1"), true); // reserved
    assert.equal(isBlockedAddress("255.255.255.255"), true);
  });

  it("allows public IPv4", () => {
    assert.equal(isBlockedAddress("8.8.8.8"), false);
    assert.equal(isBlockedAddress("1.1.1.1"), false);
    assert.equal(isBlockedAddress("208.67.222.222"), false);
  });

  it("blocks IPv6 loopback and link-local", () => {
    assert.equal(isBlockedAddress("::1"), true);
    assert.equal(isBlockedAddress("fe80::1"), true);
    assert.equal(isBlockedAddress("fe80::"), true);
  });

  it("blocks IPv6 unique-local", () => {
    assert.equal(isBlockedAddress("fc00::1"), true);
    assert.equal(isBlockedAddress("fd00::1"), true);
  });

  it("blocks IPv6 multicast", () => {
    assert.equal(isBlockedAddress("ff00::1"), true);
    assert.equal(isBlockedAddress("ff02::1"), true);
  });

  it("blocks IPv4-mapped IPv6 of blocked v4", () => {
    assert.equal(isBlockedAddress("::ffff:127.0.0.1"), true);
    assert.equal(isBlockedAddress("::ffff:10.0.0.1"), true);
    assert.equal(isBlockedAddress("::ffff:192.168.1.1"), true);
  });

  it("allows public IPv4-mapped IPv6", () => {
    assert.equal(isBlockedAddress("::ffff:8.8.8.8"), false);
  });

  it("allows public IPv6", () => {
    assert.equal(isBlockedAddress("2001:4860:4860::8888"), false);
  });
});

describe("htmlToText", () => {
  it("removes script tags", () => {
    const html = "<p>Hello</p><script>alert('x')</script><p>World</p>";
    const text = htmlToText(html);
    assert(!text.includes("alert"));
    assert(text.includes("Hello"));
    assert(text.includes("World"));
  });

  it("removes style tags", () => {
    const html = "<p>Hello</p><style>body { color: red; }</style><p>World</p>";
    const text = htmlToText(html);
    assert(!text.includes("color"));
  });

  it("removes noscript tags", () => {
    const html = "<p>Hello</p><noscript>fallback</noscript><p>World</p>";
    const text = htmlToText(html);
    assert(!text.includes("fallback"));
  });

  it("preserves block tag boundaries as line breaks", () => {
    const html = "<p>Line 1</p><p>Line 2</p>";
    const text = htmlToText(html);
    assert(text.includes("Line 1"));
    assert(text.includes("Line 2"));
    const lines = text.split("\n");
    assert(lines.length >= 2);
  });

  it("decodes HTML entities", () => {
    const html = "A &amp; B &lt; C &gt; D &quot;E&quot; &#39;F&#39; &nbsp; G";
    const text = htmlToText(html);
    assert(text.includes("A & B"));
    assert(text.includes("< C >"));
    assert(text.includes('"E"'));
    assert(text.includes("'F'"));
  });

  it("decodes numeric entities", () => {
    const html = "&#72;&#101;&#108;&#108;&#111;"; // "Hello"
    const text = htmlToText(html);
    assert(text.includes("Hello"));
  });

  it("decodes hex entities", () => {
    const html = "&#x48;&#x65;&#x6c;&#x6c;&#x6f;"; // "Hello"
    const text = htmlToText(html);
    assert(text.includes("Hello"));
  });

  it("collapses whitespace", () => {
    const html = "<p>Hello    world   test</p>";
    const text = htmlToText(html);
    assert(text.includes("Hello world test"));
    assert(!text.includes("    "));
  });

  it("removes all HTML tags", () => {
    const html = "<div><span>Text</span></div>";
    const text = htmlToText(html);
    assert(text.includes("Text"));
    assert(!text.includes("<"));
  });

  it("handles BR and HR as line breaks", () => {
    const html = "Line 1<br>Line 2<hr/>Line 3";
    const text = htmlToText(html);
    const lines = text.split("\n").filter((l) => l.trim());
    assert(lines.length >= 2);
  });
});

describe("webFetch", () => {
  it("rejects invalid URL", async () => {
    const result = await webFetch({ url: "not a url" });
    assert.equal(result.ok, false);
    assert(result.output.includes("Invalid URL"));
  });

  it("rejects non-http protocol", async () => {
    const result = await webFetch({ url: "ftp://example.com" });
    assert.equal(result.ok, false);
    assert(result.output.includes("Unsupported protocol"));
  });

  it("rejects credentials in URL", async () => {
    const result = await webFetch({ url: "https://user:pass@example.com" });
    assert.equal(result.ok, false);
    assert(result.output.includes("Credentials"));
  });

  it("rejects blocked loopback IP", async () => {
    const result = await webFetch({ url: "http://127.0.0.1/" });
    assert.equal(result.ok, false);
    assert(result.output.includes("Blocked"));
  });

  it("rejects blocked private IP", async () => {
    const result = await webFetch({ url: "http://10.0.0.5/" });
    assert.equal(result.ok, false);
    assert(result.output.includes("Blocked"));
  });

  it("rejects blocked IPv6", async () => {
    const result = await webFetch({ url: "http://[::1]/" });
    assert.equal(result.ok, false);
    assert(result.output.includes("Blocked"));
  });

  it("rejects localhost hostname", async () => {
    const result = await webFetch({ url: "http://localhost/" });
    assert.equal(result.ok, false);
    assert(result.output.includes("localhost"));
  });

  it("rejects hostname resolving to private address", async () => {
    const result = await webFetch(
      { url: "http://example.internal/" },
      {
        lookup: async () => ["10.0.0.1"],
      },
    );
    assert.equal(result.ok, false);
    assert(result.output.includes("Blocked"));
  });

  it("rejects redirect to blocked address", async () => {
    const result = await webFetch(
      { url: "http://example.com/" },
      {
        fetch: async (url: string | Request, opts?: RequestInit) => {
          if (typeof url === "string" && url.includes("example.com")) {
            return new Response(null, {
              status: 302,
              headers: { location: "http://10.0.0.1/" },
            });
          }
          return new Response("error");
        },
      },
    );
    assert.equal(result.ok, false);
    assert(result.output.includes("Blocked"));
  });

  it("includes untrusted marker in output", async () => {
    const result = await webFetch(
      { url: "http://example.com/" },
      {
        fetch: async () => new Response("<p>Content</p>"),
        lookup: async () => ["93.184.216.34"], // Public IP
      },
    );
    assert.equal(result.ok, true);
    assert(result.output.includes("[UNTRUSTED WEB CONTENT"));
  });

  it("converts HTML to text", async () => {
    const result = await webFetch(
      { url: "http://example.com/" },
      {
        fetch: async () =>
          new Response("<p>Hello</p><p>World</p>", {
            headers: { "content-type": "text/html" },
          }),
        lookup: async () => ["93.184.216.34"],
      },
    );
    assert.equal(result.ok, true);
    assert(result.output.includes("Hello"));
    assert(result.output.includes("World"));
  });

  it("truncates when exceeding maxBytes", async () => {
    const longContent = "x".repeat(1_000_100);
    const result = await webFetch(
      { url: "http://example.com/", maxBytes: 1_000 },
      {
        fetch: async () =>
          new Response(longContent, {
            headers: { "content-type": "text/plain" },
          }),
        lookup: async () => ["93.184.216.34"],
      },
    );
    assert.equal(result.ok, true);
    assert(result.output.includes("truncated"));
  });

  it("handles binary content rejection", async () => {
    const result = await webFetch(
      { url: "http://example.com/image.png" },
      {
        fetch: async () =>
          new Response(Buffer.from([0xff, 0xd8]), {
            headers: { "content-type": "image/png" },
          }),
        lookup: async () => ["93.184.216.34"],
      },
    );
    assert.equal(result.ok, false);
    assert(result.output.includes("Binary"));
  });

  it("follows redirects", async () => {
    let callCount = 0;
    const result = await webFetch(
      { url: "http://example.com/" },
      {
        fetch: async (url: string | Request) => {
          callCount++;
          const urlStr = typeof url === "string" ? url : url.url;
          if (urlStr.includes("v1")) {
            return new Response(null, { status: 302, headers: { location: "/v2" } });
          } else if (urlStr.includes("v2")) {
            return new Response("<p>Final</p>", { headers: { "content-type": "text/html" } });
          }
          return new Response(null, { status: 302, headers: { location: "/v1" } });
        },
        lookup: async () => ["93.184.216.34"],
      },
    );
    assert.equal(result.ok, true);
    assert(result.output.includes("Final"));
    assert(callCount >= 2);
  });

  it("handles fetch errors gracefully", async () => {
    const result = await webFetch(
      { url: "http://example.com/" },
      {
        fetch: async () => {
          throw new Error("Network error");
        },
        lookup: async () => ["93.184.216.34"],
      },
    );
    assert.equal(result.ok, false);
    assert(result.output.includes("Error"));
  });
});

describe("webSearch", () => {
  it("formats search results", async () => {
    const backend = async () => [
      { title: "Result 1", url: "http://example.com/1", snippet: "First snippet" },
      { title: "Result 2", url: "http://example.com/2", snippet: "Second snippet" },
    ];
    const result = await webSearch({ query: "test" }, backend);
    assert.equal(result.ok, true);
    assert(result.output.includes("Result 1"));
    assert(result.output.includes("http://example.com/1"));
    assert(result.output.includes("First snippet"));
  });

  it("handles no results", async () => {
    const backend = async () => [];
    const result = await webSearch({ query: "test" }, backend);
    assert.equal(result.ok, true);
    assert(result.output.includes("No results"));
  });

  it("handles missing snippet", async () => {
    const backend = async () => [{ title: "Result", url: "http://example.com" }];
    const result = await webSearch({ query: "test" }, backend);
    assert.equal(result.ok, true);
    assert(result.output.includes("Result"));
    assert(result.output.includes("http://example.com"));
  });

  it("handles backend errors", async () => {
    const backend = async () => {
      throw new Error("Backend failed");
    };
    const result = await webSearch({ query: "test" }, backend);
    assert.equal(result.ok, false);
    assert(result.output.includes("Error"));
  });

  it("numbers results", async () => {
    const backend = async () => [
      { title: "First", url: "http://1.com" },
      { title: "Second", url: "http://2.com" },
      { title: "Third", url: "http://3.com" },
    ];
    const result = await webSearch({ query: "test" }, backend);
    assert.equal(result.ok, true);
    assert(result.output.includes("1."));
    assert(result.output.includes("2."));
    assert(result.output.includes("3."));
  });
});

describe("web_fetch SSRF hardening", () => {
  it("blocks hex/compat/NAT64/unspecified IPv6 forms", () => {
    for (const ip of ["::ffff:7f00:1", "::", "::127.0.0.1", "64:ff9b::a00:1", "[::1]", "0:0:0:0:0:ffff:a9fe:a9fe"]) {
      assert.equal(isBlockedAddress(ip), true, ip);
    }
    assert.equal(isBlockedAddress("64:ff9b::808:808"), false);
    assert.equal(isBlockedAddress("2606:4700::1111"), false);
  });

  it("blocks *.localhost and trailing-dot hosts without resolving", async () => {
    const lookup = async () => { throw new Error("must not resolve"); };
    for (const url of ["http://evil.localhost/", "http://localhost./", "http://[::ffff:7f00:1]/"]) {
      const r = await webFetch({ url }, { lookup, fetch: (async () => { throw new Error("must not fetch"); }) as typeof fetch });
      assert.equal(r.ok, false, url);
    }
  });

  it("re-resolves every redirect hop", async () => {
    const lookup = async (h: string) => (h === "rebind.example" ? ["10.1.2.3"] : ["93.184.216.34"]);
    const fetchFn = (async () =>
      new Response(null, { status: 302, headers: { location: "http://rebind.example/x" } })) as typeof fetch;
    const r = await webFetch({ url: "http://ok.example/" }, { lookup, fetch: fetchFn });
    assert.equal(r.ok, false);
    assert.match(r.output, /Blocked/);
  });
});

describe("pinnedFetch (DNS rebinding)", () => {
  it("refuses to connect when the hostname resolves to a blocked address at connect time", async () => {
    const http = await import("node:http");
    const server = http.createServer((_req, res) => res.end("secret"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    await assert.rejects(pinnedFetch(`http://localhost:${port}/`), /Blocked address/);
    server.close();
  });
});
