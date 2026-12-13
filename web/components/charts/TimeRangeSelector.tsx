'use client';

import { ChevronDown } from 'lucide-react';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export type TimeRange = '1h' | '1d' | '1w' | '1m' | '1y' | 'all';

interface TimeRangeSelectorProps {
  value: TimeRange;
  onChange: (range: TimeRange) => void;
  className?: string;
}

const ranges: { value: TimeRange; label: string }[] = [
  { value: '1h', label: 'hour' },
  { value: '1d', label: 'day' },
  { value: '1w', label: 'week' },
  { value: '1m', label: 'month' },
  { value: '1y', label: 'year' },
  { value: 'all', label: 'all' },
];

export function TimeRangeSelector({ value, onChange, className }: TimeRangeSelectorProps) {
  const current = ranges.find(r => r.value === value)?.label;
  return (
    <div role="group" aria-label="time range" className={cn('flex shrink-0 gap-1.5', className)}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost" size="sm"
            aria-label={`time range, ${current}`}
            className="border border-border bg-card text-xs text-muted-foreground has-[>svg]:px-2 @min-[940px]:hidden"
          >
            {current}
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v as TimeRange)}>
            {ranges.map((range) => (
              <DropdownMenuRadioItem key={range.value} value={range.value}>
                {range.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {ranges.map((range) => {
        const isSelected = value === range.value;
        return (
          <Button
            key={range.value}
            variant="ghost"
            size="sm"
            aria-pressed={isSelected}
            aria-label={range.label}
            title={range.label}
            className={cn(
              'hidden @min-[940px]:inline-flex h-8 px-2 @min-[1200px]:px-3 text-xs transition-colors',
              isSelected
                ? 'bg-accent text-foreground border border-transparent ring-1 ring-primary/40'
                : 'bg-card text-muted-foreground border border-border'
            )}
            onClick={() => onChange(range.value)}
          >
            <span className="@max-[1200px]:hidden">{range.label}</span>
            <span className="@min-[1200px]:hidden">{range.value === '1m' ? '1mo' : range.value}</span>
          </Button>
        );
      })}
    </div>
  );
}
