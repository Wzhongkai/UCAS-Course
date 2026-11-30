import { NextResponse } from "next/server";
import { handleQqGroupGet, handleQqGroupPost } from "../../../qq-group/remote-proxy.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request) {
  const result = await handleQqGroupGet(request);
  return NextResponse.json(result.body, { status: result.status, headers: NO_STORE });
}

export async function POST(request) {
  const result = await handleQqGroupPost(request);
  return NextResponse.json(result.body, { status: result.status, headers: NO_STORE });
}
