"use client";
import { useState } from "react";
import { Panel, PlaceholderBadge } from "@/components/Attribution";

export default function Page() {
  const [v, setV] = useState("");
  const [shown, setShown] = useState(false);
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3"><h1 className="text-2xl font-bold">LP Lab</h1><PlaceholderBadge /></div>
      <p className="max-w-3xl text-sm text-zinc-400">Compare fee yield against the pool hazard rate to see if providing liquidity pays after expected death losses.</p>
      <Panel title="Input">
        <div className="flex items-end gap-3">
          <label className="flex-1">Pool address<input value={v} onChange={(e) => setV(e.target.value)} /></label>
          <button className="btn" disabled={!v} onClick={() => setShown(true)}>Run</button>
        </div>
      </Panel>
      <Panel title="Result" badge>
        <p className="text-sm text-zinc-400">{shown ? "Not implemented yet: this module ships in a later tier. No numbers are shown because none are computed." : "Results appear here."}</p>
      </Panel>
    </div>
  );
}
