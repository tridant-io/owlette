import { defineConfig, defineDocs } from "fumadocs-mdx/config";
import { remarkMdxMermaid } from "fumadocs-core/mdx-plugins";
import { pageSchema } from "fumadocs-core/source/schema";
import { z } from "zod";

export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    schema: pageSchema.extend({
      // search-only synonyms, folded into the index by app/api/search/route.ts.
      // for terms an operator types that our prose never uses — we write
      // "reboot" and "roost", people search "restart" and "projects".
      keywords: z.array(z.string()).optional(),
      // deepest heading level the page's "on this page" list shows. fumadocs'
      // toc measures its svg track once per item along the whole path, so its
      // cost grows with the square of the item count: the changelog's ~470
      // headings froze a phone for 30s on opening the list.
      tocDepth: z.number().int().min(2).optional(),
    }),
  },
});

export default defineConfig({
  mdxOptions: {
    // Rewrites ```mermaid fences into <Mermaid chart="..." /> (registered in
    // mdx-components.tsx) so they render as real diagrams instead of raw text.
    remarkPlugins: [remarkMdxMermaid],
    // one search record per table cell, fumadocs' default until 16.20, which went to
    // one per row with the header repeated. the search ranking (keywords,
    // lib/docsSearchRank.ts) was measured on cells; rows push the swoop page out of
    // "remote control" (e2e/specs/public/static.spec.ts).
    remarkStructureOptions: {
      types: ["heading", "paragraph", "blockquote", "tableCell", "mdxJsxFlowElement"],
    },
    // fumadocs' default themes miss AA on our code blocks: github-light's keywords
    // and github-dark's comments sit under 4.5:1. github-light-high-contrast and
    // github-dark-default clear it for every token. passing `themes` drops
    // fumadocs' defaults, so `defaultColor: false` is restated to keep the
    // per-theme css variables.
    rehypeCodeOptions: {
      themes: { light: "github-light-high-contrast", dark: "github-dark-default" },
      defaultColor: false,
    },
  },
});
