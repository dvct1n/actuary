import { NextResponse } from "next/server";
import { errorResponse, getDataset, getEval, getModelFile } from "@/lib/server/dataset";

export const runtime = "nodejs";

/** Kaplan-Meier curves (overall + per stratum) and model metrics, precomputed by scripts/train.ts. */
export async function GET() {
  try {
    const [ev, ds, mf] = await Promise.all([getEval(), getDataset(), getModelFile().catch(() => null)]);
    const { km, ...rest } = ev;
    // Everything except the (large) KM block is evaluation metadata: data quality, deaths, out-of-sample metrics, ablations.
    const strata: Record<string, Record<string, unknown>> = {};
    for (const [kind, groups] of Object.entries(km?.strata ?? {})) {
      strata[kind] = Object.fromEntries(Object.entries(groups).map(([name, c]) => [name, { points: c.points, summary: c.summary }]));
    }
    return NextResponse.json({
      points: km?.overall?.points ?? [], // overall KM curve (SurvivalPoint[], with lower/upper CI)
      overall: km?.overall ?? null, // { summary, points }
      strata, // { stratifier: { group: { points, summary } } }
      kmNote: km?.note ?? null,
      metrics: {
        outOfSample: rest.outOfSample ?? null,
        ageOnlyBaseline: rest.ageOnlyBaseline ?? null,
        ablations: rest.ablations ?? null,
        split: rest.split ?? null,
        deaths: rest.deaths ?? null,
        featureSet: rest.featureSet ?? mf?.featureSet ?? null,
      },
      dataVersion: ds.dataVersion,
      snapshot: ds.file,
      pools: ds.pools.length,
      modelVersion: mf?.model.modelVersion ?? null,
    });
  } catch (e) {
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
