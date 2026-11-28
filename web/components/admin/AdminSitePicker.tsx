'use client';

import { useId } from 'react';
import { SitePicker } from '@/components/SitePicker';
import { Label } from '@/components/ui/label';

/**
 * an admin page's site field, for its header's toolbar: the site picker with a
 * visible "site" label on its left that names it. the two share one box, so a
 * phone's wrapping toolbar can never put the label on a row of its own.
 */
export function AdminSitePicker({
  sites,
  value,
  onChange,
}: {
  sites: readonly { id: string; name: string }[];
  value: string;
  onChange: (siteId: string) => void;
}) {
  const id = useId();
  const labelId = `${id}-label`;
  return (
    <div className="flex flex-1 items-center gap-2 sm:flex-none">
      {/* the users page's toolbar label: muted, and a click on it works the control */}
      <Label id={labelId} htmlFor={id} className="shrink-0 cursor-pointer text-sm text-muted-foreground">
        site
      </Label>
      {/* w-0 below sm: flex-1 sizes it, so a long site name can't widen the box and push
          the toolbar's next button onto a row of its own */}
      <SitePicker
        id={id}
        aria-labelledby={labelId}
        sites={sites}
        value={value}
        onChange={onChange}
        className="w-0 min-w-32 flex-1 sm:w-[180px] sm:flex-none"
      />
    </div>
  );
}
