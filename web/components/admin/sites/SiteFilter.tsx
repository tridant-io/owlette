'use client';

import { useRef } from 'react';
import { Search, X } from 'lucide-react';
import type { Site } from '@/hooks/useFirestore';
import { Input } from '@/components/ui/input';

/**
 * whether a site matches a query, in any case: its name, id or timezone (none
 * reads as UTC), and for a superadmin its owner's email (`useSiteOwnerEmail`, ''
 * for anyone else).
 */
export function siteMatches(site: Site, query: string, ownerEmail: string): boolean {
  const q = query.toLowerCase();
  return (
    site.name.toLowerCase().includes(q) ||
    site.id.toLowerCase().includes(q) ||
    (site.timezone || 'UTC').toLowerCase().includes(q) ||
    ownerEmail.toLowerCase().includes(q)
  );
}

/**
 * the filter over a list of sites, for an admin page header's toolbar (admin
 * panel → sites and → swoop). the page shows it only with two or more sites, so
 * a hidden one never narrows the list. escape clears it.
 */
export function SiteFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    // no autofocus: on a phone it would raise the keyboard
    <div className="relative min-w-0 flex-1 md:w-64 md:flex-none">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={inputRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onChange('');
        }}
        placeholder="filter sites…"
        aria-label="filter sites"
        autoComplete="off"
        className="border-border bg-card pl-9 pr-8 text-foreground"
      />
      {value && (
        <button
          type="button"
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
          aria-label="clear filter"
          className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
