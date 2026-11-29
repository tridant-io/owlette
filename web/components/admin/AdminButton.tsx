'use client';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { ComponentProps } from 'react';

// Pre-wired admin button variants — eliminates verbose className strings throughout admin pages.
// Use these instead of raw <Button variant="outline" className="border-border bg-...">
// Each sets only a resting look: the hover is its button.tsx variant's sweep.

const VARIANTS = {
  outline: { variant: 'outline', className: 'border-border bg-background text-foreground' },
  card:    { variant: 'outline', className: 'border-border bg-card text-foreground' },
  danger:  { variant: 'outline-destructive', className: 'border-border' },
  primary: { variant: 'default', className: '' },
} as const;

type AdminVariant = keyof typeof VARIANTS;

type AdminButtonProps = Omit<ComponentProps<typeof Button>, 'variant'> & {
  adminVariant: AdminVariant;
};

export function AdminButton({ adminVariant, className, ...props }: AdminButtonProps) {
  const { variant, className: look } = VARIANTS[adminVariant];
  return <Button variant={variant} className={cn(look, className)} {...props} />;
}
