import { ACTIONS_CORS_HEADERS, type ActionsJson } from "@solana/actions";

/** Solana Actions discovery file (https://solana.com/docs/advanced/actions#actionsjson). */
export function GET() {
  const payload: ActionsJson = {
    rules: [
      // Share a plain page URL like https://host/risk/<pool-or-mint> and wallets/Blink clients map it to the Action API.
      { pathPattern: "/risk/*", apiPath: "/api/actions/riskcard?pool=$1" },
      // Idempotent rule so Action URLs themselves are recognised.
      { pathPattern: "/api/actions/**", apiPath: "/api/actions/**" },
    ],
  };
  return Response.json(payload, { headers: ACTIONS_CORS_HEADERS });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: ACTIONS_CORS_HEADERS });
}
