export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "intergalactic-wars-game",
        build: "telegram-miniapp-v3-no-html-cache",
      });
    }

    const response = await env.ASSETS.fetch(request);
    const isClientAsset =
      url.pathname.startsWith("/client/") &&
      (url.pathname.endsWith(".js") || url.pathname.endsWith(".css"));
    if (request.method === "GET" && (url.pathname === "/" || url.pathname.endsWith(".html") || isClientAsset)) {
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
      headers.set("Pragma", "no-cache");
      headers.set("Expires", "0");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    return response;
  },
};
