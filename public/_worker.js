export default {
  async fetch(request, env) {
    const ua = (request.headers.get("user-agent") || "").toLowerCase();
    if ((ua.includes("curl") || ua.includes("wget") || ua.includes("httpie")) && new URL(request.url).pathname === "/") {
      const url = new URL(request.url);
      const parsed = parseInt(url.searchParams.get("n") || "1");
      const count = Math.min(Math.max(Number.isFinite(parsed) ? parsed : 1, 1), 100);
      let uuids = [];
      for (let i = 0; i < count; i++) {
        uuids.push(crypto.randomUUID());
      }
      return new Response(uuids.join("\n") + "\n", {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
      });
    }
    return env.ASSETS.fetch(request);
  }
};