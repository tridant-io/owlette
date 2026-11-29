import type { ComponentProps } from 'react';
import { Label } from '@/components/ui/label';

/**
 * the visible label an admin toolbar control wears on its left, as the users page's toolbar
 * label does: muted, and a click on it works the control. the admin site picker and the
 * activity page's filters share it, so every labelled picker in a toolbar reads alike.
 */
export function ToolbarLabel(props: ComponentProps<typeof Label>) {
  return <Label {...props} className="shrink-0 cursor-pointer text-sm text-muted-foreground" />;
}
