import { NextResponse } from "next/server";
import { errorResponse, getDataset, getEval, getModel } from "@/lib/server/dataset";

export const runtime = "nodejs";

/** Kaplan-Meier curves (overall + per stratum) and model metrics, precomputed by scripts/train.ts. */
export async function GET() {
  try {
    const [ev, ds, model] = await Promise.all([getEval(), getDataset(), getModel().catch(() => null)]);
    const { overall, strata, metrics, ...rest } = ev;
    return NextResponse.json({
      points: overall ?? [], // overall KM curve (SurvivalPoint[])
      overall: overall ?? [],
      strata: strata ?? {},
      metrics: metrics ?? null,
      extra: rest,
      dataVersion: ds.dataVersion,
      snapshot: ds.file,
      pools: ds.pools.length,
      modelVersion: model?.modelVersion ?? null,
    });
  } catch (e) {
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
