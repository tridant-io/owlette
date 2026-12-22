import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-all cursor-pointer disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring/30 focus-visible:ring-ring/20 focus-visible:ring-1 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
  {
    variants: {
      // `btn-sweep` sits on each variant rather than in the base string, because
      // `link` genuinely must NOT have it. Both .btn-sweep and .hl-link are
      // unlayered single-class rules, and .btn-sweep is defined later in
      // globals.css — so on a link-variant button it won the `background-image`
      // cascade and replaced .hl-link's three text-clipped layers with one
      // 0%-wide scrim, while .hl-link's `color: transparent` still applied.
      // Result: link buttons painted no text at all until hovered.
      variant: {
        // No `hover:bg-*` on a call site (a source guard holds that), and none
        // here but row's and chip's: the .btn-sweep scrim (globals.css) is the hover
        // feedback, and a hover:bg would cross-fade the base colour underneath
        // it and muddy the sweep. A call site sets only its resting fill and
        // border. A tinted label is a variant, since outline's dark:hover:text
        // beats a call site's hover:text.
        default: "btn-sweep bg-primary text-primary-foreground",
        destructive:
          "btn-sweep bg-destructive text-danger-solid-foreground focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60",
        // Do NOT reinstate `dark:border-input` here: --input (L≈0.25) against a
        // --card surface (L≈0.23) is a 0.02 delta, i.e. no visible edge, and
        // the control read as a stray background. Inheriting the real --border
        // (L≈0.35) plus a full-strength --input fill is what makes it a button.
        outline:
          "btn-sweep border bg-background shadow-xs hover:text-secondary-foreground dark:bg-input dark:hover:text-secondary-foreground",
        // outline with a tinted label, which keeps its tint on the sweep. the red,
        // cyan and warm take their hover step, brighter by night (cyan and warm
        // also deeper by day), so the label reads on the sweep in both themes.
        // warning has no step and needs none: it holds 4.57:1 on the sweep by day
        "outline-destructive":
          "btn-sweep border bg-background shadow-xs dark:bg-input text-destructive hover:text-danger-bright focus-visible:text-danger-bright",
        "outline-accent":
          "btn-sweep border bg-background shadow-xs dark:bg-input text-accent-cyan hover:text-accent-cyan-hover focus-visible:text-accent-cyan-hover",
        "outline-warm":
          "btn-sweep border bg-background shadow-xs dark:bg-input text-accent-warm hover:text-accent-warm-hover focus-visible:text-accent-warm-hover",
        "outline-warning": "btn-sweep border bg-background shadow-xs dark:bg-input text-warning",
        secondary: "btn-sweep bg-secondary text-secondary-foreground",
        // pressed is a toggle that is on (`aria-pressed`): filled, so a second
        // click reads as turning it off.
        ghost: "btn-sweep hover:text-secondary-foreground aria-pressed:bg-accent aria-pressed:text-accent-foreground",
        // a quiet destructive action, for icon-only controls: red glyph, no fill.
        // swept, it takes danger-bright, which clears aa on the sweep in dark.
        "ghost-destructive": "btn-sweep text-destructive hover:text-danger-bright focus-visible:text-danger-bright",
        // the same, a tinted glyph or label with no fill, in the accent and for a warning
        "ghost-accent": "btn-sweep text-accent-cyan hover:text-accent-cyan-hover focus-visible:text-accent-cyan-hover",
        "ghost-warning": "btn-sweep text-warning",
        // an icon action on a dense list row: a muted glyph that takes the accent
        // on hover. unlike ghost it keeps a hover:bg-muted under the sweep, the
        // look these row buttons had before they had a variant.
        row: "btn-sweep text-muted-foreground hover:bg-muted hover:text-accent-cyan focus-visible:text-accent-cyan",
        // the row's destructive action: the same, with a red glyph. red takes
        // danger-bright, which clears aa over the muted fill and sweep in dark.
        "row-destructive":
          "btn-sweep text-muted-foreground hover:bg-muted hover:text-danger-bright focus-visible:text-danger-bright",
        // an icon button that sits on a filled surface, a tab's ✕: row's muted fill
        // comes to 1.07:1 on --accent, so these take a fill of their own, unswept.
        chip: "text-muted-foreground hover:bg-foreground/25 hover:text-foreground focus-visible:bg-foreground/25 focus-visible:text-foreground",
        "chip-destructive":
          "text-muted-foreground hover:bg-danger-solid hover:text-danger-solid-foreground focus-visible:bg-danger-solid focus-visible:text-danger-solid-foreground",
        // link opts out of the button sweep — .hl-link gives it the
        // glyph-accurate text highlight instead.
        link: "hl-link text-primary",
      },
      size: {
        default: "h-9 px-4 py-2 has-[>svg]:px-3",
        // a toggle inside a segmented control. px-2 below sm keeps the five site settings sections on one row at 390px
        xs: "h-7 rounded-md gap-1.5 px-2 text-xs sm:px-3 has-[>svg]:px-2.5",
        sm: "h-8 rounded-md gap-1.5 px-3 has-[>svg]:px-2.5",
        lg: "h-10 rounded-md px-6 has-[>svg]:px-4",
        icon: "size-9",
        "icon-sm": "size-8",
        "icon-xs": "size-7",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot : "button"

  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
