"use client";

import React, { useState } from "react";
import { Loader2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogCancel,
  AlertDialogAction,
} from "@karrio/ui/components/ui/alert-dialog";
import { Input } from "@karrio/ui/components/ui/input";
import { Label } from "@karrio/ui/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@karrio/ui/components/ui/select";
import {
  CONFIRMATION_SOURCES,
  composeConfirmationReason,
} from "@karrio/ui/components/address-confirmation";

interface AddressConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  // Receives the composed reason ("Verified via <source>: <note>"). A
  // promise keeps the dialog open until it settles; only a fulfilled one
  // closes it (same contract as ReasonPromptDialog).
  onConfirm: (reason: string) => void | Promise<unknown>;
  isLoading?: boolean;
  // "This also releases: …" / "No other orders", from the ERP's read-only
  // confirmation scope; null while unknown, and then nothing is shown.
  alsoReleases?: string | null;
}

// "Address is correct": overrules Google's hint for every order on this
// address, so the record must say HOW it was verified. A source is
// mandatory; the free text is optional except for "Other".
export function AddressConfirmDialog({
  open,
  onOpenChange,
  onConfirm,
  isLoading = false,
  alsoReleases = null,
}: AddressConfirmDialogProps) {
  const [source, setSource] = useState<string>("");
  const [detail, setDetail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const busy = isLoading || submitting;
  const composed = composeConfirmationReason(source, detail);

  const reset = () => {
    setSource("");
    setDetail("");
    setError(null);
  };

  const handleSubmit = async () => {
    if (busy) return;
    if (!composed.ok) {
      setError(composed.error);
      return;
    }
    setError(null);
    const result = onConfirm(composed.reason);
    if (!(result instanceof Promise)) {
      reset();
      onOpenChange(false);
      return;
    }
    setSubmitting(true);
    try {
      await result;
      reset();
      onOpenChange(false);
    } catch {
      // Toasted by the caller; keep the input for a retry.
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Address is correct</AlertDialogTitle>
          <AlertDialogDescription>
            Overrules Google's hint for every order shipping to this address.
            Say how you verified it; it goes on the record. ERPNext re-checks
            the verdict, releases the order and rebuilds this shipment; you are
            taken to the new draft.
          </AlertDialogDescription>
          {!alsoReleases && (
            <p className="text-sm text-muted-foreground">
              ERPNext names the other orders it releases in the confirmation.
            </p>
          )}
          {alsoReleases && (
            <p className="text-sm font-medium" data-testid="also-releases">
              {alsoReleases}
            </p>
          )}
        </AlertDialogHeader>

        <div className="space-y-4 py-2">
          <div>
            <Label>How was this address verified?</Label>
            <Select
              value={source}
              onValueChange={(value: string) => {
                setSource(value);
                setError(null);
              }}
              disabled={busy}
            >
              <SelectTrigger className="mt-1" aria-label="Verification source">
                <SelectValue placeholder="Pick a source" />
              </SelectTrigger>
              <SelectContent>
                {CONFIRMATION_SOURCES.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label>Details{source === "Other" ? "" : " (optional)"}</Label>
            <Input
              value={detail}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                setDetail(e.target.value)
              }
              onKeyDown={(e: React.KeyboardEvent) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleSubmit();
                }
              }}
              placeholder="e.g. door number 13H visible, customer confirmed by phone"
              className="mt-1"
              disabled={busy}
            />
            {error && <p className="text-xs text-destructive mt-1">{error}</p>}
          </div>
        </div>

        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={(event: React.MouseEvent) => {
              // Radix closes on Action click unless prevented; the submit
              // decides when to close.
              event.preventDefault();
              handleSubmit();
            }}
            disabled={busy || !composed.ok}
          >
            {busy ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Confirming in ERPNext…
              </>
            ) : (
              "Confirm address"
            )}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export default AddressConfirmDialog;
