'use client';

import { useState } from 'react';
import { Crown, ShieldAlert } from 'lucide-react';
import { memberLabel } from '@/components/admin/sites/ChangeAccessDialog';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { SiteMember, UseSiteMembersResult } from '@/hooks/useSiteMembers';
import { toast } from '@/lib/toast';

/**
 * hands the site to `member`, as `POST /api/sites/{siteId}/transfer-ownership` does:
 * their row becomes the owner's, with the whole site and no swoop mode, and the
 * outgoing owner stays on as an admin. `outgoingOwner` names them, or is null when that is you.
 * a billed site's billing stops at the end of its period, and the new owner upgrades again (adr 0018).
 */
export function TransferOwnershipDialog({
  member,
  outgoingOwner,
  billed,
  transferOwnership,
  onOpenChange,
}: {
  member: SiteMember;
  outgoingOwner: string | null;
  billed: boolean;
  transferOwnership: UseSiteMembersResult['transferOwnership'];
  onOpenChange: (open: boolean) => void;
}) {
  const [transferring, setTransferring] = useState(false);
  const label = memberLabel(member);

  const transfer = async () => {
    if (transferring) return;
    setTransferring(true);
    try {
      await transferOwnership(member.uid);
      toast.success('ownership transferred', { description: `${label} now owns this site.` });
      onOpenChange(false);
    } catch (err: unknown) {
      // kept open: the refusal (their plan, say) is theirs to read before trying someone else
      toast.error('could not transfer ownership', {
        description: err instanceof Error ? err.message : String(err),
      });
      setTransferring(false);
    }
  };

  return (
    // the members section mounts this only while open. it stays up until the transfer answers
    <Dialog
      open
      onOpenChange={(open) => {
        if (!transferring) onOpenChange(open);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Crown className="h-5 w-5 text-accent-cyan" />
            transfer ownership
          </DialogTitle>
          {/* an email can be one unbroken word wider than a phone */}
          <DialogDescription className="wrap-anywhere">
            make <strong className="text-foreground">{label}</strong> the owner of this site?
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          they get the whole site and swoop control, whatever their access was, and deleting the site or transferring
          it again becomes theirs to do.
        </p>
        {billed && (
          <p className="text-sm text-muted-foreground">
            its billing stops at the end of the period, and the new owner chooses its plan again.
          </p>
        )}
        <div className="flex items-start gap-2 rounded-lg border border-warning-border bg-warning-surface p-3">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <p className="text-sm text-foreground wrap-anywhere">
            {outgoingOwner
              ? `${outgoingOwner} stays on as an admin.`
              : "you stay on as an admin, and can't take ownership back yourself."}
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={transferring}>
            cancel
          </Button>
          <Button onClick={() => void transfer()} disabled={transferring}>
            <Crown />
            {transferring ? 'transferring…' : 'transfer ownership'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
