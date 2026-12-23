import type { Root, RootContent } from "hast";
import type { ComponentProps, ComponentType } from "react";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { PluggableList } from "unified";
import { cn } from "@/lib/utils";

// GFM prefixes footnote links, but uses a fixed ID for their accessible
// description. Scope the heading and its references to the same report.
export function modelMarkdownIds(prefix: string) {
  const label = `${prefix}-footnote-label`;
  const rehypePlugins: PluggableList = [
    () => (tree: Root) => {
      const pending: RootContent[] = [...tree.children];
      while (pending.length) {
        const node = pending.pop();
        if (node?.type !== "element") continue;
        if (node.properties.id === "footnote-label") node.properties.id = label;
        if (node.properties.dataFootnoteRef !== undefined) {
          node.properties.ariaDescribedBy = [label];
        }
        for (const child of node.children) pending.push(child);
      }
    },
  ];
  return { remarkRehypeOptions: { clobberPrefix: `${prefix}-` }, rehypePlugins };
}

interface ModelMarkdownConfigOptions {
  components?: Omit<Components, "a" | "img" | "code"> & {
    code?: ComponentType<ComponentProps<"code">>;
  };
  remarkPlugins?: PluggableList;
  linkClassName?: string;
}

/** Shared safety rules, with presentation kept local to each report surface. */
export function createModelMarkdownConfig({
  components = {},
  remarkPlugins = [],
  linkClassName,
}: ModelMarkdownConfigOptions = {}) {
  const Code = components.code ?? "code";

  return {
    remarkPlugins: [remarkGfm, ...remarkPlugins],
    components: {
      ...components,
      // Model text cannot choose a browser request; show the image's description instead.
      img: ({ alt }) => <span>{alt}</span>,
      a: ({ href, className, children, ...props }) => {
        delete props.node;
        const isFragment = href?.startsWith("#");
        return (
          <a
            {...props}
            href={href}
            className={cn(className, linkClassName)}
            target={isFragment ? undefined : "_blank"}
            rel={isFragment ? undefined : "noopener noreferrer"}
          >
            {children}
          </a>
        );
      },
      code: (props) => {
        const codeProps = { ...props };
        delete codeProps.node;
        return <Code {...codeProps} />;
      },
    } satisfies Components,
  };
}
