"use client";
import { useRouter } from "next/navigation";
import type { ReceiptPayload } from "@/lib/types";
import { saveReceiptDraft } from "@/lib/solana/receipt-draft";

/** Opens /receipts with the payload prefilled. `build` is called on click so createdAt is fresh. */
export default function ReceiptButton({ build, label = "Write receipt" }: { build: () => Omit<ReceiptPayload, "createdAt">; label?: string }) {
  const router = useRouter();
  return (
    <button
      className="btn-alt"
      onClick={() => {
        saveReceiptDraft({ ...build(), createdAt: Math.floor(Date.now() / 1000) });
        router.push("/receipts");
      }}
    >
      {label}
    </button>
  );
}
