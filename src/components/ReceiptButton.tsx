"use client";
import { useRouter } from "next/navigation";
import { ReceiptText } from "lucide-react";
import { toast } from "sonner";
import type { ReceiptPayload } from "@/lib/types";
import { saveReceiptDraft } from "@/lib/solana/receipt-draft";
import { Button } from "@/components/ui/button";

/** Opens /receipts with the payload prefilled. `build` is called on click so createdAt is fresh. */
export default function ReceiptButton({ build, label = "Write receipt", disabled = false }: { build: () => Omit<ReceiptPayload, "createdAt">; label?: string; disabled?: boolean }) {
  const router = useRouter();
  return (
    <Button
      variant="outline"
      disabled={disabled}
      onClick={() => {
        saveReceiptDraft({ ...build(), createdAt: Math.floor(Date.now() / 1000) });
        toast.success("Receipt draft saved", { description: "Opening Receipts with this result prefilled." });
        router.push("/receipts");
      }}
    >
      <ReceiptText aria-hidden />
      {label}
    </Button>
  );
}
